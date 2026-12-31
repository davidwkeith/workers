import { env, runInDurableObject } from "cloudflare:test";
import type { StoredQuad } from "@dwk/rdf";
import { beforeEach, describe, expect, it } from "vitest";

import {
  collectGarbage,
  createStore,
  d1OrphanSink,
  ensureGcSchema,
  forwardOrphans,
  PreconditionFailedError,
  type Store,
} from "./index.js";
import type { HarnessEnv } from "./test-harness.js";

const harness = env as unknown as HarnessEnv;

const EX = "http://example.com/";
const XSD_STRING = "http://www.w3.org/2001/XMLSchema#string";
const DEFAULT_GRAPH = { termType: "DefaultGraph", value: "" } as const;

// `@dwk/rdf`'s `StoredQuad` shape, built directly so the workerd test stays free
// of n3's Node stream machinery. `@dwk/store` round-trips exactly these.
const QUADS: StoredQuad[] = [
  {
    subject: { termType: "NamedNode", value: `${EX}s` },
    predicate: { termType: "NamedNode", value: `${EX}p` },
    object: { termType: "Literal", value: "hello", datatype: XSD_STRING },
    graph: DEFAULT_GRAPH,
  },
  {
    subject: { termType: "NamedNode", value: `${EX}s` },
    predicate: { termType: "NamedNode", value: `${EX}q` },
    object: { termType: "NamedNode", value: `${EX}o` },
    graph: DEFAULT_GRAPH,
  },
];

const INSERTED: StoredQuad = {
  subject: { termType: "NamedNode", value: `${EX}s` },
  predicate: { termType: "NamedNode", value: `${EX}added` },
  object: { termType: "NamedNode", value: `${EX}z` },
  graph: DEFAULT_GRAPH,
};

/** Arbitrary opaque body used by the routing test (not parsed). */
const BODY_TEXT = "@prefix ex: <http://example.com/> . ex:s ex:p ex:o .";

async function streamToBytes(stream: ReadableStream): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Run `fn` inside a fresh, isolated pod Durable Object with a live store. */
async function withStore<T>(
  fn: (ctx: {
    store: Store;
    env: HarnessEnv;
    state: DurableObjectState;
  }) => T | Promise<T>,
  config?: Parameters<typeof createStore>[2],
): Promise<T> {
  const id = harness.POD_DO.idFromName(crypto.randomUUID());
  const stub = harness.POD_DO.get(id);
  return runInDurableObject(stub, async (instance, state) => {
    const store = createStore(state, instance.bindings, config);
    return fn({ store, env: instance.bindings, state });
  });
}

beforeEach(async () => {
  await ensureGcSchema(harness.GC_DB);
});

describe("@dwk/store quad store", () => {
  it("writes and reads quads transactionally and round-trips the StoredQuad shape", async () => {
    const read = await withStore(({ store }) => {
      const etag = store.writeQuads("/doc", QUADS, {
        contentType: "text/turtle",
      });
      expect(etag).toMatch(/^".+"$/);
      expect(store.head("/doc")).toMatchObject({ kind: "rdf", etag });
      return store.readQuads("/doc");
    });
    expect(read).toHaveLength(QUADS.length);
    expect(new Set(read.map((q) => q.predicate.value))).toEqual(
      new Set(QUADS.map((q) => q.predicate.value)),
    );
    // The literal datatype survives the round-trip.
    const literal = read.find((q) => q.object.termType === "Literal");
    expect(literal?.object).toMatchObject({
      value: "hello",
      datatype: XSD_STRING,
    });
  });

  it("preserveWhere keeps server-managed quads across a replacing write", async () => {
    const CONTAINS = "http://www.w3.org/ns/ldp#contains";
    const containsChild: StoredQuad = {
      subject: { termType: "NamedNode", value: `${EX}c` },
      predicate: { termType: "NamedNode", value: CONTAINS },
      object: { termType: "NamedNode", value: `${EX}c/child` },
      graph: DEFAULT_GRAPH,
    };
    const oldMeta: StoredQuad = {
      subject: { termType: "NamedNode", value: `${EX}c` },
      predicate: { termType: "NamedNode", value: `${EX}title` },
      object: { termType: "Literal", value: "old", datatype: XSD_STRING },
      graph: DEFAULT_GRAPH,
    };
    const newMeta: StoredQuad = {
      ...oldMeta,
      object: { termType: "Literal", value: "new", datatype: XSD_STRING },
    };
    const read = await withStore(({ store }) => {
      // A container holding one membership triple plus some metadata.
      store.writeQuads("/c", [containsChild, oldMeta]);
      // A client PUT replaces the resource with new metadata only (it never
      // sends server-managed containment); preserveWhere keeps ldp:contains.
      store.writeQuads("/c", [newMeta], {
        preserveWhere: (q) => q.predicate.value === CONTAINS,
      });
      return store.readQuads("/c");
    });
    // The membership triple survived the replace; stale metadata was overwritten.
    const byPredicate = new Map(read.map((q) => [q.predicate.value, q.object]));
    expect([...byPredicate.keys()].sort()).toEqual(
      [CONTAINS, `${EX}title`].sort(),
    );
    expect(byPredicate.get(`${EX}title`)).toMatchObject({ value: "new" });
    expect(byPredicate.get(CONTAINS)).toMatchObject({ value: `${EX}c/child` });
  });

  it("preserveWhere is a harmless no-op on a resource with no matching quads", async () => {
    const read = await withStore(({ store }) => {
      store.writeQuads("/fresh", QUADS, {
        preserveWhere: (q) =>
          q.predicate.value === "http://www.w3.org/ns/ldp#contains",
      });
      return store.readQuads("/fresh");
    });
    expect(read).toHaveLength(QUADS.length);
  });

  it("applies an N3-Patch deletes+inserts atomically", async () => {
    const [first, ...rest] = QUADS;
    const result = await withStore(({ store }) => {
      store.writeQuads("/doc", QUADS);
      store.patchQuads("/doc", { deletes: [first!], inserts: [INSERTED] });
      const after = store.readQuads("/doc");
      return {
        predicates: after.map((q) => q.predicate.value).sort(),
        expected: [...rest, INSERTED].map((q) => q.predicate.value).sort(),
      };
    });
    expect(result.predicates).toEqual(result.expected);
  });

  it("rejects a failed If-Match without mutating state", async () => {
    const read = await withStore(({ store }) => {
      store.writeQuads("/doc", QUADS);
      expect(() =>
        store.writeQuads("/doc", [], { ifMatch: '"wrong"' }),
      ).toThrow(PreconditionFailedError);
      return store.readQuads("/doc");
    });
    expect(read).toHaveLength(QUADS.length);
  });

  it("enforces If-None-Match: * (create-only) inside the write transaction", async () => {
    const read = await withStore(({ store }) => {
      // First write creates the resource.
      store.writeQuads("/doc", QUADS, { ifNoneMatch: "*" });
      // A second create-only write must fail and leave state untouched.
      expect(() =>
        store.writeQuads("/doc", [INSERTED], { ifNoneMatch: "*" }),
      ).toThrow(PreconditionFailedError);
      return store.readQuads("/doc");
    });
    expect(read).toHaveLength(QUADS.length);
  });

  it("enforces If-None-Match: * for blob and patch writes", async () => {
    await withStore(async ({ store }) => {
      const bytes = new TextEncoder().encode("opaque");
      await store.putBlob("/blob", bytes, { ifNoneMatch: "*" });
      await expect(
        store.putBlob("/blob", bytes, { ifNoneMatch: "*" }),
      ).rejects.toThrow(PreconditionFailedError);

      store.writeQuads("/rdf", QUADS);
      expect(() =>
        store.patchQuads(
          "/rdf",
          { deletes: [], inserts: [INSERTED] },
          { ifNoneMatch: "*" },
        ),
      ).toThrow(PreconditionFailedError);
    });
  });

  it("rejects If-None-Match against a matching ETag but allows a stale one", async () => {
    await withStore(({ store }) => {
      const etag = store.writeQuads("/doc", QUADS);
      expect(() =>
        store.writeQuads("/doc", [INSERTED], { ifNoneMatch: etag }),
      ).toThrow(PreconditionFailedError);
      // A non-matching ETag does not conflict, so this write proceeds.
      expect(() =>
        store.writeQuads("/doc", [INSERTED], { ifNoneMatch: '"other"' }),
      ).not.toThrow();
    });
  });

  it("lists resources under a key prefix, ordered, without widening on LIKE metacharacters", async () => {
    const result = await withStore(async ({ store }) => {
      const bytes = (s: string) => new TextEncoder().encode(s);
      await store.putBlob("/documents/a.txt", bytes("a"), {
        contentType: "text/plain",
      });
      await store.putBlob("/documents/sub/b.txt", bytes("b"), {
        contentType: "text/plain",
      });
      store.writeQuads("/documents/meta", QUADS, {
        contentType: "text/turtle",
      });
      // Outside the prefix — must not appear.
      await store.putBlob("/photos/c.jpg", bytes("c"));
      // A key whose name embeds a `%` (a LIKE wildcard) sits outside the
      // `/documents/` prefix and must not be pulled in by a naive pattern.
      await store.putBlob("/d%cuments", bytes("x"));
      // Letter case counts, and the end of the range is not in it.
      await store.putBlob("/Documents/a.txt", bytes("x"));
      await store.putBlob("/documents0", bytes("x"));
      const long = `/${"long-name-".repeat(8)}/`;
      await store.putBlob(`${long}a.txt`, bytes("a"));
      expect(store.list(long).map((m) => m.key)).toEqual([`${long}a.txt`]);

      return {
        all: store.list("/documents/").map((m) => m.key),
        kindOfMeta: store.head("/documents/meta")?.kind,
        docMeta: store.head("/documents/a.txt"),
      };
    });

    expect(result.all).toEqual([
      "/documents/a.txt",
      "/documents/meta",
      "/documents/sub/b.txt",
    ]);
    expect(result.kindOfMeta).toBe("rdf");
    expect(result.docMeta).toMatchObject({
      kind: "blob",
      contentType: "text/plain",
    });
  });

  it("records byte size and last-modified time on the pointer", async () => {
    const out = await withStore(async ({ store }) => {
      const before = Date.now();
      await store.putBlob("/b.bin", new Uint8Array([1, 2, 3, 4, 5]), {
        contentType: "application/octet-stream",
      });
      const ttl = new TextEncoder().encode("<a> <b> <c> .");
      await store.putResource("/r.ttl", ttl, {
        quads: QUADS,
        contentType: "text/turtle",
      });
      return {
        before,
        blob: store.head("/b.bin"),
        rdf: store.head("/r.ttl"),
        ttlLen: ttl.byteLength,
      };
    });
    // Blobs record their real R2 byte size; inline RDF records the source bytes.
    expect(out.blob?.size).toBe(5);
    expect(out.rdf?.size).toBe(out.ttlLen);
    expect(out.blob?.modifiedAt).toBeGreaterThanOrEqual(out.before);
    expect(out.rdf?.modifiedAt).toBeGreaterThanOrEqual(out.before);
  });
});

describe("@dwk/store blob copy-on-write", () => {
  it("flips the pointer to a new content-addressed key and outboxes the old one", async () => {
    const a = new TextEncoder().encode("version-A");
    const b = new TextEncoder().encode("version-B");
    const out = await withStore(async ({ store, env }) => {
      const etagA = await store.putBlob("/blob", a, {
        contentType: "text/plain",
      });
      const orphansAfterA = store.collectOrphans();
      const etagB = await store.putBlob("/blob", b);
      const body = await store.readBlob("/blob");
      const bytes = body ? await streamToBytes(body.stream) : null;
      const orphans = store.collectOrphans();
      // The displaced key must still be live in R2 (GC reclaims it later).
      const oldStillInR2 = orphans[0]
        ? (await env.BLOBS.get(orphans[0].blobKey)) !== null
        : false;
      return {
        etagA,
        etagB,
        bytes: bytes ? new TextDecoder().decode(bytes) : null,
        orphanCountAfterA: orphansAfterA.length,
        orphanCount: orphans.length,
        oldStillInR2,
        head: store.head("/blob"),
      };
    });
    expect(out.etagA).not.toEqual(out.etagB);
    expect(out.bytes).toBe("version-B");
    expect(out.orphanCountAfterA).toBe(0);
    expect(out.orphanCount).toBe(1);
    expect(out.oldStillInR2).toBe(true);
    expect(out.head).toMatchObject({ kind: "blob", etag: out.etagB });
  });

  it("rejects a failed If-Match before writing R2, leaking no orphan", async () => {
    const a = new TextEncoder().encode("version-A");
    const c = new TextEncoder().encode("version-C");
    const out = await withStore(async ({ store, env, state }) => {
      const etagA = await store.putBlob("/blob", a);
      // A write whose If-Match does not hold must reject ...
      await expect(
        store.putBlob("/blob", c, { ifMatch: '"wrong"' }),
      ).rejects.toThrow(PreconditionFailedError);
      // ... without ever landing the new content-addressed object (the GC has
      // no way to discover an object that was never outboxed).
      const rejectedKeyInR2 = await env.BLOBS.list({
        prefix: `${state.id.toString()}/blobs/`,
      });
      const orphans = store.collectOrphans();
      const body = await store.readBlob("/blob");
      const bytes = body ? await streamToBytes(body.stream) : null;
      return {
        etagA,
        head: store.head("/blob"),
        bytes: bytes ? new TextDecoder().decode(bytes) : null,
        orphanCount: orphans.length,
        r2KeyCount: rejectedKeyInR2.objects.length,
      };
    });
    // The pointer is untouched, no orphan is recorded, and only the surviving
    // version-A object exists in R2 — the version-C write left nothing behind.
    expect(out.head).toMatchObject({ kind: "blob", etag: out.etagA });
    expect(out.bytes).toBe("version-A");
    expect(out.orphanCount).toBe(0);
    expect(out.r2KeyCount).toBe(1);
  });

  it("outboxes the freshly uploaded key when the write transaction rolls back", async () => {
    const body = new TextEncoder().encode("rolled-back");
    const out = await withStore(async ({ store, env }) => {
      // A `guard` that throws stands in for an in-transaction abort that the
      // pre-check cannot catch (a DPoP replay): unlike a deterministic
      // precondition failure, the R2 object has already landed when the pointer
      // flip rolls back, so it must be outboxed for GC instead of leaking.
      const boom = new Error("guard abort");
      await expect(
        store.putBlob("/blob", body, {
          guard: () => {
            throw boom;
          },
        }),
      ).rejects.toBe(boom);

      const orphans = store.collectOrphans();
      const orphanKey = orphans[0]?.blobKey ?? null;
      return {
        head: store.head("/blob"),
        orphanCount: orphans.length,
        // The uploaded object is still in R2 and now tracked for reclamation.
        orphanInR2:
          orphanKey !== null
            ? (await env.BLOBS.get(orphanKey)) !== null
            : false,
      };
    });
    // No pointer was created, but the orphaned blob is queued for GC.
    expect(out.head).toBeNull();
    expect(out.orphanCount).toBe(1);
    expect(out.orphanInR2).toBe(true);
  });
});

describe("@dwk/store streaming blob writes", () => {
  it("hashes a ReadableStream body content-addressably without buffering it", async () => {
    const payload = "streamed-body-contents";
    const out = await withStore(async ({ store, env, state }) => {
      // A streamed write and the equivalent in-memory write dedupe to one
      // content-addressed R2 object (both are SHA-256 of the same bytes) ...
      const streamed = await store.putBlob(
        "/streamed",
        new Response(payload).body!,
        { contentType: "text/plain" },
      );
      const buffered = await store.putBlob(
        "/buffered",
        new TextEncoder().encode(payload),
        { contentType: "text/plain" },
      );
      const blobs = await env.BLOBS.list({
        prefix: `${state.id.toString()}/blobs/sha256-`,
      });
      const body = await store.readBlob("/streamed");
      const bytes = body ? await streamToBytes(body.stream) : null;
      return {
        streamed,
        buffered,
        blobObjectCount: blobs.objects.length,
        roundTrip: bytes ? new TextDecoder().decode(bytes) : null,
        head: store.head("/streamed"),
      };
    });
    // ... but each write gets a fresh per-resource opaque ETag, never a
    // content-addressed one that would collide across distinct resources.
    expect(out.streamed).toMatch(
      /^"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"$/,
    );
    expect(out.streamed).not.toEqual(out.buffered);
    expect(out.blobObjectCount).toBe(1);
    expect(out.roundTrip).toBe(payload);
    expect(out.head).toMatchObject({ kind: "blob", etag: out.streamed });
  });

  it("leaves no staging-key outbox row behind after a successful streamed write (#305)", async () => {
    // stageAndHash enrolls its random staging key in the same transactional
    // outbox ordinary orphans use, so an isolate killed mid-write doesn't leak
    // it in R2 forever — but a healthy write must clean that row up itself
    // rather than leaving it to be needlessly forwarded to the shared GC store.
    const out = await withStore(async ({ store, env, state }) => {
      await store.putBlob("/streamed", new Response("staged-content").body!, {
        contentType: "text/plain",
      });
      const staging = await env.BLOBS.list({
        prefix: `${state.id.toString()}/blobs/staging/`,
      });
      return {
        orphans: store.collectOrphans().length,
        stagingObjectCount: staging.objects.length,
      };
    });
    expect(out.orphans).toBe(0);
    expect(out.stagingObjectCount).toBe(0);
  });

  it("accepts a Blob body and dedupes identical streamed content", async () => {
    const out = await withStore(async ({ store }) => {
      const a = await store.putBlob("/a", new Blob(["same-bytes"]));
      const b = await store.putBlob("/b", new Blob(["same-bytes"]));
      // Two resources, one shared content-addressed object: removing one must
      // not orphan a key the other still references.
      store.delete("/a");
      return { a, b, orphans: store.collectOrphans().length };
    });
    // Shared bytes dedupe to one R2 object, but each resource keeps its own
    // opaque ETag so an `If-Match` on one cannot be satisfied by the other.
    expect(out.a).not.toEqual(out.b);
    expect(out.orphans).toBe(0);
  });

  it("streams an oversized body through to R2 intact", async () => {
    // Larger than the default tee/chunk sizes so the streaming path is exercised
    // across multiple reads.
    const big = "x".repeat(500_000);
    const out = await withStore(async ({ store }) => {
      await store.putBlob("/big", new Response(big).body!, {
        contentType: "application/octet-stream",
      });
      const body = await store.readBlob("/big");
      const bytes = body ? await streamToBytes(body.stream) : null;
      return {
        size: body?.size,
        matches: bytes ? new TextDecoder().decode(bytes) === big : false,
      };
    });
    expect(out.size).toBe(big.length);
    expect(out.matches).toBe(true);
  });
});

describe("@dwk/store delete → GC ordering", () => {
  it("drops the pointer immediately but reclaims R2 only after the safety window", async () => {
    const body = new TextEncoder().encode("doomed");

    const { blobKey, headAfterDelete, presentAfterDelete } = await withStore(
      async ({ store, env }) => {
        await store.putBlob("/blob", body);
        store.delete("/blob");
        const orphans = store.collectOrphans();
        const key = orphans[0]!.blobKey;
        // Pointer is gone, but the object is still in R2 right after delete.
        const present = (await env.BLOBS.get(key)) !== null;
        // Forward the outbox into the shared D1 tracking store.
        await forwardOrphans(store, d1OrphanSink(env.GC_DB));
        expect(store.collectOrphans()).toHaveLength(0);
        return {
          blobKey: key,
          headAfterDelete: store.head("/blob"),
          presentAfterDelete: present,
        };
      },
    );

    expect(headAfterDelete).toBeNull();
    expect(presentAfterDelete).toBe(true);

    // Inside the safety window: nothing reclaimed.
    const early = await collectGarbage(harness, { safetyWindowMs: 60_000 });
    expect(early).not.toContain(blobKey);
    expect(await harness.BLOBS.get(blobKey)).not.toBeNull();

    // Past the safety window: the object is reclaimed.
    const reclaimed = await collectGarbage(harness, {
      now: Date.now() + 120_000,
      safetyWindowMs: 60_000,
    });
    expect(reclaimed).toContain(blobKey);
    expect(await harness.BLOBS.get(blobKey)).toBeNull();
  });

  it("rolls back the delete when the in-transaction guard throws", async () => {
    const stillThere = await withStore(({ store }) => {
      store.writeQuads("/doc", QUADS);
      class Blocked extends Error {}
      expect(() =>
        store.delete("/doc", {
          guard: () => {
            throw new Blocked();
          },
        }),
      ).toThrow(Blocked);
      // The guard aborted the transaction, so the pointer survives.
      return store.head("/doc");
    });
    expect(stillThere).not.toBeNull();
  });
});

describe("@dwk/store copy", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);
  const bodyOf = async (store: Store, key: string) => {
    const blob = await store.readBlob(key);
    return blob && new Response(blob.stream).text();
  };

  it("points a copied blob at the same R2 object, which outlives the source", async () => {
    await withStore(async ({ store, env, state }) => {
      const etag = await store.putBlob("/a", bytes("photo"), {
        contentType: "image/png",
      });
      const copied = store.copy("/a", "/b");
      expect(copied).not.toBe(etag);
      expect(store.head("/b")).toMatchObject({
        kind: "blob",
        etag: copied,
        contentType: "image/png",
        size: 5,
      });
      const { objects } = await env.BLOBS.list({ prefix: `${state.id}/` });
      expect(objects).toHaveLength(1);

      store.delete("/a");
      expect(store.collectOrphans()).toEqual([]);
      expect(await bodyOf(store, "/b")).toBe("photo");
      store.delete("/b");
      expect(store.collectOrphans()).toHaveLength(1);
    });
  });

  it("copies quads and reports the blob that the copy replaced", async () => {
    await withStore(async ({ store }) => {
      store.writeQuads("/a", QUADS, { contentType: "text/turtle", size: 42 });
      await store.putBlob("/b", bytes("old"));
      expect(store.copy("/a", "/b")).toMatch(/^".+"$/);
      expect(store.readQuads("/b")).toHaveLength(QUADS.length);
      expect(store.head("/b")).toMatchObject({ kind: "rdf", size: 42 });
      expect(store.collectOrphans()).toHaveLength(1);
    });
  });

  it("removes the quads that a copied blob replaced", async () => {
    await withStore(async ({ store }) => {
      await store.putBlob("/a", bytes("new"));
      store.writeQuads("/b", QUADS);
      store.copy("/a", "/b");
      expect(store.readQuads("/b")).toEqual([]);
      expect(await bodyOf(store, "/b")).toBe("new");
    });
  });

  it("answers null for a missing source and leaves the destination", async () => {
    await withStore(({ store }) => {
      const etag = store.writeQuads("/b", QUADS);
      expect(store.copy("/missing", "/b")).toBeNull();
      expect(store.head("/b")?.etag).toBe(etag);
      expect(store.copy("/b", "/b")).toBe(etag);
      expect(store.readQuads("/b")).toHaveLength(QUADS.length);
    });
  });
});

describe("@dwk/store transaction", () => {
  it("commits its writes together and returns the result", async () => {
    await withStore(({ store }) => {
      const result = store.transaction(() => {
        store.writeQuads("/a", QUADS);
        store.copy("/a", "/b");
        return store.transaction(() => store.list("/").map(({ key }) => key));
      });
      expect(result).toEqual(["/a", "/b"]);
    });
  });

  it("rolls every write back on an error, also one that was caught", async () => {
    await withStore(({ store }) => {
      const etag = store.writeQuads("/a", QUADS);
      expect(() =>
        store.transaction(() => {
          store.delete("/a");
          throw new Error("stop");
        }),
      ).toThrow("stop");
      expect(() =>
        store.transaction(() => {
          store.delete("/a");
          try {
            store.writeQuads("/b", QUADS, { ifMatch: '"no"' });
          } catch {
            // The transaction must not commit without this write.
          }
        }),
      ).toThrow(PreconditionFailedError);
      expect(store.head("/a")?.etag).toBe(etag);
      expect(store.readQuads("/a")).toHaveLength(QUADS.length);

      // The store works again after a rollback.
      store.delete("/a");
      expect(store.head("/a")).toBeNull();
    });
  });

  it("refuses an async function and rolls its first writes back", async () => {
    await withStore(async ({ store }) => {
      expect(() =>
        store.transaction(async () => {
          store.writeQuads("/a", QUADS);
          await Promise.resolve();
          throw new Error("late");
        }),
      ).toThrow(TypeError);
      expect(store.head("/a")).toBeNull();
      await Promise.resolve();
      store.transaction(() => store.writeQuads("/b", QUADS));
      expect(store.head("/b")).not.toBeNull();
    });
  });
});

describe("@dwk/store resurrection cancels a forwarded GC row", () => {
  it("un-orphans a key resurrected after its orphan row was forwarded", async () => {
    const content = new TextEncoder().encode("resurrect-me");

    const blobKey = await withStore(async ({ store, env }) => {
      await store.putBlob("/a", content);
      store.delete("/a");
      const key = store.collectOrphans()[0]!.blobKey;

      // Forward the orphan into the shared GC store. The local row is retained
      // (marked forwarded) but no longer reported as pending.
      await forwardOrphans(store, d1OrphanSink(env.GC_DB));
      expect(store.collectOrphans()).toHaveLength(0);

      // Resurrect the identical content under a new resource → same key.
      await store.putBlob("/b", content);
      // A cancel tombstone is now pending; draining propagates it to D1.
      await forwardOrphans(store, d1OrphanSink(env.GC_DB));
      return key;
    });

    // The forwarded GC row was cancelled, so the cron GC sees nothing to do.
    const { results } = await harness.GC_DB.prepare(
      "SELECT blob_key FROM orphan_blobs WHERE blob_key = ?",
    )
      .bind(blobKey)
      .all<{ blob_key: string }>();
    expect(results).toHaveLength(0);

    // Even a past-window sweep leaves the now-live resurrected object intact.
    const reclaimed = await collectGarbage(harness, {
      now: Date.now() + 120_000,
      safetyWindowMs: 60_000,
    });
    expect(reclaimed).not.toContain(blobKey);
    expect(await harness.BLOBS.get(blobKey)).not.toBeNull();
  });

  it("cancels also an orphan that it did not see arrive", async () => {
    const content = new TextEncoder().encode("quick-resurrect");

    const { pendingOrphans, pendingCancels } = await withStore(
      async ({ store }) => {
        await store.putBlob("/a", content);
        store.delete("/a");
        expect(store.collectOrphans()).toHaveLength(1);
        // Resurrect before forwarding. The answer of D1 to an earlier try can be
        // lost, so the shared table can have the row already.
        await store.putBlob("/b", content);
        return {
          pendingOrphans: store.collectOrphans().length,
          pendingCancels: store.collectCancels().length,
        };
      },
    );

    expect(pendingOrphans).toBe(0);
    expect(pendingCancels).toBe(1);
  });
});

describe("@dwk/store streamed bodies and an object that already exists", () => {
  const stream = (text: string): ReadableStream =>
    new Blob([text]).stream() as ReadableStream;

  it("uploads again when no resource points at the object", async () => {
    // The local record of a forwarded orphan goes after an hour. From then on,
    // the garbage collector can only see from the upload date that the object
    // is in use again.
    await withStore(async ({ store, env }) => {
      await store.putBlob("/a", stream("the same bytes"));
      store.delete("/a");
      const key = store.collectOrphans()[0]!.blobKey;
      const before = await env.BLOBS.head(key);
      await forwardOrphans(store, d1OrphanSink(env.GC_DB));
      store.pruneForwardedOrphans(Date.now() + 1);

      await store.putBlob("/a", stream("the same bytes"));

      expect(store.collectCancels()).toHaveLength(0);
      const after = await env.BLOBS.head(key);
      expect(after?.version).not.toBe(before?.version);
    });
  });

  it("does not upload again while a resource points at the object", async () => {
    await withStore(async ({ store, env }) => {
      await store.putBlob("/a", stream("the same bytes"));
      await store.putBlob("/b", stream("the same bytes"));
      store.delete("/b");
      expect(store.collectOrphans()).toHaveLength(0);
      store.delete("/a");
      const key = store.collectOrphans()[0]!.blobKey;

      await store.putBlob("/a", stream("the same bytes"));
      const before = await env.BLOBS.head(key);
      await store.putBlob("/b", stream("the same bytes"));
      const after = await env.BLOBS.head(key);
      expect(after?.version).toBe(before?.version);
    });
  });
});

describe("@dwk/store orphan sink on a new install", () => {
  it("makes the table when the first orphan comes before the first cron", async () => {
    await harness.GC_DB.prepare("DROP TABLE orphan_blobs").run();
    await d1OrphanSink(harness.GC_DB).enqueue([
      { blobKey: "pod/blobs/first", enqueuedAt: 1 },
    ]);
    const row = await harness.GC_DB.prepare(
      "SELECT enqueued_at FROM orphan_blobs WHERE blob_key = ?",
    )
      .bind("pod/blobs/first")
      .first<{ enqueued_at: number }>();
    expect(row?.enqueued_at).toBe(1);
  });
});

describe("@dwk/store when the answer of GC_DB is lost", () => {
  it.each(["bytes", "stream"])(
    "keeps an object that is in use again: %s",
    async (kind) => {
      const body = (): BodyInit =>
        kind === "bytes"
          ? new TextEncoder().encode("in use again")
          : new Blob(["in use again"]).stream();
      await withStore(async ({ store, env }) => {
        const sink = d1OrphanSink(env.GC_DB);
        await store.putBlob("/a", body() as Uint8Array);
        store.delete("/a");
        const key = store.collectOrphans()[0]!.blobKey;
        const lost = {
          ...sink,
          enqueue: async (keys: Parameters<typeof sink.enqueue>[0]) => {
            await sink.enqueue(keys);
            throw new Error("connection lost");
          },
        };
        await expect(forwardOrphans(store, lost)).rejects.toThrow("lost");
        await store.putBlob("/a", body() as Uint8Array);

        // The clean-up runs before the cancel arrives.
        const later = { now: Date.now() + 120_000, safetyWindowMs: 60_000 };
        expect(await collectGarbage(env, later)).not.toContain(key);
        expect(await env.BLOBS.head(key)).not.toBeNull();
        expect(await store.readBlob("/a")).not.toBeNull();

        // An orphan that is really one goes.
        store.delete("/a");
        await forwardOrphans(store, sink);
        expect(await collectGarbage(env, later)).toContain(key);
      });
    },
  );

  it("does not need the table for a cancel", async () => {
    await harness.GC_DB.prepare("DROP TABLE orphan_blobs").run();
    await d1OrphanSink(harness.GC_DB).cancel(["pod/blobs/none"]);
  });
});

describe("@dwk/store size-threshold routing", () => {
  it("routes small RDF to SQLite quads and oversized bodies to R2 blobs", async () => {
    const body = new TextEncoder().encode(BODY_TEXT);

    // Generous ceiling → the RDF lives in the quad store.
    const small = await withStore(async ({ store }) => {
      const { tier } = await store.putResource("/doc", body, {
        contentType: "text/turtle",
        quads: QUADS,
      });
      return {
        tier,
        kind: store.head("/doc")?.kind,
        quadCount: store.readQuads("/doc").length,
        blob: await store.readBlob("/doc"),
      };
    });
    expect(small.tier).toBe("sqlite");
    expect(small.kind).toBe("rdf");
    expect(small.quadCount).toBe(QUADS.length);
    expect(small.blob).toBeNull();

    // Tiny ceiling → the identical body is offloaded to R2 as an opaque blob.
    const large = await withStore(
      async ({ store }) => {
        const { tier } = await store.putResource("/doc", body, {
          contentType: "text/turtle",
          quads: QUADS,
        });
        const blob = await store.readBlob("/doc");
        return {
          tier,
          kind: store.head("/doc")?.kind,
          quadCount: store.readQuads("/doc").length,
          bytes: blob ? await streamToBytes(blob.stream) : null,
        };
      },
      { maxInlineBytes: 8 },
    );
    expect(large.tier).toBe("r2");
    expect(large.kind).toBe("blob");
    expect(large.quadCount).toBe(0);
    expect(large.bytes && new TextDecoder().decode(large.bytes)).toBe(
      BODY_TEXT,
    );
  });
});

describe("@dwk/store fails loudly on missing bindings", () => {
  it("throws when the required R2 binding is absent", async () => {
    const id = harness.POD_DO.idFromName(crypto.randomUUID());
    const stub = harness.POD_DO.get(id);
    await runInDurableObject(stub, (instance, state) => {
      const broken = {
        ...instance.bindings,
        BLOBS: undefined,
      } as unknown as HarnessEnv;
      expect(() => createStore(state, broken)).toThrow(/BLOBS/);
    });
  });
});

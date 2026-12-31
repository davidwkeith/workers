import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ensureGcSchema } from "@dwk/store";
import { PropertyStore } from "@dwk/webdav";

import { INTERNAL_HEADERS, type SolidPodEnv } from "./config.js";
import { SolidPodLogEvent } from "./log.js";
import type { SolidPodObject } from "./pod.js";

/**
 * Durable-Object–level tests that drive {@link SolidPodObject} directly via
 * `runInDurableObject` (à la `@dwk/store`), reaching the consistency authority's
 * internals the stateless front door cannot observe: the transactional orphan
 * outbox / GC drain on copy-on-write displacement and delete, concurrent
 * `If-Match` conflict losers, the forwarded-config edge cases, and the
 * write-path guards (anonymous-write refusal, 411, 405) for `POST`/`PATCH`/
 * `DELETE`. The store-level orphan semantics themselves are covered in
 * `@dwk/store`; here we assert the DO wires them through.
 */

const harness = env as unknown as SolidPodEnv & {
  POD: DurableObjectNamespace<SolidPodObject>;
};

const BASE = "https://pod.test";
const OWNER = "https://owner.example/profile#me";
/** A non-owner WebID, granted read only where an ACL says so. */
const FRIEND = "https://friend.example/profile#me";
const TURTLE = "text/turtle";
const OCTET = "application/octet-stream";

/** A fresh, isolated pod Durable Object stub keyed by a random name. */
function freshStub(): DurableObjectStub<SolidPodObject> {
  const id = harness.POD.idFromName(crypto.randomUUID());
  return harness.POD.get(id);
}

interface DoInit {
  readonly webid?: string;
  readonly jti?: string;
  readonly body?: BodyInit;
  /** Mark a streaming body so the request declares `duplex: "half"`. */
  readonly stream?: boolean;
  readonly headers?: Record<string, string>;
  /** Forwarded config object; `null` omits the header entirely. */
  readonly config?: Record<string, unknown> | null;
  /** Override the forwarded-config header with a raw (possibly malformed) string. */
  readonly rawConfig?: string;
}

/** Build an internal DO request, mirroring what the trusted front door sends. */
function buildReq(method: string, path: string, init: DoInit = {}): Request {
  const headers = new Headers(init.headers);
  if (init.rawConfig !== undefined) {
    headers.set(INTERNAL_HEADERS.config, init.rawConfig);
  } else if (init.config !== null) {
    headers.set(
      INTERNAL_HEADERS.config,
      JSON.stringify(init.config ?? { owners: [OWNER] }),
    );
  }
  if (init.webid !== undefined) headers.set(INTERNAL_HEADERS.webid, init.webid);
  if (init.jti !== undefined) headers.set(INTERNAL_HEADERS.jti, init.jti);

  const reqInit: RequestInit & { duplex?: "half" } = { method, headers };
  if (init.body !== undefined) {
    reqInit.body = init.body;
    if (init.stream) reqInit.duplex = "half";
  }
  return new Request(`${BASE}${path}`, reqInit);
}

/** Drive one request through the live Durable Object instance. */
function run(
  stub: DurableObjectStub<SolidPodObject>,
  method: string,
  path: string,
  init: DoInit = {},
): Promise<Response> {
  return runInDurableObject(stub, (instance) =>
    instance.fetch(buildReq(method, path, init)),
  );
}

/** A single-chunk stream of `text`, for bodies with no `Content-Length`. */
function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

/** Current row count in the shared GC tracking table. */
async function orphanCount(): Promise<number> {
  const row = await harness
    .GC_DB!.prepare("SELECT COUNT(*) AS n FROM orphan_blobs")
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Write an opaque blob as the owner; returns the response. */
function putBlob(
  stub: DurableObjectStub<SolidPodObject>,
  path: string,
  body: string,
): Promise<Response> {
  return run(stub, "PUT", path, {
    webid: OWNER,
    jti: crypto.randomUUID(),
    body,
    headers: { "content-type": OCTET, "content-length": String(body.length) },
  });
}

/** Give `FRIEND` these modes on `target`, and what is in it, with an `.acl`. */
async function putAcl(
  stub: DurableObjectStub<SolidPodObject>,
  path: string,
  target: string,
  modes: string,
): Promise<void> {
  const res = await run(stub, "PUT", path, {
    webid: OWNER,
    jti: crypto.randomUUID(),
    body: `@prefix acl: <http://www.w3.org/ns/auth/acl#> .
<#friend> a acl:Authorization ;
  acl:agent <${FRIEND}> ;
  acl:accessTo <${BASE}${target}> ;
  acl:default <${BASE}${target}> ;
  acl:mode ${modes} .`,
    headers: { "content-type": TURTLE },
  });
  expect(res.status).toBe(201);
}

beforeEach(async () => {
  await ensureGcSchema(harness.GC_DB!);
});

describe("@dwk/solid-pod DO orphan outbox → GC drain", () => {
  it("forwards a displaced blob key to the GC table on copy-on-write PUT", async () => {
    const stub = freshStub();
    const path = "/cow.bin";

    expect((await putBlob(stub, path, "version-one")).status).toBe(201);

    const before = await orphanCount();
    // A differing body is a new content-addressed key; the old one is displaced,
    // outboxed inside the write transaction, then drained to the GC table.
    const overwrite = await putBlob(stub, path, "version-two-different");
    expect(overwrite.status).toBe(204);
    expect(await orphanCount()).toBeGreaterThan(before);
  });

  it("forwards a deleted blob key to the GC table", async () => {
    const stub = freshStub();
    const path = "/doomed.bin";
    expect((await putBlob(stub, path, "to-be-deleted")).status).toBe(201);

    const before = await orphanCount();
    const del = await run(stub, "DELETE", path, {
      webid: OWNER,
      jti: crypto.randomUUID(),
    });
    expect(del.status).toBe(204);
    expect(await orphanCount()).toBeGreaterThan(before);
  });
});

describe("@dwk/solid-pod DO orphans that GC_DB does not take", () => {
  /** Make each write to the tracking table fail: a view takes none. */
  async function breakGcTable(): Promise<void> {
    const db = harness.GC_DB!;
    await db.prepare("DROP TABLE orphan_blobs").run();
    await db.prepare("CREATE VIEW orphan_blobs AS SELECT 1 AS blob_key").run();
  }

  async function repairGcTable(): Promise<void> {
    await harness.GC_DB!.prepare("DROP VIEW orphan_blobs").run();
    await ensureGcSchema(harness.GC_DB!);
  }

  it("answers success for committed writes, and an alarm forwards them", async () => {
    const stub = freshStub();
    const alarm = () =>
      runInDurableObject(stub, (_pod, state) => state.storage.getAlarm());
    await putBlob(stub, "/a.bin", "one");
    await putBlob(stub, "/b.bin", "other");
    const before = await orphanCount();
    await putBlob(stub, "/a.bin", "two");
    expect(await orphanCount()).toBe(before + 1);
    expect(await alarm()).toBeNull();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await breakGcTable();
    try {
      // "one" is in use again, so the tracking table must hear that. A client
      // does not repeat these requests, because it got an answer.
      const again = await run(stub, "PUT", "/c.bin", {
        webid: OWNER,
        jti: crypto.randomUUID(),
        body: "one",
        headers: { "content-type": OCTET, "if-none-match": "*" },
      });
      expect(again.status).toBe(201);
      const gone = await run(stub, "DELETE", "/b.bin", {
        webid: OWNER,
        jti: crypto.randomUUID(),
      });
      expect(gone.status).toBe(204);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        level: "warn",
        event: SolidPodLogEvent.OrphansNotForwarded,
      });
      expect(await alarm()).not.toBeNull();
      // Still broken: the alarm is set again.
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await alarm()).not.toBeNull();
    } finally {
      warn.mockRestore();
      await repairGcTable();
    }

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    // The orphan of "/b.bin", and not the one of "one".
    expect(await orphanCount()).toBe(1);
    expect(await alarm()).toBeNull();
  });
});

describe("@dwk/solid-pod DO If-Match conflict loser", () => {
  it("rejects the losing writer once the winner has advanced the ETag (412)", async () => {
    const stub = freshStub();
    const created = await run(stub, "PUT", "/race", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: "<#a> <#b> <#1> .",
      headers: { "content-type": TURTLE },
    });
    const etag = created.headers.get("etag");
    expect(etag).toBeTruthy();

    // Both writers hold `etag`; the first commits and advances it.
    const winner = await run(stub, "PUT", "/race", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: "<#a> <#b> <#2> .",
      headers: { "content-type": TURTLE, "if-match": etag! },
    });
    expect(winner.status).toBe(204);

    // The loser's now-stale validator fails the in-transaction precondition.
    const loser = await run(stub, "PUT", "/race", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: "<#a> <#b> <#3> .",
      headers: { "content-type": TURTLE, "if-match": etag! },
    });
    expect(loser.status).toBe(412);
  });
});

describe("@dwk/solid-pod DO forwarded-config edge cases", () => {
  it("defaults the config when the header is absent", async () => {
    const stub = freshStub();
    const res = await run(stub, "OPTIONS", "/x", { config: null });
    expect(res.status).toBe(204);
    expect(res.headers.get("allow")).toContain("PUT");
  });

  it("ignores a malformed forwarded-config header", async () => {
    const stub = freshStub();
    const res = await run(stub, "OPTIONS", "/x", {
      rawConfig: "{not valid json",
    });
    expect(res.status).toBe(204);
  });
});

describe("@dwk/solid-pod DO method + body handling", () => {
  it("rejects an unsupported method with 405", async () => {
    const stub = freshStub();
    const res = await run(stub, "TRACE", "/x", { webid: OWNER });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toContain("GET");
  });

  it("serves a HEAD on a blob without streaming its body", async () => {
    const stub = freshStub();
    expect((await putBlob(stub, "/h.bin", "blobbytes")).status).toBe(201);

    const head = await run(stub, "HEAD", "/h.bin", { webid: OWNER });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("9");
    // A HEAD carries no body even though the metadata advertises the length.
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  it("sets X-Content-Type-Options: nosniff on a served blob", async () => {
    const stub = freshStub();
    expect((await putBlob(stub, "/n.bin", "blobbytes")).status).toBe(201);

    const res = await run(stub, "GET", "/n.bin", { webid: OWNER });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
  });

  it("accepts a bodyless PUT as an empty resource", async () => {
    const stub = freshStub();
    const res = await run(stub, "PUT", "/empty", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      headers: { "content-type": OCTET },
    });
    expect(res.status).toBe(201);
  });

  it("returns 411 when an unsized body overflows the inline ceiling", async () => {
    const stub = freshStub();
    // A streaming body carries no Content-Length; oversized, it can be neither
    // buffered (cell ceiling) nor streamed (needs a declared length) → 411.
    const res = await run(stub, "PUT", "/big", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: streamOf("x".repeat(64)),
      stream: true,
      config: { owners: [OWNER], maxInlineBytes: 8 },
      headers: { "content-type": OCTET },
    });
    expect(res.status).toBe(411);
  });

  it("treats a malformed Content-Length as undeclared and still writes a small body", async () => {
    const stub = freshStub();
    const res = await run(stub, "PUT", "/cl", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: streamOf("tiny"),
      stream: true,
      headers: { "content-type": OCTET, "content-length": "not-a-number" },
    });
    expect(res.status).toBe(201);
  });

  it("honors If-None-Match: * on a read with a 304", async () => {
    const stub = freshStub();
    await run(stub, "PUT", "/cond", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: "<#a> <#b> <#c> .",
      headers: { "content-type": TURTLE },
    });
    const res = await run(stub, "GET", "/cond", {
      webid: OWNER,
      headers: { "if-none-match": "*" },
    });
    expect(res.status).toBe(304);
  });
});

describe("@dwk/solid-pod DO POST handling", () => {
  it("rejects a POST whose target is not a container (405)", async () => {
    const stub = freshStub();
    const res = await run(stub, "POST", "/not-a-container", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: "<#a> <#b> <#c> .",
      headers: { "content-type": TURTLE },
    });
    expect(res.status).toBe(405);
  });

  it("assigns a fresh name when a Slug collides with an existing child", async () => {
    const stub = freshStub();
    const first = await run(stub, "POST", "/c/", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: "<#a> <#b> <#c> .",
      headers: { "content-type": TURTLE, slug: "dup" },
    });
    expect(first.status).toBe(201);
    expect(first.headers.get("location")).toContain("/c/dup");

    const second = await run(stub, "POST", "/c/", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: "<#d> <#e> <#f> .",
      headers: { "content-type": TURTLE, slug: "dup" },
    });
    expect(second.status).toBe(201);
    expect(second.headers.get("location")).not.toBe(
      first.headers.get("location"),
    );
  });

  it("does not replace a resource that came while the body was read (409)", async () => {
    const stub = freshStub();
    let send!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        send = controller;
      },
    });
    const statuses = await runInDurableObject(stub, async (instance) => {
      const late = instance.fetch(
        buildReq("POST", "/c/", {
          webid: OWNER,
          jti: crypto.randomUUID(),
          body,
          stream: true,
          headers: { "content-type": OCTET, slug: "report.txt" },
        }),
      );
      const first = await instance.fetch(
        buildReq("PUT", "/c/report.txt", {
          webid: OWNER,
          jti: crypto.randomUUID(),
          body: "first",
          headers: { "content-type": OCTET, "if-none-match": "*" },
        }),
      );
      send.enqueue(new TextEncoder().encode("late"));
      send.close();
      return [first.status, (await late).status];
    });
    expect(statuses).toEqual([201, 409]);
    const res = await run(stub, "GET", "/c/report.txt", { webid: OWNER });
    expect(await res.text()).toBe("first");
  });

  it("creates a child container when the Link header marks it as one", async () => {
    const stub = freshStub();
    // A parameter whose quoted value contains a ';' exercises the quote-aware
    // link-parameter splitter alongside the container-type detection.
    const res = await run(stub, "POST", "/c/", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: "<#a> <#b> <#c> .",
      headers: {
        "content-type": TURTLE,
        slug: "sub",
        link: `<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"; title="x; y"`,
      },
    });
    expect(res.status).toBe(201);
    expect(res.headers.get("location")).toMatch(/\/c\/sub\/$/);
  });

  it("ignores a Link header that does not pair a container type with rel=type", async () => {
    const stub = freshStub();
    const res = await run(stub, "POST", "/c/", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: "<#a> <#b> <#c> .",
      headers: {
        "content-type": TURTLE,
        slug: "plain",
        // Container URI but the wrong rel, plus a malformed (bracket-less) entry.
        link: `<http://www.w3.org/ns/ldp#Container>; rel="describedby", not-a-link-entry`,
      },
    });
    expect(res.status).toBe(201);
    // Not promoted to a container: the minted key has no trailing slash.
    expect(res.headers.get("location")).not.toMatch(/\/$/);
  });
});

describe("@dwk/solid-pod DO anonymous-write guard (proof-less writes)", () => {
  it("refuses a POST that carries no DPoP jti", async () => {
    const stub = freshStub();
    const res = await run(stub, "POST", "/c/", {
      webid: OWNER,
      body: "<#a> <#b> <#c> .",
      headers: { "content-type": TURTLE },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("invalid_token");
  });

  it("refuses a PATCH that carries no DPoP jti", async () => {
    const stub = freshStub();
    const patch = `@prefix solid: <http://www.w3.org/ns/solid/terms#> .
@prefix ex: <http://example.org/> .
_:p a solid:InsertDeletePatch ;
  solid:inserts { <https://x/me> ex:note "x" . } .`;
    const res = await run(stub, "PATCH", "/card", {
      webid: OWNER,
      body: patch,
      headers: { "content-type": "text/n3" },
    });
    expect(res.status).toBe(401);
  });

  it("refuses a DELETE that carries no DPoP jti", async () => {
    const stub = freshStub();
    const res = await run(stub, "DELETE", "/whatever", { webid: OWNER });
    expect(res.status).toBe(401);
  });

  it("permits a proof-less write when the deployment opts in", async () => {
    const stub = freshStub();
    const res = await run(stub, "PUT", "/anon", {
      webid: OWNER,
      body: "<#a> <#b> <#c> .",
      config: { owners: [OWNER], allowAnonymousWrites: true },
      headers: { "content-type": TURTLE },
    });
    expect(res.status).toBe(201);
  });
});

describe("@dwk/solid-pod DO PATCH + DELETE error paths", () => {
  it("returns 412 when a PATCH If-Match precondition fails", async () => {
    const stub = freshStub();
    await run(stub, "PUT", "/card", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: `<https://x/me> <http://example.org/name> "Old" .`,
      headers: { "content-type": TURTLE },
    });

    const patch = `@prefix solid: <http://www.w3.org/ns/solid/terms#> .
@prefix ex: <http://example.org/> .
_:p a solid:InsertDeletePatch ;
  solid:inserts { <https://x/me> ex:note "x" . } .`;
    const res = await run(stub, "PATCH", "/card", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: patch,
      headers: { "content-type": "text/n3", "if-match": '"stale"' },
    });
    expect(res.status).toBe(412);
  });

  it("returns 400 when a PATCH where pattern is too complex (DoS guard)", async () => {
    const stub = freshStub();
    const where = Array.from(
      { length: 26 },
      (_, n) => `<https://x/s${n}> ex:p "v${n}" .`,
    ).join("\n    ");
    const patch = `@prefix solid: <http://www.w3.org/ns/solid/terms#> .
@prefix ex: <http://example.org/> .
_:p a solid:InsertDeletePatch ;
  solid:where { ${where} } ;
  solid:inserts { <https://x/me> ex:note "x" . } .`;
    const res = await run(stub, "PATCH", "/card", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: patch,
      headers: { "content-type": "text/n3" },
    });
    expect(res.status).toBe(400);
  });

  /** Append `triple` as someone who only has Append, unless `webid` is given. */
  const append = (
    stub: DurableObjectStub<SolidPodObject>,
    path: string,
    triple: string,
    webid = FRIEND,
  ) =>
    run(stub, "PATCH", path, {
      webid,
      jti: crypto.randomUUID(),
      body: `INSERT DATA { ${triple} }`,
      headers: { "content-type": "application/sparql-update" },
    });
  const TRIPLE = `<https://x/me> <http://example.org/note> "x" .`;

  it("does not patch a file that is no RDF document (409)", async () => {
    const stub = freshStub();
    await putAcl(stub, "/photo.bin.acl", "/photo.bin", "acl:Read, acl:Append");
    expect((await putBlob(stub, "/photo.bin", "bytes")).status).toBe(201);
    for (const webid of [FRIEND, OWNER]) {
      const res = await append(stub, "/photo.bin", TRIPLE, webid);
      expect(res.status).toBe(409);
    }
    const file = await run(stub, "GET", "/photo.bin", { webid: OWNER });
    expect(await file.text()).toBe("bytes");
  });

  it("does not let a patch change the members of a container (409)", async () => {
    const stub = freshStub();
    await putBlob(stub, "/c/own.txt", "own");
    await putBlob(stub, "/other.txt", "other");
    const contains = (child: string) =>
      `<${BASE}/c/> <http://www.w3.org/ns/ldp#contains> <${BASE}${child}> .`;
    const patch = (body: string) =>
      run(stub, "PATCH", "/c/", {
        webid: OWNER,
        jti: crypto.randomUUID(),
        body,
        headers: { "content-type": "application/sparql-update" },
      });
    const statuses = [
      await patch(`INSERT DATA { ${contains("/other.txt")} }`),
      await patch(`DELETE DATA { ${contains("/c/own.txt")} }`),
      await patch(`INSERT DATA { ${TRIPLE} }`),
    ].map(({ status }) => status);
    expect(statuses).toEqual([409, 409, 204]);
    const listing = await run(stub, "GET", "/c/", {
      webid: OWNER,
      headers: { accept: "application/n-triples" },
    });
    const text = await listing.text();
    expect(text).toContain(`${BASE}/c/own.txt`);
    expect(text).not.toContain("other.txt");
  });

  it("keeps the members of a container when a body is not RDF (415)", async () => {
    const stub = freshStub();
    await putBlob(stub, "/c/own.txt", "own");
    expect((await putBlob(stub, "/c/", "page")).status).toBe(415);
    const large = await run(stub, "PUT", "/c/", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      headers: { "content-type": TURTLE, "content-length": "99999999" },
      body: "<> a <x:y> .",
    });
    expect(large.status).toBe(413);
    // An empty body only asks for the container, whatever its type.
    expect((await putBlob(stub, "/c/", "")).status).toBe(204);
    const res = await run(stub, "DELETE", "/c/", {
      webid: OWNER,
      jti: crypto.randomUUID(),
    });
    expect(res.status).toBe(409);
  });

  it("deletes the .acl and .meta of a resource with it", async () => {
    const stub = freshStub();
    const remove = (path: string) =>
      run(stub, "DELETE", path, { webid: OWNER, jti: crypto.randomUUID() });
    const read = async (path: string, webid: string) =>
      (await run(stub, "GET", path, { webid })).status;
    await putAcl(stub, "/n.txt.acl", "/n.txt", "acl:Read");
    await putBlob(stub, "/n.txt", "v1");
    await putBlob(stub, "/n.txt.meta", "about");
    await putAcl(stub, "/c/.acl", "/c/", "acl:Read");
    expect(await read("/n.txt", FRIEND)).toBe(200);
    expect(await read("/c/", FRIEND)).toBe(200);

    expect((await remove("/n.txt")).status).toBe(204);
    expect((await remove("/c/")).status).toBe(204);
    await putBlob(stub, "/n.txt", "v2");
    await putBlob(stub, "/c/x.txt", "x");
    expect(await read("/n.txt", FRIEND)).toBe(403);
    expect(await read("/c/", FRIEND)).toBe(403);
    expect(await read("/n.txt.meta", OWNER)).toBe(404);
  });

  it("returns 404 deleting a resource that does not exist", async () => {
    const stub = freshStub();
    const res = await run(stub, "DELETE", "/nope", {
      webid: OWNER,
      jti: crypto.randomUUID(),
    });
    expect(res.status).toBe(404);
  });
});

describe("@dwk/solid-pod DO WebSocket notification WAC filtering", () => {
  /**
   * A non-public ACL over `/private/`: full control for the owner, and an
   * explicit `acl:Read` grant for one named non-owner. The second block is what
   * forces `#allowedToRead` through the real `authorize()`/WAC evaluation —
   * the owner is short-circuited by `#decide`'s owner bypass before WAC runs,
   * and the anonymous case is decided by default-deny, so without a granted
   * non-owner neither of those paths would catch an `#allowedToRead` that
   * denied every non-owner outright.
   */
  async function seedPrivateAcl(
    stub: DurableObjectStub<SolidPodObject>,
  ): Promise<void> {
    const res = await run(stub, "PUT", "/private/.acl", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      headers: { "content-type": TURTLE },
      body: `
        @prefix acl: <http://www.w3.org/ns/auth/acl#>.
        <#owner> a acl:Authorization;
          acl:agent <${OWNER}>;
          acl:accessTo <./>;
          acl:default <./>;
          acl:mode acl:Read, acl:Write, acl:Control.
        <#friend> a acl:Authorization;
          acl:agent <${FRIEND}>;
          acl:accessTo <./>;
          acl:default <./>;
          acl:mode acl:Read.
      `,
    });
    expect(res.status).toBe(201);
  }

  /** Open a hibernatable subscription and collect what the DO sends it. */
  async function subscribe(
    stub: DurableObjectStub<SolidPodObject>,
    webid?: string,
  ): Promise<string[]> {
    // The upgrade goes through the stub rather than `runInDurableObject`: the
    // client half of the pair is an I/O object that must belong to the test's
    // context, not the Durable Object's, for the test to listen on it.
    const upgrade = await stub.fetch(
      buildReq("GET", "/", {
        ...(webid !== undefined ? { webid } : {}),
        headers: { upgrade: "websocket" },
      }),
    );
    const client = upgrade.webSocket;
    expect(upgrade.status).toBe(101);
    expect(client).toBeDefined();
    client!.accept();
    const received: string[] = [];
    client!.addEventListener("message", (event) => {
      received.push(String((event as MessageEvent).data));
    });
    return received;
  }

  it("does not broadcast a change to a private resource to an unauthorized WebSocket subscriber", async () => {
    const stub = freshStub();
    await seedPrivateAcl(stub);
    const received = await subscribe(stub);

    // The owner writes a private resource — this triggers #broadcast.
    const put = await run(stub, "PUT", "/private/secret", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: "top secret",
      headers: { "content-type": OCTET },
    });
    expect(put.status).toBe(201);

    // Give the DO's synchronous send a turn to reach the test's client socket.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(received).toHaveLength(0);
  });

  it("still broadcasts to a subscriber authorized to read the changed resource", async () => {
    const stub = freshStub();
    await seedPrivateAcl(stub);
    const received = await subscribe(stub, OWNER);

    const put = await run(stub, "PUT", "/private/secret", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: "top secret",
      headers: { "content-type": OCTET },
    });
    expect(put.status).toBe(201);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0]!)).toMatchObject({
      type: "Create",
      object: `${BASE}/private/secret`,
    });
  });

  it("broadcasts to a WAC-granted non-owner but not to an ungranted one", async () => {
    const stub = freshStub();
    await seedPrivateAcl(stub);
    // `friend` holds an explicit acl:Read grant; `stranger` is authenticated but
    // appears in no ACL, so only the real WAC evaluation can tell them apart —
    // the owner bypass never fires for either.
    const friend = await subscribe(stub, FRIEND);
    const stranger = await subscribe(stub, "https://stranger.example/#me");

    const put = await run(stub, "PUT", "/private/secret", {
      webid: OWNER,
      jti: crypto.randomUUID(),
      body: "top secret",
      headers: { "content-type": OCTET },
    });
    expect(put.status).toBe(201);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(friend).toHaveLength(1);
    expect(JSON.parse(friend[0]!)).toMatchObject({
      type: "Create",
      object: `${BASE}/private/secret`,
    });
    expect(stranger).toHaveLength(0);
  });
});

describe("@dwk/solid-pod DO Solid-door DELETE × WebDAV dead properties", () => {
  it("drops the resource's dead-property rows on an LDP DELETE", async () => {
    const stub = freshStub();
    expect((await putBlob(stub, "/noted.bin", "x")).status).toBe(201);

    // Seed a dead property exactly as the WebDAV door would — same DO SQLite,
    // same table the PROPPATCH path writes.
    await runInDurableObject(stub, (_instance, state) => {
      new PropertyStore(state.storage.sql).set("/noted.bin", {
        ns: "urn:example",
        local: "flavor",
        valueXml: "plum",
      });
    });

    // Delete via the *Solid LDP* door (not the WebDAV router): the dead
    // properties must die with the resource, or a later same-path PUT from
    // either door would resurrect them.
    const del = await run(stub, "DELETE", "/noted.bin", {
      webid: OWNER,
      jti: crypto.randomUUID(),
    });
    expect(del.status).toBe(204);

    const remaining = await runInDurableObject(stub, (_instance, state) =>
      new PropertyStore(state.storage.sql).list("/noted.bin"),
    );
    expect(remaining).toEqual([]);
  });
});

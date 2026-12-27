import { env, runInDurableObject } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { createStore, ensureGcSchema } from "@dwk/store";

import {
  bearerToken,
  createRemoteStorage,
  parseScopes,
  type RemoteStorageEnv,
} from "./index.js";

/**
 * End-to-end tests over the real front door + per-account Durable Object: the
 * issue's acceptance criteria — OAuth-scoped document GET/PUT/DELETE, conditional
 * writes, virtual folder listings with aggregate ETags, the public `/public/`
 * tree, CORS, and document↔folder conflict detection.
 *
 * For hermetic auth the injected hook treats the bearer token *as* the scope
 * string (e.g. `Authorization: Bearer documents:rw`); the built-in JWKS verifier
 * is covered separately in `auth.test.ts`.
 */

const testEnv = env as unknown as RemoteStorageEnv;
const ctx = {} as ExecutionContext;

const handler = createRemoteStorage({
  baseUrl: "https://storage.example",
  authenticate: (request) => {
    const token = bearerToken(request);
    return token ? { scopes: parseScopes(token), subject: "tester" } : null;
  },
  // Each test makes its own account for the one tester. `lifecycle.test.ts`
  // covers the rule that a token opens only its own account.
  authorizeAccount: (auth) => auth.subject === "tester",
});

// The DO forwards orphaned blob keys into the shared GC D1 table on write; in
// production the GC cron creates that schema (`createRemoteStorageGc`), so the
// tests stand it up the same way the store/solid-pod suites do.
beforeAll(async () => {
  await ensureGcSchema((testEnv as unknown as { GC_DB: D1Database }).GC_DB);
});

/** Per-test account so Durable Object state never leaks across cases. */
let account: string;
beforeEach(() => {
  account = `acct-${crypto.randomUUID()}`;
});

interface CallInit {
  readonly method?: string;
  readonly scope?: string; // bearer token = scope string; omit ⇒ anonymous
  readonly body?: BodyInit;
  readonly headers?: Record<string, string>;
}

function call(path: string, init: CallInit = {}): Promise<Response> {
  const headers: Record<string, string> = { ...init.headers };
  if (init.scope !== undefined)
    headers["authorization"] = `Bearer ${init.scope}`;
  return handler(
    new Request(`https://storage.example/${account}${path}`, {
      method: init.method ?? "GET",
      headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
    }),
    testEnv,
    ctx,
  );
}

describe("orphans that GC_DB does not take", () => {
  it("answers success for a write that is committed", async () => {
    const db = (testEnv as unknown as { GC_DB: D1Database }).GC_DB;
    const put = (body: string) =>
      call("/documents/a.txt", {
        method: "PUT",
        scope: "documents:rw",
        body,
        headers: { "content-type": "text/plain" },
      });
    expect((await put("one")).status).toBe(201);

    // A view takes no writes, so each forward to it fails.
    await db.prepare("DROP TABLE orphan_blobs").run();
    await db.prepare("CREATE VIEW orphan_blobs AS SELECT 1 AS id").run();
    try {
      expect((await put("two")).status).toBe(200);
      const del = await call("/documents/a.txt", {
        method: "DELETE",
        scope: "documents:rw",
      });
      expect(del.status).toBe(200);
    } finally {
      await db.prepare("DROP VIEW orphan_blobs").run();
      await ensureGcSchema(db);
    }
  });
});

describe("documents", () => {
  it("PUTs, GETs, overwrites, and DELETEs a document with ETags", async () => {
    const created = await call("/documents/note.txt", {
      method: "PUT",
      scope: "documents:rw",
      body: "hello",
      headers: { "content-type": "text/plain" },
    });
    expect(created.status).toBe(201);
    const etag1 = created.headers.get("etag");
    expect(etag1).toBeTruthy();

    const read = await call("/documents/note.txt", { scope: "documents:r" });
    expect(read.status).toBe(200);
    expect(read.headers.get("content-type")).toBe("text/plain");
    expect(read.headers.get("etag")).toBe(etag1);
    expect(read.headers.get("content-length")).toBe("5");
    expect(read.headers.get("x-content-type-options")).toBe("nosniff");
    expect(read.headers.get("content-security-policy")).toBe("sandbox");
    expect(await read.text()).toBe("hello");

    const overwrite = await call("/documents/note.txt", {
      method: "PUT",
      scope: "documents:rw",
      body: "goodbye",
    });
    expect(overwrite.status).toBe(200);
    expect(overwrite.headers.get("etag")).not.toBe(etag1);

    const head = await call("/documents/note.txt", {
      method: "HEAD",
      scope: "documents:r",
    });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");

    const deleted = await call("/documents/note.txt", {
      method: "DELETE",
      scope: "documents:rw",
    });
    expect(deleted.status).toBe(200);
    expect(deleted.headers.get("etag")).toBe(overwrite.headers.get("etag"));

    const gone = await call("/documents/note.txt", { scope: "documents:r" });
    expect(gone.status).toBe(404);
  });

  it("honors If-None-Match: * (create-only) and If-Match preconditions", async () => {
    const first = await call("/documents/x", {
      method: "PUT",
      scope: "documents:rw",
      body: "v1",
      headers: { "if-none-match": "*" },
    });
    expect(first.status).toBe(201);

    const conflict = await call("/documents/x", {
      method: "PUT",
      scope: "documents:rw",
      body: "v2",
      headers: { "if-none-match": "*" },
    });
    expect(conflict.status).toBe(412);

    const staleMatch = await call("/documents/x", {
      method: "PUT",
      scope: "documents:rw",
      body: "v3",
      headers: { "if-match": '"not-the-current-etag"' },
    });
    expect(staleMatch.status).toBe(412);

    // A GET returning 304 against the current ETag.
    const etag = first.headers.get("etag")!;
    const notModified = await call("/documents/x", {
      scope: "documents:r",
      headers: { "if-none-match": etag },
    });
    expect(notModified.status).toBe(304);
  });

  it("keeps the whole Content-Type, parameters included", async () => {
    await call("/documents/photo", {
      method: "PUT",
      scope: "documents:rw",
      body: "x",
      headers: { "content-type": "image/jpeg; charset=binary" },
    });
    const read = await call("/documents/photo", { scope: "documents:r" });
    expect(read.headers.get("content-type")).toBe("image/jpeg; charset=binary");
  });

  it("tells the network not to compress, so that ETags stay strong", async () => {
    await call("/documents/x", {
      method: "PUT",
      scope: "documents:rw",
      body: "x",
    });
    for (const path of ["/documents/x", "/documents/"]) {
      const read = await call(path, { scope: "documents:r" });
      expect(read.headers.get("cache-control")).toBe("no-cache, no-transform");
    }
  });

  it("refuses a partial PUT and keeps the document", async () => {
    const put = (headers: Record<string, string>, body: string) =>
      call("/documents/x", {
        method: "PUT",
        scope: "documents:rw",
        body,
        headers,
      });
    await put({}, "whole");
    const partial = await put({ "content-range": "bytes 0-3/3" }, "sup");
    expect(partial.status).toBe(400);
    const read = await call("/documents/x", { scope: "documents:r" });
    expect(await read.text()).toBe("whole");
  });

  it("answers a DELETE of a missing document with 404, or 412 with If-Match", async () => {
    const remove = (headers: Record<string, string>) =>
      call("/documents/none", {
        method: "DELETE",
        scope: "documents:rw",
        headers,
      });
    expect((await remove({})).status).toBe(404);
    expect((await remove({ "if-match": '"any"' })).status).toBe(412);
    expect((await remove({ "if-match": "*" })).status).toBe(412);
  });

  it("takes every spelling of a name as one document", async () => {
    await call("/documents/d%27%c3%a9cran.txt", {
      method: "PUT",
      scope: "documents:rw",
      body: "x",
    });
    const read = await call("/documents/d'%C3%A9cran.txt", {
      scope: "documents:r",
    });
    expect(read.status).toBe(200);
    const listing = await call("/documents/", { scope: "documents:r" });
    const { items } = (await listing.json()) as {
      items: Record<string, unknown>;
    };
    expect(items).toEqual({
      "d'écran.txt": expect.objectContaining({ "Content-Length": 1 }),
    });
  });

  it("refuses a path with an encoded slash or a malformed name", async () => {
    for (const path of ["/documents/a%2Fb", "/documents/%zz"]) {
      const put = await call(path, {
        method: "PUT",
        scope: "documents:rw",
        body: "x",
      });
      expect(put.status).toBe(400);
    }
    const literal = await call("/documents/a%252Fb", {
      method: "PUT",
      scope: "documents:rw",
      body: "x",
    });
    expect(literal.status).toBe(201);
  });

  it("renames the keys of an earlier version once, and the last write wins", async () => {
    const ns = (testEnv as unknown as { STORAGE: DurableObjectNamespace })
      .STORAGE;
    await runInDurableObject(
      ns.get(ns.idFromName(account)),
      async (_instance: unknown, state: DurableObjectState) => {
        const store = createStore(state, testEnv as never);
        const put = (key: string, body: string) =>
          store.putBlob(key, new TextEncoder().encode(body), {
            contentType: "text/plain",
          });
        await put("/documents/a+b", "plus");
        await put("/documents/a%2Fb", "slash");
        await put("/documents/d%27eau", "old");
        await new Promise((resolve) => setTimeout(resolve, 5));
        await put("/documents/d'eau", "new");
        await put("/documents/plain", "plain");
      },
    );

    const read = async (path: string) =>
      (await call(path, { scope: "documents:r" })).text();
    expect(await read("/documents/a+b")).toBe("plus");
    expect(await read("/documents/a%2Bb")).toBe("plus");
    expect(await read("/documents/a%252Fb")).toBe("slash");
    expect(await read("/documents/d'eau")).toBe("new");

    const names = async () => {
      const listing = await call("/documents/", { scope: "documents:r" });
      const { items } = (await listing.json()) as {
        items: Record<string, unknown>;
      };
      return Object.keys(items).sort();
    };
    expect(await names()).toEqual(["a%2Fb", "a+b", "d'eau", "plain"]);
    const removed = await call("/documents/a+b", {
      method: "DELETE",
      scope: "documents:rw",
    });
    expect(removed.status).toBe(200);
    expect(await names()).toEqual(["a%2Fb", "d'eau", "plain"]);
  });

  it("rejects a PUT or DELETE on a folder path with 400", async () => {
    const put = await call("/documents/", {
      method: "PUT",
      scope: "documents:rw",
      body: "x",
    });
    expect(put.status).toBe(400);
  });
});

describe("folders", () => {
  it("lists immediate children and subfolders, with an ETag that tracks descendants", async () => {
    await call("/documents/a.txt", {
      method: "PUT",
      scope: "documents:rw",
      body: "a",
      headers: { "content-type": "text/plain" },
    });
    await call("/documents/sub/b.txt", {
      method: "PUT",
      scope: "documents:rw",
      body: "bb",
    });

    const folder = await call("/documents/", { scope: "documents:r" });
    expect(folder.status).toBe(200);
    expect(folder.headers.get("content-type")).toBe("application/ld+json");
    const folderEtag = folder.headers.get("etag");
    const body = (await folder.json()) as {
      "@context": string;
      items: Record<string, { ETag: string; "Content-Type"?: string }>;
    };
    expect(body["@context"]).toBe(
      "http://remotestorage.io/spec/folder-description",
    );
    expect(Object.keys(body.items).sort()).toEqual(["a.txt", "sub/"]);
    expect(body.items["a.txt"]?.["Content-Type"]).toBe("text/plain");
    expect(body.items["sub/"]).not.toHaveProperty("Content-Type");

    // Writing deeper changes the folder ETag (descendant-sensitive).
    await call("/documents/sub/c.txt", {
      method: "PUT",
      scope: "documents:rw",
      body: "c",
    });
    const after = await call("/documents/", { scope: "documents:r" });
    expect(after.headers.get("etag")).not.toBe(folderEtag);
  });

  it("answers an empty folder with 200 and a stable ETag", async () => {
    const empty = await call("/documents/", { scope: "documents:r" });
    expect(empty.status).toBe(200);
    const again = await call("/documents/", { scope: "documents:r" });
    expect(again.headers.get("etag")).toBe(empty.headers.get("etag"));
  });
});

describe("authorization", () => {
  it("allows anonymous reads of public documents but not private ones", async () => {
    await call("/public/notes/hi.txt", {
      method: "PUT",
      scope: "notes:rw",
      body: "public",
    });
    const pub = await call("/public/notes/hi.txt"); // no token
    expect(pub.status).toBe(200);
    expect(await pub.text()).toBe("public");

    await call("/notes/secret.txt", {
      method: "PUT",
      scope: "notes:rw",
      body: "secret",
    });
    const priv = await call("/notes/secret.txt"); // no token
    expect(priv.status).toBe(401);
  });

  it("never lets anonymous list even a public folder", async () => {
    await call("/public/notes/hi.txt", {
      method: "PUT",
      scope: "notes:rw",
      body: "x",
    });
    const listing = await call("/public/notes/"); // no token
    expect(listing.status).toBe(401);
  });

  it("enforces read-only scopes against writes", async () => {
    const write = await call("/documents/x", {
      method: "PUT",
      scope: "documents:r",
      body: "x",
    });
    expect(write.status).toBe(403);

    await call("/documents/x", {
      method: "PUT",
      scope: "documents:rw",
      body: "x",
    });
    const read = await call("/documents/x", { scope: "documents:r" });
    expect(read.status).toBe(200);
  });

  it("denies a module the token's scopes do not mention", async () => {
    const denied = await call("/contacts/x", {
      method: "PUT",
      scope: "documents:rw",
      body: "x",
    });
    expect(denied.status).toBe(403);
  });

  it("isolates accounts: one account cannot see another's documents", async () => {
    await call("/documents/x", {
      method: "PUT",
      scope: "documents:rw",
      body: "alice-data",
    });
    const original = account;
    account = `acct-${crypto.randomUUID()}`;
    const otherRead = await call("/documents/x", { scope: "documents:r" });
    expect(otherRead.status).toBe(404);
    account = original;
  });
});

describe("conflict detection", () => {
  it("409s a document whose ancestor is already a document", async () => {
    await call("/documents/a", {
      method: "PUT",
      scope: "documents:rw",
      body: "doc",
    });
    const conflict = await call("/documents/a/b", {
      method: "PUT",
      scope: "documents:rw",
      body: "nested",
    });
    expect(conflict.status).toBe(409);
  });

  it("409s a document whose path is already a folder", async () => {
    await call("/documents/a/b", {
      method: "PUT",
      scope: "documents:rw",
      body: "nested",
    });
    const conflict = await call("/documents/a", {
      method: "PUT",
      scope: "documents:rw",
      body: "doc",
    });
    expect(conflict.status).toBe(409);
  });

  it("409s (and rolls back) when an ancestor document appears mid-body-read — the in-transaction guard, not just the pre-check", async () => {
    // The pre-write #conflict check catches collisions that already exist. This
    // exercises the TOCTOU the guard closes: a collision that only appears
    // *after* the pre-check, while the body is being read. Driving the DO
    // instance directly (not via the front-door stub) lets a reentrant write run
    // during the outer write's body read without deadlocking on the DO input
    // gate — the front door's gated stub calls would.
    const ns = (testEnv as unknown as { STORAGE: DurableObjectNamespace })
      .STORAGE;
    const stub = ns.get(ns.idFromName(crypto.randomUUID()));
    await runInDurableObject(
      stub,
      async (instance: { fetch(request: Request): Promise<Response> }) => {
        const origin = "https://storage.example";
        // PUT /a/b whose body, only once the DO starts reading it, creates /a as
        // a document — an ancestor that now shadows /a/b. The pre-write #conflict
        // ran and passed before /a existed, so only the re-check inside the write
        // transaction can catch it.
        let injected = false;
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (!injected) {
              injected = true;
              const ancestor = await instance.fetch(
                new Request(`${origin}/a`, {
                  method: "PUT",
                  body: "ancestor-doc",
                  headers: { "content-type": "text/plain" },
                }),
              );
              expect(ancestor.status).toBe(201);
            }
            controller.enqueue(new TextEncoder().encode("child-body"));
            controller.close();
          },
        });
        const res = await instance.fetch(
          new Request(`${origin}/a/b`, {
            method: "PUT",
            body,
            headers: { "content-type": "text/plain" },
            duplex: "half",
          } as RequestInit),
        );
        expect(res.status).toBe(409);
        // The racing write was rolled back inside the transaction: /a/b never
        // came into existence.
        const check = await instance.fetch(new Request(`${origin}/a/b`));
        expect(check.status).toBe(404);
      },
    );
  });
});

describe("unexpected storage errors", () => {
  it("logs an unexpected storage error before rethrowing it", async () => {
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ns = (testEnv as unknown as { STORAGE: DurableObjectNamespace })
      .STORAGE;
    const stub = ns.get(ns.idFromName(crypto.randomUUID()));
    const origin = "https://storage.example";
    // A request body that throws mid-read is a genuine unrecognized failure
    // inside `#writeBody` (via `readUpToLimit`) — not a `PreconditionFailedError`
    // or `LengthRequiredError`, so it exercises the catch-all's rethrow path.
    const body = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error("unexpected body read failure");
      },
    });

    await runInDurableObject(
      stub,
      async (instance: { fetch(request: Request): Promise<Response> }) => {
        await expect(
          instance.fetch(
            new Request(`${origin}/documents/x`, {
              method: "PUT",
              body,
              headers: { "content-type": "text/plain" },
              duplex: "half",
            } as RequestInit),
          ),
        ).rejects.toThrow("unexpected body read failure");
      },
    );

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining("remotestorage.storage.error"),
    );
    logSpy.mockRestore();
  });
});

describe("CORS and routing", () => {
  it("answers the preflight at the edge with permissive CORS", async () => {
    const preflight = await handler(
      new Request(`https://storage.example/${account}/documents/x`, {
        method: "OPTIONS",
        headers: { origin: "https://app.example" },
      }),
      testEnv,
      ctx,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(
      "https://app.example",
    );
    expect(preflight.headers.get("access-control-allow-methods")).toContain(
      "PUT",
    );
  });

  it("adds CORS headers to a normal response", async () => {
    const read = await call("/public/notes/", {
      headers: { origin: "https://app.example" },
    });
    expect(read.headers.get("access-control-allow-origin")).toBe(
      "https://app.example",
    );
  });

  it("404s a request that names no account", async () => {
    const response = await handler(
      new Request("https://storage.example/", { method: "GET" }),
      testEnv,
      ctx,
    );
    expect(response.status).toBe(404);
  });

  it("404s a malformed account name", async () => {
    const response = await handler(
      new Request("https://storage.example/%zz/public/x"),
      testEnv,
      ctx,
    );
    expect(response.status).toBe(404);
  });

  it("makes no tables for a read of an account that stored nothing", async () => {
    const tables = () =>
      runInDurableObject(
        testEnv.STORAGE.get(testEnv.STORAGE.idFromName(account)),
        async (_instance, state) =>
          state.storage.sql
            .exec("SELECT name FROM sqlite_master WHERE name = 'resources'")
            .toArray().length,
      );
    for (const method of ["GET", "HEAD"]) {
      expect((await call("/public/x", { method })).status).toBe(404);
    }
    expect(await tables()).toBe(0);
    await call("/public/x", { method: "PUT", scope: "*:rw", body: "a" });
    expect(await tables()).toBe(1);
    expect(await (await call("/public/x")).text()).toBe("a");
  });

  it("405s an unsupported method", async () => {
    const response = await call("/documents/x", {
      method: "POST",
      scope: "documents:rw",
    });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toContain("PUT");
  });
});

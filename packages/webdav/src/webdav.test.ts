import {
  createExecutionContext,
  env,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  PreconditionFailed,
  ResourceConflict,
  resolveLockPolicy,
  type ResourceBody,
  type ResourceStat,
  type WebdavBackend,
  type WebdavMode,
  type WriteOutcome,
  type WritePreconditions,
} from "./config.js";
import { CredentialStore } from "./credential-store.js";
import { PropertyStore } from "./dead-props.js";
import { LockStore } from "./locks.js";
import { createWebdav } from "./webdav.js";
import type { WebdavTestObject } from "./test-harness.js";

interface HarnessEnv {
  readonly WEBDAV_DO: DurableObjectNamespace<WebdavTestObject>;
}
const harness = env as unknown as HarnessEnv;
const ITER = 1000;
const WEBID = "https://me.example/#me";

interface MemResource {
  body: Uint8Array;
  contentType: string;
  etag: string;
  lastModified: number;
  createdAt: number;
  collection: boolean;
}

async function toBytes(
  body: ReadableStream<Uint8Array> | null,
): Promise<Uint8Array> {
  if (body === null) return new Uint8Array();
  return new Uint8Array(await new Response(body).arrayBuffer());
}

function parentOf(path: string): string {
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  return trimmed.slice(0, trimmed.lastIndexOf("/") + 1) || "/";
}

/** An in-memory pod backend over real DO-SQLite lock + credential stores. */
class MemBackend implements WebdavBackend {
  readonly resources = new Map<string, MemResource>();
  readonly locks: LockStore;
  readonly credentials: CredentialStore;
  readonly properties: PropertyStore;
  allow: (webid: string, path: string, mode: WebdavMode) => boolean = () =>
    true;

  constructor(
    sql: SqlStorage,
    private readonly now: () => number,
  ) {
    this.locks = new LockStore(
      sql,
      resolveLockPolicy({ maxInfinityDepth: 3 }),
      "/",
      now,
    );
    this.credentials = new CredentialStore(sql, {}, now);
    this.properties = new PropertyStore(sql);
    this.resources.set("/", {
      body: new Uint8Array(),
      contentType: "text/turtle",
      etag: '"root"',
      lastModified: now(),
      createdAt: now(),
      collection: true,
    });
  }

  #stat(path: string): ResourceStat | null {
    const r = this.resources.get(path);
    if (!r) return null;
    return {
      path,
      collection: r.collection,
      etag: r.etag,
      contentType: r.contentType,
      contentLength: r.collection ? 0 : r.body.byteLength,
      lastModified: r.lastModified,
      createdAt: r.createdAt,
    };
  }

  #check(existing: MemResource | undefined, pre: WritePreconditions): void {
    if (pre.ifMatch !== undefined) {
      if (!existing || (pre.ifMatch !== "*" && existing.etag !== pre.ifMatch)) {
        throw new PreconditionFailed();
      }
    }
    if (pre.ifNoneMatch !== undefined) {
      const hit =
        pre.ifNoneMatch === "*"
          ? existing !== undefined
          : existing !== undefined && existing.etag === pre.ifNoneMatch;
      if (hit) throw new PreconditionFailed();
    }
  }

  async stat(path: string): Promise<ResourceStat | null> {
    return this.#stat(path);
  }

  async listChildren(path: string): Promise<readonly ResourceStat[]> {
    const out: ResourceStat[] = [];
    for (const key of this.resources.keys()) {
      if (key === path || !key.startsWith(path)) continue;
      const rest = key.slice(path.length);
      const trimmed = rest.endsWith("/") ? rest.slice(0, -1) : rest;
      if (!trimmed.includes("/")) {
        const stat = this.#stat(key);
        if (stat) out.push(stat);
      }
    }
    return out;
  }

  async read(path: string): Promise<ResourceBody | null> {
    const r = this.resources.get(path);
    if (!r || r.collection) return null;
    const stat = this.#stat(path);
    if (!stat) return null;
    return {
      stat,
      body: new Response(r.body).body as ReadableStream<Uint8Array>,
    };
  }

  async write(
    path: string,
    body: ReadableStream<Uint8Array> | null,
    contentType: string,
    pre: WritePreconditions,
  ): Promise<WriteOutcome> {
    if (this.resources.get(parentOf(path))?.collection !== true) {
      throw new ResourceConflict("missing parent collection");
    }
    const existing = this.resources.get(path);
    this.#check(existing, pre);
    const bytes = await toBytes(body);
    pre.guard?.(!this.resources.has(path));
    const etag = `"${crypto.randomUUID()}"`;
    this.resources.set(path, {
      body: bytes,
      contentType,
      etag,
      lastModified: this.now(),
      createdAt: existing?.createdAt ?? this.now(),
      collection: false,
    });
    return { created: existing === undefined, etag };
  }

  async makeCollection(path: string): Promise<WriteOutcome> {
    if (this.resources.get(parentOf(path))?.collection !== true) {
      throw new ResourceConflict("missing parent collection");
    }
    const etag = `"${crypto.randomUUID()}"`;
    this.resources.set(path, {
      body: new Uint8Array(),
      contentType: "text/turtle",
      etag,
      lastModified: this.now(),
      createdAt: this.now(),
      collection: true,
    });
    return { created: true, etag };
  }

  async remove(path: string, pre: WritePreconditions): Promise<void> {
    const existing = this.resources.get(path);
    this.#check(existing, pre);
    // Collection DELETE is `Depth: infinity` (RFC 4918 §9.6.1): the subtree
    // goes with it.
    if (existing?.collection) {
      for (const key of [...this.resources.keys()]) {
        if (key.startsWith(path)) this.resources.delete(key);
      }
    }
    this.resources.delete(path);
    this.properties.removeTree(path);
  }

  async copy(
    from: string,
    to: string,
    depth: "0" | "infinity",
    _overwrite: boolean,
  ): Promise<WriteOutcome> {
    const src = this.resources.get(from);
    if (!src) throw new ResourceConflict("missing source");
    if (this.resources.get(parentOf(to))?.collection !== true) {
      throw new ResourceConflict("missing parent collection");
    }
    const created = !this.resources.has(to);
    if (!created) this.properties.removeTree(to);
    this.resources.set(to, { ...src, body: src.body.slice() });
    if (src.collection && depth === "infinity") {
      for (const [key, value] of [...this.resources]) {
        if (key !== from && key.startsWith(from)) {
          this.resources.set(to + key.slice(from.length), {
            ...value,
            body: value.body.slice(),
          });
        }
      }
    }
    // Dead properties travel with the resource (RFC 4918 §9.8.2).
    this.properties.copyTree(from, to, depth === "infinity");
    return { created };
  }

  async move(
    from: string,
    to: string,
    depth: "0" | "infinity",
    overwrite: boolean,
  ): Promise<WriteOutcome> {
    const outcome = await this.copy(from, to, depth, overwrite);
    // Match the source subtree on a path boundary: a raw `startsWith(from)`
    // would also delete a prefix-sharing sibling — litmus `propmove` MOVEs
    // `/prop` to `/prop2`, and the destination must not go with the source.
    for (const key of [...this.resources.keys()]) {
      if (key === from || (from.endsWith("/") && key.startsWith(from))) {
        this.resources.delete(key);
      }
    }
    this.properties.removeTree(from);
    return outcome;
  }

  async authorize(
    webid: string,
    path: string,
    mode: WebdavMode,
  ): Promise<boolean> {
    return this.allow(webid, path, mode);
  }
}

interface Harness {
  call: (
    method: string,
    path: string,
    init?: {
      headers?: Record<string, string>;
      body?: BodyInit;
      auth?: boolean;
    },
  ) => Promise<Response>;
  backend: MemBackend;
}

async function withHandler(
  fn: (h: Harness) => Promise<void>,
  options: {
    scope?: ("read" | "write")[];
    pathPrefix?: string | undefined;
    now?: () => number;
    baseUrl?: string;
    mountPath?: string;
  } = {},
): Promise<void> {
  const id = harness.WEBDAV_DO.idFromName(crypto.randomUUID());
  const stub = harness.WEBDAV_DO.get(id);
  await runInDurableObject(stub, async (instance) => {
    const now = options.now ?? (() => 1_000_000);
    const backend = new MemBackend(instance.sql, now);
    const cred = await backend.credentials.mint({
      webid: WEBID,
      label: "Finder",
      scope: {
        modes: options.scope ?? ["read", "write"],
        ...(options.pathPrefix !== undefined
          ? { pathPrefix: options.pathPrefix }
          : {}),
      },
      iterations: ITER,
    });
    const basic = `Basic ${btoa(`${cred.username}:${cred.secret}`)}`;
    const handler = createWebdav({
      baseUrl: options.baseUrl ?? "https://pod.example",
      ...(options.mountPath !== undefined
        ? { mountPath: options.mountPath }
        : {}),
      backend: () => backend,
      now,
      denyOsLitter: false,
    });
    const call: Harness["call"] = (method, path, init = {}) => {
      const headers: Record<string, string> = { ...init.headers };
      if (init.auth !== false) headers["authorization"] = basic;
      const reqInit: RequestInit = { method, headers };
      if (init.body !== undefined) {
        reqInit.body = init.body;
        if (init.body instanceof ReadableStream) {
          (reqInit as { duplex?: "half" }).duplex = "half";
        }
      }
      return handler(
        new Request(`https://pod.example${path}`, reqInit),
        {} as never,
        createExecutionContext(),
      );
    };
    await fn({ call, backend });
  });
}

describe("createWebdav — OPTIONS & auth (spec §1)", () => {
  it("advertises Class 2 (DAV: 1, 2) on OPTIONS without authentication", async () => {
    await withHandler(async ({ call }) => {
      const res = await call("OPTIONS", "/", { auth: false });
      expect(res.status).toBe(204);
      expect(res.headers.get("DAV")).toBe("1, 2");
      expect(res.headers.get("MS-Author-Via")).toBe("DAV");
      expect(res.headers.get("Allow")).toContain("LOCK");
      expect(res.headers.get("Allow")).not.toContain("DELETE"); // root is undeletable
    });
  });

  it("rejects a non-HTTPS request before parsing credentials", async () => {
    await withHandler(async ({ backend }) => {
      const handler = createWebdav({
        baseUrl: "https://pod.example",
        backend: () => backend,
      });
      const res = await handler(
        new Request("http://pod.example/a", { method: "GET" }),
        {} as never,
        createExecutionContext(),
      );
      expect(res.status).toBe(403);
    });
  });

  it("demands Basic credentials and rejects a wrong password", async () => {
    await withHandler(async ({ call }) => {
      const noAuth = await call("PROPFIND", "/", {
        auth: false,
        headers: { depth: "0" },
      });
      expect(noAuth.status).toBe(401);
      expect(noAuth.headers.get("WWW-Authenticate")).toContain("Basic");

      const badPass = await call("GET", "/", {
        auth: false,
        headers: { authorization: `Basic ${btoa("wdav-x:nope")}` },
      });
      expect(badPass.status).toBe(401);
    });
  });
});

describe("createWebdav — PUT/GET round-trip (spec §3)", () => {
  it("stores and serves a blob, inferring text/turtle from the extension", async () => {
    await withHandler(async ({ call }) => {
      const put = await call("PUT", "/note.ttl", {
        body: "<a> <b> <c> .",
        headers: { "content-type": "application/octet-stream" },
      });
      expect(put.status).toBe(201);

      const get = await call("GET", "/note.ttl");
      expect(get.status).toBe(200);
      expect(get.headers.get("Content-Type")).toBe("text/turtle");
      expect(get.headers.get("Content-Security-Policy")).toBe("sandbox");
      expect(get.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(await get.text()).toBe("<a> <b> <c> .");

      const head = await call("HEAD", "/note.ttl");
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
    });
  });

  it("returns 412 when If-None-Match: * collides with an existing resource", async () => {
    await withHandler(async ({ call }) => {
      expect((await call("PUT", "/x.txt", { body: "one" })).status).toBe(201);
      const second = await call("PUT", "/x.txt", {
        body: "two",
        headers: { "if-none-match": "*" },
      });
      expect(second.status).toBe(412);
    });
  });

  it("honours a read-only app-password scope by refusing writes (scope ∩ WAC)", async () => {
    await withHandler(
      async ({ call }) => {
        expect((await call("PUT", "/ro.txt", { body: "x" })).status).toBe(403);
        // ... but reads are allowed.
        expect(
          (await call("PROPFIND", "/", { headers: { depth: "0" } })).status,
        ).toBe(207);
      },
      { scope: ["read"] },
    );
  });

  it("applies WAC: a denied authorize() yields 403 even within scope", async () => {
    await withHandler(async ({ call, backend }) => {
      backend.allow = (_w, _p, mode) => mode === "read";
      expect((await call("PUT", "/d.txt", { body: "x" })).status).toBe(403);
    });
  });

  it("confines an app-password pathPrefix on a segment boundary (no sibling escape)", async () => {
    await withHandler(
      async ({ call }) => {
        // In scope: the request passes the scope check (a missing resource is
        // 404, never 403 — the scope did not refuse it).
        expect((await call("GET", "/photos/a.txt")).status).not.toBe(403);
        expect((await call("GET", "/photos")).status).not.toBe(403);
        // The sibling /photos-private shares a string prefix but not a path
        // segment — the scope must refuse it with 403, not leak it.
        expect((await call("GET", "/photos-private/a.txt")).status).toBe(403);
        expect(
          (await call("PUT", "/photos-private/a.txt", { body: "x" })).status,
        ).toBe(403);
      },
      { scope: ["read", "write"], pathPrefix: "/photos" },
    );
  });
});

describe("createWebdav — PROPFIND (spec §3/§4)", () => {
  it("returns a 207 multistatus for Depth 0 with live properties", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/a.txt", { body: "hello" });
      const res = await call("PROPFIND", "/a.txt", { headers: { depth: "0" } });
      expect(res.status).toBe(207);
      const body = await res.text();
      expect(body).toContain("<D:multistatus");
      expect(body).toContain("<D:getcontentlength>5</D:getcontentlength>");
      expect(body).toContain("<D:resourcetype/>");
      expect(body).toContain("HTTP/1.1 200 OK");
    });
  });

  it("lists children at Depth 1 and omits auxiliary .acl resources", async () => {
    await withHandler(async ({ call, backend }) => {
      await call("PUT", "/a.txt", { body: "1" });
      await call("MKCOL", "/dir");
      // Seed an auxiliary resource directly; it must never surface over WebDAV.
      backend.resources.set("/a.txt.acl", {
        body: new Uint8Array(),
        contentType: "text/turtle",
        etag: '"acl"',
        lastModified: 0,
        createdAt: 0,
        collection: false,
      });
      const res = await call("PROPFIND", "/", { headers: { depth: "1" } });
      const body = await res.text();
      expect(body).toContain("/a.txt");
      expect(body).toContain("/dir/");
      expect(body).not.toContain(".acl");
      expect(body).toContain("<D:collection/>");
    });
  });

  it("refuses Depth: infinity PROPFIND with 403", async () => {
    await withHandler(async ({ call }) => {
      const res = await call("PROPFIND", "/", {
        headers: { depth: "infinity" },
      });
      expect(res.status).toBe(403);
    });
  });

  it("returns 404 for every verb against an auxiliary .acl resource", async () => {
    await withHandler(async ({ call }) => {
      expect((await call("GET", "/a.txt.acl")).status).toBe(404);
      expect((await call("PUT", "/a.txt.acl", { body: "x" })).status).toBe(404);
      expect(
        (await call("PROPFIND", "/a.txt.meta", { headers: { depth: "0" } }))
          .status,
      ).toBe(404);
    });
  });
});

describe("createWebdav — MKCOL / COPY / MOVE (spec §3)", () => {
  it("creates a collection and rejects a duplicate MKCOL", async () => {
    await withHandler(async ({ call }) => {
      expect((await call("MKCOL", "/docs")).status).toBe(201);
      expect((await call("MKCOL", "/docs")).status).toBe(405);
    });
  });

  // litmus `mkcol_no_parent` / `put_no_parent` (RFC 4918 §7.3, §9.3.1): a
  // missing intermediate collection must fail the write, not auto-vivify it.
  it("409s a MKCOL/PUT whose immediate parent collection doesn't exist", async () => {
    await withHandler(async ({ call }) => {
      expect((await call("MKCOL", "/missing/child")).status).toBe(409);
      expect(
        (await call("PUT", "/missing/child.txt", { body: "x" })).status,
      ).toBe(409);
    });
  });

  // litmus `mkcol_over_plain`: MKCOL naming an existing plain resource must
  // refuse, not silently create a same-named collection alongside it.
  it("405s a MKCOL over an existing plain resource", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/plain.txt", { body: "x" });
      expect((await call("MKCOL", "/plain.txt")).status).toBe(405);
    });
  });

  // litmus's real-world `mkcol_over_plain` run: PUT and MKCOL name the same
  // UTF-8 segment but with different percent-encoding hex case
  // (`%e2%82%ac` vs `%E2%82%AC`), which RFC 3986 §2.1 says are the same
  // octets. A naive string-keyed backend lookup misses the existing resource
  // and lets the MKCOL through instead of 405ing.
  it("405s a MKCOL whose percent-encoding case differs from the PUT that created the resource", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/res-%e2%82%ac", { body: "x" });
      expect((await call("MKCOL", "/res-%E2%82%AC")).status).toBe(405);
    });
  });

  // litmus `mkcol_over_plain`'s actual wire shape: neon's ne_mkcol() always
  // appends a trailing slash, so after `PUT /res` the MKCOL arrives as
  // `MKCOL /res/`. A slashed request path makes `ctx.path` already the
  // collection form, so checking only that form misses the plain resource
  // stored under the un-slashed name and creates a collection alongside it.
  it("405s a trailing-slash MKCOL over an existing plain resource", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/plain2.txt", { body: "x" });
      expect((await call("MKCOL", "/plain2.txt/")).status).toBe(405);
    });
  });

  it("copies a resource and moves another, dropping the source", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/src.txt", { body: "data" });
      const copy = await call("COPY", "/src.txt", {
        headers: { destination: "https://pod.example/copy.txt" },
      });
      expect(copy.status).toBe(201);
      expect((await call("GET", "/src.txt")).status).toBe(200);
      expect(await (await call("GET", "/copy.txt")).text()).toBe("data");

      const move = await call("MOVE", "/src.txt", {
        headers: { destination: "https://pod.example/moved.txt" },
      });
      expect(move.status).toBe(201);
      expect((await call("GET", "/src.txt")).status).toBe(404);
      expect(await (await call("GET", "/moved.txt")).text()).toBe("data");
    });
  });

  it("copies a collection without its members at Depth: 0", async () => {
    await withHandler(async ({ call }) => {
      await call("MKCOL", "/dir");
      await call("PUT", "/dir/a.txt", { body: "1" });

      const shallow = await call("COPY", "/dir/", {
        headers: { destination: "https://pod.example/shallow/", depth: "0" },
      });
      expect(shallow.status).toBe(201);
      const listed = await call("PROPFIND", "/shallow/", {
        headers: { depth: "0" },
      });
      expect(listed.status).toBe(207);
      expect((await call("GET", "/shallow/a.txt")).status).toBe(404);

      const deep = await call("COPY", "/dir/", {
        headers: { destination: "https://pod.example/deep/" },
      });
      expect(deep.status).toBe(201);
      expect(await (await call("GET", "/deep/a.txt")).text()).toBe("1");
    });
  });

  it("refuses to overwrite when Overwrite: F and the destination exists", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/one.txt", { body: "1" });
      await call("PUT", "/two.txt", { body: "2" });
      const res = await call("COPY", "/one.txt", {
        headers: { destination: "https://pod.example/two.txt", overwrite: "F" },
      });
      expect(res.status).toBe(412);
    });
  });

  it("404s a COPY of a missing source", async () => {
    await withHandler(async ({ call }) => {
      const res = await call("COPY", "/ghost.txt", {
        headers: { destination: "https://pod.example/dst.txt" },
      });
      expect(res.status).toBe(404);
    });
  });

  it("409s a COPY of a collection into its own subtree", async () => {
    await withHandler(async ({ call }) => {
      await call("MKCOL", "/dir");
      const res = await call("COPY", "/dir/", {
        headers: { destination: "https://pod.example/dir/sub/" },
      });
      expect(res.status).toBe(409);
    });
  });

  // litmus copymove `copy_nodestcoll`/RFC 4918 §9.8.5/§9.9.4: COPY/MOVE onto
  // a destination whose immediate parent collection doesn't exist must 409,
  // not auto-vivify it.
  it("409s a COPY/MOVE whose destination's parent collection doesn't exist", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/src.txt", { body: "data" });
      const copy = await call("COPY", "/src.txt", {
        headers: { destination: "https://pod.example/missing/copy.txt" },
      });
      expect(copy.status).toBe(409);

      await call("PUT", "/src2.txt", { body: "data" });
      const move = await call("MOVE", "/src2.txt", {
        headers: { destination: "https://pod.example/missing/moved.txt" },
      });
      expect(move.status).toBe(409);
    });
  });

  // RFC 4918 §9.6.1: DELETE on a collection acts as if `Depth: infinity` —
  // the whole subtree goes. litmus depends on this: every group's `begin`
  // DELETEs `/litmus/` (ignoring the status) before re-MKCOLing it, so a
  // 409-on-non-empty door wedges `copymove`/`props`/`locks` behind a 405.
  it("deletes a resource and deletes a non-empty collection recursively", async () => {
    await withHandler(async ({ call }) => {
      await call("MKCOL", "/full");
      await call("PUT", "/full/child.txt", { body: "x" });
      expect((await call("DELETE", "/full/")).status).toBe(204);
      expect((await call("GET", "/full/child.txt")).status).toBe(404);
      expect((await call("DELETE", "/full/")).status).toBe(404);
      // The path is reusable afterwards (litmus `begin`'s DELETE-then-MKCOL).
      expect((await call("MKCOL", "/full")).status).toBe(201);
    });
  });

  // litmus `delete_fragment`: a request-target has no fragment (RFC 9112 §3.2),
  // so the router refuses one instead of acting on the URI without it. A bare
  // trailing `#` counts too, though `URL.hash` reports it as empty.
  it.each(["/frag/#ment", "/frag/#"])(
    "400s a DELETE of %s and keeps the collection",
    async (target) => {
      await withHandler(async ({ call, backend }) => {
        await call("MKCOL", "/frag/");
        expect((await call("DELETE", target)).status).toBe(400);
        expect(backend.resources.has("/frag/")).toBe(true);
        // The same collection is still deletable by its real URI.
        expect((await call("DELETE", "/frag/")).status).toBe(204);
      });
    },
  );

  // litmus `delete_null`: DELETE on a resource that never existed must 404,
  // not silently no-op a success.
  it("404s a DELETE of a resource that never existed", async () => {
    await withHandler(async ({ call }) => {
      expect((await call("DELETE", "/never.txt")).status).toBe(404);
    });
  });
});

describe("createWebdav — Class 2 locking (spec §2)", () => {
  /** A body that takes a lock as `webid`, before its last bytes arrive. */
  const lockWhileSending = (
    backend: MemBackend,
    path: string,
    text: string,
  ): ReadableStream<Uint8Array> => {
    let half = 0;
    const bytes = new TextEncoder().encode(text);
    return new ReadableStream({
      pull(controller) {
        const middle = bytes.length >> 1;
        if (half++ === 0) {
          controller.enqueue(bytes.slice(0, middle));
          return;
        }
        const taken = backend.locks.acquire({
          path,
          depth: "0",
          scope: "exclusive",
          ownerHref: "",
          webid: WEBID,
          timeoutSeconds: 60,
        });
        expect(taken.ok).toBe(true);
        controller.enqueue(bytes.slice(middle));
        controller.close();
      },
    });
  };

  it("makes a collection below a locked one only with the lock token", async () => {
    await withHandler(async ({ call, backend }) => {
      await call("MKCOL", "/box");
      const taken = backend.locks.acquire({
        path: "/box/",
        depth: "infinity",
        scope: "exclusive",
        ownerHref: "",
        webid: WEBID,
        timeoutSeconds: 60,
      });
      if (!taken.ok) throw new Error("no lock");

      const refused = await call("MKCOL", "/box/sub");
      expect(refused.status).toBe(423);
      expect(await refused.text()).toContain("lock-token-submitted");
      expect(await backend.stat("/box/sub/")).toBeNull();

      const headers = { if: `</box/> (<${taken.lock.token}>)` };
      expect((await call("MKCOL", "/box/sub", { headers })).status).toBe(201);
      expect((await call("MKCOL", "/other")).status).toBe(201);
    });
  });

  // RFC 4918 §7.4: with `Depth: 0` too, a lock on a collection protects the list
  // of its members, and not what is in them.
  describe("a Depth: 0 lock on a collection", () => {
    const DEST = "https://pod.example";
    const LOCKINFO =
      '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope>' +
      "<D:locktype><D:write/></D:locktype></D:lockinfo>";
    /** `/box/` with `a.txt`, `b.txt` and `sub/`, and its lock token. */
    const withBox = (
      fn: (c: Harness & { headers: Record<string, string> }) => Promise<void>,
    ) =>
      withHandler(async (harness) => {
        const { call, backend } = harness;
        for (const path of ["/box", "/box/sub"]) await call("MKCOL", path);
        for (const path of ["/box/a.txt", "/box/b.txt", "/out.txt"]) {
          await call("PUT", path, { body: "old" });
        }
        const taken = backend.locks.acquire({
          path: "/box/",
          depth: "0",
          scope: "exclusive",
          ownerHref: "",
          webid: WEBID,
          timeoutSeconds: 60,
        });
        if (!taken.ok) throw new Error("no lock");
        const headers = { if: `</box/> (<${taken.lock.token}>)` };
        await fn({ ...harness, headers });
      });

    it.each([
      ["PUT", "/box/new.txt", undefined, 201],
      ["MKCOL", "/box/new", undefined, 201],
      ["LOCK", "/box/new.txt", undefined, 201],
      ["COPY", "/out.txt", "/box/new.txt", 201],
      ["MOVE", "/out.txt", "/box/new.txt", 201],
      ["MOVE", "/box/a.txt", "/box/new.txt", 201],
      ["MOVE", "/box/a.txt", "/new.txt", 201],
      ["DELETE", "/box/a.txt", undefined, 204],
      ["DELETE", "/box/sub/", undefined, 204],
    ])(
      "stops a %s of %s to %s without the token",
      async (method, path, to, status) => {
        await withBox(async ({ call, backend, headers }) => {
          const init = {
            ...(method === "PUT" ? { body: "new" } : {}),
            ...(method === "LOCK" ? { body: LOCKINFO } : {}),
          };
          const target = {
            depth: method === "LOCK" ? "0" : "infinity",
            ...(to === undefined ? {} : { destination: `${DEST}${to}` }),
          };
          const before = [...backend.resources.keys()];
          const refused = await call(method, path, {
            ...init,
            headers: target,
          });
          expect(refused.status).toBe(423);
          expect(await refused.text()).toContain("/box/</D:href>");
          expect([...backend.resources.keys()]).toEqual(before);

          const keyed = { ...init, headers: { ...target, ...headers } };
          expect((await call(method, path, keyed)).status).toBe(status);
        });
      },
    );

    it("lets a client change the members that are there", async () => {
      await withBox(async ({ call }) => {
        const destination = `${DEST}/box/b.txt`;
        expect((await call("PUT", "/box/a.txt", { body: "x" })).status).toBe(
          204,
        );
        expect(
          (await call("COPY", "/out.txt", { headers: { destination } })).status,
        ).toBe(204);
        expect(
          (await call("PUT", "/box/sub/new.txt", { body: "x" })).status,
        ).toBe(201);
        expect(
          (
            await call("LOCK", "/box/a.txt", {
              headers: { depth: "0" },
              body: LOCKINFO,
            })
          ).status,
        ).toBe(200);
      });
    });

    it("stops a PUT whose file another client deleted during the upload", async () => {
      await withBox(async ({ call, backend, headers }) => {
        let part = 0;
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            controller.enqueue(new TextEncoder().encode("new"));
            if (part++ === 0) return;
            await call("DELETE", "/box/a.txt", { headers });
            controller.close();
          },
        });
        expect((await call("PUT", "/box/a.txt", { body })).status).toBe(423);
        expect(backend.resources.has("/box/a.txt")).toBe(false);
      });
    });
  });

  it("refuses a PUT when another client locked the path during the upload", async () => {
    await withHandler(async ({ call, backend }) => {
      await call("PUT", "/slow.txt", { body: "old" });
      const res = await call("PUT", "/slow.txt", {
        body: lockWhileSending(backend, "/slow.txt", "new text"),
      });
      expect(res.status).toBe(423);
      expect(await res.text()).toContain("lock-token-submitted");
      expect(await (await call("GET", "/slow.txt")).text()).toBe("old");
    });
  });

  it("refuses a PROPPATCH when another client locked the path as its body arrived", async () => {
    await withHandler(async ({ call, backend }) => {
      await call("PUT", "/slow.txt", { body: "old" });
      const res = await call("PROPPATCH", "/slow.txt", {
        body: lockWhileSending(
          backend,
          "/slow.txt",
          '<D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><color xmlns="urn:x">red</color></D:prop></D:set></D:propertyupdate>',
        ),
      });
      expect(res.status).toBe(423);
      expect(backend.properties.list("/slow.txt")).toEqual([]);
    });
  });

  it("refuses a PROPPATCH when another client locked the path as the backend read it", async () => {
    await withHandler(async ({ call, backend }) => {
      await call("PUT", "/slow.txt", { body: "old" });
      const stat = backend.stat.bind(backend);
      backend.stat = async (path) => {
        const found = await stat(path);
        backend.locks.acquire({
          path,
          depth: "0",
          scope: "exclusive",
          ownerHref: "",
          webid: WEBID,
          timeoutSeconds: 60,
        });
        return found;
      };
      const res = await call("PROPPATCH", "/slow.txt", {
        body: '<D:propertyupdate xmlns:D="DAV:"><D:set><D:prop><color xmlns="urn:x">red</color></D:prop></D:set></D:propertyupdate>',
      });
      expect(res.status).toBe(423);
      expect(backend.properties.list("/slow.txt")).toEqual([]);
    });
  });

  it("locks a resource, blocks an unkeyed write with 423, and admits the keyed write", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/doc.txt", { body: "v1" });
      const lock = await call("LOCK", "/doc.txt", {
        headers: { depth: "0", timeout: "Second-300" },
        body:
          '<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:">' +
          "<D:lockscope><D:exclusive/></D:lockscope>" +
          "<D:locktype><D:write/></D:locktype>" +
          "<D:owner>mailto:me@dwk.io</D:owner></D:lockinfo>",
      });
      expect(lock.status).toBe(200);
      const lockBody = await lock.text();
      expect(lockBody).toContain("<D:lockdiscovery>");
      const token = lock.headers.get("Lock-Token")?.replace(/^<|>$/g, "");
      expect(token).toMatch(/^opaquelocktoken:/);

      const blocked = await call("PUT", "/doc.txt", { body: "v2" });
      expect(blocked.status).toBe(423);

      const keyed = await call("PUT", "/doc.txt", {
        body: "v2",
        headers: { if: `(<${token}>)` },
      });
      expect(keyed.status).toBe(204);

      // litmus `owner_modify`: neon-based clients tag the list with the
      // locked resource's URI — the tagged form must admit the keyed write
      // too, not 400 the lock's own owner.
      const tagged = await call("PUT", "/doc.txt", {
        body: "v3",
        headers: { if: `<https://pod.example/doc.txt> (<${token}>)` },
      });
      expect(tagged.status).toBe(204);

      // litmus `cond_put_with_not`: `(<token>) (Not <DAV:no-lock>)` — the
      // first list is true (the token names the live lock) and the token is
      // submitted, so the write proceeds.
      const withNot = await call("PUT", "/doc.txt", {
        body: "v4",
        headers: { if: `(<${token}>) (Not <DAV:no-lock>)` },
      });
      expect(withNot.status).toBe(204);

      // litmus `cond_put_corrupt_token`: precondition true via the
      // `(Not <DAV:no-lock>)` arm, but the live lock's token is nowhere
      // submitted — the write is still refused 423.
      const corrupt = await call("PUT", "/doc.txt", {
        body: "v5",
        headers: { if: `(<${token}x>) (Not <DAV:no-lock>)` },
      });
      expect(corrupt.status).toBe(423);

      const unlock = await call("UNLOCK", "/doc.txt", {
        headers: { "lock-token": `<${token}>` },
      });
      expect(unlock.status).toBe(204);

      // After UNLOCK the unkeyed write succeeds.
      expect((await call("PUT", "/doc.txt", { body: "v3" })).status).toBe(204);
    });
  });

  it("forbids a Depth: infinity lock on the storage root with 403", async () => {
    await withHandler(async ({ call }) => {
      const res = await call("LOCK", "/", {
        headers: { depth: "infinity" },
        body:
          '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope>' +
          "<D:locktype><D:write/></D:locktype></D:lockinfo>",
      });
      expect(res.status).toBe(403);
    });
  });

  it("blocks DELETE and MOVE of a locked resource without the token", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/locked.txt", { body: "x" });
      const lock = await call("LOCK", "/locked.txt", {
        headers: { depth: "0" },
        body:
          '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope>' +
          "<D:locktype><D:write/></D:locktype></D:lockinfo>",
      });
      expect(lock.status).toBe(200);
      expect((await call("DELETE", "/locked.txt")).status).toBe(423);
      expect(
        (
          await call("MOVE", "/locked.txt", {
            headers: { destination: "https://pod.example/elsewhere.txt" },
          })
        ).status,
      ).toBe(423);
    });
  });

  it("refreshes a lock when LOCK is sent with no body and the token in If:", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/r.txt", { body: "x" });
      const lock = await call("LOCK", "/r.txt", {
        headers: { depth: "0" },
        body:
          '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope>' +
          "<D:locktype><D:write/></D:locktype></D:lockinfo>",
      });
      const token = lock.headers.get("Lock-Token")?.replace(/^<|>$/g, "");
      const refresh = await call("LOCK", "/r.txt", {
        headers: { if: `(<${token}>)`, timeout: "Second-600" },
      });
      expect(refresh.status).toBe(200);
      expect(await refresh.text()).toContain("<D:lockdiscovery>");
    });
  });
});

describe("createWebdav — OS-litter policy (spec §3)", () => {
  it("refuses a litter PUT only when the denylist is enabled", async () => {
    await withHandler(async ({ backend }) => {
      const handler = createWebdav({
        baseUrl: "https://pod.example",
        backend: () => backend,
        denyOsLitter: true,
      });
      const cred = await backend.credentials.mint({
        webid: WEBID,
        label: "l",
        scope: { modes: ["read", "write"] },
        iterations: ITER,
      });
      const basic = `Basic ${btoa(`${cred.username}:${cred.secret}`)}`;
      const res = await handler(
        new Request("https://pod.example/.DS_Store", {
          method: "PUT",
          headers: { authorization: basic },
          body: "junk",
        }),
        {} as never,
        createExecutionContext(),
      );
      expect(res.status).toBe(403);
    });
  });
});

const LOCKINFO =
  '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope>' +
  "<D:locktype><D:write/></D:locktype></D:lockinfo>";

describe("createWebdav — PROPPATCH & named PROPFIND (spec §4)", () => {
  it("refuses a protected live prop (403) and fails the rest atomically (424)", async () => {
    await withHandler(async ({ call, backend }) => {
      await call("PUT", "/p.txt", { body: "x" });
      const res = await call("PROPPATCH", "/p.txt", {
        headers: { "content-type": 'application/xml; charset="utf-8"' },
        body:
          '<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:Z="urn:example">' +
          "<D:set><D:prop><Z:author>me</Z:author></D:prop></D:set>" +
          "<D:set><D:prop><D:getetag>nope</D:getetag></D:prop></D:set>" +
          "</D:propertyupdate>",
      });
      expect(res.status).toBe(207);
      const body = await res.text();
      expect(body).toContain("HTTP/1.1 403 Forbidden"); // protected live prop
      // RFC 4918 §9.2 atomicity: the otherwise-fine dead prop must not land.
      expect(body).toContain("HTTP/1.1 424 Failed Dependency");
      expect(body).not.toContain("HTTP/1.1 200 OK");
      expect(body).toContain('xmlns:x="urn:example"');
      expect(backend.properties.list("/p.txt")).toEqual([]);
    });
  });

  it("stores a dead property and returns it from a named PROPFIND", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/p.txt", { body: "x" });
      const patch = await call("PROPPATCH", "/p.txt", {
        headers: { "content-type": "application/xml" },
        body:
          '<?xml version="1.0"?><D:propertyupdate xmlns:D="DAV:" xmlns:Z="urn:example">' +
          "<D:set><D:prop><Z:author>me &amp; you</Z:author></D:prop></D:set>" +
          "</D:propertyupdate>",
      });
      expect(patch.status).toBe(207);
      expect(await patch.text()).toContain("HTTP/1.1 200 OK");
      const res = await call("PROPFIND", "/p.txt", {
        headers: { depth: "0", "content-type": "application/xml" },
        body:
          '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop>' +
          '<Z:author xmlns:Z="urn:example"/></D:prop></D:propfind>',
      });
      const body = await res.text();
      expect(body).toContain("HTTP/1.1 200 OK");
      expect(body).not.toContain("HTTP/1.1 404 Not Found");
      expect(body).toContain('xmlns:x="urn:example"');
      expect(body).toContain("me &amp; you</x:author>");
    });
  });

  it("applies set/remove in document order (litmus propremoveset)", async () => {
    await withHandler(async ({ call, backend }) => {
      await call("PUT", "/o.txt", { body: "x" });
      const NS = "http://example.com/neon/litmus/";
      const res = await call("PROPPATCH", "/o.txt", {
        headers: { "content-type": "application/xml" },
        body:
          "<propertyupdate xmlns='DAV:'>" +
          `<remove><prop><removeset xmlns='${NS}'/></prop></remove>` +
          `<set><prop><removeset xmlns='${NS}'>x</removeset></prop></set>` +
          `<set><prop><removeset xmlns='${NS}'>y</removeset></prop></set>` +
          "</propertyupdate>",
      });
      expect(res.status).toBe(207);
      expect(backend.properties.list("/o.txt")).toEqual([
        { ns: NS, local: "removeset", valueXml: "y" },
      ]);
    });
  });

  it("applies set-then-remove leaving the property gone (litmus propsetremove)", async () => {
    await withHandler(async ({ call, backend }) => {
      await call("PUT", "/o.txt", { body: "x" });
      const NS = "http://example.com/neon/litmus/";
      const res = await call("PROPPATCH", "/o.txt", {
        headers: { "content-type": "application/xml" },
        body:
          "<propertyupdate xmlns='DAV:'>" +
          `<set><prop><removeset xmlns='${NS}'>x</removeset></prop></set>` +
          `<remove><prop><removeset xmlns='${NS}'/></prop></remove>` +
          "</propertyupdate>",
      });
      expect(res.status).toBe(207);
      expect(backend.properties.list("/o.txt")).toEqual([]);
      // The named PROPFIND must now 404 the property.
      const find = await call("PROPFIND", "/o.txt", {
        headers: { depth: "0", "content-type": "application/xml" },
        body:
          "<propfind xmlns='DAV:'><prop>" +
          `<removeset xmlns='${NS}'/></prop></propfind>`,
      });
      expect(await find.text()).toContain("HTTP/1.1 404 Not Found");
    });
  });

  it("round-trips a no-namespace property (litmus propnullns)", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/nn.txt", { body: "x" });
      const patch = await call("PROPPATCH", "/nn.txt", {
        headers: { "content-type": "application/xml" },
        body:
          '<propertyupdate xmlns="DAV:"><set><prop>' +
          '<nonamespace xmlns="">randomvalue</nonamespace>' +
          "</prop></set></propertyupdate>",
      });
      expect(patch.status).toBe(207);
      const find = await call("PROPFIND", "/nn.txt", {
        headers: { depth: "0", "content-type": "application/xml" },
        body: '<propfind xmlns="DAV:"><prop><nonamespace xmlns=""/></prop></propfind>',
      });
      const body = await find.text();
      expect(body).toContain("<nonamespace>randomvalue</nonamespace>");
      expect(body).not.toContain("HTTP/1.1 404 Not Found");
    });
  });

  it("round-trips an astral-plane value (litmus prophighunicode)", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/hu.txt", { body: "x" });
      const NS = "http://example.com/neon/litmus/";
      await call("PROPPATCH", "/hu.txt", {
        headers: { "content-type": "application/xml" },
        body:
          "<propertyupdate xmlns='DAV:'><set><prop>" +
          `<high-unicode xmlns='${NS}'>&#65536;</high-unicode>` +
          "</prop></set></propertyupdate>",
      });
      const find = await call("PROPFIND", "/hu.txt", {
        headers: { depth: "0", "content-type": "application/xml" },
        body:
          "<propfind xmlns='DAV:'><prop>" +
          `<high-unicode xmlns='${NS}'/></prop></propfind>`,
      });
      expect(await find.text()).toContain(`\u{10000}</x:high-unicode>`);
    });
  });

  it("preserves a namespaced element value (litmus propvalnspace)", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/vn.txt", { body: "x" });
      const NS = "http://example.com/neon/litmus/";
      await call("PROPPATCH", "/vn.txt", {
        headers: { "content-type": "application/xml" },
        body:
          "<propertyupdate xmlns='DAV:'><set><prop>" +
          `<t:valnspace xmlns:t='${NS}'><foo xmlns='http://bar'/></t:valnspace>` +
          "</prop></set></propertyupdate>",
      });
      const find = await call("PROPFIND", "/vn.txt", {
        headers: { depth: "0", "content-type": "application/xml" },
        body:
          "<propfind xmlns='DAV:'><prop>" +
          `<valnspace xmlns='${NS}'/></prop></propfind>`,
      });
      expect(await find.text()).toContain('<foo xmlns="http://bar"></foo>');
    });
  });

  it("includes dead props in allprop and propname PROPFINDs", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/ap.txt", { body: "x" });
      await call("PROPPATCH", "/ap.txt", {
        headers: { "content-type": "application/xml" },
        body:
          '<D:propertyupdate xmlns:D="DAV:" xmlns:Z="urn:example">' +
          "<D:set><D:prop><Z:flavor>plum</Z:flavor></D:prop></D:set>" +
          "</D:propertyupdate>",
      });
      const allprop = await call("PROPFIND", "/ap.txt", {
        headers: { depth: "0" },
      });
      expect(await allprop.text()).toContain("plum</x:flavor>");
      const propname = await call("PROPFIND", "/ap.txt", {
        headers: { depth: "0", "content-type": "application/xml" },
        body: '<D:propfind xmlns:D="DAV:"><D:propname/></D:propfind>',
      });
      const names = await propname.text();
      expect(names).toContain("<x:flavor");
      expect(names).not.toContain("plum");
    });
  });

  it("carries dead props across COPY to the destination's PROPFIND", async () => {
    await withHandler(async ({ call }) => {
      const NS = "http://example.com/neon/litmus/";
      await call("PUT", "/src.txt", { body: "x" });
      await call("PROPPATCH", "/src.txt", {
        headers: { "content-type": "application/xml" },
        body:
          "<propertyupdate xmlns='DAV:'><set><prop>" +
          `<foo xmlns='${NS}'>bar</foo></prop></set></propertyupdate>`,
      });
      const copy = await call("COPY", "/src.txt", {
        headers: { destination: "https://pod.example/dst.txt" },
      });
      expect([201, 204]).toContain(copy.status);
      const findBody =
        "<propfind xmlns='DAV:'><prop>" +
        `<foo xmlns='${NS}'/></prop></propfind>`;
      const dst = await call("PROPFIND", "/dst.txt", {
        headers: { depth: "0", "content-type": "application/xml" },
        body: findBody,
      });
      expect(await dst.text()).toContain("bar</x:foo>");
      // COPY leaves the source's properties in place, unlike MOVE.
      const src = await call("PROPFIND", "/src.txt", {
        headers: { depth: "0", "content-type": "application/xml" },
        body: findBody,
      });
      expect(await src.text()).toContain("bar</x:foo>");
    });
  });

  it("carries dead props across MOVE and drops them on DELETE", async () => {
    await withHandler(async ({ call, backend }) => {
      const NS = "http://example.com/neon/litmus/";
      await call("PUT", "/prop", { body: "x" });
      await call("PROPPATCH", "/prop", {
        headers: { "content-type": "application/xml" },
        body:
          "<propertyupdate xmlns='DAV:'><set><prop>" +
          `<foo xmlns='${NS}'>bar</foo></prop></set></propertyupdate>`,
      });
      const move = await call("MOVE", "/prop", {
        headers: { destination: "https://pod.example/prop2" },
      });
      expect([201, 204]).toContain(move.status);
      expect(backend.properties.list("/prop")).toEqual([]);
      expect(backend.properties.list("/prop2")).toEqual([
        { ns: NS, local: "foo", valueXml: "bar" },
      ]);
      await call("DELETE", "/prop2");
      expect(backend.properties.list("/prop2")).toEqual([]);
    });
  });

  it("reports unknown props in a named PROPFIND as 404", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/n.txt", { body: "x" });
      const res = await call("PROPFIND", "/n.txt", {
        headers: { depth: "0", "content-type": "application/xml" },
        body:
          '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop>' +
          "<D:getetag/><D:getcontentlength/><D:unknownprop/>" +
          "</D:prop></D:propfind>",
      });
      expect(res.status).toBe(207);
      const body = await res.text();
      expect(body).toContain("<D:getetag>");
      expect(body).toContain("HTTP/1.1 200 OK");
      expect(body).toContain("HTTP/1.1 404 Not Found");
      expect(body).toContain("<D:unknownprop/>");
    });
  });

  it("rejects a non-UTF-8 request charset with 415", async () => {
    await withHandler(async ({ call }) => {
      const res = await call("PROPFIND", "/", {
        headers: {
          depth: "0",
          "content-type": 'application/xml; charset="utf-16"',
        },
        body: '<D:propfind xmlns:D="DAV:"><D:allprop/></D:propfind>',
      });
      expect(res.status).toBe(415);
    });
  });
});

describe("createWebdav — lock/verb edge cases", () => {
  it("refuses to LOCK a non-existent collection with 409", async () => {
    await withHandler(async ({ call }) => {
      const res = await call("LOCK", "/ghost/", {
        headers: { depth: "0" },
        body: LOCKINFO,
      });
      expect(res.status).toBe(409);
    });
  });

  it("blocks MOVE of a collection containing a locked descendant (423)", async () => {
    await withHandler(async ({ call }) => {
      await call("MKCOL", "/box");
      await call("PUT", "/box/item.txt", { body: "x" });
      expect(
        (
          await call("LOCK", "/box/item.txt", {
            headers: { depth: "0" },
            body: LOCKINFO,
          })
        ).status,
      ).toBe(200);
      const move = await call("MOVE", "/box/", {
        headers: { destination: "https://pod.example/moved/" },
      });
      expect(move.status).toBe(423);
    });
  });

  it("UNLOCK requires a token and 409s an unknown one", async () => {
    await withHandler(async ({ call }) => {
      expect((await call("UNLOCK", "/x")).status).toBe(400);
      expect(
        (
          await call("UNLOCK", "/x", {
            headers: { "lock-token": "<opaquelocktoken:ghost>" },
          })
        ).status,
      ).toBe(409);
    });
  });

  it("rejects a MKCOL request body with 415", async () => {
    await withHandler(async ({ call }) => {
      const res = await call("MKCOL", "/withbody", {
        body: "junk",
        headers: { "content-length": "4" },
      });
      expect(res.status).toBe(415);
    });
  });

  it("rejects a MKCOL body sent without Content-Length (e.g. chunked transfer-encoding) with 415", async () => {
    // A body with no Content-Length header must not default to "length 0"
    // and slip through — that was the bug: chunked requests never carry a
    // Content-Length up front.
    await withHandler(async ({ call }) => {
      const res = await call("MKCOL", "/chunked", { body: "junk" });
      expect(res.status).toBe(415);
    });
  });

  it("allows a MKCOL whose chunked body stream is non-null but yields zero bytes", async () => {
    // A legitimate empty chunked-encoded request has no Content-Length (its
    // length is unknown up front) but a non-null body stream that simply
    // closes without ever emitting a chunk — this must not be conflated with
    // a real body and 415'd.
    await withHandler(async ({ call }) => {
      const emptyStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
      const res = await call("MKCOL", "/empty-chunked", { body: emptyStream });
      expect(res.status).toBe(201);
    });
  });

  it("reports collection metadata with 204 on a bare GET", async () => {
    await withHandler(async ({ call }) => {
      await call("MKCOL", "/col");
      const res = await call("GET", "/col/");
      expect(res.status).toBe(204);
      expect(res.headers.get("ETag")).toBeTruthy();
    });
  });
});

describe("createWebdav — RFC 4918 conformance (§9/§10)", () => {
  it("rejects an If: header outside the supported subset with 400 (§10.4)", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/c.txt", { body: "x" });
      // Anything outside the bounded §10.4 grammar (spec §4) fails closed
      // with 400 rather than silently dropping the conditional.
      const res = await call("PUT", "/c.txt", {
        body: "y",
        headers: { if: "(maybe <opaquelocktoken:z>)" },
      });
      expect(res.status).toBe(400);
    });
  });

  it("enforces the If: header [etag] production as a precondition (§10.4.2)", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/e.txt", { body: "x" });
      const stale = await call("PUT", "/e.txt", {
        body: "y",
        headers: { if: '(["nope"])' },
      });
      expect(stale.status).toBe(412);

      const etag = (await call("HEAD", "/e.txt")).headers.get("ETag");
      const fresh = await call("PUT", "/e.txt", {
        body: "z",
        headers: { if: `([${etag}])` },
      });
      expect(fresh.status).toBe(204);
    });
  });

  // litmus `fail_cond_put_unlocked` (RFC 4918 §10.4.3): a lock token that
  // names no live lock makes its list false — 412, not a silent success,
  // even when the resource is not locked at all.
  it("412s a conditional naming a dead lock token on an unlocked resource", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/u.txt", { body: "x" });
      const res = await call("PUT", "/u.txt", {
        body: "y",
        headers: { if: "(<DAV:no-lock>)" },
      });
      expect(res.status).toBe(412);
    });
  });

  // litmus `complex_cond_put` / `fail_complex_cond_put`: two OR'd lists, each
  // ANDing a token and an ETag.
  it("evaluates multi-list conditionals with tokens and ETags (§10.4)", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/cx.txt", { body: "x" });
      const lock = await call("LOCK", "/cx.txt", {
        headers: { depth: "0" },
        body:
          '<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:">' +
          "<D:lockscope><D:exclusive/></D:lockscope>" +
          "<D:locktype><D:write/></D:locktype></D:lockinfo>",
      });
      const token = lock.headers.get("Lock-Token")?.replace(/^<|>$/g, "");
      const etag = (await call("HEAD", "/cx.txt")).headers.get("ETag");

      const good = await call("PUT", "/cx.txt", {
        body: "y",
        headers: { if: `(<${token}> [${etag}]) (Not <DAV:no-lock> [${etag}])` },
      });
      expect(good.status).toBe(204);

      // Both lists carry a stale ETag → every list false → 412.
      const bad = await call("PUT", "/cx.txt", {
        body: "z",
        headers: {
          if: `(<${token}> ["stale"]) (Not <DAV:no-lock> ["stale"])`,
        },
      });
      expect(bad.status).toBe(412);
    });
  });

  // litmus `lock_shared` / `double_sharedlock` (RFC 4918 §6.3): shared locks
  // coexist; an exclusive request against them conflicts; any one shared
  // token admits a write; an unkeyed write is still refused.
  it("supports shared locks coexisting and excluding exclusive locks", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/s.txt", { body: "v1" });
      const sharedBody =
        '<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:">' +
        "<D:lockscope><D:shared/></D:lockscope>" +
        "<D:locktype><D:write/></D:locktype></D:lockinfo>";

      const first = await call("LOCK", "/s.txt", {
        headers: { depth: "0" },
        body: sharedBody,
      });
      expect(first.status).toBe(200);
      expect(await first.text()).toContain("<D:shared/>");
      const token1 = first.headers.get("Lock-Token")?.replace(/^<|>$/g, "");

      const second = await call("LOCK", "/s.txt", {
        headers: { depth: "0" },
        body: sharedBody,
      });
      expect(second.status).toBe(200);
      const token2 = second.headers.get("Lock-Token")?.replace(/^<|>$/g, "");
      expect(token2).not.toBe(token1);

      const exclusive = await call("LOCK", "/s.txt", {
        headers: { depth: "0" },
        body:
          '<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:">' +
          "<D:lockscope><D:exclusive/></D:lockscope>" +
          "<D:locktype><D:write/></D:locktype></D:lockinfo>",
      });
      expect(exclusive.status).toBe(423);

      expect((await call("PUT", "/s.txt", { body: "v2" })).status).toBe(423);
      const keyed = await call("PUT", "/s.txt", {
        body: "v2",
        headers: { if: `(<${token2}>)` },
      });
      expect(keyed.status).toBe(204);

      expect(
        (
          await call("UNLOCK", "/s.txt", {
            headers: { "lock-token": `<${token1}>` },
          })
        ).status,
      ).toBe(204);
      expect(
        (
          await call("UNLOCK", "/s.txt", {
            headers: { "lock-token": `<${token2}>` },
          })
        ).status,
      ).toBe(204);
      expect((await call("PUT", "/s.txt", { body: "v3" })).status).toBe(204);
    });
  });

  it("includes an Allow header on every 405 (§9.3, RFC 7231 §6.5.5)", async () => {
    await withHandler(async ({ call }) => {
      const unknown = await call("PATCH", "/", { body: "x" });
      expect(unknown.status).toBe(405);
      expect(unknown.headers.get("Allow")).toContain("PROPFIND");

      await call("MKCOL", "/dir");
      const putCol = await call("PUT", "/dir/", { body: "x" });
      expect(putCol.status).toBe(405);
      expect(putCol.headers.get("Allow")).toContain("MKCOL");

      const dup = await call("MKCOL", "/dir");
      expect(dup.status).toBe(405);
      expect(dup.headers.get("Allow")).toBeTruthy();
    });
  });

  it("answers a Depth: infinity PROPFIND with the propfind-finite-depth marker (§9.1)", async () => {
    await withHandler(async ({ call }) => {
      const res = await call("PROPFIND", "/", {
        headers: { depth: "infinity" },
      });
      expect(res.status).toBe(403);
      expect(res.headers.get("Content-Type")).toContain("xml");
      expect(await res.text()).toContain("<D:propfind-finite-depth/>");
    });
  });

  it("carries the lock-token-submitted precondition on a 423 DELETE/MOVE (§16)", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/l.txt", { body: "x" });
      expect(
        (
          await call("LOCK", "/l.txt", {
            headers: { depth: "0" },
            body: LOCKINFO,
          })
        ).status,
      ).toBe(200);

      const del = await call("DELETE", "/l.txt");
      expect(del.status).toBe(423);
      expect(await del.text()).toContain("<D:lock-token-submitted>");

      const move = await call("MOVE", "/l.txt", {
        headers: { destination: "https://pod.example/m.txt" },
      });
      expect(move.status).toBe(423);
      expect(await move.text()).toContain("<D:lock-token-submitted>");
    });
  });

  it("normalizes percent-encoding case in the configured mount path too, so it matches a request using different hex case", async () => {
    // Mirrors the pathOf fix, but for the config side: `resolve()` must
    // normalize `mountPath`/`baseUrl` the same way `pathOf` normalizes the
    // request path, or a percent-encoded mount segment could itself drift
    // out of sync with a differently-cased request and 404 spuriously.
    const id = harness.WEBDAV_DO.idFromName(crypto.randomUUID());
    const stub = harness.WEBDAV_DO.get(id);
    await runInDurableObject(stub, async (instance) => {
      const now = () => 1_000_000;
      const backend = new MemBackend(instance.sql, now);
      const cred = await backend.credentials.mint({
        webid: WEBID,
        label: "Finder",
        scope: { modes: ["read", "write"] },
        iterations: ITER,
      });
      const basic = `Basic ${btoa(`${cred.username}:${cred.secret}`)}`;
      const handler = createWebdav({
        baseUrl: "https://pod.example/caf%e9/",
        mountPath: "/caf%e9",
        backend: () => backend,
        now,
      });
      const root = backend.resources.get("/")!;
      backend.resources.set("/caf%E9/", root);
      const res = await handler(
        new Request("https://pod.example/caf%E9/plain.txt", {
          method: "PUT",
          headers: { authorization: basic },
          body: "x",
        }),
        {} as never,
        createExecutionContext(),
      );
      expect(res.status).toBe(201);
    });
  });

  it("never advertises DELETE on the mount root reached via a trailing slash", async () => {
    await runInDurableObject(
      harness.WEBDAV_DO.get(harness.WEBDAV_DO.idFromName(crypto.randomUUID())),
      async () => {
        const handler = createWebdav({
          baseUrl: "https://pod.example/dav/",
          mountPath: "/dav",
          backend: () => ({}) as never,
        });
        const res = await handler(
          new Request("https://pod.example/dav/", { method: "OPTIONS" }),
          {} as never,
          createExecutionContext(),
        );
        expect(res.status).toBe(204);
        expect(res.headers.get("Allow")).not.toContain("DELETE");
      },
    );
  });

  it("answers a COPY/MOVE to a foreign origin with 502 (§9.8.5)", async () => {
    await withHandler(async ({ call }) => {
      await call("PUT", "/f.txt", { body: "x" });
      const res = await call("COPY", "/f.txt", {
        headers: { destination: "https://other.example/f.txt" },
      });
      expect(res.status).toBe(502);
    });
  });

  // An exception the backend throws that isn't PreconditionFailed/
  // ResourceConflict (mapWriteError's rethrow target) must still answer as a
  // well-formed DAV response, not escape the composing Worker as a bare crash.
  it("returns a well-formed 500 instead of throwing when the backend throws unexpectedly", async () => {
    await withHandler(async ({ call, backend }) => {
      backend.stat = () => {
        throw new Error("unexpected backend failure");
      };
      const res = await call("PROPFIND", "/file.txt", {
        headers: { depth: "0" },
      });
      expect(res.status).toBe(500);
      expect(res.headers.get("DAV")).toBe("1, 2");
      expect(await res.text()).not.toBe("");
    });
  });
});

describe("createWebdav — mountPath", () => {
  /** A pod at `/pod`, and its door at `mountPath`. Paths are those of the URL. */
  async function withMount(
    fn: (h: Harness) => Promise<void>,
    { mountPath = "/dav", pathPrefix }: Record<string, string | undefined> = {},
  ): Promise<void> {
    await withHandler(
      async ({ call, backend }) => {
        backend.resources.set("/pod/", backend.resources.get("/")!);
        await fn({ call, backend });
      },
      { baseUrl: "https://pod.example/pod", mountPath, pathPrefix },
    );
  }
  const hrefs = async (res: Response) =>
    [...(await res.text()).matchAll(/<D:href>([^<]*)<\/D:href>/g)].map(
      ([, href]) => href,
    );
  const LOCK_BODY =
    '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope>' +
    "<D:locktype><D:write/></D:locktype></D:lockinfo>";

  it("stores a file under the storage root, and lists it under the mount", async () => {
    await withMount(async ({ call, backend }) => {
      expect((await call("MKCOL", "/dav/a%20b/")).status).toBe(201);
      expect((await call("PUT", "/dav/a%20b/c", { body: "c" })).status).toBe(
        201,
      );
      expect([...backend.resources.keys()]).toEqual([
        "/",
        "/pod/",
        "/pod/a%20b/",
        "/pod/a%20b/c",
      ]);
      const list = (path: string) =>
        call("PROPFIND", path, { headers: { depth: "1" } });
      expect(await hrefs(await list("/dav/"))).toEqual([
        "/dav/",
        "/dav/a%20b/",
      ]);
      // Without its last slash too (RFC 4918 §5.2).
      expect(await hrefs(await list("/dav"))).toEqual(["/dav/", "/dav/a%20b/"]);
      expect(await hrefs(await list("/dav/a%20b/"))).toEqual([
        "/dav/a%20b/",
        "/dav/a%20b/c",
      ]);
    });
  });

  it.each(["/dav", "/dav/"])("accepts the setting as %s", async (mountPath) => {
    await withMount(
      async ({ call, backend }) => {
        await call("PUT", "/dav/x", { body: "x" });
        expect(backend.resources.has("/pod/x")).toBe(true);
      },
      { mountPath },
    );
  });

  it("maps the root of a host, and a path that needs escapes", async () => {
    await withMount(
      async ({ call, backend }) => {
        await call("PUT", "/x", { body: "x" });
        expect(backend.resources.has("/pod/x")).toBe(true);
      },
      { mountPath: "/" },
    );
    await withMount(
      async ({ call, backend }) => {
        await call("PUT", "/my%20files/x", { body: "x" });
        expect(backend.resources.has("/pod/x")).toBe(true);
      },
      { mountPath: "/my files" },
    );
  });

  it.each(["dav", "", "//dav", "/\\dav", "/\t/dav", "/dav?x", "/dav#x"])(
    "refuses %j as a mount path",
    (mountPath) => {
      expect(() =>
        createWebdav({
          baseUrl: "https://pod.example/pod",
          mountPath,
          backend: () => ({}) as never,
        }),
      ).toThrow(/mountPath/);
    },
  );

  it("never leaves the mount", async () => {
    await withMount(async ({ call, backend }) => {
      backend.resources.set("/secret", {
        ...backend.resources.get("/")!,
        collection: false,
      });
      for (const path of [
        "/secret",
        "/davx/secret",
        "/dav/../secret",
        "/dav/%2e%2e/secret",
        "/dav/.%2E/secret",
        "/dav/..\\secret",
        "/dav/..%2fsecret",
        "/dav/%2e%2e%2fsecret",
        "/dav//secret",
      ]) {
        expect([path, (await call("GET", path)).status]).toEqual([path, 404]);
      }
      // What the URL parser does not resolve is a name in the storage root.
      await call("PUT", "/dav/..%2fx", { body: "x" });
      expect([...backend.resources.keys()]).toContain("/pod/..%2Fx");
      expect((await call("GET", "/dav/x.acl")).status).toBe(404);
    });
  });

  it("maps the Destination, and refuses one outside the mount (§9.8.5)", async () => {
    await withMount(async ({ call, backend }) => {
      await call("PUT", "/dav/a", { body: "a" });
      const copy = (destination: string, method = "COPY", from = "/dav/a") =>
        call(method, from, { headers: { destination } });
      expect((await copy("https://pod.example/dav/b")).status).toBe(201);
      expect((await copy("/dav/c", "MOVE")).status).toBe(201);
      const names = ["/", "/pod/", "/pod/b", "/pod/c"];
      expect([...backend.resources.keys()].sort()).toEqual(names);

      for (const [destination, status] of [
        ["https://pod.example/pod/d", 502],
        ["https://pod.example/dav/../pod/d", 502],
        ["https://pod.example/dav/%2e%2e/d", 502],
        ["https://other.example/dav/d", 502],
        ["https://pod.example/dav/c.acl", 403],
        // The mount itself: to overwrite it is to delete the source first.
        ["https://pod.example/dav", 409],
        ["https://pod.example/dav/", 409],
      ] as const) {
        const res = await copy(destination, "MOVE", "/dav/c");
        expect([destination, res.status]).toEqual([destination, status]);
      }
      expect([...backend.resources.keys()].sort()).toEqual(names);
    });
  });

  it("refuses to delete or move the root, with and without its slash", async () => {
    await withMount(async ({ call, backend }) => {
      const headers = { destination: "https://pod.example/dav/x/" };
      for (const path of ["/dav", "/dav/"]) {
        for (const method of ["DELETE", "MOVE"]) {
          const res = await call(method, path, { headers });
          expect([method, path, res.status]).toEqual([method, path, 405]);
          expect(res.headers.get("Allow")).not.toMatch(/DELETE|MOVE/);
        }
      }
      expect(backend.resources.has("/pod/")).toBe(true);
    });
  });

  it("maps the lock root, and the resource that an If tag names", async () => {
    await withMount(async ({ call, backend }) => {
      await call("MKCOL", "/dav/d/");
      const lock = await call("LOCK", "/dav/d/", {
        headers: { depth: "0" },
        body: LOCK_BODY,
      });
      const token = lock.headers.get("Lock-Token")!;
      expect(await lock.text()).toContain(
        "<D:lockroot><D:href>/dav/d/</D:href></D:lockroot>",
      );
      expect(backend.locks.locksOn("/pod/d/")).toHaveLength(1);

      const put = (headers: Record<string, string> = {}) =>
        call("PUT", "/dav/d/new", { body: "x", headers });
      const refused = await put();
      expect(refused.status).toBe(423);
      expect(await hrefs(refused)).toEqual(["/dav/d/"]);
      const tagged = (tag: string) => put({ if: `<${tag}> (${token})` });
      // The name in the pod is not the name of the resource at this door.
      expect((await tagged("https://pod.example/pod/d/")).status).toBe(412);
      expect((await tagged("https://pod.example/dav/d/")).status).toBe(201);
      expect(
        (await call("UNLOCK", "/dav/d/", { headers: { "lock-token": token } }))
          .status,
      ).toBe(204);
    });
  });

  it("asks for access by the name in the pod", async () => {
    await withMount(async ({ call, backend }) => {
      await call("PUT", "/dav/open", { body: "x" });
      await call("PUT", "/dav/closed", { body: "x" });
      backend.allow = (_webid, path) => path !== "/pod/closed";
      expect((await call("GET", "/dav/open")).status).toBe(200);
      expect((await call("GET", "/dav/closed")).status).toBe(403);
      const headers = { destination: "https://pod.example/dav/closed" };
      expect((await call("COPY", "/dav/open", { headers })).status).toBe(403);
    });
    // So does the path limit of an app password.
    await withMount(
      async ({ call }) => {
        expect((await call("MKCOL", "/dav/a/")).status).toBe(201);
        expect((await call("MKCOL", "/dav/b/")).status).toBe(403);
      },
      { pathPrefix: "/pod/a" },
    );
    await withMount(
      async ({ call }) => {
        expect((await call("MKCOL", "/dav/a/")).status).toBe(403);
      },
      { pathPrefix: "/dav/a" },
    );
  });
});

import {
  createExecutionContext,
  env,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { createStore, ensureGcSchema } from "@dwk/store";
import { CredentialStore, type AppPasswordScope } from "@dwk/webdav";

import { INTERNAL_HEADERS } from "./config.js";
import {
  createSolidPod,
  createSolidPodWebdav,
  type SolidPodEnv,
} from "./index.js";

/**
 * End-to-end tests for the WebDAV "second door": the real
 * {@link createSolidPodWebdav} front door → the per-pod {@link SolidPodObject}
 * → the Class 2 verb router over the pod's store and lock / app-password SQLite.
 * App passwords are seeded straight into the pod DO's `CredentialStore` (the
 * same table the DO verifies against), standing in for the owner-gated mint
 * endpoint that lands in a later increment.
 */

const testEnv = env as unknown as SolidPodEnv;
const OWNER = "https://owner.example/profile#me";

/** A fresh, isolated pod base URL per test so DOs never share state. */
function freshBase(): string {
  return `https://pod-${crypto.randomUUID()}.example`;
}

/** Seed an app password into the pod DO that `idFromName(baseUrl)` resolves to. */
async function mintCredential(
  baseUrl: string,
  scope: AppPasswordScope,
): Promise<{ username: string; secret: string }> {
  const stub = testEnv.POD.get(testEnv.POD.idFromName(baseUrl));
  const minted = await runInDurableObject(stub, (_instance, state) =>
    new CredentialStore(state.storage.sql).mint({
      webid: OWNER,
      label: "Finder",
      scope,
      iterations: 1000,
    }),
  );
  return { username: minted.username, secret: minted.secret };
}

interface Caller {
  call: (
    method: string,
    path: string,
    init?: {
      headers?: Record<string, string>;
      body?: BodyInit;
      auth?: boolean;
    },
  ) => Promise<Response>;
  baseUrl: string;
}

async function withPod(
  scope: AppPasswordScope,
  fn: (c: Caller) => Promise<void>,
): Promise<void> {
  const baseUrl = freshBase();
  const cred = await mintCredential(baseUrl, scope);
  const basic = `Basic ${btoa(`${cred.username}:${cred.secret}`)}`;
  const handler = createSolidPodWebdav({ baseUrl, owner: OWNER });
  const call: Caller["call"] = (method, path, init = {}) => {
    const headers: Record<string, string> = { ...init.headers };
    if (init.auth !== false) headers["authorization"] = basic;
    const reqInit: RequestInit = { method, headers };
    if (init.body !== undefined) reqInit.body = init.body;
    return handler(
      new Request(`${baseUrl}${path}`, reqInit),
      testEnv,
      createExecutionContext(),
    );
  };
  await fn({ call, baseUrl });
}

// The pod drains displaced/deleted blobs into the shared D1 GC table; create
// its schema so blob overwrites/deletes don't trip an uninitialized D1.
beforeEach(async () => {
  await ensureGcSchema(testEnv.GC_DB as D1Database);
});

const RW: AppPasswordScope = { modes: ["read", "write"] };

const LOCKINFO =
  '<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope>' +
  "<D:locktype><D:write/></D:locktype></D:lockinfo>";

describe("@dwk/solid-pod WebDAV door", () => {
  it("advertises Class 2 on OPTIONS without authentication", async () => {
    await withPod(RW, async ({ call }) => {
      const res = await call("OPTIONS", "/", { auth: false });
      expect(res.status).toBe(204);
      expect(res.headers.get("DAV")).toBe("1, 2");
    });
  });

  it("rejects a request with no app-password credentials", async () => {
    await withPod(RW, async ({ call }) => {
      const res = await call("PROPFIND", "/", {
        auth: false,
        headers: { depth: "0" },
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toContain("Basic");
    });
  });

  it("PUTs a Turtle resource and serves it back over GET", async () => {
    await withPod(RW, async ({ call }) => {
      const put = await call("PUT", "/note.ttl", {
        body: "<https://pod.example/note.ttl> <https://example/p> <https://example/o> .",
        headers: { "content-type": "text/turtle" },
      });
      expect(put.status).toBe(201);

      const get = await call("GET", "/note.ttl");
      expect(get.status).toBe(200);
      expect(get.headers.get("Content-Type")).toContain("text/turtle");
      expect(await get.text()).toContain("example/p");
    });
  });

  it("stores a generic-typed .ttl into the quad store via extension inference", async () => {
    await withPod(RW, async ({ call }) => {
      // Finder PUTs with application/octet-stream; inference routes it to RDF.
      await call("PUT", "/inferred.ttl", {
        body: "<https://pod.example/inferred.ttl> <https://example/a> <https://example/b> .",
        headers: { "content-type": "application/octet-stream" },
      });
      const get = await call("GET", "/inferred.ttl");
      expect(get.headers.get("Content-Type")).toContain("text/turtle");
      expect(await get.text()).toContain("example/a");
    });
  });

  it("lists a container's children at Depth 1", async () => {
    await withPod(RW, async ({ call }) => {
      await call("PUT", "/a.txt", { body: "alpha" });
      const res = await call("PROPFIND", "/", { headers: { depth: "1" } });
      expect(res.status).toBe(207);
      const body = await res.text();
      expect(body).toContain("<D:multistatus");
      expect(body).toContain("/a.txt");
    });
  });

  it("never resolves a forged cross-origin ldp:contains quad to a spoofed child path (#337)", async () => {
    await withPod(RW, async ({ call, baseUrl }) => {
      await call("PUT", "/a.txt", { body: "alpha" });

      // Simulate a forged cross-origin `ldp:contains` triple landing in the
      // container's quads — regardless of how it gets there, `listChildren`'s
      // origin check must never resolve it to a same-origin-looking path via
      // a naive string-prefix match (`baseUrl` + ".attacker.com" also starts
      // with `baseUrl`'s characters). To make this a real discriminating
      // test (not just "nothing to find either way"), a resource is created
      // at the exact key a buggy prefix-match slice would have produced —
      // pre-fix this would list; post-fix `toPath` excludes it before ever
      // reaching a store lookup.
      const collidingKey = ".attacker.com/evil";
      const stub = testEnv.POD.get(testEnv.POD.idFromName(baseUrl));
      await runInDurableObject(stub, (_instance, state) => {
        const store = createStore(state, testEnv);
        store.writeQuads(collidingKey, [
          {
            subject: { termType: "NamedNode", value: "tag:test" },
            predicate: { termType: "NamedNode", value: "tag:marker" },
            object: {
              termType: "Literal",
              value: "spoofed",
              datatype: "http://www.w3.org/2001/XMLSchema#string",
            },
            graph: { termType: "DefaultGraph", value: "" },
          },
        ]);
        const existing = store.readQuads("/");
        store.writeQuads("/", [
          ...existing,
          {
            subject: { termType: "NamedNode", value: `${baseUrl}/` },
            predicate: {
              termType: "NamedNode",
              value: "http://www.w3.org/ns/ldp#contains",
            },
            object: {
              termType: "NamedNode",
              value: `${baseUrl}${collidingKey}`,
            },
            graph: { termType: "DefaultGraph", value: "" },
          },
        ]);
      });

      const res = await call("PROPFIND", "/", { headers: { depth: "1" } });
      expect(res.status).toBe(207);
      const body = await res.text();
      expect(body).toContain("/a.txt");
      expect(body).not.toContain("attacker.com");
    });
  });

  it("reports real getcontentlength and getlastmodified in PROPFIND", async () => {
    await withPod(RW, async ({ call }) => {
      await call("PUT", "/sized.bin", {
        body: "12345",
        headers: { "content-type": "application/octet-stream" },
      });
      const res = await call("PROPFIND", "/sized.bin", {
        headers: { depth: "0" },
      });
      const body = await res.text();
      // The store now tracks byte size + mtime, so these are real, not stand-ins.
      expect(body).toContain("<D:getcontentlength>5</D:getcontentlength>");
      expect(body).toContain("<D:getlastmodified>");
      expect(body).not.toContain("01 Jan 1970");
    });
  });

  it("creates a collection with MKCOL and refuses a duplicate", async () => {
    await withPod(RW, async ({ call }) => {
      expect((await call("MKCOL", "/docs")).status).toBe(201);
      expect((await call("MKCOL", "/docs")).status).toBe(405);
    });
  });

  // litmus `mkcol_no_parent` / `put_no_parent`: unlike the LDP door (which
  // auto-vivifies missing ancestor containers), the WebDAV door must 409
  // rather than silently create the intermediate collection.
  it("409s a MKCOL/PUT whose immediate parent collection doesn't exist", async () => {
    await withPod(RW, async ({ call }) => {
      expect((await call("MKCOL", "/missing/child")).status).toBe(409);
      expect(
        (await call("PUT", "/missing/child.txt", { body: "x" })).status,
      ).toBe(409);
    });
  });

  // litmus `mkcol_over_plain`: MKCOL naming an existing plain resource must
  // refuse, not create a same-named collection alongside it.
  it("405s a MKCOL over an existing plain resource", async () => {
    await withPod(RW, async ({ call }) => {
      await call("PUT", "/plain.txt", { body: "x" });
      expect((await call("MKCOL", "/plain.txt")).status).toBe(405);
    });
  });

  it("locks a resource, blocks an unkeyed write (423), then admits the keyed one", async () => {
    await withPod(RW, async ({ call }) => {
      await call("PUT", "/doc.txt", { body: "v1" });
      const lock = await call("LOCK", "/doc.txt", {
        headers: { depth: "0", timeout: "Second-300" },
        body: LOCKINFO,
      });
      expect(lock.status).toBe(200);
      const token = lock.headers.get("Lock-Token")?.replace(/^<|>$/g, "");
      expect(token).toMatch(/^opaquelocktoken:/);

      expect((await call("PUT", "/doc.txt", { body: "v2" })).status).toBe(423);
      expect(
        (
          await call("PUT", "/doc.txt", {
            body: "v2",
            headers: { if: `(<${token}>)` },
          })
        ).status,
      ).toBe(204);

      expect(
        (
          await call("UNLOCK", "/doc.txt", {
            headers: { "lock-token": `<${token}>` },
          })
        ).status,
      ).toBe(204);
      expect((await call("PUT", "/doc.txt", { body: "v3" })).status).toBe(204);
    });
  });

  it.each(["application/octet-stream", "text/turtle"])(
    "keeps a file that another client locked during a slow PUT of %s",
    async (type) => {
      await withPod(RW, async ({ call }) => {
        const old = "<https://a.example/s> <https://a.example/p> <x:old> .";
        const headers = { "content-type": type };
        await call("PUT", "/slow.ttl", { body: old, headers });

        const { readable, writable } = new TransformStream();
        const writer = writable.getWriter();
        const text = new TextEncoder();
        const slow = call("PUT", "/slow.ttl", { body: readable, headers });
        // The pod reads the first part, then waits for the rest.
        await writer.write(text.encode("<https://a.example/s> "));
        const lock = await call("LOCK", "/slow.ttl", {
          headers: { depth: "0" },
          body: LOCKINFO,
        });
        expect(lock.status).toBe(200);
        await writer.write(text.encode("<https://a.example/p> <x:new> ."));
        await writer.close();

        expect((await slow).status).toBe(423);
        expect(await (await call("GET", "/slow.ttl")).text()).toContain(
          "x:old",
        );
      });
    },
  );

  it("stops a slow PUT whose file went away, when the collection is locked", async () => {
    await withPod(RW, async ({ call, baseUrl }) => {
      await call("MKCOL", "/box");
      await call("PUT", "/box/a.ttl", { body: "" });
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const text = new TextEncoder();
      const slow = call("PUT", "/box/a.ttl", { body: readable });
      await writer.write(text.encode("<https://a.example/s> "));

      const lock = await call("LOCK", "/box/", {
        headers: { depth: "0" },
        body: LOCKINFO,
      });
      const token = lock.headers.get("lock-token")!;
      const headers = { if: `<${baseUrl}/box/> (${token})` };
      expect((await call("DELETE", "/box/a.ttl", { headers })).status).toBe(
        204,
      );
      await writer.write(text.encode("<https://a.example/p> <x:new> ."));
      await writer.close();

      expect((await slow).status).toBe(423);
      expect((await call("GET", "/box/a.ttl")).status).toBe(404);
    });
  });

  it("stops a slow PUT whose collection went away", async () => {
    await withPod(RW, async ({ call }) => {
      for (const path of ["/box", "/box/sub"]) await call("MKCOL", path);
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const text = new TextEncoder();
      const slow = call("PUT", "/box/sub/a.ttl", { body: readable });
      await writer.write(text.encode("<https://a.example/s> "));
      expect((await call("DELETE", "/box/sub/")).status).toBe(204);
      await call("LOCK", "/box/", { headers: { depth: "0" }, body: LOCKINFO });
      await writer.write(text.encode("<https://a.example/p> <x:new> ."));
      await writer.close();

      expect((await slow).status).toBe(409);
      expect((await call("GET", "/box/sub/a.ttl")).status).toBe(404);
      const list = await call("PROPFIND", "/box/", { headers: { depth: "1" } });
      expect(await list.text()).not.toContain("/box/sub/");
    });
  });

  it("takes the locks of a deleted or moved resource away", async () => {
    await withPod(RW, async ({ call, baseUrl }) => {
      const locked = async (path: string) => {
        await call("PUT", path, { body: "x" });
        const res = await call("LOCK", path, {
          headers: { depth: "0" },
          body: LOCKINFO,
        });
        return { if: `(${res.headers.get("lock-token")!})` };
      };
      const headers = await locked("/a.txt");
      expect((await call("DELETE", "/a.txt", { headers })).status).toBe(204);
      expect((await call("PUT", "/a.txt", { body: "y" })).status).toBe(201);

      const move = {
        ...(await locked("/b.txt")),
        destination: `${baseUrl}/c.txt`,
      };
      expect((await call("MOVE", "/b.txt", { headers: move })).status).toBe(
        201,
      );
      expect((await call("PUT", "/b.txt", { body: "y" })).status).toBe(201);
      expect((await call("PUT", "/c.txt", { body: "y" })).status).toBe(204);
    });
  });

  it.each(["COPY", "MOVE"])(
    "takes the locks of the members away that a %s overwrites",
    async (method) => {
      await withPod(RW, async ({ call, baseUrl }) => {
        for (const dir of ["/src", "/dst"]) await call("MKCOL", dir);
        await call("PUT", "/dst/a.txt", { body: "x" });
        const token = async (path: string) => {
          const res = await call("LOCK", path, {
            headers: { depth: "0" },
            body: LOCKINFO,
          });
          return res.headers.get("lock-token")!;
        };
        const member = await token("/dst/a.txt");
        const own = await token("/dst/");
        const tagged = `<${baseUrl}/dst/a.txt> (${member}) <${baseUrl}/dst/> (${own})`;
        const over = await call(method, "/src/", {
          headers: { destination: `${baseUrl}/dst/`, if: tagged },
        });
        expect(over.status).toBe(204);
        const headers = { if: `<${baseUrl}/dst/> (${own})` };
        expect(
          (await call("PUT", "/dst/a.txt", { body: "y", headers })).status,
        ).toBe(201);
        // The holder of the lock on the destination still has it.
        expect((await call("DELETE", "/dst/")).status).toBe(423);
      });
    },
  );

  it("keeps a file that a client locked during a slow Solid PUT", async () => {
    await withPod(RW, async ({ call, baseUrl }) => {
      await call("PUT", "/slow.txt", { body: "old" });
      const { readable, writable } = new TransformStream();
      const writer = writable.getWriter();
      const text = new TextEncoder();
      const slow = testEnv.POD.get(testEnv.POD.idFromName(baseUrl)).fetch(
        `${baseUrl}/slow.txt`,
        {
          method: "PUT",
          body: readable,
          headers: {
            "content-type": "text/plain",
            [INTERNAL_HEADERS.config]: JSON.stringify({ owners: [OWNER] }),
            [INTERNAL_HEADERS.webid]: OWNER,
            [INTERNAL_HEADERS.jti]: crypto.randomUUID(),
          },
        },
      );
      await writer.write(text.encode("new "));
      const lock = await call("LOCK", "/slow.txt", {
        headers: { depth: "0" },
        body: LOCKINFO,
      });
      expect(lock.status).toBe(200);
      // Not awaited: a pod that refused the write already reads no more.
      const sent = [writer.write(text.encode("text")), writer.close()];
      void Promise.allSettled(sent);

      expect((await slow).status).toBe(423);
      expect(await (await call("GET", "/slow.txt")).text()).toBe("old");
    });
  });

  it("deletes a resource and protects the storage root", async () => {
    await withPod(RW, async ({ call }) => {
      await call("PUT", "/gone.txt", { body: "x" });
      expect((await call("DELETE", "/gone.txt")).status).toBe(204);
      expect((await call("GET", "/gone.txt")).status).toBe(404);
      // The storage root container is undeletable on the WebDAV door too.
      expect((await call("DELETE", "/")).status).toBe(405);
    });
  });

  // litmus `delete_null`: DELETE on a resource that never existed must 404.
  it("404s a DELETE of a resource that never existed", async () => {
    await withPod(RW, async ({ call }) => {
      expect((await call("DELETE", "/never.txt")).status).toBe(404);
    });
  });

  // RFC 4918 §9.6.1: DELETE on a collection acts as if `Depth: infinity` —
  // the whole subtree is removed, unlike the Solid door, which keeps LDP's
  // refuse-on-non-empty semantics. litmus depends on this: every group's
  // `begin` DELETEs a leftover `/litmus/` (ignoring the status) and then
  // MKCOLs it fresh, so a 409-on-non-empty door 405s the MKCOL and wedges
  // `copymove`/`props`/`locks` before they start.
  it("deletes a non-empty collection recursively and frees the name for MKCOL", async () => {
    await withPod(RW, async ({ call }) => {
      expect((await call("MKCOL", "/litmus")).status).toBe(201);
      await call("PUT", "/litmus/res", { body: "x" });
      expect((await call("MKCOL", "/litmus/sub")).status).toBe(201);
      await call("PUT", "/litmus/sub/deep.txt", { body: "y" });

      expect((await call("DELETE", "/litmus/")).status).toBe(204);
      expect((await call("GET", "/litmus/res")).status).toBe(404);
      expect((await call("GET", "/litmus/sub/deep.txt")).status).toBe(404);

      // litmus `begin`'s DELETE-then-MKCOL: the name is reusable afterwards.
      expect((await call("MKCOL", "/litmus")).status).toBe(201);
    });
  });

  it("refuses a write outside a read-only app-password scope", async () => {
    await withPod({ modes: ["read"] }, async ({ call }) => {
      expect((await call("PUT", "/ro.txt", { body: "x" })).status).toBe(403);
    });
  });

  it("streams a PUT larger than the inline ceiling instead of failing 411", async () => {
    const baseUrl = freshBase();
    const cred = await mintCredential(baseUrl, RW);
    const basic = `Basic ${btoa(`${cred.username}:${cred.secret}`)}`;
    // A tiny inline ceiling forces the size-routing path; the declared
    // Content-Length must let the body stream to R2 rather than 411.
    const handler = createSolidPodWebdav({
      baseUrl,
      owner: OWNER,
      maxInlineBytes: 8,
    });
    const body = "x".repeat(64);
    const put = await handler(
      new Request(`${baseUrl}/big.bin`, {
        method: "PUT",
        headers: {
          authorization: basic,
          "content-type": "application/octet-stream",
          "content-length": "64",
        },
        body,
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(put.status).toBe(201);
    const get = await handler(
      new Request(`${baseUrl}/big.bin`, {
        method: "GET",
        headers: { authorization: basic },
      }),
      testEnv,
      createExecutionContext(),
    );
    expect(await get.text()).toBe(body);
  });

  it("COPYs a resource, leaving the source, and MOVEs another, dropping it", async () => {
    await withPod(RW, async ({ call, baseUrl }) => {
      await call("PUT", "/src.txt", { body: "data" });
      const copy = await call("COPY", "/src.txt", {
        headers: { destination: `${baseUrl}/copy.txt` },
      });
      expect(copy.status).toBe(201);
      expect((await call("GET", "/src.txt")).status).toBe(200);
      expect(await (await call("GET", "/copy.txt")).text()).toBe("data");

      const move = await call("MOVE", "/src.txt", {
        headers: { destination: `${baseUrl}/moved.txt` },
      });
      expect(move.status).toBe(201);
      expect((await call("GET", "/src.txt")).status).toBe(404);
      expect(await (await call("GET", "/moved.txt")).text()).toBe("data");
    });
  });

  // litmus copymove `copy_nodestcoll`/RFC 4918 §9.8.5/§9.9.4: COPY/MOVE onto
  // a destination whose immediate parent collection doesn't exist must 409.
  it("409s a COPY/MOVE whose destination's parent collection doesn't exist", async () => {
    await withPod(RW, async ({ call, baseUrl }) => {
      await call("PUT", "/src.txt", { body: "data" });
      const copy = await call("COPY", "/src.txt", {
        headers: { destination: `${baseUrl}/missing/copy.txt` },
      });
      expect(copy.status).toBe(409);

      await call("PUT", "/src2.txt", { body: "data" });
      const move = await call("MOVE", "/src2.txt", {
        headers: { destination: `${baseUrl}/missing/moved.txt` },
      });
      expect(move.status).toBe(409);
    });
  });

  it("COPYs a collection and its children (Depth: infinity)", async () => {
    await withPod(RW, async ({ call, baseUrl }) => {
      await call("MKCOL", "/box");
      await call("PUT", "/box/a.txt", { body: "alpha" });
      await call("PUT", "/box/b.txt", { body: "beta" });
      const copy = await call("COPY", "/box/", {
        headers: { destination: `${baseUrl}/clone/` },
      });
      expect(copy.status).toBe(201);
      expect(await (await call("GET", "/clone/a.txt")).text()).toBe("alpha");
      expect(await (await call("GET", "/clone/b.txt")).text()).toBe("beta");
      // The source collection is untouched by a COPY.
      expect(await (await call("GET", "/box/a.txt")).text()).toBe("alpha");
      // The copied container lists its own (new) members.
      const propfind = await call("PROPFIND", "/clone/", {
        headers: { depth: "1" },
      });
      const body = await propfind.text();
      expect(body).toContain("/clone/a.txt");
      expect(body).toContain("/clone/b.txt");
    });
  });

  it("normalizes a collection destination that omits the trailing slash", async () => {
    await withPod(RW, async ({ call, baseUrl }) => {
      await call("MKCOL", "/box");
      await call("PUT", "/box/a.txt", { body: "alpha" });
      // Destination `/clone` (no slash) for a collection source must be treated
      // as `/clone/` so child keys are not corrupted into `/clonea.txt`.
      const copy = await call("COPY", "/box/", {
        headers: { destination: `${baseUrl}/clone` },
      });
      expect(copy.status).toBe(201);
      expect(await (await call("GET", "/clone/a.txt")).text()).toBe("alpha");
      expect((await call("GET", "/clonea.txt")).status).toBe(404);
    });
  });

  it.each(["COPY", "MOVE"])(
    "leaves both collections as they were when a %s fails in the middle",
    async (method) => {
      await withPod(RW, async ({ call, baseUrl }) => {
        await call("MKCOL", "/new/");
        for (const name of ["a", "b", "c"]) {
          await call("PUT", `/new/${name}.txt`, { body: `new ${name}` });
        }
        await call("MKCOL", "/old/");
        await call("PUT", "/old/b.txt", { body: "old b" });
        await call("PUT", "/old/z.txt", { body: "old z" });

        const stub = testEnv.POD.get(testEnv.POD.idFromName(baseUrl));
        const sql = (statement: string) =>
          runInDurableObject(stub, (_instance, state) => {
            state.storage.sql.exec(statement);
          });
        await sql(
          `CREATE TRIGGER stop BEFORE INSERT ON resources
             WHEN NEW.key = '/old/c.txt' BEGIN SELECT RAISE(ABORT, 'stop'); END`,
        );
        const overwrite = () =>
          call(method, "/new/", {
            headers: { destination: `${baseUrl}/old/` },
          });
        expect((await overwrite()).status).toBe(500);
        const list = async (path: string) =>
          (
            await (
              await call("PROPFIND", path, { headers: { depth: "1" } })
            ).text()
          ).match(/[abcz]\.txt(?=<\/D:href>)/g);
        expect(await list("/old/")).toEqual(["b.txt", "z.txt"]);
        expect(await list("/new/")).toEqual(["a.txt", "b.txt", "c.txt"]);
        expect(await (await call("GET", "/old/b.txt")).text()).toBe("old b");

        await sql("DROP TRIGGER stop");
        expect((await overwrite()).status).toBe(204);
        expect(await list("/old/")).toEqual(["a.txt", "b.txt", "c.txt"]);
        expect(await (await call("GET", "/old/b.txt")).text()).toBe("new b");
      });
    },
  );

  it("MOVEs a collection subtree and drops the source", async () => {
    await withPod(RW, async ({ call, baseUrl }) => {
      await call("MKCOL", "/old");
      await call("PUT", "/old/file.txt", { body: "x" });
      const move = await call("MOVE", "/old/", {
        headers: { destination: `${baseUrl}/new/` },
      });
      expect(move.status).toBe(201);
      expect(await (await call("GET", "/new/file.txt")).text()).toBe("x");
      expect((await call("GET", "/old/file.txt")).status).toBe(404);
    });
  });

  describe("a MOVE and the auxiliary resources", () => {
    const BOB = "https://bob.example/profile#me";
    const CAROL = "https://carol.example/profile#me";
    /** Send a Solid request to the pod as `webid`. */
    const solid = async (
      baseUrl: string,
      webid: string,
      method: string,
      path: string,
      body?: string,
    ) => {
      const response = await testEnv.POD.get(
        testEnv.POD.idFromName(baseUrl),
      ).fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          "content-type": "text/turtle",
          [INTERNAL_HEADERS.config]: JSON.stringify({ owners: [OWNER] }),
          [INTERNAL_HEADERS.webid]: webid,
          [INTERNAL_HEADERS.jti]: crypto.randomUUID(),
        },
        ...(body === undefined ? {} : { body }),
      });
      await response.arrayBuffer();
      return response.status;
    };
    const acl = (iri: string, agent: string) =>
      `@prefix acl: <http://www.w3.org/ns/auth/acl#> .
<#r> a acl:Authorization ; acl:agent <${agent}> ; acl:mode acl:Read ;
  acl:accessTo <${iri}> ${iri.endsWith("/") ? `; acl:default <${iri}> ` : ""}.`;

    it("keeps the rules of a collection and of its members", async () => {
      await withPod(RW, async ({ call, baseUrl }) => {
        const put = (path: string, body: string) =>
          solid(baseUrl, OWNER, "PUT", path, body);
        const bob = (path: string) => solid(baseUrl, BOB, "GET", path);
        await put("/.acl", acl(`${baseUrl}/`, BOB));
        await call("MKCOL", "/old");
        await call("MKCOL", "/old/shared");
        await put("/old/a", "");
        await put("/old/b", "");
        await put("/old/shared/c", "");
        await put("/old/.acl", acl(`${baseUrl}/old/`, OWNER));
        await put("/old/b.acl", acl(`${baseUrl}/old/b`, BOB));
        await put("/old/shared/.acl", acl(`${baseUrl}/old/shared/`, BOB));
        const read = async (dir: string) =>
          Promise.all([`${dir}a`, `${dir}b`, `${dir}shared/c`].map(bob));
        expect(await read("/old/")).toEqual([403, 200, 200]);

        const move = await call("MOVE", "/old/", {
          headers: { destination: `${baseUrl}/new/` },
        });
        expect(move.status).toBe(201);
        expect(await read("/new/")).toEqual([403, 200, 200]);
        expect(await solid(baseUrl, OWNER, "GET", "/old/.acl")).toBe(404);
      });
    });

    it("keeps the rules of a file at both names, as an editor saves", async () => {
      await withPod(RW, async ({ call, baseUrl }) => {
        const bob = (path: string) => solid(baseUrl, BOB, "GET", path);
        const move = async (from: string, to: string) => {
          const headers = { destination: `${baseUrl}${to}` };
          const { status } = await call("MOVE", from, { headers });
          expect(status).toBe(201);
        };
        await solid(baseUrl, OWNER, "PUT", "/.acl", acl(`${baseUrl}/`, BOB));
        await call("PUT", "/doc.txt", { body: "old" });
        const rules = acl(`${baseUrl}/doc.txt`, OWNER);
        await solid(baseUrl, OWNER, "PUT", "/doc.txt.acl", rules);
        await call("PUT", "/tmp.txt", { body: "new" });
        expect(await bob("/doc.txt")).toBe(403);
        expect(await bob("/tmp.txt")).toBe(200);

        await move("/doc.txt", "/doc.bak");
        await move("/tmp.txt", "/doc.txt");
        expect(await bob("/doc.bak")).toBe(403);
        expect(await bob("/doc.txt")).toBe(403);
      });
    });

    it("does not bring rules back that the owner deleted", async () => {
      await withPod(RW, async ({ call, baseUrl }) => {
        const bob = (path: string) => solid(baseUrl, BOB, "GET", path);
        const move = async (from: string, to: string) => {
          const headers = { destination: `${baseUrl}${to}` };
          expect((await call("MOVE", from, { headers })).ok).toBe(true);
        };
        const save = async (text: string) => {
          await call("PUT", "/tmp.txt", { body: text });
          await move("/doc.txt", "/doc.bak");
          await move("/tmp.txt", "/doc.txt");
        };
        const open = (path: string) =>
          solid(
            baseUrl,
            OWNER,
            "PUT",
            `${path}.acl`,
            acl(`${baseUrl}${path}`, BOB),
          );
        await solid(baseUrl, OWNER, "PUT", "/.acl", acl(`${baseUrl}/`, OWNER));
        await call("PUT", "/doc.txt", { body: "1" });
        await open("/doc.txt");
        await save("2");
        expect(await bob("/doc.txt")).toBe(200);
        expect(await bob("/doc.bak")).toBe(200);

        await solid(baseUrl, OWNER, "DELETE", "/doc.txt.acl");
        await save("3");
        expect(await bob("/doc.txt")).toBe(403);
        expect(await bob("/doc.bak")).toBe(403);

        // The same after a move forth and back.
        await open("/doc.txt");
        await move("/doc.txt", "/other.txt");
        await solid(baseUrl, OWNER, "DELETE", "/other.txt.acl");
        await move("/other.txt", "/doc.txt");
        expect(await bob("/doc.txt")).toBe(403);

        // Rules that the owner wrote for the name itself stay.
        await open("/doc.bak");
        await save("4");
        expect(await bob("/doc.bak")).toBe(200);
      });
    });

    it.each(["Solid", "WebDAV"])(
      "keeps the rules of a file after a %s DELETE at its other name",
      async (door) => {
        await withPod(RW, async ({ call, baseUrl }) => {
          const move = async (from: string, to: string) => {
            const headers = { destination: `${baseUrl}${to}` };
            expect((await call("MOVE", from, { headers })).ok).toBe(true);
          };
          await call("MKCOL", "/old");
          await solid(baseUrl, OWNER, "PUT", "/.acl", acl(`${baseUrl}/`, BOB));
          await call("PUT", "/doc.txt", { body: "1" });
          const rules = acl(`${baseUrl}/doc.txt`, OWNER);
          await solid(baseUrl, OWNER, "PUT", "/doc.txt.acl", rules);

          for (const [name, remove] of [
            ["/doc.bak", "/doc.bak"],
            ["/old/doc", door === "Solid" ? "/old/doc" : "/old/"],
          ] as const) {
            await move("/doc.txt", name);
            await call("PUT", "/doc.txt", { body: "2" });
            if (door === "Solid") {
              await solid(baseUrl, OWNER, "DELETE", remove);
            } else await call("DELETE", remove);
            // Another file, which never had rules.
            await call("MKCOL", "/old");
            await call("PUT", name, { body: "3" });
            await move(name, "/doc.txt");
            expect(await solid(baseUrl, BOB, "GET", "/doc.txt")).toBe(403);
          }
        });
      },
    );

    it.each([
      ["a Solid DELETE", "DELETE", "/secret.txt"],
      ["a DELETE", "DELETE", "/secret.txt"],
      ["a DELETE", "DELETE", "/secret/"],
      ["a MOVE", "MOVE", "/secret/"],
    ])(
      "tells only who could read it about %s (%s %s)",
      async (name, method, path) => {
        await withPod(RW, async ({ call, baseUrl }) => {
          const put = (at: string, agent: string) =>
            solid(baseUrl, OWNER, "PUT", `${at}.acl`, acl(baseUrl + at, agent));
          await put("/", BOB);
          await (path.endsWith("/")
            ? call("MKCOL", path)
            : call("PUT", path, { body: "x" }));
          await put(path, CAROL);
          const events = await Promise.all(
            [BOB, CAROL].map(async (webid) => {
              const { webSocket } = await testEnv.POD.get(
                testEnv.POD.idFromName(baseUrl),
              ).fetch(`${baseUrl}/`, {
                headers: {
                  upgrade: "websocket",
                  [INTERNAL_HEADERS.config]: JSON.stringify({
                    owners: [OWNER],
                  }),
                  [INTERNAL_HEADERS.webid]: webid,
                },
              });
              const received: string[] = [];
              webSocket!.accept();
              webSocket!.addEventListener("message", ({ data }) => {
                const { type, object } = JSON.parse(String(data)) as {
                  type: string;
                  object: string;
                };
                if (object === baseUrl + path) received.push(type);
              });
              return received;
            }),
          );
          if (name === "a Solid DELETE") {
            expect(await solid(baseUrl, OWNER, method, path)).toBe(204);
          } else {
            const headers = { destination: `${baseUrl}/other/` };
            expect((await call(method, path, { headers })).ok).toBe(true);
          }
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(events).toEqual([[], ["Delete"]]);
        });
      },
    );

    it("carries the metadata, and leaves a WebID as it is", async () => {
      await withPod(RW, async ({ call, baseUrl }) => {
        const me = `${baseUrl}/me/card#me`;
        await call("MKCOL", "/me");
        await solid(
          baseUrl,
          OWNER,
          "PUT",
          "/me/.acl",
          acl(`${baseUrl}/me/`, me),
        );
        const meta = `<./> <x:maker> <./card#me> . <./card#me> <x:is> <./> .`;
        await solid(baseUrl, OWNER, "PUT", "/me/.meta", meta);
        await call("MOVE", "/me/", {
          headers: { destination: `${baseUrl}/you/` },
        });
        expect(await solid(baseUrl, me, "GET", "/you/")).toBe(200);
        const stub = testEnv.POD.get(testEnv.POD.idFromName(baseUrl));
        const links = await runInDurableObject(stub, (_instance, state) =>
          createStore(state, testEnv)
            .readQuads("/you/.meta")
            .map((quad) => [quad.subject.value, quad.object.value]),
        );
        expect(links).toHaveLength(2);
        expect(links).toContainEqual([`${baseUrl}/you/`, me]);
        expect(links).toContainEqual([me, `${baseUrl}/you/`]);
      });
    });
  });

  it("DELETEs and MOVEs only the collection with the same letter case", async () => {
    await withPod(RW, async ({ call, baseUrl }) => {
      const text = async (path: string) => {
        const response = await call("GET", path);
        return response.status === 200 ? await response.text() : null;
      };
      for (const dir of ["/Work", "/work", "/Photos"]) {
        await call("MKCOL", dir);
        await call("PUT", `${dir}/a.txt`, { body: dir });
      }
      expect((await call("DELETE", "/Work/")).status).toBe(204);
      expect(await text("/Work/a.txt")).toBeNull();
      expect(await text("/work/a.txt")).toBe("/work");

      const rename = await call("MOVE", "/Photos/", {
        headers: { destination: `${baseUrl}/photos/` },
      });
      expect(rename.status).toBe(201);
      expect(await text("/photos/a.txt")).toBe("/Photos");
      expect(await text("/Photos/a.txt")).toBeNull();
    });
  });

  it("DELETEs a collection with a long path, and its members", async () => {
    await withPod(RW, async ({ call }) => {
      const dir = `/${"long-name-".repeat(8)}`;
      await call("MKCOL", dir);
      await call("PUT", `${dir}/a.txt`, { body: "a" });
      expect((await call("DELETE", `${dir}/`)).status).toBe(204);
      expect((await call("GET", `${dir}/a.txt`)).status).toBe(404);
    });
  });

  it("409s a COPY/MOVE that would replace a collection with its own member", async () => {
    await withPod(RW, async ({ call, baseUrl }) => {
      await call("MKCOL", "/a");
      await call("MKCOL", "/a/a");
      await call("PUT", "/a/f.txt", { body: "f" });
      await call("PUT", "/a/a/g.txt", { body: "g" });
      for (const [method, from, to] of [
        ["COPY", "/a/f.txt", "/"],
        ["COPY", "/a/f.txt", "/a/"],
        ["MOVE", "/a/a/", "/a/"],
        ["MOVE", "/a/a/", "/"],
      ] as const) {
        const response = await call(method, from, {
          headers: { destination: `${baseUrl}${to}` },
        });
        expect([method, from, to, response.status]).toEqual([
          method,
          from,
          to,
          409,
        ]);
      }
      expect(await (await call("GET", "/a/f.txt")).text()).toBe("f");
      expect(await (await call("GET", "/a/a/g.txt")).text()).toBe("g");
    });
  });

  it("refuses to overwrite without Overwrite, and refuses MOVE of the root", async () => {
    await withPod(RW, async ({ call, baseUrl }) => {
      await call("PUT", "/one.txt", { body: "1" });
      await call("PUT", "/two.txt", { body: "2" });
      const noOverwrite = await call("COPY", "/one.txt", {
        headers: { destination: `${baseUrl}/two.txt`, overwrite: "F" },
      });
      expect(noOverwrite.status).toBe(412);
      // The storage root is immovable.
      expect(
        (await call("MOVE", "/", { headers: { destination: `${baseUrl}/x/` } }))
          .status,
      ).toBe(405);
    });
  });
});

describe("@dwk/solid-pod WebDAV door — access rules", () => {
  const FRIEND = "https://friend.example/profile#me";

  /** The pod's Solid door: how `FRIEND` and the owner see the same files. */
  function solidDoor(baseUrl: string) {
    const stub = testEnv.POD.get(testEnv.POD.idFromName(baseUrl));
    const send = (method: string, path: string, webid: string, body?: string) =>
      stub.fetch(
        new Request(`${baseUrl}${path}`, {
          method,
          headers: {
            [INTERNAL_HEADERS.config]: JSON.stringify({ owners: [OWNER] }),
            [INTERNAL_HEADERS.webid]: webid,
            [INTERNAL_HEADERS.jti]: crypto.randomUUID(),
            "content-type": "text/turtle",
          },
          ...(body === undefined ? {} : { body }),
        }),
      );
    return {
      /** `FRIEND` can read `target`, or nobody but the owner can. */
      rule: async (path: string, target: string, isOpen: boolean) => {
        const res = await send(
          "PUT",
          path,
          OWNER,
          `@prefix acl: <http://www.w3.org/ns/auth/acl#> .
<#rule> a acl:Authorization ; acl:mode acl:Read ;
  acl:agent <${isOpen ? FRIEND : OWNER}> ;
  acl:accessTo <${baseUrl}${target}> ; acl:default <${baseUrl}${target}> .`,
        );
        expect(res.status).toBe(201);
      },
      friend: async (path: string) => (await send("GET", path, FRIEND)).status,
      acl: async (path: string) => (await send("GET", path, OWNER)).text(),
      remove: (path: string) => send("DELETE", path, OWNER),
    };
  }

  /** `/open/`, which `FRIEND` can read, with a folder and a file that they can't. */
  async function withRules(
    fn: (c: Caller, door: ReturnType<typeof solidDoor>) => Promise<void>,
  ): Promise<void> {
    await withPod(RW, async (caller) => {
      const { call, baseUrl } = caller;
      const door = solidDoor(baseUrl);
      await call("MKCOL", "/open/");
      await call("MKCOL", "/open/diary/");
      await call("PUT", "/open/diary/1.txt", { body: "private" });
      await call("PUT", "/open/note.txt", { body: "private" });
      await call("PUT", "/open/free.txt", { body: "for all" });
      await door.rule("/open/.acl", "/open/", true);
      await door.rule("/open/diary/.acl", "/open/diary/", false);
      await door.rule("/open/note.txt.acl", "/open/note.txt", false);
      expect(await door.friend("/open/free.txt")).toBe(200);
      expect(await door.friend("/open/diary/1.txt")).toBe(403);
      expect(await door.friend("/open/note.txt")).toBe(403);
      await fn(caller, door);
    });
  }

  const to = (baseUrl: string, path: string) => ({
    headers: { destination: `${baseUrl}${path}` },
  });

  it("keeps the rules of a destination that is replaced", async () => {
    await withRules(async ({ call, baseUrl }, door) => {
      for (const method of ["COPY", "MOVE"]) {
        const res = await call(
          method,
          "/open/free.txt",
          to(baseUrl, "/open/note.txt"),
        );
        expect(res.status).toBe(204);
        expect(await door.friend("/open/note.txt")).toBe(403);
      }
      for (const method of ["COPY", "MOVE"]) {
        await call("MKCOL", "/open/album/");
        await call("PUT", "/open/album/1.txt", { body: "for all" });
        const res = await call(
          method,
          "/open/album/",
          to(baseUrl, "/open/diary/"),
        );
        expect(res.status).toBe(204);
        expect(await door.friend("/open/diary/1.txt")).toBe(403);
      }
    });
  });

  it("DELETEs the rules of a file with it", async () => {
    await withRules(async ({ call }, door) => {
      expect((await call("DELETE", "/open/note.txt")).status).toBe(204);
      await call("PUT", "/open/note.txt", { body: "for all" });
      expect(await door.friend("/open/note.txt")).toBe(200);
    });
  });

  it("copies and lists only what is directly in a collection", async () => {
    await withPod(RW, async ({ call, baseUrl }) => {
      await call("MKCOL", "/share/");
      await call("PUT", "/secret.txt", { body: "secret" });
      const stub = testEnv.POD.get(testEnv.POD.idFromName(baseUrl));
      const iri = (value: string) =>
        ({ termType: "NamedNode", value }) as const;
      await runInDurableObject(stub, (_instance, state) => {
        const store = createStore(state, testEnv);
        store.patchQuads("/share/", {
          deletes: [],
          inserts: ["/secret.txt", "/share/"].map((child) => ({
            subject: iri(`${baseUrl}/share/`),
            predicate: iri("http://www.w3.org/ns/ldp#contains"),
            object: iri(`${baseUrl}${child}`),
            graph: { termType: "DefaultGraph", value: "" } as const,
          })),
        });
      });
      const list = await call("PROPFIND", "/share/", {
        headers: { depth: "1" },
      });
      expect(await list.text()).not.toContain("secret");
      const res = await call("COPY", "/share/", to(baseUrl, "/public/"));
      expect(res.status).toBe(201);
      const keys = await runInDurableObject(stub, (_instance, state) =>
        createStore(state, testEnv)
          .list("/public/")
          .map(({ key }) => key),
      );
      expect(keys).toEqual(["/public/"]);
    });
  });
});

describe("@dwk/solid-pod WebDAV door — dead properties (spec §4)", () => {
  const NS = "http://example.com/neon/litmus/";
  const PATCH =
    "<propertyupdate xmlns='DAV:'><set><prop>" +
    `<foo xmlns='${NS}'>bar</foo></prop></set></propertyupdate>`;
  const FIND = `<propfind xmlns='DAV:'><prop><foo xmlns='${NS}'/></prop></propfind>`;

  it("round-trips a PROPPATCHed dead property through PROPFIND", async () => {
    await withPod(RW, async ({ call }) => {
      await call("PUT", "/prop.txt", { body: "x" });
      const patch = await call("PROPPATCH", "/prop.txt", {
        body: PATCH,
        headers: { "content-type": "application/xml" },
      });
      expect(patch.status).toBe(207);
      expect(await patch.text()).toContain("HTTP/1.1 200 OK");
      const find = await call("PROPFIND", "/prop.txt", {
        body: FIND,
        headers: { depth: "0", "content-type": "application/xml" },
      });
      const body = await find.text();
      expect(body).toContain("bar</x:foo>");
      expect(body).not.toContain("HTTP/1.1 404 Not Found");
    });
  });

  it("carries dead properties across COPY, keeping the source's", async () => {
    await withPod(RW, async ({ call, baseUrl }) => {
      await call("PUT", "/src.txt", { body: "x" });
      await call("PROPPATCH", "/src.txt", {
        body: PATCH,
        headers: { "content-type": "application/xml" },
      });
      const copy = await call("COPY", "/src.txt", {
        headers: { destination: `${baseUrl}/dst.txt` },
      });
      expect([201, 204]).toContain(copy.status);
      for (const path of ["/dst.txt", "/src.txt"]) {
        const find = await call("PROPFIND", path, {
          body: FIND,
          headers: { depth: "0", "content-type": "application/xml" },
        });
        expect(await find.text()).toContain("bar</x:foo>");
      }
    });
  });

  it("carries dead properties across MOVE (litmus propmove)", async () => {
    await withPod(RW, async ({ call, baseUrl }) => {
      await call("PUT", "/prop", { body: "x" });
      await call("PROPPATCH", "/prop", {
        body: PATCH,
        headers: { "content-type": "application/xml" },
      });
      const move = await call("MOVE", "/prop", {
        headers: { destination: `${baseUrl}/prop2` },
      });
      expect([201, 204]).toContain(move.status);
      const find = await call("PROPFIND", "/prop2", {
        body: FIND,
        headers: { depth: "0", "content-type": "application/xml" },
      });
      expect(await find.text()).toContain("bar</x:foo>");
    });
  });

  it("drops dead properties on WebDAV DELETE", async () => {
    await withPod(RW, async ({ call }) => {
      await call("PUT", "/gone.txt", { body: "x" });
      await call("PROPPATCH", "/gone.txt", {
        body: PATCH,
        headers: { "content-type": "application/xml" },
      });
      expect((await call("DELETE", "/gone.txt")).status).toBe(204);
      await call("PUT", "/gone.txt", { body: "fresh" });
      const find = await call("PROPFIND", "/gone.txt", {
        body: FIND,
        headers: { depth: "0", "content-type": "application/xml" },
      });
      expect(await find.text()).toContain("HTTP/1.1 404 Not Found");
    });
  });
});

describe("@dwk/solid-pod WebDAV door — a new pod", () => {
  it("shows its root as an empty collection before the first write", async () => {
    await withPod(RW, async ({ call }) => {
      const res = await call("PROPFIND", "/", { headers: { depth: "1" } });
      expect(res.status).toBe(207);
      const body = await res.text();
      expect(body.match(/<D:response>/g)).toHaveLength(1);
      expect(body).toContain(
        "<D:resourcetype><D:collection/></D:resourcetype>",
      );
      // What a Finder asks for next.
      const lock = await call("LOCK", "/", {
        headers: { depth: "0" },
        body: LOCKINFO,
      });
      expect(lock.status).toBe(200);
      expect((await call("DELETE", "/")).status).toBe(405);
    });
  });
});

describe("@dwk/solid-pod WebDAV door — one pod, two doors", () => {
  const FRIEND = "https://friend.example/profile#me";

  /** A pod at `/pod` of a fresh host, and its WebDAV door for `webid`. */
  async function twoDoors(
    mountPath: string | undefined,
    { webid = OWNER, davOrigin }: { webid?: string; davOrigin?: string } = {},
  ) {
    const origin = freshBase();
    const config = {
      baseUrl: `${origin}/pod`,
      owner: OWNER,
      authenticate: () => ({
        webid: OWNER,
        jti: crypto.randomUUID(),
        jkt: "test",
      }),
    };
    const stub = testEnv.POD.get(testEnv.POD.idFromName(config.baseUrl));
    const { username, secret } = await runInDurableObject(
      stub,
      (_instance, state) =>
        new CredentialStore(state.storage.sql).mint({
          webid,
          label: "Finder",
          scope: RW,
          iterations: 1000,
        }),
    );
    const doors = {
      solid: [createSolidPod(config), origin],
      dav: [
        createSolidPodWebdav({
          ...config,
          ...(mountPath !== undefined ? { mountPath } : {}),
        }),
        davOrigin ?? origin,
      ],
    } as const;
    const at =
      (door: keyof typeof doors) =>
      (
        method: string,
        path: string,
        headers: Record<string, string> = {},
        body?: string,
      ) =>
        doors[door][0](
          new Request(`${doors[door][1]}${path}`, {
            method,
            headers: {
              ...(door === "dav"
                ? { authorization: `Basic ${btoa(`${username}:${secret}`)}` }
                : {}),
              ...headers,
            },
            ...(body !== undefined ? { body } : {}),
          }),
          testEnv,
          createExecutionContext(),
        );
    const names = async (path: string) => {
      const res = await at("dav")("PROPFIND", path, { depth: "1" });
      expect(res.status).toBe(207);
      return [...(await res.text()).matchAll(/<D:response><D:href>([^<]*)/g)]
        .map(([, href]) => href)
        .sort();
    };
    return { origin, solid: at("solid"), dav: at("dav"), names };
  }
  const TTL = { "content-type": "text/turtle" };
  const TXT = { "content-type": "text/plain" };

  it("finds the new, empty pod at both", async () => {
    const { solid, names } = await twoDoors("/dav");
    expect(await names("/dav/")).toEqual(["/dav/"]);
    const root = await solid("GET", "/pod/");
    expect(root.status).toBe(200);
    expect(await root.text()).toContain("BasicContainer");
  });

  it("shows a file of one door at the other", async () => {
    const { origin, solid, dav, names } = await twoDoors("/dav");
    expect((await solid("PUT", "/pod/app/n.txt", TXT, "app")).status).toBe(201);
    expect(await names("/dav/")).toEqual(["/dav/", "/dav/app/"]);
    expect(await names("/dav/app/")).toEqual(["/dav/app/", "/dav/app/n.txt"]);
    expect(await (await dav("GET", "/dav/app/n.txt")).text()).toBe("app");

    const relative = "<> <https://example/p> <#x> .";
    expect((await dav("PUT", "/dav/f.ttl", TTL, relative)).status).toBe(201);
    const turtle = await (await solid("GET", "/pod/f.ttl")).text();
    expect(turtle).toContain("https://example/p");
    expect(turtle).not.toContain("/dav/");
    const list = await (await solid("GET", "/pod/")).text();
    expect(list).toContain(`${origin}/pod/f.ttl`);
  });

  it.each(["100%.txt", "caf%E9.txt"])(
    "lists and opens a file whose name is not valid UTF-8: %s",
    async (name) => {
      const { solid, dav, names } = await twoDoors("/dav");
      expect((await solid("PUT", `/pod/${name}`, TXT, "app")).status).toBe(201);
      expect(await names("/dav/")).toEqual(["/dav/", `/dav/${name}`]);
      expect(await (await dav("GET", `/dav/${name}`)).text()).toBe("app");
    },
  );

  it("shares a lock between the doors", async () => {
    const { solid, dav } = await twoDoors("/dav");
    await dav("PUT", "/dav/f.txt", TXT, "old");
    const lock = await dav("LOCK", "/dav/f.txt", { depth: "0" }, LOCKINFO);
    expect(lock.status).toBe(200);
    expect((await solid("PUT", "/pod/f.txt", TXT, "new")).status).toBe(423);
  });

  it("applies the access rules of the pod to the mount", async () => {
    const { origin, solid, dav } = await twoDoors("/dav", { webid: FRIEND });
    const rule = (path: string, mode: string) =>
      solid(
        "PUT",
        `${path}.acl`,
        TTL,
        `@prefix acl: <http://www.w3.org/ns/auth/acl#>.
        <#r> a acl:Authorization; acl:agent <${FRIEND}>;
          acl:accessTo <${origin}${path}>; acl:default <${origin}${path}>;
          acl:mode ${mode}.`,
      );
    await solid("PUT", "/pod/shared/f.txt", TXT, "shared");
    await solid("PUT", "/pod/private/f.txt", TXT, "private");
    expect((await dav("GET", "/dav/shared/f.txt")).status).toBe(403);
    expect((await rule("/pod/shared/", "acl:Read")).status).toBe(201);
    expect((await dav("GET", "/dav/shared/f.txt")).status).toBe(200);
    expect((await dav("PUT", "/dav/shared/f.txt", TXT, "x")).status).toBe(403);
    expect((await dav("GET", "/dav/private/f.txt")).status).toBe(403);
    expect((await dav("GET", "/dav/shared/.acl")).status).toBe(404);
    const headers = { destination: `${origin}/dav/shared/g.txt` };
    expect((await dav("COPY", "/dav/shared/f.txt", headers)).status).toBe(403);
  });

  it("shows the files of the pod on a host of its own", async () => {
    const { origin, solid, dav, names } = await twoDoors("/", {
      davOrigin: "https://files.example",
    });
    await solid("PUT", "/pod/app.txt", TXT, "app");
    expect((await dav("PUT", "/f.txt", TXT, "f")).status).toBe(201);
    expect(await names("/")).toEqual(["/", "/app.txt", "/f.txt"]);
    const list = await (await solid("GET", "/pod/")).text();
    expect(list).toContain(`${origin}/pod/f.txt`);
    expect(list).not.toContain("files.example");
  });

  it("keeps a folder of its own without the setting, which a MOVE empties into the pod", async () => {
    const { origin, solid, dav, names } = await twoDoors(undefined);
    await solid("PUT", "/pod/app.txt", TXT, "app");
    expect((await dav("MKCOL", "/dav/")).status).toBe(201);
    await dav("PUT", "/dav/f.txt", TXT, "f");
    expect(await names("/dav/")).toEqual(["/dav/", "/dav/f.txt"]);
    const to = (name: string) => ({
      destination: `${origin}/pod/${name}`,
      overwrite: "F",
    });
    expect((await dav("MOVE", "/dav/f.txt", to("app.txt"))).status).toBe(412);
    expect((await dav("MOVE", "/dav/f.txt", to("f.txt"))).status).toBe(201);
    expect(await (await solid("GET", "/pod/f.txt")).text()).toBe("f");
    expect(await names("/dav/")).toEqual(["/dav/"]);
  });

  it("refuses a bad mount path when the door is made", () => {
    expect(() =>
      createSolidPodWebdav({
        baseUrl: "https://pod.example/pod",
        mountPath: "dav",
      }),
    ).toThrow(/mountPath/);
  });
});

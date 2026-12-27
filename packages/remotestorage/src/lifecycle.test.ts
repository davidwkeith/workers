import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { ensureGcSchema } from "@dwk/store";

import {
  createRemoteStorage,
  type RemoteStorageConfig,
  type RemoteStorageEnv,
} from "./index.js";

/**
 * The vault with its built-in token verifier and its Durable Object together.
 * `index.test.ts` puts a hook in the place of the verifier, and `auth.test.ts`
 * has no storage.
 */

const BASE = "https://storage.example";
const ISSUER = "https://issuer.example";
const ALGORITHM = { name: "ECDSA", namedCurve: "P-256" } as const;
const testEnv = env as unknown as RemoteStorageEnv;

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/**
 * A vault, and a function that calls it with a token for `scope`. The token's
 * subject and the account in the address are the same, unless a call says other.
 */
async function setup(config: Partial<RemoteStorageConfig> = {}) {
  const pair = (await crypto.subtle.generateKey(ALGORITHM, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey(
    "jwk",
    pair.publicKey,
  )) as JsonWebKey;
  const handler = createRemoteStorage({
    baseUrl: BASE,
    issuer: ISSUER,
    audience: BASE,
    jwks: [jwk],
    ...config,
  });
  const account = `acct-${crypto.randomUUID()}`;

  async function token(
    scope: string,
    subject: string | undefined,
  ): Promise<string> {
    const encode = (part: unknown) =>
      base64url(new TextEncoder().encode(JSON.stringify(part)));
    const claims = {
      iss: ISSUER,
      aud: BASE,
      sub: subject,
      exp: Math.floor(Date.now() / 1000) + 600,
      scope,
    };
    const input = `${encode({ alg: "ES256", typ: "JWT" })}.${encode(claims)}`;
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      pair.privateKey,
      new TextEncoder().encode(input),
    );
    return `${input}.${base64url(new Uint8Array(signature))}`;
  }

  return async (
    method: string,
    path: string,
    scope: string,
    init: {
      body?: string;
      headers?: Record<string, string>;
      /** The account in the address. */
      of?: string;
      /** The token's subject; `null` leaves it out. */
      subject?: string | null;
    } = {},
  ): Promise<Response> =>
    handler(
      new Request(`${BASE}/${init.of ?? account}${path}`, {
        ...(init.body !== undefined ? { body: init.body } : {}),
        method,
        headers: {
          ...init.headers,
          authorization: `Bearer ${await token(
            scope,
            init.subject === null ? undefined : (init.subject ?? account),
          )}`,
        },
      }),
      testEnv,
      {} as ExecutionContext,
    );
}

beforeAll(async () => {
  await ensureGcSchema((testEnv as unknown as { GC_DB: D1Database }).GC_DB);
});

describe("the vault with signed OAuth tokens", () => {
  it("writes, reads and deletes a document with a signed token, inside its scope only", async () => {
    const call = await setup();
    const written = await call("PUT", "/documents/a.txt", "documents:rw", {
      body: "one",
      headers: { "content-type": "text/plain" },
    });
    expect(written.status).toBe(201);
    const etag = written.headers.get("etag");

    const read = await call("GET", "/documents/a.txt", "documents:r");
    expect(read.status).toBe(200);
    expect(read.headers.get("etag")).toBe(etag);
    expect(await read.text()).toBe("one");

    for (const [method, scope] of [
      ["DELETE", "documents:r"],
      ["GET", "contacts:rw"],
    ] as const) {
      const refused = await call(method, "/documents/a.txt", scope);
      expect(refused.status).toBe(403);
      await refused.body?.cancel();
    }

    const deleted = await call("DELETE", "/documents/a.txt", "documents:rw", {
      headers: { "if-match": etag ?? "" },
    });
    expect(deleted.status).toBe(200);
    expect((await call("GET", "/documents/a.txt", "documents:r")).status).toBe(
      404,
    );
  });

  it("lets one of many simultaneous conditional writes win", async () => {
    const call = await setup();
    const race = async (headers: Record<string, string>, round: string) => {
      const answers = await Promise.all(
        ["a", "b", "c", "d", "e"].map(async (writer) => {
          const body = `${round}-${writer}`;
          const response = await call("PUT", "/documents/x", "documents:rw", {
            body,
            headers,
          });
          return { body, status: response.status, response };
        }),
      );
      const winners = answers.filter(({ status }) => status < 300);
      expect(winners).toHaveLength(1);
      expect(answers.filter(({ status }) => status === 412)).toHaveLength(4);
      const read = await call("GET", "/documents/x", "documents:r");
      expect(await read.text()).toBe(winners[0]?.body);
      return read.headers.get("etag") ?? "";
    };

    const etag = await race({ "if-none-match": "*" }, "create");
    await race({ "if-match": etag }, "update");
  });

  it("opens only the account of the token's subject", async () => {
    const call = await setup();
    const of = `other-${crypto.randomUUID()}`;
    const owner = { of, subject: of };
    for (const path of ["/documents/a", "/public/documents/a"]) {
      const written = await call("PUT", path, "*:rw", {
        ...owner,
        body: "theirs",
      });
      expect(written.status).toBe(201);
    }

    // Every scope, but for a different account or for none.
    for (const subject of [undefined, null, "", `${of}/`, of.toUpperCase()]) {
      const stranger = { of, ...(subject === undefined ? {} : { subject }) };
      for (const [method, path] of [
        ["GET", "/documents/a"],
        ["GET", "/documents/"],
        ["GET", "/public/documents/"],
        ["HEAD", "/documents/a"],
        ["PUT", "/documents/a"],
        ["PUT", "/public/documents/a"],
        ["DELETE", "/documents/a"],
      ] as const) {
        const refused = await call(method, path, "*:rw", {
          ...stranger,
          ...(method === "PUT" ? { body: "mine" } : {}),
        });
        expect(refused.status, `${method} ${path} as ${subject}`).toBe(403);
      }
      // What everybody can read stays open with a token too.
      const shared = await call("GET", "/public/documents/a", "*:r", stranger);
      expect(await shared.text()).toBe("theirs");
    }
    const read = await call("GET", "/documents/a", "*:r", owner);
    expect(await read.text()).toBe("theirs");
  });

  it("asks authorizeAccount when the issuer names its users in another way", async () => {
    const subject = "https://alice.example/";
    const of = `alice-${crypto.randomUUID()}`;
    const call = await setup({
      authorizeAccount: async (auth, account) =>
        account === of && auth.subject === subject,
    });
    const put = (init: { of?: string; subject: string }) =>
      call("PUT", "/documents/a", "documents:rw", { body: "x", ...init });
    expect((await put({ of, subject })).status).toBe(201);
    expect((await put({ of, subject: of })).status).toBe(403);
    expect((await put({ subject })).status).toBe(403);
  });
});

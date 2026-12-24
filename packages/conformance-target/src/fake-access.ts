/**
 * Test-only: Cloudflare Access as the login path sees it, with a key pair of
 * its own. Excluded from the build; not part of the public surface.
 */

import type { AccessEnv } from "./access.js";

const base64url = (data: string | ArrayBuffer): string =>
  btoa(
    typeof data === "string"
      ? data
      : String.fromCharCode(...new Uint8Array(data)),
  )
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

async function keyPair(): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey(
    {
      ...RS256,
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
}

/** One for each test file is enough: access.ts keeps the keys that it fetched. */
export async function fakeAccess(env: AccessEnv) {
  const certsUrl = `https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`;
  const keys = new Map([["key-1", await keyPair()]]);
  const stats = { fetches: 0 };

  return {
    stats,
    /** Add a key, as Access does when it rotates them. */
    async addKey(kid: string): Promise<void> {
      keys.set(kid, await keyPair());
    },
    /** A stand-in for the global `fetch` that knows only the certs URL. */
    async fetch(input: RequestInfo | URL): Promise<Response> {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== certsUrl) throw new TypeError(`no network in tests: ${url}`);
      stats.fetches += 1;
      return Response.json({
        keys: await Promise.all(
          [...keys].map(async ([kid, { publicKey }]) => ({
            ...((await crypto.subtle.exportKey(
              "jwk",
              publicKey,
            )) as JsonWebKey),
            kid,
          })),
        ),
      });
    },
    /** The headers that Access puts on a request of the owner. */
    async headers(
      claims: Record<string, unknown> = {},
      { kid = "key-1", header = {} }: { kid?: string; header?: object } = {},
    ): Promise<Record<string, string>> {
      const input = [
        { alg: "RS256", kid, typ: "JWT", ...header },
        {
          iss: `https://${env.ACCESS_TEAM_DOMAIN}`,
          aud: [env.ACCESS_AUD],
          email: env.OWNER_EMAIL,
          exp: Math.floor(Date.now() / 1000) + 600,
          ...claims,
        },
      ]
        .map((part) => base64url(JSON.stringify(part)))
        .join(".");
      const signature = await crypto.subtle.sign(
        RS256,
        (keys.get(kid) ?? (await keyPair())).privateKey,
        new TextEncoder().encode(input),
      );
      return {
        "cf-access-jwt-assertion": `${input}.${base64url(signature)}`,
      };
    },
  };
}

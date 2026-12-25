/**
 * Access tokens for the remoteStorage API test suite
 * (https://github.com/remotestorage/api-test-suite), which needs three for one
 * account: read-write and read-only for one category, and read-write for all.
 *
 * `POST /storage-tokens` mints them for the owner, as `/dav-credentials` does
 * for litmus. A token is signed data that expires after an hour, so nothing is
 * stored and the deployment needs no secret of its own: the key is
 * `CONFORMANCE_ADMIN_TOKEN`.
 */

import type { RemoteStorageConfig } from "@dwk/remotestorage";

import type { ConformanceEnv } from "./config.js";
import { USERNAME } from "./config.js";
import { timingSafeEqual } from "./timing-safe-equal.js";

/** Where the owner mints the tokens. */
export const STORAGE_TOKENS_PATH = "/storage-tokens";

/** The category that the suite writes to. */
const CATEGORY = "api-test";
const LIFETIME_MS = 60 * 60 * 1000;
/** Keeps these signatures apart from any other use of the same key. */
const CONTEXT = "remotestorage-suite-token\n";

interface Claims {
  readonly account: string;
  readonly module: string;
  readonly mode: "r" | "rw";
  readonly exp: number;
}

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const fromBase64Url = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(
    atob(text.replaceAll("-", "+").replaceAll("_", "/")),
    (char) => char.charCodeAt(0),
  );

function signingKey(env: ConformanceEnv): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.CONFORMANCE_ADMIN_TOKEN),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function mint(env: ConformanceEnv, claims: Claims): Promise<string> {
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign(
    "HMAC",
    await signingKey(env),
    new TextEncoder().encode(CONTEXT + payload),
  );
  return `${payload}.${toBase64Url(new Uint8Array(signature))}`;
}

async function verify(
  env: ConformanceEnv,
  token: string,
): Promise<Claims | null> {
  const match = /^([\w-]+)\.([\w-]+)$/.exec(token);
  if (!match || !env.CONFORMANCE_ADMIN_TOKEN) return null;
  const [, payload = "", signature = ""] = match;
  try {
    const valid = await crypto.subtle.verify(
      "HMAC",
      await signingKey(env),
      fromBase64Url(signature),
      new TextEncoder().encode(CONTEXT + payload),
    );
    if (!valid) return null;
    const claims = JSON.parse(
      new TextDecoder().decode(fromBase64Url(payload)),
    ) as Claims;
    return claims.exp > Date.now() ? claims : null;
  } catch {
    // Not base64url, so not a token from here.
    return null;
  }
}

/**
 * The remoteStorage `authenticate` hook: a token from here gives its scope, and
 * only in the account that it names.
 */
export function storageAuthenticate(
  env: ConformanceEnv,
  accountOf: (pathname: string) => string | undefined,
): NonNullable<RemoteStorageConfig["authenticate"]> {
  return async (request) => {
    const token = /^Bearer\s+(\S+)$/i.exec(
      request.headers.get("authorization") ?? "",
    )?.[1];
    if (token === undefined) return null;
    const claims = await verify(env, token);
    if (claims === null) return null;
    if (accountOf(new URL(request.url).pathname) !== claims.account) {
      return null;
    }
    return {
      scopes: [{ module: claims.module, mode: claims.mode }],
      subject: claims.account,
    };
  };
}

/** `POST /storage-tokens`: the suite's settings, for the admin bearer only. */
export function createStorageTokens(
  env: ConformanceEnv,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const auth = request.headers.get("authorization");
    if (
      !env.CONFORMANCE_ADMIN_TOKEN ||
      auth === null ||
      !timingSafeEqual(auth, `Bearer ${env.CONFORMANCE_ADMIN_TOKEN}`)
    ) {
      return new Response("Unauthorized", { status: 401 });
    }
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { allow: "POST" },
      });
    }
    const exp = Date.now() + LIFETIME_MS;
    const token = (module: string, mode: "r" | "rw"): Promise<string> =>
      mint(env, { account: USERNAME, module, mode, exp });
    // The names are those of the suite's config.yml, so that the answer is
    // that file: JSON is YAML.
    return Response.json(
      {
        storage_base_url: `${env.BASE_URL}/storage/${USERNAME}`,
        storage_base_url_other: `${env.BASE_URL}/storage/${USERNAME}-other`,
        category: CATEGORY,
        token: await token(CATEGORY, "rw"),
        read_only_token: await token(CATEGORY, "r"),
        root_token: await token("*", "rw"),
      },
      { headers: { "cache-control": "no-store" } },
    );
  };
}

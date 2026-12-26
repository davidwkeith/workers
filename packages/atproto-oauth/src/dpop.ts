/**
 * DPoP proofs (RFC 9449), the client half. `@dwk/dpop` verifies proofs; this
 * makes them. Its verifier checks these in the tests.
 */

import {
  bytesToBase64url,
  randomToken,
  sha256Base64url,
  textToBase64url,
} from "./encoding.js";

/** A P-256 private key as JWK members. */
export interface DpopKey {
  readonly kty: "EC";
  readonly crv: "P-256";
  readonly x: string;
  readonly y: string;
  readonly d: string;
}

const ES256 = { name: "ECDSA", namedCurve: "P-256" } as const;

/** Generate the key of one sign-in. A key is never used for a second one. */
export async function generateDpopKey(): Promise<DpopKey> {
  const pair = (await crypto.subtle.generateKey(ES256, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey(
    "jwk",
    pair.privateKey,
  )) as JsonWebKey;
  return { kty: "EC", crv: "P-256", x: jwk.x!, y: jwk.y!, d: jwk.d! };
}

/** Sign the proof for one request. Each call gives a new `jti`. */
export async function createDpopProof(
  key: DpopKey,
  request: {
    readonly method: string;
    readonly url: string;
    readonly nonce: string | null;
    readonly now: number;
    /** The token that the request carries, for `ath` (RFC 9449 § 4.2). */
    readonly accessToken?: string;
  },
): Promise<string> {
  const target = new URL(request.url);
  const header = {
    typ: "dpop+jwt",
    alg: "ES256",
    jwk: { kty: key.kty, crv: key.crv, x: key.x, y: key.y },
  };
  const payload = {
    jti: randomToken(),
    htm: request.method,
    htu: `${target.origin}${target.pathname}`,
    iat: Math.floor(request.now / 1000),
    ...(request.nonce !== null ? { nonce: request.nonce } : {}),
    ...(request.accessToken !== undefined
      ? { ath: await sha256Base64url(request.accessToken) }
      : {}),
  };
  return signJwt(key, header, payload);
}

/** Sign a compact JWT with `ES256`. */
export async function signJwt(
  key: DpopKey,
  header: object,
  payload: object,
): Promise<string> {
  const input = `${textToBase64url(JSON.stringify(header))}.${textToBase64url(JSON.stringify(payload))}`;
  const signingKey = await crypto.subtle.importKey(
    "jwk",
    { ...key },
    ES256,
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    signingKey,
    new TextEncoder().encode(input),
  );
  return `${input}.${bytesToBase64url(new Uint8Array(signature))}`;
}

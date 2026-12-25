import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  buildDidDocument,
  createDidWebResolver,
  createVc,
  encodeEd25519Multikey,
  type JsonObject,
  type VcEnv,
} from "./index.js";

/** Issuing and verification with the key from a published did:web document. */

const BASE = "https://issuer.example";
const DID = "did:web:issuer.example";

async function generateKey() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const raw = (await crypto.subtle.exportKey(
    "raw",
    pair.publicKey,
  )) as ArrayBuffer;
  return {
    privateJwk: await crypto.subtle.exportKey("jwk", pair.privateKey),
    publicKeyMultibase: encodeEd25519Multikey(new Uint8Array(raw)),
  };
}

describe("did:web from end to end", () => {
  it("verifies an issued credential with the key in the issuer's did:web document", async () => {
    const key = await generateKey();
    const otherKey = await generateKey();
    const documentWith = (publicKeyMultibase: string) =>
      buildDidDocument({
        did: DID,
        verificationMethods: [{ id: "#key-0", publicKeyMultibase }],
      });
    let published = documentWith(key.publicKeyMultibase);
    const fetched: string[] = [];

    const handler = createVc({
      baseUrl: BASE,
      authorize: () => true,
      resolveDid: createDidWebResolver({
        fetch: async (input) => {
          fetched.push(String(input));
          return Response.json(published);
        },
      }),
    });
    const post = async (path: string, body: JsonObject) => {
      const response = await handler(
        new Request(`${BASE}/credentials/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        {
          VC_SIGNING_KEY: JSON.stringify(key.privateJwk),
          VC_STATUS_DB: (env as unknown as { VC_STATUS_DB: D1Database })
            .VC_STATUS_DB,
        } satisfies VcEnv,
        {} as ExecutionContext,
      );
      expect(response.status).toBe(200);
      return (await response.json()) as JsonObject;
    };

    const { verifiableCredential } = await post("issue", {
      credential: {
        "@context": ["https://www.w3.org/ns/credentials/v2"],
        type: ["VerifiableCredential"],
        issuer: DID,
        validFrom: "2026-01-01T00:00:00Z",
        credentialSubject: { id: "did:web:alice.example", name: "Alice" },
      },
    });
    const verified = await post("verify", {
      verifiableCredential: verifiableCredential as JsonObject,
    });
    expect(verified).toMatchObject({ verified: true });
    expect(new Set(fetched)).toEqual(new Set([`${BASE}/.well-known/did.json`]));

    // The document is what decides: with another key in it, the proof fails.
    published = documentWith(otherKey.publicKeyMultibase);
    const refused = await post("verify", {
      verifiableCredential: verifiableCredential as JsonObject,
    });
    expect(refused).toMatchObject({ verified: false });
  });
});

import { beforeAll, describe, expect, it } from "vitest";

import { createContentDigest, signMessage } from "@dwk/http-signatures";

import {
  buildSigningString,
  digestHeader,
  KEY_GONE,
  keyGone,
  parseSignatureHeader,
  signGetRequest,
  signRequest,
  signRequestRfc9421,
  verifyInboxSignature,
  type InboxRequest,
  type KeyResolver,
} from "./signature.js";

// ---------------------------------------------------------------------------
// RSA key fixtures (generated once, exported to PEM exactly as Mastodon does)
// ---------------------------------------------------------------------------

const RSA = {
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256",
} as const;

function toPem(der: ArrayBuffer, label: string): string {
  const bytes = new Uint8Array(der);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  const b64 = btoa(binary);
  const lines = b64.match(/.{1,64}/g)?.join("\n") ?? b64;
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----`;
}

let publicKeyPem: string;
let privateKeyPem: string;
let privateKey: CryptoKey;
let otherPublicKeyPem: string;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(RSA, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  publicKeyPem = toPem(
    (await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer,
    "PUBLIC KEY",
  );
  privateKeyPem = toPem(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
    "PRIVATE KEY",
  );
  privateKey = pair.privateKey;
  const other = (await crypto.subtle.generateKey(RSA, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  otherPublicKeyPem = toPem(
    (await crypto.subtle.exportKey("spki", other.publicKey)) as ArrayBuffer,
    "PUBLIC KEY",
  );
});

const KEY_ID = "https://remote.example/users/alice#main-key";
const ACTOR = "https://remote.example/users/alice";

/** Build the verifiable inbound request from a signed delivery. */
async function signedInbox(body: string, now: number): Promise<InboxRequest> {
  const url = "https://example.com/users/bob/inbox";
  const signed = await signRequest(
    url,
    new TextEncoder().encode(body),
    { keyId: KEY_ID, privateKeyPem },
    { now: () => now },
  );
  const headers = new Headers(signed.headers);
  return {
    method: "POST",
    path: "/users/bob/inbox",
    url,
    headers,
    body: new TextEncoder().encode(body),
  };
}

const resolver = (pem: string): KeyResolver => {
  return (keyId) =>
    keyId === KEY_ID ? { owner: ACTOR, publicKeyPem: pem } : null;
};

describe("parseSignatureHeader", () => {
  it("parses the quoted key=value pairs", () => {
    const parsed = parseSignatureHeader(
      'keyId="k#main",algorithm="rsa-sha256",headers="(request-target) host",signature="abc=="',
    );
    expect(parsed.keyId).toBe("k#main");
    expect(parsed.algorithm).toBe("rsa-sha256");
    expect(parsed.headers).toBe("(request-target) host");
    expect(parsed.signature).toBe("abc==");
  });
});

describe("buildSigningString", () => {
  it("expands (request-target) and pulls header values", () => {
    const headers = new Headers({ host: "example.com", date: "now" });
    expect(
      buildSigningString(["(request-target)", "host", "date"], {
        method: "POST",
        path: "/inbox",
        headers,
      }),
    ).toBe("(request-target): post /inbox\nhost: example.com\ndate: now");
  });

  it("returns null when a covered header is absent", () => {
    expect(
      buildSigningString(["digest"], {
        method: "POST",
        path: "/x",
        headers: new Headers(),
      }),
    ).toBeNull();
  });
});

describe("verifyInboxSignature", () => {
  const now = Date.UTC(2026, 5, 4, 12, 0, 0);
  const body = JSON.stringify({ type: "Follow", id: "https://remote/1" });

  it("accepts a valid signature and returns the actor", async () => {
    const inbox = await signedInbox(body, now);
    const result = await verifyInboxSignature(inbox, resolver(publicKeyPem), {
      now: () => now,
    });
    expect(result).toEqual({ ok: true, keyId: KEY_ID, actor: ACTOR });
  });

  it("rejects a tampered body (digest mismatch)", async () => {
    const inbox = await signedInbox(body, now);
    const tampered: InboxRequest = {
      ...inbox,
      body: new TextEncoder().encode(body + " "),
    };
    const result = await verifyInboxSignature(
      tampered,
      resolver(publicKeyPem),
      { now: () => now },
    );
    expect(result).toEqual({ ok: false, reason: "digest_mismatch" });
  });

  it("rejects a stale Date outside the skew window", async () => {
    const inbox = await signedInbox(body, now);
    const result = await verifyInboxSignature(inbox, resolver(publicKeyPem), {
      now: () => now + 10 * 60 * 1000,
      clockSkewSeconds: 300,
    });
    expect(result).toEqual({ ok: false, reason: "stale_date" });
  });

  it("rejects the wrong key", async () => {
    const inbox = await signedInbox(body, now);
    const result = await verifyInboxSignature(
      inbox,
      resolver(otherPublicKeyPem),
      { now: () => now },
    );
    expect(result).toEqual({ ok: false, reason: "signature_invalid" });
  });

  it("rejects when the key cannot be resolved", async () => {
    const inbox = await signedInbox(body, now);
    const result = await verifyInboxSignature(inbox, () => null, {
      now: () => now,
    });
    // The unresolved keyId comes back, from the signature, not the body.
    expect(result).toEqual({
      ok: false,
      reason: "key_unresolved",
      keyId: KEY_ID,
    });
  });

  it("reports key_gone when the resolver says the key is gone", async () => {
    const inbox = await signedInbox(body, now);
    const result = await verifyInboxSignature(inbox, () => KEY_GONE, {
      now: () => now,
    });
    expect(result).toEqual({ ok: false, reason: "key_gone" });
  });

  it("names the gone actor only when it has the keyId's origin", async () => {
    const inbox = await signedInbox(body, now);
    const sameOrigin = await verifyInboxSignature(inbox, () => keyGone(ACTOR), {
      now: () => now,
    });
    expect(sameOrigin).toEqual({
      ok: false,
      reason: "key_gone",
      goneActor: ACTOR,
    });
    // A resolver naming another origin's IRI cannot get it acted on.
    const otherOrigin = await verifyInboxSignature(
      inbox,
      () => keyGone("https://other.example/users/alice"),
      { now: () => now },
    );
    expect(otherOrigin).toEqual({ ok: false, reason: "key_gone" });
    const notHttps = await verifyInboxSignature(
      inbox,
      () => keyGone("http://remote.example/users/alice"),
      { now: () => now },
    );
    expect(notHttps).toEqual({ ok: false, reason: "key_gone" });
  });

  it("rejects a missing Signature header", async () => {
    const result = await verifyInboxSignature(
      {
        method: "POST",
        path: "/users/bob/inbox",
        url: "https://example.com/users/bob/inbox",
        headers: new Headers(),
        body: new TextEncoder().encode(body),
      },
      resolver(publicKeyPem),
    );
    expect(result).toEqual({ ok: false, reason: "missing_signature" });
  });

  it("rejects when a required header is not covered", async () => {
    // Hand-craft a signature header that omits `digest` from the covered set.
    const inbox = await signedInbox(body, now);
    const sig = inbox.headers
      .get("signature")!
      .replace(
        'headers="(request-target) host date digest content-type"',
        'headers="(request-target) host date"',
      );
    inbox.headers.set("signature", sig);
    const result = await verifyInboxSignature(inbox, resolver(publicKeyPem), {
      now: () => now,
    });
    expect(result).toEqual({ ok: false, reason: "missing_covered_header" });
  });
});

/** Build an RFC 9421-signed inbound request, e.g. Fedify's `Create`/`Update` deliveries. */
async function signedInboxRfc9421(
  body: string,
  now: number,
  overrides: { readonly components?: string[] } = {},
): Promise<InboxRequest> {
  const url = "https://example.com/users/bob/inbox";
  const bodyBytes = new TextEncoder().encode(body);
  const contentDigest = await createContentDigest(bodyBytes);
  const components = overrides.components ?? [
    "@method",
    "@target-uri",
    "content-digest",
  ];
  const message = {
    method: "POST",
    url,
    headers: { "content-digest": contentDigest },
  };
  const signed = await signMessage(message, {
    profile: "rfc9421",
    key: privateKey,
    keyId: KEY_ID,
    alg: "rsa-v1_5-sha256",
    components,
    now: Math.floor(now / 1000),
  });
  const headers = new Headers({ ...message.headers, ...signed });
  return {
    method: "POST",
    path: "/users/bob/inbox",
    url,
    headers,
    body: bodyBytes,
  };
}

describe("verifyInboxSignature (RFC 9421)", () => {
  const now = Date.UTC(2026, 5, 4, 12, 0, 0);
  const body = JSON.stringify({ type: "Create", id: "https://remote/1" });

  it("accepts a valid RFC 9421 signature and returns the actor", async () => {
    const inbox = await signedInboxRfc9421(body, now);
    const result = await verifyInboxSignature(inbox, resolver(publicKeyPem), {
      now: () => now,
    });
    expect(result).toEqual({ ok: true, keyId: KEY_ID, actor: ACTOR });
  });

  it("rejects a tampered body (content-digest mismatch)", async () => {
    const inbox = await signedInboxRfc9421(body, now);
    const tampered: InboxRequest = {
      ...inbox,
      body: new TextEncoder().encode(body + " "),
    };
    const result = await verifyInboxSignature(
      tampered,
      resolver(publicKeyPem),
      { now: () => now },
    );
    expect(result).toEqual({ ok: false, reason: "digest_mismatch" });
  });

  it("rejects a stale `created` outside the skew window", async () => {
    const inbox = await signedInboxRfc9421(body, now);
    const result = await verifyInboxSignature(inbox, resolver(publicKeyPem), {
      now: () => now + 10 * 60 * 1000,
      clockSkewSeconds: 300,
    });
    expect(result).toEqual({ ok: false, reason: "stale_date" });
  });

  it("rejects the wrong key", async () => {
    const inbox = await signedInboxRfc9421(body, now);
    const result = await verifyInboxSignature(
      inbox,
      resolver(otherPublicKeyPem),
      { now: () => now },
    );
    expect(result).toEqual({ ok: false, reason: "signature_invalid" });
  });

  it("rejects when the key cannot be resolved", async () => {
    const inbox = await signedInboxRfc9421(body, now);
    const result = await verifyInboxSignature(inbox, () => null, {
      now: () => now,
    });
    // The unresolved keyId comes back, from the signature, not the body.
    expect(result).toEqual({
      ok: false,
      reason: "key_unresolved",
      keyId: KEY_ID,
    });
  });

  it("reports key_gone when the resolver says the key is gone", async () => {
    const inbox = await signedInboxRfc9421(body, now);
    const result = await verifyInboxSignature(inbox, () => KEY_GONE, {
      now: () => now,
    });
    expect(result).toEqual({ ok: false, reason: "key_gone" });
  });

  it("names the gone actor only when it has the keyId's origin", async () => {
    const inbox = await signedInboxRfc9421(body, now);
    const sameOrigin = await verifyInboxSignature(inbox, () => keyGone(ACTOR), {
      now: () => now,
    });
    expect(sameOrigin).toEqual({
      ok: false,
      reason: "key_gone",
      goneActor: ACTOR,
    });
    // A resolver naming another origin's IRI cannot get it acted on.
    const otherOrigin = await verifyInboxSignature(
      inbox,
      () => keyGone("https://other.example/users/alice"),
      { now: () => now },
    );
    expect(otherOrigin).toEqual({ ok: false, reason: "key_gone" });
    const notHttps = await verifyInboxSignature(
      inbox,
      () => keyGone("http://remote.example/users/alice"),
      { now: () => now },
    );
    expect(notHttps).toEqual({ ok: false, reason: "key_gone" });
  });

  it("rejects when content-digest is not covered", async () => {
    const inbox = await signedInboxRfc9421(body, now, {
      components: ["@method", "@target-uri"],
    });
    const result = await verifyInboxSignature(inbox, resolver(publicKeyPem), {
      now: () => now,
    });
    expect(result).toEqual({ ok: false, reason: "missing_covered_header" });
  });

  it("rejects a bad public key (unparseable PEM) as bad_key", async () => {
    const inbox = await signedInboxRfc9421(body, now);
    const result = await verifyInboxSignature(
      inbox,
      resolver("not a real PEM"),
      { now: () => now },
    );
    expect(result).toEqual({ ok: false, reason: "bad_key" });
  });
});

describe("signRequestRfc9421", () => {
  const now = Date.UTC(2026, 5, 4, 12, 0, 0);
  const url = "https://example.com/users/bob/inbox";
  const body = JSON.stringify({ type: "Accept", id: "https://remote/2" });

  it("produces a delivery our own RFC 9421 inbox verifier accepts", async () => {
    const bytes = new TextEncoder().encode(body);
    const signed = await signRequestRfc9421(
      url,
      bytes,
      { keyId: KEY_ID, privateKeyPem },
      { now: () => now },
    );
    expect(signed.headers["Signature-Input"]).toMatch(
      /^sig1=\("@method" "@target-uri" "content-digest" "content-type"\);created=\d+;keyid="[^"]+";alg="rsa-v1_5-sha256"$/,
    );
    const result = await verifyInboxSignature(
      {
        method: "POST",
        path: "/users/bob/inbox",
        url,
        headers: new Headers(signed.headers),
        body: bytes,
      },
      resolver(publicKeyPem),
      { now: () => now },
    );
    expect(result).toEqual({ ok: true, keyId: KEY_ID, actor: ACTOR });
  });
});

describe("digestHeader", () => {
  it("matches a known SHA-256 of the empty body", async () => {
    expect(await digestHeader(new Uint8Array(0))).toBe(
      "SHA-256=47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
    );
  });
});

describe("signGetRequest", () => {
  it("signs (request-target) host date so authorized-fetch peers accept it", async () => {
    const url = "https://remote.example/users/alice?page=1";
    const now = Date.UTC(2026, 9, 22, 3, 0, 0);
    const headers = await signGetRequest(
      url,
      { keyId: "https://example.com/users/bob#main-key", privateKeyPem },
      { now: () => now },
    );
    expect(Object.keys(headers).sort()).toEqual(["date", "signature"]);
    expect(headers.date).toBe(new Date(now).toUTCString());

    const fields = parseSignatureHeader(headers.signature!);
    expect(fields.keyId).toBe("https://example.com/users/bob#main-key");
    expect(fields.algorithm).toBe("rsa-sha256");
    expect(fields.headers).toBe("(request-target) host date");

    const signingString = buildSigningString(
      ["(request-target)", "host", "date"],
      {
        method: "get",
        path: "/users/alice?page=1",
        headers: new Headers({ host: "remote.example", date: headers.date! }),
      },
    );
    expect(signingString).toBe(
      `(request-target): get /users/alice?page=1\nhost: remote.example\ndate: ${headers.date}`,
    );
    const publicKey = await crypto.subtle.importKey(
      "spki",
      Uint8Array.from(
        atob(publicKeyPem.replace(/-----[^-]+-----|\s/g, "")),
        (c) => c.charCodeAt(0),
      ),
      RSA,
      false,
      ["verify"],
    );
    const signature = Uint8Array.from(atob(fields.signature!), (c) =>
      c.charCodeAt(0),
    );
    expect(
      await crypto.subtle.verify(
        RSA.name,
        publicKey,
        signature,
        new TextEncoder().encode(signingString as string),
      ),
    ).toBe(true);
  });
});

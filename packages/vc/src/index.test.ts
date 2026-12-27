import { env } from "cloudflare:test";
import { describe, expect, it, beforeAll, vi } from "vitest";

import {
  addProof,
  buildDidDocument,
  buildEncodedList,
  createVc,
  decodeBitstring,
  encodeEd25519Multikey,
  getBit,
  importSigner,
  verifyProof,
  type DidResolver,
  type JsonObject,
  type SecuredDocument,
  type VcConfig,
  type VcEnv,
  type VerificationMethod,
} from "./index.js";

const BASE = "https://example.com";
const DID = "did:web:example.com";
const VM_ID = `${DID}#key-0`;

let privateJwk: JsonWebKey;
let publicKeyMultibase: string;
let resolveDid: DidResolver;
let testEnv: VcEnv;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  privateJwk = (await crypto.subtle.exportKey(
    "jwk",
    pair.privateKey,
  )) as JsonWebKey;
  const raw = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  publicKeyMultibase = encodeEd25519Multikey(raw);
  const vm: VerificationMethod = {
    id: VM_ID,
    type: "Multikey",
    publicKeyMultibase,
  };
  resolveDid = () => vm;
  testEnv = {
    VC_SIGNING_KEY: JSON.stringify(privateJwk),
    VC_STATUS_DB: (env as unknown as { VC_STATUS_DB: D1Database }).VC_STATUS_DB,
  };
});

function makeHandler(overrides: Partial<VcConfig> = {}) {
  return createVc({
    baseUrl: BASE,
    resolveDid,
    status: { enabled: true },
    authorize: () => true,
    ...overrides,
  });
}

const ctx = {} as ExecutionContext;

function post(path: string, body: unknown): Request {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const sampleCredential = (): JsonObject => ({
  "@context": ["https://www.w3.org/ns/credentials/v2"],
  type: ["VerifiableCredential"],
  issuer: DID,
  validFrom: "2026-01-01T00:00:00Z",
  credentialSubject: { id: "did:web:alice.example", name: "Alice" },
});

describe("createVc — issuance", () => {
  it("issues a signed credential with a status entry", async () => {
    const handler = makeHandler();
    const res = await handler(
      post("/credentials/issue", { credential: sampleCredential() }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(200);
    const { verifiableCredential } = (await res.json()) as {
      verifiableCredential: SecuredDocument;
    };
    expect(verifiableCredential.proof.cryptosuite).toBe("eddsa-jcs-2022");
    expect(verifiableCredential.proof.verificationMethod).toBe(VM_ID);
    expect(verifiableCredential.credentialSubject).toBeDefined();
    const status = verifiableCredential.credentialStatus as JsonObject;
    expect(status.type).toBe("BitstringStatusListEntry");

    // The issued credential verifies independently.
    const result = await verifyProof(verifiableCredential, {
      resolveVerificationMethod: resolveDid,
    });
    expect(result.verified).toBe(true);
  });

  it("rejects a structurally invalid credential", async () => {
    const handler = makeHandler();
    const res = await handler(
      post("/credentials/issue", { credential: { type: ["Foo"] } }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(400);
  });

  it("refuses issue and status, and nothing else, when there is no authorize hook", async () => {
    const closed = makeHandler({ authorize: undefined });
    for (const path of ["/credentials/issue", "/credentials/status"]) {
      const res = await closed(
        post(path, { credential: sampleCredential() }),
        testEnv,
        ctx,
      );
      expect(res.status, path).toBe(401);
    }
    const issued = await makeHandler()(
      post("/credentials/issue", { credential: sampleCredential() }),
      testEnv,
      ctx,
    );
    const { verifiableCredential } = (await issued.json()) as {
      verifiableCredential: unknown;
    };
    const verified = await closed(
      post("/credentials/verify", { verifiableCredential }),
      testEnv,
      ctx,
    );
    expect(await verified.json()).toMatchObject({ verified: true });
  });

  it("honors the authorize hook", async () => {
    const handler = makeHandler({ authorize: () => false });
    const res = await handler(
      post("/credentials/issue", { credential: sampleCredential() }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(401);
  });
});

describe("createVc — verify + revocation lifecycle", () => {
  it("verifies, then fails after the credential is revoked", async () => {
    const handler = makeHandler();

    // 1. Issue.
    const issueRes = await handler(
      post("/credentials/issue", { credential: sampleCredential() }),
      testEnv,
      ctx,
    );
    const { verifiableCredential } = (await issueRes.json()) as {
      verifiableCredential: JsonObject;
    };

    // 2. Verify — valid.
    const verifyOk = await handler(
      post("/credentials/verify", { verifiableCredential }),
      testEnv,
      ctx,
    );
    expect(((await verifyOk.json()) as { verified: boolean }).verified).toBe(
      true,
    );

    // 3. Revoke via the issued credential's status entry.
    const revokeRes = await handler(
      post("/credentials/status", { credential: verifiableCredential }),
      testEnv,
      ctx,
    );
    expect(revokeRes.status).toBe(200);

    // 4. Verify — now rejected as revoked.
    const verifyBad = await handler(
      post("/credentials/verify", { verifiableCredential }),
      testEnv,
      ctx,
    );
    const bad = (await verifyBad.json()) as {
      verified: boolean;
      errors: string[];
    };
    expect(bad.verified).toBe(false);
    expect(bad.errors).toContain("credential is revoked");
  });

  it("serves a signed status list reflecting the revocation", async () => {
    const handler = makeHandler();
    const issueRes = await handler(
      post("/credentials/issue", { credential: sampleCredential() }),
      testEnv,
      ctx,
    );
    const { verifiableCredential } = (await issueRes.json()) as {
      verifiableCredential: JsonObject;
    };
    const entry = verifiableCredential.credentialStatus as JsonObject;
    const index = Number(entry.statusListIndex);

    await handler(
      post("/credentials/status", { credential: verifiableCredential }),
      testEnv,
      ctx,
    );

    const listRes = await handler(
      new Request(`${BASE}/credentials/status-lists/revocation`),
      testEnv,
      ctx,
    );
    expect(listRes.status).toBe(200);
    const listCred = (await listRes.json()) as SecuredDocument;
    expect(listCred.type).toContain("BitstringStatusListCredential");

    // The list credential is itself signed and verifiable.
    const proofResult = await verifyProof(listCred, {
      resolveVerificationMethod: resolveDid,
    });
    expect(proofResult.verified).toBe(true);

    const subject = listCred.credentialSubject as JsonObject;
    const bits = await decodeBitstring(subject.encodedList as string);
    expect(getBit(bits, index)).toBe(true);
  });
});

describe("createVc — a status that cannot be read", () => {
  /** Verify a correct credential whose status list is on another server. */
  async function verifyWith(index: string, answer: () => Promise<Response>) {
    const signed = await addProof(
      {
        ...sampleCredential(),
        credentialStatus: {
          type: "BitstringStatusListEntry",
          statusPurpose: "revocation",
          statusListIndex: index,
          statusListCredential: "https://lists.example/revocation",
        },
      },
      await importSigner(privateJwk),
      { verificationMethod: VM_ID },
    );
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() => answer());
    try {
      const res = await makeHandler()(
        post("/credentials/verify", { verifiableCredential: signed }),
        testEnv,
        ctx,
      );
      return (await res.json()) as { verified: boolean; errors: string[] };
    } finally {
      fetchSpy.mockRestore();
    }
  }

  const list = async (set: number[]) =>
    Response.json({
      credentialSubject: { encodedList: await buildEncodedList(set, 64) },
    });

  it("refuses the credential when its list does not answer or is not a list", async () => {
    for (const [answer, error] of [
      [
        () => Promise.reject(new Error("connection refused")),
        "status list unreachable",
      ],
      [
        async () => new Response("down", { status: 503 }),
        "status list unreachable",
      ],
      [
        async () => Response.json({ credentialSubject: {} }),
        "status list malformed",
      ],
      [
        async () =>
          Response.json({ credentialSubject: { encodedList: "unot-gzip" } }),
        "status list unreachable",
      ],
    ] as const) {
      expect(await verifyWith("3", answer)).toMatchObject({
        verified: false,
        errors: [error],
      });
    }
  });

  it("refuses an index that the list does not have", async () => {
    expect(await verifyWith("64", () => list([]))).toMatchObject({
      verified: false,
      errors: ["status list too short"],
    });
  });

  it("applies the same rules to a list of this issuer", async () => {
    const own = `${BASE}/credentials/status-lists/revocation`;
    const noTables = {
      ...testEnv,
      VC_STATUS_DB: {
        prepare: () => {
          throw new Error("D1_ERROR: no such table: status_entries");
        },
      } as unknown as D1Database,
    };
    for (const [index, statusListCredential, bindings, errors] of [
      ["131071", own, testEnv, []],
      ["131072", own, testEnv, ["status list too short"]],
      ["0", own.replace("revocation", "x"), testEnv, ["status list unknown"]],
      ["0", own, noTables, ["status list unreachable"]],
    ] as const) {
      const verifiableCredential = await addProof(
        {
          ...sampleCredential(),
          credentialStatus: {
            type: "BitstringStatusListEntry",
            statusPurpose: "revocation",
            statusListIndex: index,
            statusListCredential,
          },
        },
        await importSigner(privateJwk),
        { verificationMethod: VM_ID },
      );
      if (bindings === testEnv) {
        // Makes the tables.
        await makeHandler()(
          post("/credentials/issue", { credential: sampleCredential() }),
          testEnv,
          ctx,
        );
      }
      const res = await makeHandler()(
        post("/credentials/verify", { verifiableCredential }),
        bindings,
        ctx,
      );
      expect(await res.json()).toMatchObject({
        verified: errors.length === 0,
        errors,
      });
    }
  });

  it("reads the bit when the list answers", async () => {
    expect(await verifyWith("63", () => list([]))).toMatchObject({
      verified: true,
      errors: [],
    });
    expect(await verifyWith("63", () => list([63]))).toMatchObject({
      verified: false,
      errors: ["credential is revoked"],
    });
  });
});

describe("createVc — verify status SSRF guard", () => {
  it("does not fetch a non-https foreign status list, and refuses the credential", async () => {
    const handler = makeHandler();
    const signer = await importSigner(privateJwk);
    // A credential whose status list points at an internal http URL.
    const credential: JsonObject = {
      ...sampleCredential(),
      credentialStatus: {
        type: "BitstringStatusListEntry",
        statusPurpose: "revocation",
        statusListIndex: "0",
        statusListCredential: "http://169.254.169.254/list",
      },
    };
    const signed = await addProof(credential, signer, {
      verificationMethod: VM_ID,
    });

    const res = await handler(
      post("/credentials/verify", { verifiableCredential: signed }),
      testEnv,
      ctx,
    );
    const body = (await res.json()) as {
      verified: boolean;
      errors: string[];
    };
    // The proof is valid, but the list was never fetched, so nothing says that
    // the credential is not revoked.
    expect(body.verified).toBe(false);
    expect(body.errors).toEqual([
      "status list url rejected: disallowed_scheme",
    ]);
  });

  it("blocks an https foreign status list pointed at a private host", async () => {
    const handler = makeHandler();
    const signer = await importSigner(privateJwk);
    // https: alone isn't enough — a private/reserved host must be blocked too.
    const credential: JsonObject = {
      ...sampleCredential(),
      credentialStatus: {
        type: "BitstringStatusListEntry",
        statusPurpose: "revocation",
        statusListIndex: "0",
        statusListCredential: "https://169.254.169.254/list",
      },
    };
    const signed = await addProof(credential, signer, {
      verificationMethod: VM_ID,
    });

    const res = await handler(
      post("/credentials/verify", { verifiableCredential: signed }),
      testEnv,
      ctx,
    );
    const body = (await res.json()) as {
      verified: boolean;
      errors: string[];
    };
    expect(body.verified).toBe(false);
    expect(body.errors).toEqual(["status list url rejected: blocked_host"]);
  });
});

describe("createVc — routing", () => {
  it("takes a request body of at most 256 KB", async () => {
    const res = await makeHandler()(
      post("/credentials/verify", {
        verifiableCredential: { x: "x".repeat(256 * 1024) },
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(400);
  });

  it("returns 404 for an unknown path", async () => {
    const handler = makeHandler();
    const res = await handler(new Request(`${BASE}/nope`), testEnv, ctx);
    expect(res.status).toBe(404);
  });

  it("returns 405 for the wrong method", async () => {
    const handler = makeHandler();
    const res = await handler(
      new Request(`${BASE}/credentials/issue`),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("404s the status endpoints when status is disabled", async () => {
    const handler = makeHandler({ status: { enabled: false } });
    const res = await handler(
      post("/credentials/status", { statusListIndex: 1 }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(404);
  });
});

describe("createVc — signer cache isolation", () => {
  it("caches the imported signer per createVc() instance, not globally", async () => {
    const importKeySpy = vi.spyOn(crypto.subtle, "importKey");
    const before = importKeySpy.mock.calls.length;

    const handlerA = makeHandler();
    const handlerB = makeHandler();

    await handlerA(
      post("/credentials/issue", { credential: sampleCredential() }),
      testEnv,
      ctx,
    );
    const afterFirstA = importKeySpy.mock.calls.length;
    expect(afterFirstA).toBe(before + 1);

    // A second request on the same instance reuses its cached signer.
    await handlerA(
      post("/credentials/issue", { credential: sampleCredential() }),
      testEnv,
      ctx,
    );
    expect(importKeySpy.mock.calls.length).toBe(afterFirstA);

    // A separate createVc() instance — even given the identical raw JWK —
    // does not share the first instance's cache: it imports its own key once.
    await handlerB(
      post("/credentials/issue", { credential: sampleCredential() }),
      testEnv,
      ctx,
    );
    expect(importKeySpy.mock.calls.length).toBe(afterFirstA + 1);

    // handlerB's own cache is now warm too.
    await handlerB(
      post("/credentials/issue", { credential: sampleCredential() }),
      testEnv,
      ctx,
    );
    expect(importKeySpy.mock.calls.length).toBe(afterFirstA + 1);

    importKeySpy.mockRestore();
  });
});

describe("buildDidDocument integration", () => {
  it("publishes the issuer's verification method", () => {
    const doc = buildDidDocument({
      did: DID,
      verificationMethods: [{ id: "#key-0", publicKeyMultibase }],
    });
    expect(doc.id).toBe(DID);
    expect(doc.assertionMethod).toEqual([VM_ID]);
  });
});

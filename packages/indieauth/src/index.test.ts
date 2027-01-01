import { env } from "cloudflare:test";
import { verifyDpopProof } from "@dwk/dpop";
import { beforeEach, describe, expect, it } from "vitest";

import {
  createIndieAuth,
  createIndieAuthStore,
  signAccessToken,
  verifyAccessToken,
  type AuthorizationApproval,
  type AuthorizationRequest,
  type IndieAuthConfig,
  type IndieAuthEnv,
} from "./index.js";

const harness = env as unknown as IndieAuthEnv;

const BASE = "https://example.com";
const CLIENT_ID = "https://app.example.org/";
const REDIRECT_URI = "https://app.example.org/callback";
const ME = "https://alice.example.com/";

// A real, fixed PKCE verifier/challenge pair (S256). The challenge is
// base64url(SHA-256(verifier)).
const CODE_VERIFIER =
  "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-dBjftJeZ4CVP-mB92K27";

async function s256(input: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input),
  );
  const bytes = new Uint8Array(digest);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

// --- DPoP proof helpers (real ES256 signatures, no mocking) ----------------

function bytesToBase64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

interface DpopKey {
  privateKey: CryptoKey;
  publicJwk: JsonWebKey;
}

async function makeDpopKey(): Promise<DpopKey> {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicJwk = (await crypto.subtle.exportKey(
    "jwk",
    pair.publicKey,
  )) as JsonWebKey;
  // Strip private members from the exported JWK so it is public-only.
  delete publicJwk.d;
  return { privateKey: pair.privateKey, publicJwk };
}

async function makeProof(
  key: DpopKey,
  htm: string,
  htu: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: key.publicJwk };
  const payload = {
    htm,
    htu,
    iat: Math.floor(Date.now() / 1000),
    jti: crypto.randomUUID(),
    ...extra,
  };
  const headerSeg = bytesToBase64url(
    new TextEncoder().encode(JSON.stringify(header)),
  );
  const payloadSeg = bytesToBase64url(
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  const signingInput = `${headerSeg}.${payloadSeg}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      key.privateKey,
      new TextEncoder().encode(signingInput),
    ),
  );
  return `${signingInput}.${bytesToBase64url(signature)}`;
}

// --- Config / handler builders ---------------------------------------------

function baseConfig(
  approve: (
    req: AuthorizationRequest,
  ) =>
    | Promise<AuthorizationApproval | Response>
    | AuthorizationApproval
    | Response,
): IndieAuthConfig {
  return {
    baseUrl: BASE,
    scopesSupported: ["create", "update", "media"],
    approveAuthorization: async (req) => approve(req),
  };
}

/** Auto-approving handler granting `me` and the requested scopes. */
function autoApproveHandler(scopes?: readonly string[]) {
  return createIndieAuth(
    baseConfig(() => ({
      me: ME,
      ...(scopes ? { scopes } : {}),
      profile: { name: "Alice" },
    })),
  );
}

async function authorizeUrl(challenge: string, scope = "create update") {
  const url = new URL(`${BASE}/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("redirect_uri", REDIRECT_URI);
  url.searchParams.set("state", "xyz123");
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("scope", scope);
  url.searchParams.set("me", ME);
  return url.toString();
}

const ctx = {} as ExecutionContext;

beforeEach(async () => {
  await createIndieAuthStore(harness).init();
});

describe("@dwk/indieauth metadata", () => {
  it("serves a discoverable metadata document", async () => {
    const handler = autoApproveHandler();
    const res = await handler(
      new Request(`${BASE}/.well-known/oauth-authorization-server`),
      harness,
      ctx,
    );
    expect(res.status).toBe(200);
    const meta = (await res.json()) as Record<string, unknown>;
    expect(meta.issuer).toBe(BASE);
    expect(meta.authorization_endpoint).toBe(`${BASE}/authorize`);
    expect(meta.token_endpoint).toBe(`${BASE}/token`);
    expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
    expect(meta.response_types_supported).toEqual(["code"]);
    expect(meta.grant_types_supported).toEqual(["authorization_code"]);
    expect(meta.scopes_supported).toEqual(["create", "update", "media"]);
    expect(meta.dpop_signing_alg_values_supported).toContain("ES256");
  });
});

describe("@dwk/indieauth authorization-code + PKCE + DPoP flow", () => {
  it("runs end to end and issues a DPoP-bound access token", async () => {
    const challenge = await s256(CODE_VERIFIER);
    const handler = autoApproveHandler();

    // 1. Authorization request → redirect with code.
    const authRes = await handler(
      new Request(await authorizeUrl(challenge), { redirect: "manual" }),
      harness,
      ctx,
    );
    expect(authRes.status).toBe(302);
    const location = new URL(authRes.headers.get("location")!);
    expect(location.searchParams.get("state")).toBe("xyz123");
    expect(location.searchParams.get("iss")).toBe(BASE);
    const code = location.searchParams.get("code");
    expect(code).toBeTruthy();

    // 2. Token request with a DPoP proof bound to the token endpoint.
    const key = await makeDpopKey();
    const proof = await makeProof(key, "POST", `${BASE}/token`);
    const tokenRes = await handler(
      new Request(`${BASE}/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          DPoP: proof,
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code!,
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT_URI,
          code_verifier: CODE_VERIFIER,
        }),
      }),
      harness,
      ctx,
    );
    expect(tokenRes.status).toBe(200);
    const body = (await tokenRes.json()) as Record<string, unknown>;
    expect(body.token_type).toBe("DPoP");
    expect(body.me).toBe(ME);
    expect(body.scope).toBe("create update");
    expect(body.expires_in).toBe(3600);
    expect((body.profile as { name: string }).name).toBe("Alice");
    const accessToken = body.access_token as string;

    // 3. The token verifies and carries the DPoP key thumbprint as cnf.jkt.
    const verified = await verifyAccessToken(
      accessToken,
      harness.TOKEN_SIGNING_KEY,
      { issuer: BASE },
    );
    expect(verified.valid).toBe(true);
    if (!verified.valid) return;
    expect(verified.claims.sub).toBe(ME);
    const jkt = verified.claims.cnf?.jkt;

    // 4. A Resource Server completes the binding: a DPoP proof for a protected
    //    request, carrying the access-token hash, verifies against cnf.jkt.
    const rsProof = await makeProof(key, "GET", `${BASE}/micropub`, {
      ath: await s256(accessToken),
    });
    const rsResult = await verifyDpopProof({
      proof: rsProof,
      htm: "GET",
      htu: `${BASE}/micropub`,
      accessToken,
      expectedJkt: jkt,
    });
    expect(rsResult.valid).toBe(true);
  });

  it("rejects a token request whose DPoP proof is for a different key", async () => {
    const challenge = await s256(CODE_VERIFIER);
    const handler = autoApproveHandler();
    const authRes = await handler(
      new Request(await authorizeUrl(challenge), { redirect: "manual" }),
      harness,
      ctx,
    );
    const code = new URL(authRes.headers.get("location")!).searchParams.get(
      "code",
    )!;

    const key = await makeDpopKey();
    const proof = await makeProof(key, "POST", `${BASE}/token`);
    const tokenRes = await handler(
      new Request(`${BASE}/token`, {
        method: "POST",
        headers: { DPoP: proof },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT_URI,
          code_verifier: CODE_VERIFIER,
        }),
      }),
      harness,
      ctx,
    );
    expect(tokenRes.status).toBe(200);
    const { access_token } = (await tokenRes.json()) as {
      access_token: string;
    };
    const verified = await verifyAccessToken(
      access_token,
      harness.TOKEN_SIGNING_KEY,
      { issuer: BASE },
    );
    if (!verified.valid) throw new Error("expected valid token");

    // A proof signed by a *different* key must not satisfy the binding.
    const otherKey = await makeDpopKey();
    const otherProof = await makeProof(otherKey, "GET", `${BASE}/micropub`, {
      ath: await s256(access_token),
    });
    const rsResult = await verifyDpopProof({
      proof: otherProof,
      htm: "GET",
      htu: `${BASE}/micropub`,
      accessToken: access_token,
      expectedJkt: verified.claims.cnf?.jkt,
    });
    expect(rsResult.valid).toBe(false);
    expect(rsResult.reason).toBe("jkt_mismatch");
  });
});

describe("@dwk/indieauth authorization endpoint validation", () => {
  it("requires PKCE", async () => {
    const handler = autoApproveHandler();
    const url = new URL(`${BASE}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", CLIENT_ID);
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("state", "s");
    const res = await handler(
      new Request(url.toString(), { redirect: "manual" }),
      harness,
      ctx,
    );
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("error")).toBe("invalid_request");
  });

  it("rejects a missing state with invalid_request (redirected)", async () => {
    const handler = autoApproveHandler();
    const url = new URL(`${BASE}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", CLIENT_ID);
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("code_challenge", await s256(CODE_VERIFIER));
    url.searchParams.set("code_challenge_method", "S256");
    const res = await handler(
      new Request(url.toString(), { redirect: "manual" }),
      harness,
      ctx,
    );
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("error")).toBe("invalid_request");
  });

  it("round-trips the exact state on a successful authorization", async () => {
    const handler = autoApproveHandler();
    const url = new URL(`${BASE}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", CLIENT_ID);
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("state", "round-trip-state");
    url.searchParams.set("code_challenge", await s256(CODE_VERIFIER));
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("me", ME);
    const res = await handler(
      new Request(url.toString(), { redirect: "manual" }),
      harness,
      ctx,
    );
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("state")).toBe("round-trip-state");
    expect(loc.searchParams.get("code")).toBeTruthy();
  });

  it("rejects a redirect_uri carrying a fragment", async () => {
    const handler = autoApproveHandler();
    const url = new URL(`${BASE}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", CLIENT_ID);
    url.searchParams.set("redirect_uri", `${REDIRECT_URI}#frag`);
    url.searchParams.set("code_challenge", await s256(CODE_VERIFIER));
    url.searchParams.set("code_challenge_method", "S256");
    const res = await handler(
      new Request(url.toString(), { redirect: "manual" }),
      harness,
      ctx,
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 (not 500) on a malformed token request body", async () => {
    const handler = autoApproveHandler();
    const res = await handler(
      new Request(`${BASE}/token`, {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=x" },
        body: "not actually multipart",
      }),
      harness,
      ctx,
    );
    expect(res.status).toBe(400);
  });

  it("rejects a cross-origin redirect_uri", async () => {
    const handler = autoApproveHandler();
    const url = new URL(`${BASE}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", CLIENT_ID);
    url.searchParams.set("redirect_uri", "https://evil.example/cb");
    url.searchParams.set("code_challenge", await s256(CODE_VERIFIER));
    url.searchParams.set("code_challenge_method", "S256");
    const res = await handler(
      new Request(url.toString(), { redirect: "manual" }),
      harness,
      ctx,
    );
    expect(res.status).toBe(400);
  });

  it("returns the hook's Response when it takes over (login/consent page)", async () => {
    const handler = createIndieAuth(
      baseConfig(() => new Response("login", { status: 401 })),
    );
    const res = await handler(
      new Request(await authorizeUrl(await s256(CODE_VERIFIER)), {
        redirect: "manual",
      }),
      harness,
      ctx,
    );
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("login");
  });
});

describe("@dwk/indieauth token endpoint", () => {
  async function getCode(handler = autoApproveHandler()): Promise<string> {
    const authRes = await handler(
      new Request(await authorizeUrl(await s256(CODE_VERIFIER)), {
        redirect: "manual",
      }),
      harness,
      ctx,
    );
    return new URL(authRes.headers.get("location")!).searchParams.get("code")!;
  }

  it("rejects a missing DPoP proof", async () => {
    const handler = autoApproveHandler();
    const code = await getCode(handler);
    const res = await handler(
      new Request(`${BASE}/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT_URI,
          code_verifier: CODE_VERIFIER,
        }),
      }),
      harness,
      ctx,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "invalid_dpop_proof",
    );
  });

  it("rejects a wrong PKCE verifier", async () => {
    const handler = autoApproveHandler();
    const code = await getCode(handler);
    const key = await makeDpopKey();
    const res = await handler(
      new Request(`${BASE}/token`, {
        method: "POST",
        headers: { DPoP: await makeProof(key, "POST", `${BASE}/token`) },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT_URI,
          code_verifier: "wrong-verifier-wrong-verifier-wrong-verifier-xx",
        }),
      }),
      harness,
      ctx,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "invalid_grant",
    );
  });

  it("redeems each code only once", async () => {
    const handler = autoApproveHandler();
    const code = await getCode(handler);
    const key = await makeDpopKey();
    const tokenReq = async () =>
      new Request(`${BASE}/token`, {
        method: "POST",
        headers: { DPoP: await makeProof(key, "POST", `${BASE}/token`) },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT_URI,
          code_verifier: CODE_VERIFIER,
        }),
      });

    const first = await handler(await tokenReq(), harness, ctx);
    expect(first.status).toBe(200);
    const second = await handler(await tokenReq(), harness, ctx);
    expect(second.status).toBe(400);
    expect(((await second.json()) as { error: string }).error).toBe(
      "invalid_grant",
    );
  });
});

describe("@dwk/indieauth profile-URL exchange", () => {
  it("returns the profile at the authorization endpoint (no token)", async () => {
    const handler = autoApproveHandler([]);
    const authRes = await handler(
      new Request(await authorizeUrl(await s256(CODE_VERIFIER), ""), {
        redirect: "manual",
      }),
      harness,
      ctx,
    );
    const code = new URL(authRes.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const res = await handler(
      new Request(`${BASE}/authorize`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT_URI,
          code_verifier: CODE_VERIFIER,
        }),
      }),
      harness,
      ctx,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { me: string };
    expect(body.me).toBe(ME);
  });
});

describe("@dwk/indieauth stored-profile shape validation", () => {
  async function codeWithStoredProfile(profile: string): Promise<string> {
    const store = createIndieAuthStore(harness);
    const code = `profile-shape-${crypto.randomUUID()}`;
    await store.saveAuthorizationCode({
      code,
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      scope: "create",
      me: ME,
      codeChallenge: await s256(CODE_VERIFIER),
      codeChallengeMethod: "S256",
      profile,
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    });
    return code;
  }

  async function redeemAtAuthorizeEndpoint(
    handler: ReturnType<typeof createIndieAuth>,
    code: string,
  ): Promise<Record<string, unknown>> {
    const res = await handler(
      new Request(`${BASE}/authorize`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT_URI,
          code_verifier: CODE_VERIFIER,
        }),
      }),
      harness,
      ctx,
    );
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  }

  it("omits a stored profile that is not an object", async () => {
    const handler = autoApproveHandler();
    const code = await codeWithStoredProfile(
      JSON.stringify(["not", "an", "object"]),
    );
    const body = await redeemAtAuthorizeEndpoint(handler, code);
    expect(body.me).toBe(ME);
    expect(body.profile).toBeUndefined();
  });

  it("omits a stored profile with a wrong-typed field", async () => {
    const handler = autoApproveHandler();
    const code = await codeWithStoredProfile(JSON.stringify({ name: 42 }));
    const body = await redeemAtAuthorizeEndpoint(handler, code);
    expect(body.profile).toBeUndefined();
  });

  it("still returns a well-formed stored profile", async () => {
    const handler = autoApproveHandler();
    const code = await codeWithStoredProfile(
      JSON.stringify({ name: "Alice", url: "https://alice.example.com/" }),
    );
    const body = await redeemAtAuthorizeEndpoint(handler, code);
    expect(body.profile).toEqual({
      name: "Alice",
      url: "https://alice.example.com/",
    });
  });
});

describe("@dwk/indieauth revocation", () => {
  it("revokes an issued token", async () => {
    const handler = autoApproveHandler();
    const store = createIndieAuthStore(harness);
    const authRes = await handler(
      new Request(await authorizeUrl(await s256(CODE_VERIFIER)), {
        redirect: "manual",
      }),
      harness,
      ctx,
    );
    const code = new URL(authRes.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const key = await makeDpopKey();
    const tokenRes = await handler(
      new Request(`${BASE}/token`, {
        method: "POST",
        headers: { DPoP: await makeProof(key, "POST", `${BASE}/token`) },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT_URI,
          code_verifier: CODE_VERIFIER,
        }),
      }),
      harness,
      ctx,
    );
    const { access_token } = (await tokenRes.json()) as {
      access_token: string;
    };
    const verified = await verifyAccessToken(
      access_token,
      harness.TOKEN_SIGNING_KEY,
      { issuer: BASE },
    );
    if (!verified.valid) throw new Error("expected valid token");
    const now = Math.floor(Date.now() / 1000);
    expect(await store.isTokenActive(verified.claims.jti, now)).toBe(true);

    const revRes = await handler(
      new Request(`${BASE}/revocation`, {
        method: "POST",
        body: new URLSearchParams({ token: access_token }),
      }),
      harness,
      ctx,
    );
    expect(revRes.status).toBe(200);
    expect(await store.isTokenActive(verified.claims.jti, now)).toBe(false);
  });
});

describe("@dwk/indieauth hardening (issue #41)", () => {
  const key = makeDpopKey();

  async function exchange(
    handler: ReturnType<typeof createIndieAuth>,
    code: string,
    tokenUrl = `${BASE}/token`,
  ): Promise<Response> {
    const dpopKey = await key;
    return handler(
      new Request(tokenUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          DPoP: await makeProof(dpopKey, "POST", `${BASE}/token`),
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT_URI,
          code_verifier: CODE_VERIFIER,
        }),
      }),
      harness,
      ctx,
    );
  }

  it("gives no access token for an authorization with no scope", async () => {
    const handler = autoApproveHandler([]);
    const authRes = await handler(
      new Request(await authorizeUrl(await s256(CODE_VERIFIER)), {
        redirect: "manual",
      }),
      harness,
      ctx,
    );
    const code = new URL(authRes.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const tokenRes = await exchange(handler, code);
    expect(tokenRes.status).toBe(400);
    expect(await tokenRes.json()).toMatchObject({ error: "invalid_scope" });
  });

  it("drops granted scopes the server does not advertise as supported", async () => {
    // scopesSupported is ["create", "update", "media"]; the hook tries to grant
    // an unsupported "delete" scope alongside a supported "create".
    const handler = autoApproveHandler(["create", "delete"]);
    const authRes = await handler(
      new Request(await authorizeUrl(await s256(CODE_VERIFIER)), {
        redirect: "manual",
      }),
      harness,
      ctx,
    );
    const code = new URL(authRes.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const tokenRes = await exchange(handler, code);
    expect(tokenRes.status).toBe(200);
    const body = (await tokenRes.json()) as { scope: string };
    expect(body.scope).toBe("create");
  });

  it("canonicalizes the approved `me` before persisting it", async () => {
    // The hook returns a non-canonical profile URL (empty path).
    const handler = createIndieAuth(
      baseConfig(() => ({ me: "https://alice.example.com" })),
    );
    const authRes = await handler(
      new Request(await authorizeUrl(await s256(CODE_VERIFIER)), {
        redirect: "manual",
      }),
      harness,
      ctx,
    );
    const code = new URL(authRes.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const tokenRes = await exchange(handler, code);
    expect(tokenRes.status).toBe(200);
    const body = (await tokenRes.json()) as { me: string };
    expect(body.me).toBe("https://alice.example.com/");
  });

  it("rejects an approval whose `me` is not a valid profile URL", async () => {
    const handler = createIndieAuth(
      baseConfig(() => ({ me: "https://user:pw@alice.example.com/" })),
    );
    const res = await handler(
      new Request(await authorizeUrl(await s256(CODE_VERIFIER)), {
        redirect: "manual",
      }),
      harness,
      ctx,
    );
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("error")).toBe("server_error");
    expect(loc.searchParams.get("code")).toBeNull();
  });

  it("binds the DPoP proof to the advertised token endpoint, not request.url", async () => {
    // Simulate a path-rewriting proxy: the request arrives on a different
    // origin but the same `/token` path, while the proof targets the advertised
    // token endpoint. Binding to request.url would reject this; binding to the
    // configured endpoint accepts it.
    const handler = autoApproveHandler();
    const authRes = await handler(
      new Request(await authorizeUrl(await s256(CODE_VERIFIER)), {
        redirect: "manual",
      }),
      harness,
      ctx,
    );
    const code = new URL(authRes.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const tokenRes = await exchange(
      handler,
      code,
      "https://internal-proxy.example/token",
    );
    expect(tokenRes.status).toBe(200);
  });

  it("rejects an http (non-loopback) client_id / redirect_uri", async () => {
    const handler = autoApproveHandler();
    const url = new URL(`${BASE}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", "http://app.example.org/");
    url.searchParams.set("redirect_uri", "http://app.example.org/callback");
    url.searchParams.set("code_challenge", await s256(CODE_VERIFIER));
    url.searchParams.set("code_challenge_method", "S256");
    const res = await handler(
      new Request(url.toString(), { redirect: "manual" }),
      harness,
      ctx,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "invalid_request",
    );
  });

  it("permits an http loopback client_id / redirect_uri for local dev", async () => {
    const handler = createIndieAuth(baseConfig(() => ({ me: ME })));
    const url = new URL(`${BASE}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", "http://127.0.0.1/");
    url.searchParams.set("redirect_uri", "http://127.0.0.1/callback");
    url.searchParams.set("state", "s");
    url.searchParams.set("code_challenge", await s256(CODE_VERIFIER));
    url.searchParams.set("code_challenge_method", "S256");
    const res = await handler(
      new Request(url.toString(), { redirect: "manual" }),
      harness,
      ctx,
    );
    expect(res.status).toBe(302);
    expect(
      new URL(res.headers.get("location")!).searchParams.get("code"),
    ).toBeTruthy();
  });

  it("rejects a client_id / redirect_uri with embedded credentials", async () => {
    const handler = autoApproveHandler();
    const url = new URL(`${BASE}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", "https://evil@app.example.org/");
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("code_challenge", await s256(CODE_VERIFIER));
    url.searchParams.set("code_challenge_method", "S256");
    const res = await handler(
      new Request(url.toString(), { redirect: "manual" }),
      harness,
      ctx,
    );
    expect(res.status).toBe(400);
  });

  it("rejects a redirect_uri carrying dot path segments", async () => {
    const handler = autoApproveHandler();
    const url = new URL(`${BASE}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", CLIENT_ID);
    url.searchParams.set("redirect_uri", "https://app.example.org/../evil");
    url.searchParams.set("code_challenge", await s256(CODE_VERIFIER));
    url.searchParams.set("code_challenge_method", "S256");
    const res = await handler(
      new Request(url.toString(), { redirect: "manual" }),
      harness,
      ctx,
    );
    expect(res.status).toBe(400);
  });

  it("rejects a non-loopback IP-literal client_id", async () => {
    const handler = autoApproveHandler();
    const url = new URL(`${BASE}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", "https://203.0.113.5/");
    url.searchParams.set("redirect_uri", "https://203.0.113.5/callback");
    url.searchParams.set("code_challenge", await s256(CODE_VERIFIER));
    url.searchParams.set("code_challenge_method", "S256");
    const res = await handler(
      new Request(url.toString(), { redirect: "manual" }),
      harness,
      ctx,
    );
    expect(res.status).toBe(400);
  });
});

describe("@dwk/indieauth resource indicators / audience (RFC 8707)", () => {
  const RS = "https://media.example.com/";
  const RS2 = "https://pod.example.com/";

  async function authorizeWith(
    handler: ReturnType<typeof createIndieAuth>,
    resources: readonly string[],
  ): Promise<Response> {
    const url = new URL(`${BASE}/authorize`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", CLIENT_ID);
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("state", "xyz123");
    url.searchParams.set("code_challenge", await s256(CODE_VERIFIER));
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("scope", "create");
    url.searchParams.set("me", ME);
    for (const resource of resources)
      url.searchParams.append("resource", resource);
    return handler(
      new Request(url.toString(), { redirect: "manual" }),
      harness,
      ctx,
    );
  }

  async function exchange(
    handler: ReturnType<typeof createIndieAuth>,
    code: string,
    resources: readonly string[] = [],
  ): Promise<Response> {
    const key = await makeDpopKey();
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code_verifier: CODE_VERIFIER,
    });
    for (const resource of resources) body.append("resource", resource);
    return handler(
      new Request(`${BASE}/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          DPoP: await makeProof(key, "POST", `${BASE}/token`),
        },
        body,
      }),
      harness,
      ctx,
    );
  }

  it("audience-restricts the issued token to the requested resource", async () => {
    const handler = autoApproveHandler();
    const authRes = await authorizeWith(handler, [RS]);
    expect(authRes.status).toBe(302);
    const code = new URL(authRes.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const tokenRes = await exchange(handler, code);
    expect(tokenRes.status).toBe(200);
    const { access_token } = (await tokenRes.json()) as {
      access_token: string;
    };

    // The RS it was minted for accepts it; a different RS is rejected.
    const forRs = await verifyAccessToken(
      access_token,
      harness.TOKEN_SIGNING_KEY,
      {
        issuer: BASE,
        audience: RS,
      },
    );
    expect(forRs.valid).toBe(true);
    if (forRs.valid) expect(forRs.claims.aud).toEqual([RS]);
    const forOther = await verifyAccessToken(
      access_token,
      harness.TOKEN_SIGNING_KEY,
      { issuer: BASE, audience: RS2 },
    );
    expect(forOther.valid).toBe(false);
    if (!forOther.valid) expect(forOther.reason).toBe("audience_mismatch");
  });

  it("rejects a malformed resource at authorization with invalid_target", async () => {
    const handler = autoApproveHandler();
    const authRes = await authorizeWith(handler, [`${RS}#frag`]);
    expect(authRes.status).toBe(302);
    const loc = new URL(authRes.headers.get("location")!);
    expect(loc.searchParams.get("error")).toBe("invalid_target");
    expect(loc.searchParams.get("code")).toBeNull();
  });

  it("lets the token request narrow to a subset of authorized resources", async () => {
    const handler = autoApproveHandler();
    const authRes = await authorizeWith(handler, [RS, RS2]);
    const code = new URL(authRes.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const tokenRes = await exchange(handler, code, [RS2]);
    expect(tokenRes.status).toBe(200);
    const { access_token } = (await tokenRes.json()) as {
      access_token: string;
    };
    const verified = await verifyAccessToken(
      access_token,
      harness.TOKEN_SIGNING_KEY,
      { issuer: BASE, audience: RS2 },
    );
    expect(verified.valid).toBe(true);
    if (verified.valid) expect(verified.claims.aud).toEqual([RS2]);
  });

  it("rejects a token-request resource not granted at authorization", async () => {
    const handler = autoApproveHandler();
    const authRes = await authorizeWith(handler, [RS]);
    const code = new URL(authRes.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const tokenRes = await exchange(handler, code, [RS2]);
    expect(tokenRes.status).toBe(400);
    expect(((await tokenRes.json()) as { error: string }).error).toBe(
      "invalid_target",
    );
  });

  it("honours a resource-indicator policy that rejects a resource", async () => {
    const handler = createIndieAuth({
      ...baseConfig(() => ({ me: ME })),
      resourceIndicatorPolicy: (resource) => resource === RS,
    });
    const authRes = await authorizeWith(handler, [RS2]);
    expect(authRes.status).toBe(302);
    expect(
      new URL(authRes.headers.get("location")!).searchParams.get("error"),
    ).toBe("invalid_target");
  });
});

describe("@dwk/indieauth store migration (resource column)", () => {
  it("adds the resource column to a legacy authorization_codes table", async () => {
    const db = harness.AUTH_DB;
    // Recreate the pre-RFC-8707 schema (no `resource` column), as a database
    // provisioned before this change would have.
    await db.prepare("DROP TABLE IF EXISTS authorization_codes").run();
    await db
      .prepare(
        `CREATE TABLE authorization_codes (
           code TEXT PRIMARY KEY,
           client_id TEXT NOT NULL,
           redirect_uri TEXT NOT NULL,
           scope TEXT NOT NULL,
           me TEXT NOT NULL,
           code_challenge TEXT NOT NULL,
           code_challenge_method TEXT NOT NULL,
           profile TEXT,
           expires_at INTEGER NOT NULL,
           used INTEGER NOT NULL DEFAULT 0
         )`,
      )
      .run();

    const store = createIndieAuthStore(harness);
    await store.init(); // migrates: ALTER TABLE ... ADD COLUMN resource

    // Saving and redeeming a code that carries resources now works rather than
    // crashing with `no such column: resource`.
    const now = Math.floor(Date.now() / 1000);
    await store.saveAuthorizationCode({
      code: "migration-code",
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      scope: "create",
      me: ME,
      codeChallenge: "challenge",
      codeChallengeMethod: "S256",
      profile: null,
      resources: ["https://media.example.com/"],
      expiresAt: now + 600,
    });
    const redeemed = await store.redeemAuthorizationCode("migration-code", now);
    expect(redeemed?.resources).toEqual(["https://media.example.com/"]);

    // init() is idempotent: re-running it with the column present is a no-op.
    await store.init();
  });
});

describe("@dwk/indieauth routing and method handling", () => {
  it("returns 405 for a non-GET on the metadata endpoint", async () => {
    const handler = autoApproveHandler();
    const res = await handler(
      new Request(`${BASE}/.well-known/oauth-authorization-server`, {
        method: "POST",
      }),
      harness,
      ctx,
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
  });

  it("returns 405 for a non-POST on the token endpoint", async () => {
    const handler = autoApproveHandler();
    const res = await handler(new Request(`${BASE}/token`), harness, ctx);
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("returns 405 for a non-POST on the revocation endpoint", async () => {
    const handler = autoApproveHandler();
    const res = await handler(new Request(`${BASE}/revocation`), harness, ctx);
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("returns 405 for an unsupported method on the authorization endpoint", async () => {
    const handler = autoApproveHandler();
    const res = await handler(
      new Request(`${BASE}/authorize`, { method: "DELETE" }),
      harness,
      ctx,
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, POST");
  });

  it("returns 404 for an unrouted path", async () => {
    const handler = autoApproveHandler();
    const res = await handler(new Request(`${BASE}/nope`), harness, ctx);
    expect(res.status).toBe(404);
  });

  it("redirects with unsupported_response_type for response_type=token", async () => {
    const handler = autoApproveHandler();
    const url = new URL(`${BASE}/authorize`);
    url.searchParams.set("response_type", "token");
    url.searchParams.set("client_id", CLIENT_ID);
    url.searchParams.set("redirect_uri", REDIRECT_URI);
    url.searchParams.set("state", "s");
    url.searchParams.set("code_challenge", await s256(CODE_VERIFIER));
    url.searchParams.set("code_challenge_method", "S256");
    const res = await handler(
      new Request(url.toString(), { redirect: "manual" }),
      harness,
      ctx,
    );
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("error")).toBe("unsupported_response_type");
  });
});

describe("@dwk/indieauth token endpoint error paths", () => {
  async function codeFor(
    handler: ReturnType<typeof createIndieAuth>,
  ): Promise<string> {
    const authRes = await handler(
      new Request(await authorizeUrl(await s256(CODE_VERIFIER)), {
        redirect: "manual",
      }),
      harness,
      ctx,
    );
    return new URL(authRes.headers.get("location")!).searchParams.get("code")!;
  }

  it("rejects an unsupported grant_type", async () => {
    const handler = autoApproveHandler();
    const res = await handler(
      new Request(`${BASE}/token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "client_credentials" }),
      }),
      harness,
      ctx,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "unsupported_grant_type",
    );
  });

  it("rejects a request missing required fields", async () => {
    const handler = autoApproveHandler();
    const res = await handler(
      new Request(`${BASE}/token`, {
        method: "POST",
        body: new URLSearchParams({ grant_type: "authorization_code" }),
      }),
      harness,
      ctx,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "invalid_request",
    );
  });

  it("takes no parameters from a body that is too large", async () => {
    const handler = autoApproveHandler();
    const send = async (padding: string) => {
      const res = await handler(
        new Request(`${BASE}/token`, {
          method: "POST",
          body: new URLSearchParams({
            grant_type: "authorization_code",
            padding,
          }),
        }),
        harness,
        ctx,
      );
      expect(res.status).toBe(400);
      return ((await res.json()) as { error: string }).error;
    };
    expect(await send("")).toBe("invalid_request");
    expect(await send("x".repeat(64 * 1024))).toBe("unsupported_grant_type");
  });

  it("rejects when the client_id does not match the authorization request", async () => {
    const handler = autoApproveHandler();
    const code = await codeFor(handler);
    const res = await handler(
      new Request(`${BASE}/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: "https://other-app.example/",
          redirect_uri: REDIRECT_URI,
          code_verifier: CODE_VERIFIER,
        }),
      }),
      harness,
      ctx,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "invalid_grant",
    );
  });

  it("rejects a present-but-invalid DPoP proof", async () => {
    const handler = autoApproveHandler();
    const code = await codeFor(handler);
    const res = await handler(
      new Request(`${BASE}/token`, {
        method: "POST",
        headers: { DPoP: "not.a.valid.proof" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT_URI,
          code_verifier: CODE_VERIFIER,
        }),
      }),
      harness,
      ctx,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "invalid_dpop_proof",
    );
  });
});

describe("@dwk/indieauth revocation no-ops (RFC 7009)", () => {
  it("returns 200 with no token parameter", async () => {
    const handler = autoApproveHandler();
    const res = await handler(
      new Request(`${BASE}/revocation`, {
        method: "POST",
        body: new URLSearchParams({}),
      }),
      harness,
      ctx,
    );
    expect(res.status).toBe(200);
  });

  it("returns 200 for an unparseable token (silently accepted)", async () => {
    const handler = autoApproveHandler();
    const res = await handler(
      new Request(`${BASE}/revocation`, {
        method: "POST",
        body: new URLSearchParams({ token: "not-a-real-token" }),
      }),
      harness,
      ctx,
    );
    expect(res.status).toBe(200);
  });
});

describe("@dwk/indieauth fails loudly on missing bindings", () => {
  it("throws when the signing key is absent", async () => {
    const handler = autoApproveHandler();
    await expect(
      handler(
        new Request(`${BASE}/.well-known/oauth-authorization-server`),
        { AUTH_DB: harness.AUTH_DB } as IndieAuthEnv,
        ctx,
      ),
    ).rejects.toThrow(/TOKEN_SIGNING_KEY/);
  });

  it("throws when the D1 binding is absent", async () => {
    const handler = autoApproveHandler();
    await expect(
      handler(
        new Request(`${BASE}/.well-known/oauth-authorization-server`),
        { TOKEN_SIGNING_KEY: "k" } as IndieAuthEnv,
        ctx,
      ),
    ).rejects.toThrow(/AUTH_DB/);
  });
});

describe("@dwk/indieauth unhandled dispatch errors", () => {
  it("returns a structured 500 instead of throwing when the approval hook throws", async () => {
    const handler = createIndieAuth(
      baseConfig(() => {
        throw new Error("sensitive backend detail");
      }),
    );
    const res = await handler(
      new Request(await authorizeUrl(await s256(CODE_VERIFIER)), {
        redirect: "manual",
      }),
      harness,
      ctx,
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as {
      error: string;
      error_description: string;
    };
    expect(body.error).toBe("server_error");
    expect(body.error_description).not.toContain("sensitive backend detail");
  });

  it("returns a structured 500 instead of throwing on an unexpected D1 failure", async () => {
    const handler = autoApproveHandler();
    const brokenDb = {
      prepare: () => {
        throw new Error("simulated D1 outage: internal detail");
      },
    } as unknown as D1Database;
    const res = await handler(
      new Request(await authorizeUrl(await s256(CODE_VERIFIER)), {
        redirect: "manual",
      }),
      { ...harness, AUTH_DB: brokenDb },
      ctx,
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as {
      error: string;
      error_description: string;
    };
    expect(body.error).toBe("server_error");
    expect(body.error_description).not.toContain("simulated D1 outage");
  });
});

describe("@dwk/indieauth opt-in Bearer tokens", () => {
  function bearerHandler(policy: IndieAuthConfig["bearerTokens"] = {}) {
    return createIndieAuth({
      ...baseConfig(() => ({ me: ME, profile: { name: "Alice" } })),
      bearerTokens: policy,
    });
  }

  async function redeem(
    handler: ReturnType<typeof createIndieAuth>,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    const authRes = await handler(
      new Request(await authorizeUrl(await s256(CODE_VERIFIER)), {
        redirect: "manual",
      }),
      harness,
      ctx,
    );
    const code = new URL(authRes.headers.get("location")!).searchParams.get(
      "code",
    )!;
    return handler(
      new Request(`${BASE}/token`, {
        method: "POST",
        headers,
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT_URI,
          code_verifier: CODE_VERIFIER,
        }),
      }),
      harness,
      ctx,
    );
  }

  it("issues an unbound Bearer token, narrowed to the policy, to a request with no proof", async () => {
    const res = await redeem(
      bearerHandler({ lifetimeSeconds: 600, scopes: ["create", "media"] }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.token_type).toBe("Bearer");
    expect(body.scope).toBe("create");
    expect(body.expires_in).toBe(600);
    expect(body.me).toBe(ME);

    const verified = await verifyAccessToken(
      body.access_token as string,
      harness.TOKEN_SIGNING_KEY,
      { issuer: BASE },
    );
    expect(verified.valid).toBe(true);
    if (!verified.valid) return;
    expect(verified.claims.cnf).toBeUndefined();
    expect(verified.claims.scope).toBe("create");
    expect(verified.claims.exp - verified.claims.iat).toBe(600);

    // Recorded like any token, so it can be revoked.
    const store = createIndieAuthStore(harness);
    const now = Math.floor(Date.now() / 1000);
    expect(await store.isTokenActive(verified.claims.jti, now)).toBe(true);
    await bearerHandler()(
      new Request(`${BASE}/revocation`, {
        method: "POST",
        body: new URLSearchParams({ token: body.access_token as string }),
      }),
      harness,
      ctx,
    );
    expect(await store.isTokenActive(verified.claims.jti, now)).toBe(false);
  });

  it("defaults to the access-token lifetime and every supported scope", async () => {
    const body = (await (await redeem(bearerHandler())).json()) as Record<
      string,
      unknown
    >;
    expect(body.token_type).toBe("Bearer");
    expect(body.scope).toBe("create update");
    expect(body.expires_in).toBe(3600);
  });

  it("still issues a DPoP-bound token to a request with a valid proof", async () => {
    const key = await makeDpopKey();
    const res = await redeem(bearerHandler(), {
      DPoP: await makeProof(key, "POST", `${BASE}/token`),
    });
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.token_type).toBe("DPoP");
    const verified = await verifyAccessToken(
      body.access_token as string,
      harness.TOKEN_SIGNING_KEY,
      { issuer: BASE },
    );
    expect(verified.valid && verified.claims.cnf?.jkt).toBeTruthy();
  });

  it("never downgrades a request whose proof is invalid", async () => {
    const res = await redeem(bearerHandler(), { DPoP: "not.a.valid.proof" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "invalid_dpop_proof",
    );
  });

  it("refuses a Bearer token when none of the granted scopes is allowed", async () => {
    const res = await redeem(bearerHandler({ scopes: ["media"] }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "invalid_scope",
    );
  });

  it("rejects a Bearer lifetime longer than the access-token lifetime", () => {
    expect(() => bearerHandler({ lifetimeSeconds: 7200 })).toThrow(
      /bearerTokens\.lifetimeSeconds/,
    );
  });
});

describe("@dwk/indieauth token introspection (RFC 7662, IndieAuth §6.1)", () => {
  const SECRET = "rs-secret";
  const introspecting = (bearerTokens?: IndieAuthConfig["bearerTokens"]) =>
    createIndieAuth({
      ...baseConfig(() => ({ me: ME })),
      ...(bearerTokens ? { bearerTokens } : {}),
      authorizeIntrospection: (req) =>
        req.headers.get("authorization") === `Bearer ${SECRET}`,
    });

  async function issue(
    handler: ReturnType<typeof createIndieAuth>,
    dpop: boolean,
  ): Promise<string> {
    const authRes = await handler(
      new Request(await authorizeUrl(await s256(CODE_VERIFIER)), {
        redirect: "manual",
      }),
      harness,
      ctx,
    );
    const code = new URL(authRes.headers.get("location")!).searchParams.get(
      "code",
    )!;
    const headers: Record<string, string> = dpop
      ? { DPoP: await makeProof(await makeDpopKey(), "POST", `${BASE}/token`) }
      : {};
    const res = await handler(
      new Request(`${BASE}/token`, {
        method: "POST",
        headers,
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT_URI,
          code_verifier: CODE_VERIFIER,
        }),
      }),
      harness,
      ctx,
    );
    return ((await res.json()) as { access_token: string }).access_token;
  }

  const introspect = (
    handler: ReturnType<typeof createIndieAuth>,
    token: string,
    secret = SECRET,
  ) =>
    handler(
      new Request(`${BASE}/introspect`, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: new URLSearchParams({ token }),
      }),
      harness,
      ctx,
    );

  const metadata = async (handler: ReturnType<typeof createIndieAuth>) =>
    (await (
      await handler(
        new Request(`${BASE}/.well-known/oauth-authorization-server`),
        harness,
        ctx,
      )
    ).json()) as Record<string, unknown>;

  it("is advertised and served only when configured", async () => {
    const plain = autoApproveHandler();
    expect((await metadata(plain)).introspection_endpoint).toBeUndefined();
    expect((await introspect(plain, "x")).status).toBe(404);
    expect((await metadata(introspecting())).introspection_endpoint).toBe(
      `${BASE}/introspect`,
    );
  });

  it("always advertises the iss authorization-response parameter", async () => {
    expect(
      (await metadata(autoApproveHandler()))
        .authorization_response_iss_parameter_supported,
    ).toBe(true);
  });

  it("requires the deployer's authorization", async () => {
    const res = await introspect(introspecting(), "anything", "wrong");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/^Bearer/);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("accepts only POST", async () => {
    const res = await introspecting()(
      new Request(`${BASE}/introspect`),
      harness,
      ctx,
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("reports an expired token as inactive, uncached", async () => {
    const issuedAt = Math.floor(Date.now() / 1000) - 7200;
    const { token, claims } = await signAccessToken(harness.TOKEN_SIGNING_KEY, {
      issuer: BASE,
      me: ME,
      clientId: CLIENT_ID,
      scope: "create",
      jkt: "thumbprint",
      lifetimeSeconds: 3600,
      now: issuedAt,
    });
    await createIndieAuthStore(harness).recordToken({
      jti: claims.jti,
      clientId: CLIENT_ID,
      me: ME,
      scope: "create",
      jkt: "thumbprint",
      issuedAt: claims.iat,
      expiresAt: claims.exp,
    });
    const res = await introspect(introspecting(), token);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ active: false });
  });

  it("describes an active DPoP-bound token, cnf included", async () => {
    const handler = introspecting();
    const token = await issue(handler, true);
    const res = await introspect(handler, token);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      active: true,
      me: ME,
      client_id: CLIENT_ID,
      scope: "create update",
      token_type: "DPoP",
    });
    expect((body.cnf as { jkt: string }).jkt).toBeTruthy();
    expect(typeof body.exp).toBe("number");
    expect(typeof body.iat).toBe("number");
  });

  it("describes an opt-in Bearer token without cnf", async () => {
    const handler = introspecting({});
    const body = (await (
      await introspect(handler, await issue(handler, false))
    ).json()) as Record<string, unknown>;
    expect(body.active).toBe(true);
    expect(body.token_type).toBe("Bearer");
    expect(body.cnf).toBeUndefined();
  });

  it("reports a revoked, forged, or missing token as inactive, with no reason", async () => {
    const handler = introspecting();
    const token = await issue(handler, true);
    await handler(
      new Request(`${BASE}/revocation`, {
        method: "POST",
        body: new URLSearchParams({ token }),
      }),
      harness,
      ctx,
    );
    for (const t of [token, `${token}x`, ""]) {
      expect(await (await introspect(handler, t)).json()).toEqual({
        active: false,
      });
    }
  });
});

describe("@dwk/indieauth client ID metadata documents", () => {
  const CLAUDE_CODE = "https://claude.ai/oauth/claude-code-client-metadata";
  const document = {
    client_id: CLAUDE_CODE,
    client_name: "Claude Code",
    redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
  };

  /** Starts a sign-in where the address of the client has `body`. */
  async function authorize(
    clientId: string,
    redirectUri: string,
    body: () => Response | Promise<Response>,
    extra: Partial<IndieAuthConfig> = {},
  ) {
    const fetched: string[] = [];
    const handler = createIndieAuth({
      ...baseConfig(() => ({ me: ME })),
      clientIdMetadataDocuments: true,
      fetch: async (input) => {
        fetched.push(String(input));
        return body();
      },
      ...extra,
    });
    const url = new URL(await authorizeUrl(await s256(CODE_VERIFIER)));
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    const res = await handler(
      new Request(url, { redirect: "manual" }),
      harness,
      ctx,
    );
    return {
      status: res.status,
      location: res.headers.get("location"),
      fetched,
    };
  }

  it("is advertised only when it is on", async () => {
    const read = async (clientIdMetadataDocuments: boolean) => {
      const handler = createIndieAuth({
        ...baseConfig(() => ({ me: ME })),
        clientIdMetadataDocuments,
      });
      const res = await handler(
        new Request(`${BASE}/.well-known/oauth-authorization-server`),
        harness,
        ctx,
      );
      return (await res.json()) as Record<string, unknown>;
    };
    expect(await read(true)).toMatchObject({
      client_id_metadata_document_supported: true,
      token_endpoint_auth_methods_supported: ["none"],
    });
    expect(await read(false)).not.toHaveProperty(
      "client_id_metadata_document_supported",
    );
  });

  it("sends the code to a listed loopback address on any port", async () => {
    for (const redirectUri of [
      "http://localhost:3118/callback",
      "http://127.0.0.1:50000/callback",
    ]) {
      const { status, location, fetched } = await authorize(
        CLAUDE_CODE,
        redirectUri,
        () => Response.json(document),
      );
      expect(status, redirectUri).toBe(302);
      expect(location!.startsWith(`${redirectUri}?code=`)).toBe(true);
      expect(fetched).toEqual([CLAUDE_CODE]);
    }
  });

  it("refuses an address that the document does not list, also on the client's origin", async () => {
    for (const redirectUri of [
      "http://localhost:3118/other",
      "https://localhost:3118/callback",
      "http://localhost.evil.example/callback",
      "https://evil.example/callback",
      "https://claude.ai/callback",
    ]) {
      const { status } = await authorize(CLAUDE_CODE, redirectUri, () =>
        Response.json(document),
      );
      expect(status, redirectUri).toBe(400);
    }
  });

  it("refuses a document for another client, or with a bad list", async () => {
    for (const body of [
      { ...document, client_id: "https://other.example/client" },
      { ...document, redirect_uris: [1, "http://[bad"] },
      { ...document, redirect_uris: "https://claude.ai/callback" },
    ]) {
      for (const redirectUri of [
        "http://localhost:3118/callback",
        "https://claude.ai/callback",
      ]) {
        const { status } = await authorize(CLAUDE_CODE, redirectUri, () =>
          Response.json(body),
        );
        expect(status, JSON.stringify(body)).toBe(400);
      }
    }
  });

  it("resolves a relative entry against the client_id", async () => {
    const body = () =>
      Response.json({ client_id: CLIENT_ID, redirect_uris: ["/callback"] });
    expect((await authorize(CLIENT_ID, REDIRECT_URI, body)).status).toBe(302);
    expect(
      (await authorize(CLIENT_ID, "https://app.example.org/other", body))
        .status,
    ).toBe(400);
  });

  it("keeps the same-origin rule for a client that publishes no list", async () => {
    const none = [
      () =>
        new Response("<html></html>", {
          headers: { "content-type": "text/html" },
        }),
      () => new Response(null, { status: 404 }),
      () => Response.json({ hello: "world" }),
      () => Response.json({ client_id: CLIENT_ID, client_name: "App" }),
    ];
    for (const body of none) {
      expect((await authorize(CLIENT_ID, REDIRECT_URI, body)).status).toBe(302);
      for (const redirectUri of [
        "https://evil.example/cb",
        "http://localhost:3118/callback",
      ]) {
        expect((await authorize(CLIENT_ID, redirectUri, body)).status).toBe(
          400,
        );
      }
    }
  });

  it("refuses a client whose document it cannot read, and logs why", async () => {
    const json = { headers: { "content-type": "application/json" } };
    const failures: [string, () => Response | Promise<Response>][] = [
      ["status_503", () => new Response("busy", { status: 503 })],
      ["status_403", () => new Response("no", { status: 403 })],
      ["fetch_failed", () => Promise.reject(new TypeError("no network"))],
      ["json_invalid", () => new Response("{", json)],
      ["body_unreadable", () => new Response(`"${"x".repeat(70_000)}"`, json)],
      [
        "too_many_redirects",
        () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://app.example.org/new" },
          }),
      ],
    ];
    for (const [reason, body] of failures) {
      const logged: [string, unknown][] = [];
      const record = (event: string, fields?: unknown) => {
        logged.push([event, fields]);
      };
      const { status } = await authorize(CLIENT_ID, REDIRECT_URI, body, {
        logger: { debug: record, info: record, warn: record, error: record },
      });
      expect(status, reason).toBe(400);
      expect(logged).toContainEqual([
        "indieauth.client_document.unreadable",
        { reason, clientHost: "app.example.org" },
      ]);
    }
  });

  it("reads the document of a local client only from an allowed host", async () => {
    const local = "http://127.0.0.1:4321/id";
    const body = () =>
      Response.json({
        client_id: local,
        redirect_uris: ["http://localhost/callback"],
      });
    const redirectUri = "http://localhost:3118/callback";
    const allowed = await authorize(local, redirectUri, body, {
      fetchAllowedHosts: ["127.0.0.1:4321"],
    });
    expect(allowed.status).toBe(302);
    expect(allowed.fetched).toEqual([local]);
    const refused = await authorize(local, redirectUri, body);
    expect(refused.status).toBe(400);
    expect(refused.fetched).toEqual([]);
  });

  it("never fetches from a private host", async () => {
    const { status, fetched } = await authorize(
      "https://internal.localhost/client",
      "http://localhost:3118/callback",
      () => Response.json(document),
    );
    expect(status).toBe(400);
    expect(fetched).toEqual([]);
  });

  it("fetches nothing and refuses localhost when it is off", async () => {
    const { status, fetched } = await authorize(
      CLAUDE_CODE,
      "http://localhost:3118/callback",
      () => Response.json(document),
      { clientIdMetadataDocuments: false },
    );
    expect(status).toBe(400);
    expect(fetched).toEqual([]);
  });
});

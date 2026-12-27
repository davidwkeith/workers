/**
 * Test-only: the owner's account behind an injected `fetch`. A PLC directory, an
 * authorization server for confidential clients, and a repository, which check
 * what the specifications tell a server to check. Excluded from the build.
 */

import { verifyDpopProof } from "@dwk/dpop";
import { sha256Base64url } from "@dwk/atproto-oauth/client";

export const OWNER = "did:plc:owneraaaaaaaaaaaaaaaaaaa";
export const STRANGER = "did:plc:strangeraaaaaaaaaaaaaaaa";
export const PDS = "https://pds.example.net";
export const ISSUER = "https://auth.example.net";

type Json = Record<string, unknown>;

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const decode = (part: string): string =>
  atob(part.replace(/-/g, "+").replace(/_/g, "/"));

interface Session {
  readonly did: string;
  readonly jkt: string;
  readonly kid: string;
  readonly scope: string;
  refreshToken: string;
  access: { token: string; expiresAt: number };
}

export class TestAccount {
  /** Requests that left the site, in order. */
  readonly requests: { url: string; method: string }[] = [];
  /** `collection/rkey` → record. */
  readonly records = new Map<string, Json>();
  readonly blobs: { type: string; size: number }[] = [];
  /** Answer the next requests to a route (origin + path) in place of it. */
  readonly overrides = new Map<string, (body: string) => Response | null>();
  /** The account that approves. */
  approver = OWNER;
  /** Changes to a token response. */
  tokenResponse: Json = {};
  readonly #assertions = new Set<string>();
  readonly #proofs = new Set<string>();
  readonly #pushed = new Map<
    string,
    { params: URLSearchParams; jkt: string; kid: string }
  >();
  readonly #codes = new Map<
    string,
    { params: URLSearchParams; jkt: string; kid: string; did: string }
  >();
  sessions: Session[] = [];
  /** The nonces are different at the two servers. */
  #nonce = 1;

  constructor(
    readonly clientMetadata: (clientId: string) => Promise<Json>,
    readonly now: () => number,
  ) {}

  rotateNonce(): void {
    this.#nonce++;
  }

  count(path: string): number {
    return this.requests.filter((r) => new URL(r.url).pathname === path).length;
  }

  readonly fetch = async (
    input: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    const method = init.method ?? "GET";
    this.requests.push({ url: input, method });
    const url = new URL(input);
    const route = `${url.origin}${url.pathname}`;
    const override = this.overrides.get(route)?.(String(init.body));
    if (override) return override;

    if (route === `https://plc.directory/${OWNER}`) {
      return json({
        id: OWNER,
        alsoKnownAs: ["at://site.example"],
        service: [
          {
            id: "#atproto_pds",
            type: "AtprotoPersonalDataServer",
            serviceEndpoint: PDS,
          },
        ],
      });
    }
    if (route === `${PDS}/.well-known/oauth-protected-resource`) {
      return json({ resource: PDS, authorization_servers: [ISSUER] });
    }
    if (route === `${ISSUER}/.well-known/oauth-authorization-server`) {
      return json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/oauth/authorize`,
        token_endpoint: `${ISSUER}/oauth/token`,
        pushed_authorization_request_endpoint: `${ISSUER}/oauth/par`,
        revocation_endpoint: `${ISSUER}/oauth/revoke`,
        scopes_supported: ["atproto", "transition:generic"],
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
        token_endpoint_auth_signing_alg_values_supported: ["ES256"],
        dpop_signing_alg_values_supported: ["ES256"],
        authorization_response_iss_parameter_supported: true,
        require_pushed_authorization_requests: true,
        client_id_metadata_document_supported: true,
      });
    }
    if (url.origin === ISSUER) return this.#authorizationServer(url, init);
    if (url.origin === PDS && url.pathname.startsWith("/xrpc/")) {
      return this.#repository(url, init);
    }
    return new Response("not found", { status: 404 });
  };

  /** The owner approves at the server. Gives the callback URL. */
  approve(authorizeUrl: string): URL {
    const url = new URL(authorizeUrl);
    const requestUri = url.searchParams.get("request_uri")!;
    const pushed = this.#pushed.get(requestUri);
    if (!pushed) throw new Error("unknown request_uri");
    this.#pushed.delete(requestUri);
    const code = crypto.randomUUID();
    this.#codes.set(code, { ...pushed, did: this.approver });
    const callback = new URL(pushed.params.get("redirect_uri")!);
    callback.searchParams.set("state", pushed.params.get("state")!);
    callback.searchParams.set("iss", ISSUER);
    callback.searchParams.set("code", code);
    return callback;
  }

  /** Check a proof. Gives its key's thumbprint, or the reason of the refusal. */
  async #dpop(
    url: URL,
    init: RequestInit,
    nonce: string,
    access?: { readonly accessToken: string; readonly expectedJkt: string },
  ): Promise<{ jkt: string } | { refused: string }> {
    const proof = new Headers(init.headers).get("dpop") ?? "";
    const result = await verifyDpopProof({
      proof,
      htm: init.method ?? "GET",
      htu: url.href,
      expectedNonce: nonce,
      now: Math.floor(this.now() / 1000),
      ...access,
    });
    if (result.reason === "nonce_mismatch") {
      return { refused: "use_dpop_nonce" };
    }
    if (!result.valid || this.#proofs.has(result.jti!)) {
      return { refused: "invalid_dpop_proof" };
    }
    this.#proofs.add(result.jti!);
    return { jkt: result.jkt! };
  }

  /** RFC 7523 client authentication. Gives the key id, or `null`. */
  async #client(params: URLSearchParams): Promise<string | null> {
    const clientId = params.get("client_id") ?? "";
    const metadata = await this.clientMetadata(clientId);
    const [h = "", p = "", s = ""] = (
      params.get("client_assertion") ?? ""
    ).split(".");
    const header = JSON.parse(decode(h)) as Json;
    const claims = JSON.parse(decode(p)) as Json;
    const { keys } = metadata.jwks as {
      keys: (JsonWebKey & { kid: string })[];
    };
    const jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk || "d" in jwk) return null;
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty!, crv: jwk.crv!, x: jwk.x!, y: jwk.y! },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      Uint8Array.from(decode(s), (c) => c.charCodeAt(0)),
      new TextEncoder().encode(`${h}.${p}`),
    );
    const now = Math.floor(this.now() / 1000);
    if (
      !valid ||
      metadata.client_id !== clientId ||
      metadata.token_endpoint_auth_method !== "private_key_jwt" ||
      metadata.token_endpoint_auth_signing_alg !== "ES256" ||
      header.alg !== "ES256" ||
      claims.iss !== clientId ||
      claims.sub !== clientId ||
      claims.aud !== ISSUER ||
      Math.abs(Number(claims.iat) - now) > 60 ||
      Number(claims.exp) <= now ||
      this.#assertions.has(String(claims.jti))
    ) {
      return null;
    }
    this.#assertions.add(String(claims.jti));
    return jwk.kid;
  }

  async #authorizationServer(url: URL, init: RequestInit): Promise<Response> {
    const nonce = `auth-${this.#nonce}`;
    const headers = { "dpop-nonce": nonce };
    const params = new URLSearchParams(init.body as string);
    const kid = await this.#client(params);
    if (kid === null) return json({ error: "invalid_client" }, 401, headers);
    const dpop = await this.#dpop(url, init, nonce);
    if ("refused" in dpop) return json({ error: dpop.refused }, 400, headers);
    const { jkt } = dpop;

    if (url.pathname === "/oauth/par") {
      const client = await this.clientMetadata(params.get("client_id")!);
      const allowed = String(client.scope).split(" ");
      const ok =
        (client.redirect_uris as string[]).includes(
          params.get("redirect_uri") ?? "",
        ) &&
        (params.get("scope") ?? "")
          .split(" ")
          .every((s) => allowed.includes(s)) &&
        params.get("code_challenge_method") === "S256";
      if (!ok) return json({ error: "invalid_request" }, 400, headers);
      const requestUri = `urn:ietf:params:oauth:request_uri:${crypto.randomUUID()}`;
      this.#pushed.set(requestUri, { params, jkt, kid });
      return json({ request_uri: requestUri, expires_in: 299 }, 201, headers);
    }
    if (url.pathname === "/oauth/revoke") {
      const token = params.get("token");
      this.sessions = this.sessions.filter(
        (s) => s.refreshToken !== token && s.access.token !== token,
      );
      return json({}, 200, headers);
    }

    let session: Session | undefined;
    if (params.get("grant_type") === "refresh_token") {
      session = this.sessions.find(
        (s) => s.refreshToken === params.get("refresh_token"),
      );
    } else {
      const code = params.get("code") ?? "";
      const grant = this.#codes.get(code);
      this.#codes.delete(code);
      const challenge = await sha256Base64url(
        params.get("code_verifier") ?? "",
      );
      if (
        grant &&
        params.get("redirect_uri") === grant.params.get("redirect_uri") &&
        challenge === grant.params.get("code_challenge")
      ) {
        session = {
          did: grant.did,
          jkt: grant.jkt,
          kid: grant.kid,
          scope: grant.params.get("scope")!,
          refreshToken: "",
          access: { token: "", expiresAt: 0 },
        };
        this.sessions.push(session);
      }
    }
    if (!session || session.jkt !== jkt || session.kid !== kid) {
      return json({ error: "invalid_grant" }, 400, headers);
    }
    // Both tokens work until the next refresh, and never again after it.
    session.refreshToken = `refresh-${crypto.randomUUID()}`;
    session.access = {
      token: `access-${crypto.randomUUID()}`,
      expiresAt: this.now() + 900_000,
    };
    return json(
      {
        access_token: session.access.token,
        refresh_token: session.refreshToken,
        token_type: "DPoP",
        expires_in: 900,
        scope: session.scope,
        sub: session.did,
        ...this.tokenResponse,
      },
      200,
      headers,
    );
  }

  async #repository(url: URL, init: RequestInit): Promise<Response> {
    const nonce = `pds-${this.#nonce}`;
    const headers = { "dpop-nonce": nonce };
    const sent = new Headers(init.headers);
    const token = (sent.get("authorization") ?? "").replace(/^DPoP /, "");
    const session = this.sessions.find((s) => s.access.token === token);
    if (!session || session.access.expiresAt <= this.now()) {
      return json({ error: "invalid_token" }, 401, headers);
    }
    const dpop = await this.#dpop(url, init, nonce, {
      accessToken: token,
      expectedJkt: session.jkt,
    });
    if ("refused" in dpop) {
      return json({ error: dpop.refused }, 401, {
        ...headers,
        "www-authenticate": `DPoP error="${dpop.refused}"`,
      });
    }
    const scopes = session.scope.split(" ");
    const denied = (): Response =>
      json({ error: "ScopeMissingError" }, 403, headers);

    if (url.pathname === "/xrpc/com.atproto.repo.uploadBlob") {
      const type = sent.get("content-type")!;
      if (!type.startsWith("image/") || !scopes.includes("blob:image/*")) {
        return denied();
      }
      const size = (init.body as Uint8Array).length;
      this.blobs.push({ type, size });
      const ref = { $link: `cid-${this.blobs.length}` };
      return json(
        { blob: { $type: "blob", ref, mimeType: type, size } },
        200,
        headers,
      );
    }
    const body = JSON.parse(init.body as string) as Json;
    if (body.repo !== session.did) return denied();
    if (!scopes.includes(`repo:${String(body.collection)}`)) return denied();
    const id = `${String(body.collection)}/${String(body.rkey)}`;
    if (url.pathname === "/xrpc/com.atproto.repo.putRecord") {
      const record = body.record as Json;
      if (record.$type !== body.collection) {
        return json({ error: "InvalidRequest" }, 400, headers);
      }
      this.records.set(id, record);
      return json({ uri: `at://${session.did}/${id}`, cid: "x" }, 200, headers);
    }
    if (url.pathname === "/xrpc/com.atproto.repo.deleteRecord") {
      this.records.delete(id);
      return json({}, 200, headers);
    }
    return json({ error: "MethodNotImplemented" }, 501, headers);
  }
}

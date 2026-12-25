/**
 * Test-only: a small Atmosphere behind an injected `fetch`. A DNS resolver, a
 * PLC directory, a PDS, and an authorization server that checks what the
 * specification tells a server to check, so that the tests fail when the client
 * sends something a real server refuses. Excluded from the build.
 */

import { verifyDpopProof } from "@dwk/dpop";

import { sha256Base64url } from "./encoding.js";

export const ALICE = "did:plc:aliceaaaaaaaaaaaaaaaaaaa";
export const MALLORY = "did:plc:malloryaaaaaaaaaaaaaaaaa";
export const PDS = "https://pds.example.net";
export const ISSUER = "https://auth.example.net";

type Json = Record<string, unknown>;
type Route = (url: URL, init: RequestInit) => Response | Promise<Response>;

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

export function didDocument(did: string, handle: string, pds = PDS): Json {
  return {
    id: did,
    alsoKnownAs: [`at://${handle}`],
    service: [
      {
        id: "#atproto_pds",
        type: "AtprotoPersonalDataServer",
        serviceEndpoint: pds,
      },
    ],
  };
}

interface Pushed {
  readonly params: URLSearchParams;
  readonly jkt: string;
}

export class TestNetwork {
  /** Requests that left the client, in order. */
  readonly requests: { url: string; init: RequestInit }[] = [];
  /** `_atproto.` TXT records in presentation format, by handle. */
  readonly txt = new Map<string, string[]>();
  /** `/.well-known/atproto-did` bodies, by handle. */
  readonly wellKnown = new Map<string, string>();
  /** DID documents, by DID. */
  readonly documents = new Map<string, unknown>();
  /** Replace a route (origin + path) for one test. */
  readonly overrides = new Map<string, Route>();
  /** Changes to the token response. */
  tokenResponse: Json = {};
  resourceMetadata: Json = { resource: PDS, authorization_servers: [ISSUER] };
  serverMetadata: Json = {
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
  };
  /** Access tokens that the client gave back. */
  readonly revoked: string[] = [];
  readonly #pushed = new Map<string, Pushed>();
  readonly #codes = new Map<string, Pushed & { did: string }>();
  readonly #proofs = new Set<string>();
  #nonce = 1;

  /** @param clientMetadata reads the client metadata as a server would. */
  constructor(
    readonly clientMetadata: (clientId: string) => Promise<Json>,
    readonly now: () => number,
  ) {
    this.txt.set("alice.com", [`"did=${ALICE}"`]);
    this.documents.set(ALICE, didDocument(ALICE, "alice.com"));
  }

  /** The nonce the server accepts now. */
  get nonce(): string {
    return `nonce-${this.#nonce}`;
  }

  /** Make every nonce given so far too old. */
  rotateNonce(): void {
    this.#nonce++;
  }

  count(url: string): number {
    return this.requests.filter((r) => r.url.startsWith(url)).length;
  }

  readonly fetch = async (
    input: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    this.requests.push({ url: input, init });
    const url = new URL(input);
    const route = `${url.origin}${url.pathname}`;
    const override = this.overrides.get(route);
    if (override) return override(url, init);

    if (route === "https://cloudflare-dns.com/dns-query") {
      const name = url.searchParams.get("name") ?? "";
      const records = this.txt.get(name.replace(/^_atproto\./, "")) ?? [];
      return new Response(
        JSON.stringify({
          Status: records.length ? 0 : 3,
          Answer: records.map((data) => ({ name, type: 16, TTL: 60, data })),
        }),
        { headers: { "content-type": "application/dns-json" } },
      );
    }
    if (url.pathname === "/.well-known/atproto-did") {
      const body = this.wellKnown.get(url.host);
      if (body !== undefined) return new Response(body);
    }
    if (url.origin === "https://plc.directory") {
      const document = this.documents.get(url.pathname.slice(1));
      if (document) return json(document);
    }
    if (url.pathname === "/.well-known/did.json") {
      const document = this.documents.get(`did:web:${url.host}`);
      if (document) return json(document);
    }
    if (route === `${PDS}/.well-known/oauth-protected-resource`) {
      return json(this.resourceMetadata);
    }
    if (route === `${ISSUER}/.well-known/oauth-authorization-server`) {
      return json(this.serverMetadata);
    }
    if (route === `${ISSUER}/oauth/par`) return this.#par(url, init);
    if (route === `${ISSUER}/oauth/token`) return this.#token(url, init);
    if (route === `${ISSUER}/oauth/revoke`) return this.#revoke(url, init);
    return new Response("not found", { status: 404 });
  };

  /** The visitor approves at the server. Gives the callback URL. */
  approve(authorizeUrl: string, did = ALICE): URL {
    const url = new URL(authorizeUrl);
    if (`${url.origin}${url.pathname}` !== `${ISSUER}/oauth/authorize`) {
      throw new Error(`not the authorization endpoint: ${authorizeUrl}`);
    }
    const names = [...url.searchParams.keys()].sort().join();
    if (names !== "client_id,request_uri") {
      throw new Error(`unexpected authorization parameters: ${names}`);
    }
    const requestUri = url.searchParams.get("request_uri")!;
    const pushed = this.#pushed.get(requestUri);
    if (!pushed) throw new Error("unknown request_uri");
    this.#pushed.delete(requestUri);
    if (pushed.params.get("client_id") !== url.searchParams.get("client_id")) {
      throw new Error("client_id differs from the pushed request");
    }
    const code = crypto.randomUUID();
    this.#codes.set(code, { ...pushed, did });
    const callback = new URL(pushed.params.get("redirect_uri")!);
    callback.searchParams.set("state", pushed.params.get("state")!);
    callback.searchParams.set("iss", ISSUER);
    callback.searchParams.set("code", code);
    return callback;
  }

  /** Check the proof. Gives its key's thumbprint, or the refusal. */
  async #dpop(url: URL, init: RequestInit): Promise<string | Response> {
    const nonce = { "dpop-nonce": this.nonce };
    const result = await verifyDpopProof({
      proof: new Headers(init.headers).get("dpop") ?? "",
      htm: init.method ?? "GET",
      htu: url.href,
      expectedNonce: this.nonce,
      now: Math.floor(this.now() / 1000),
    });
    if (result.reason === "nonce_mismatch") {
      return json({ error: "use_dpop_nonce" }, 400, nonce);
    }
    if (!result.valid) {
      return json({ error: "invalid_dpop_proof" }, 400, nonce);
    }
    if (this.#proofs.has(result.jti!)) {
      return json({ error: "invalid_dpop_proof" }, 400, nonce);
    }
    this.#proofs.add(result.jti!);
    return result.jkt!;
  }

  async #par(url: URL, init: RequestInit): Promise<Response> {
    const jkt = await this.#dpop(url, init);
    if (jkt instanceof Response) return jkt;
    const params = new URLSearchParams(init.body as string);
    const client = await this.clientMetadata(params.get("client_id") ?? "");
    const ok =
      client.client_id === params.get("client_id") &&
      client.dpop_bound_access_tokens === true &&
      client.token_endpoint_auth_method === "none" &&
      (client.response_types as string[]).includes("code") &&
      (client.grant_types as string[]).includes("authorization_code") &&
      (client.redirect_uris as string[]).includes(
        params.get("redirect_uri") ?? "",
      ) &&
      client.scope === params.get("scope") &&
      params.get("scope") === "atproto" &&
      params.get("response_type") === "code" &&
      params.get("code_challenge_method") === "S256" &&
      (params.get("code_challenge") ?? "").length === 43 &&
      (params.get("state") ?? "").length >= 32;
    const headers = { "dpop-nonce": this.nonce };
    if (!ok) return json({ error: "invalid_request" }, 400, headers);
    const requestUri = `urn:ietf:params:oauth:request_uri:${crypto.randomUUID()}`;
    this.#pushed.set(requestUri, { params, jkt });
    return json({ request_uri: requestUri, expires_in: 299 }, 201, headers);
  }

  async #token(url: URL, init: RequestInit): Promise<Response> {
    const jkt = await this.#dpop(url, init);
    if (jkt instanceof Response) return jkt;
    const params = new URLSearchParams(init.body as string);
    const headers = { "dpop-nonce": this.nonce };
    const grant = this.#codes.get(params.get("code") ?? "");
    this.#codes.delete(params.get("code") ?? "");
    if (
      !grant ||
      grant.jkt !== jkt ||
      params.get("grant_type") !== "authorization_code" ||
      params.get("client_id") !== grant.params.get("client_id") ||
      params.get("redirect_uri") !== grant.params.get("redirect_uri") ||
      (await sha256Base64url(params.get("code_verifier") ?? "")) !==
        grant.params.get("code_challenge")
    ) {
      return json({ error: "invalid_grant" }, 400, headers);
    }
    return json(
      {
        access_token: `token-for-${grant.did}`,
        token_type: "DPoP",
        expires_in: 300,
        scope: "atproto",
        sub: grant.did,
        ...this.tokenResponse,
      },
      200,
      headers,
    );
  }

  async #revoke(url: URL, init: RequestInit): Promise<Response> {
    const jkt = await this.#dpop(url, init);
    if (jkt instanceof Response) return jkt;
    const params = new URLSearchParams(init.body as string);
    this.revoked.push(params.get("token") ?? "");
    return json({}, 200, { "dpop-nonce": this.nonce });
  }
}

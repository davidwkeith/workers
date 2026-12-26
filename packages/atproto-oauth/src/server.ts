/**
 * The account's authorization server: discovery and metadata checks, the pushed
 * authorization request, the code exchange, and revocation.
 *
 * @see https://atproto.com/specs/oauth
 */

import type { OauthClient } from "./config.js";
import { SCOPE } from "./config.js";
import { createDpopProof, type DpopKey } from "./dpop.js";
import { SignInError } from "./errors.js";
import { fetchText, isJson, parseJsonObject } from "./http.js";
import { isDid } from "./identity.js";

/** The authorization-server metadata a sign-in needs. */
export interface AuthorizationServer {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly parEndpoint: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint: string | null;
}

/** The DPoP state of one sign-in at one server. */
export interface DpopSession {
  readonly key: DpopKey;
  /** The newest nonce the server gave. */
  readonly nonce: string | null;
}

/** An `https:` origin and nothing more, without a default port. */
function isBareOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return value.startsWith("https://") && new URL(value).origin === value;
  } catch {
    return false;
  }
}

function endpointUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      url.hash === "" &&
      url.username === "" &&
      url.password === ""
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/** Fetch a metadata document: exactly 200, no redirect, a JSON object. */
async function fetchMetadata(
  config: OauthClient,
  url: string,
  reason: string,
): Promise<Record<string, unknown>> {
  let cause: unknown;
  try {
    const response = await fetchText(config, url, {
      headers: { accept: "application/json" },
    });
    if (response.status === 200 && isJson(response.headers)) {
      const document = parseJsonObject(response.text);
      if (document !== null) return document;
    }
  } catch (error) {
    cause = error;
  }
  throw new SignInError("server_error", reason, { cause });
}

/** Find and check the authorization server that a PDS delegates to. */
export async function discoverAuthorizationServer(
  config: OauthClient,
  pds: string,
): Promise<AuthorizationServer> {
  const resource = await fetchMetadata(
    config,
    `${pds}/.well-known/oauth-protected-resource`,
    "resource_metadata_unavailable",
  );
  const servers = resource.authorization_servers;
  const issuer: unknown =
    Array.isArray(servers) && servers.length === 1 ? servers[0] : null;
  if (!isBareOrigin(issuer)) {
    throw new SignInError("server_error", "resource_metadata_invalid");
  }

  const metadata = await fetchMetadata(
    config,
    `${issuer}/.well-known/oauth-authorization-server`,
    "server_metadata_unavailable",
  );
  if (metadata.issuer !== issuer) {
    throw new SignInError("server_error", "issuer_mismatch");
  }
  const lists = (name: string, value: string): boolean => {
    const list = metadata[name];
    return Array.isArray(list) && list.includes(value);
  };
  const authorizationEndpoint = endpointUrl(metadata.authorization_endpoint);
  const tokenEndpoint = endpointUrl(metadata.token_endpoint);
  const parEndpoint = endpointUrl(
    metadata.pushed_authorization_request_endpoint,
  );
  if (
    authorizationEndpoint === null ||
    tokenEndpoint === null ||
    parEndpoint === null ||
    metadata.client_id_metadata_document_supported !== true ||
    metadata.require_pushed_authorization_requests !== true ||
    metadata.authorization_response_iss_parameter_supported !== true ||
    !lists("scopes_supported", SCOPE) ||
    !lists("response_types_supported", "code") ||
    !lists("grant_types_supported", "authorization_code") ||
    !lists("code_challenge_methods_supported", "S256") ||
    !lists(
      "token_endpoint_auth_methods_supported",
      config.authenticate ? "private_key_jwt" : "none",
    ) ||
    !lists("dpop_signing_alg_values_supported", "ES256")
  ) {
    throw new SignInError("server_error", "server_metadata_unsupported");
  }
  return {
    issuer,
    authorizationEndpoint,
    parEndpoint,
    tokenEndpoint,
    revocationEndpoint: endpointUrl(metadata.revocation_endpoint),
  };
}

interface DpopResponse {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
  readonly nonce: string | null;
}

/**
 * POST a form with a DPoP proof. A server refuses the first proof of a session,
 * and one with an old nonce, with `use_dpop_nonce` and the nonce to use, so that
 * answer gets one more try.
 */
async function dpopPost(
  config: OauthClient,
  issuer: string,
  url: string,
  form: Record<string, string>,
  dpop: DpopSession,
): Promise<DpopResponse> {
  let nonce = dpop.nonce;
  for (let attempt = 0; ; attempt++) {
    // Again for each attempt: a server accepts a client assertion only once.
    const authentication = (await config.authenticate?.(issuer)) ?? {};
    const response = await fetchText(config, url, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        dpop: await createDpopProof(dpop.key, {
          method: "POST",
          url,
          nonce,
          now: config.now(),
        }),
      },
      body: new URLSearchParams({
        ...form,
        client_id: config.clientId,
        ...authentication,
      }).toString(),
    });
    const body = parseJsonObject(response.text);
    const fresh = response.headers.get("dpop-nonce");
    if (
      attempt === 0 &&
      response.status >= 400 &&
      response.status < 500 &&
      body?.error === "use_dpop_nonce" &&
      fresh
    ) {
      nonce = fresh;
      continue;
    }
    return { status: response.status, body, nonce: fresh };
  }
}

/**
 * Push the authorization request. Gives the URL for the browser, and the nonce
 * for the token request.
 */
export async function pushAuthorizationRequest(
  config: OauthClient,
  server: AuthorizationServer,
  request: {
    readonly state: string;
    readonly codeChallenge: string;
    readonly loginHint: string;
    readonly dpopKey: DpopKey;
  },
): Promise<{ readonly url: string; readonly nonce: string }> {
  let response: DpopResponse;
  try {
    response = await dpopPost(
      config,
      server.issuer,
      server.parEndpoint,
      {
        response_type: "code",
        redirect_uri: config.redirectUri,
        scope: config.scope,
        state: request.state,
        code_challenge: request.codeChallenge,
        code_challenge_method: "S256",
        login_hint: request.loginHint,
      },
      { key: request.dpopKey, nonce: null },
    );
  } catch (cause) {
    throw new SignInError("server_error", "par_unavailable", { cause });
  }
  if (response.status !== 201 && response.status !== 200) {
    throw new SignInError("server_error", "par_refused");
  }
  if (response.nonce === null) {
    throw new SignInError("server_error", "par_nonce_missing");
  }
  const requestUri = response.body?.request_uri;
  if (typeof requestUri !== "string" || requestUri === "") {
    throw new SignInError("server_error", "par_invalid");
  }
  const url = new URL(server.authorizationEndpoint);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("request_uri", requestUri);
  return { url: url.href, nonce: response.nonce };
}

/** An answer of the token endpoint. It proves nothing before {@link verifyGrant}. */
export interface TokenGrant {
  /** The issued token, to give back also when the rest of the answer is wrong. */
  readonly accessToken: string | null;
  readonly nonce: string | null;
  readonly body: Record<string, unknown>;
}

/**
 * Exchange a refresh token. `refused` means that the server will not accept this
 * token again (RFC 6749 § 5.2, `invalid_grant`); anything else can be tried later.
 */
export async function refreshGrant(
  config: OauthClient,
  server: Pick<AuthorizationServer, "issuer" | "tokenEndpoint">,
  request: { readonly refreshToken: string; readonly dpop: DpopSession },
): Promise<TokenGrant | "refused"> {
  let response: DpopResponse;
  try {
    response = await dpopPost(
      config,
      server.issuer,
      server.tokenEndpoint,
      { grant_type: "refresh_token", refresh_token: request.refreshToken },
      request.dpop,
    );
  } catch (cause) {
    throw new SignInError("server_error", "token_unavailable", { cause });
  }
  if (response.status !== 200) {
    if (response.body?.error === "invalid_grant") return "refused";
    throw new SignInError("server_error", "token_refused");
  }
  return tokenGrant(response);
}

function tokenGrant(response: DpopResponse): TokenGrant {
  const body = response.body ?? {};
  const token = body.access_token;
  return {
    accessToken: typeof token === "string" && token !== "" ? token : null,
    nonce: response.nonce,
    body,
  };
}

/** Exchange the authorization code. */
export async function exchangeCode(
  config: OauthClient,
  server: Pick<AuthorizationServer, "issuer" | "tokenEndpoint">,
  request: {
    readonly code: string;
    readonly codeVerifier: string;
    readonly dpop: DpopSession;
  },
): Promise<TokenGrant> {
  let response: DpopResponse;
  try {
    response = await dpopPost(
      config,
      server.issuer,
      server.tokenEndpoint,
      {
        grant_type: "authorization_code",
        redirect_uri: config.redirectUri,
        code: request.code,
        code_verifier: request.codeVerifier,
      },
      request.dpop,
    );
  } catch (cause) {
    throw new SignInError("server_error", "token_unavailable", { cause });
  }
  if (response.status !== 200) {
    throw new SignInError("verification_failed", "token_refused");
  }
  return tokenGrant(response);
}

/**
 * Check that a grant follows the profile and names the account `did`. The `sub`
 * check is the one that the whole flow exists for: the issuer was found from this
 * DID, so only the server that is responsible for it can pass.
 */
export function verifyGrant(grant: TokenGrant, did: string): void {
  const refuse = (reason: string): never => {
    throw new SignInError("verification_failed", reason);
  };
  const { token_type, scope, sub } = grant.body;
  if (grant.nonce === null) refuse("token_nonce_missing");
  if (
    grant.accessToken === null ||
    typeof token_type !== "string" ||
    token_type.toLowerCase() !== "dpop" ||
    typeof sub !== "string" ||
    !isDid(sub)
  ) {
    refuse("token_invalid");
  }
  if (typeof scope !== "string" || !scope.split(" ").includes(SCOPE)) {
    refuse("scope_missing");
  }
  if (sub !== did) refuse("sub_mismatch");
}

/** Revoke an access token (RFC 7009). Gives whether the server accepted it. */
export async function revokeToken(
  config: OauthClient,
  server: { readonly issuer: string; readonly revocationEndpoint: string },
  token: string,
  dpop: DpopSession,
): Promise<boolean> {
  try {
    const { status } = await dpopPost(
      config,
      server.issuer,
      server.revocationEndpoint,
      { token },
      dpop,
    );
    return status === 200;
  } catch {
    return false;
  }
}

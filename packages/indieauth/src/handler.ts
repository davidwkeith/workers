/**
 * The IndieAuth fetch handler: authorization, token, revocation, (opt-in)
 * introspection, and metadata endpoints wired to the D1 store and
 * `@dwk/dpop`. Routing matches the request
 * pathname against each configured endpoint's path, so the handler is mountable
 * under any prefix simply by configuring absolute endpoint URLs.
 */

import { verifyDpopProof } from "@dwk/dpop";
import { hostFromUrl, type LogFields } from "@dwk/log";
import { limitRequestBody } from "@dwk/safe-fetch";

import {
  resolveConfig,
  type AuthorizationApproval,
  type AuthorizationRequest,
  type IndieAuthConfig,
  type ProfileInfo,
  type ResolvedConfig,
} from "./config.js";
import { IndieAuthLogEvent } from "./log.js";
import { buildServerMetadata } from "./metadata.js";
import { isSupportedChallengeMethod, verifyPkce } from "./pkce.js";
import { canonicalizeProfileUrl } from "./profile.js";
import { signAccessToken, verifyAccessToken } from "./token.js";
import {
  createIndieAuthStore,
  type AuthorizationCodeRecord,
  type IndieAuthStoreEnv,
} from "./store.js";

/** Cloudflare bindings required by the IndieAuth handler. */
export interface IndieAuthEnv extends IndieAuthStoreEnv {
  /** HMAC signing key material for issued access tokens (secret binding). */
  readonly TOKEN_SIGNING_KEY: string;
}

/** A `fetch`-compatible Worker handler. */
export type IndieAuthHandler = (
  request: Request,
  env: IndieAuthEnv,
  ctx: ExecutionContext,
) => Promise<Response>;

const JSON_HEADERS = { "content-type": "application/json" } as const;
/** Length of the random authorization code, in bytes (base64url-encoded). */
const CODE_BYTES = 32;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: JSON_HEADERS,
  });
}

/** An OAuth 2.0 error response body (RFC 6749 §5.2). */
function oauthError(
  error: string,
  description: string,
  status = 400,
): Response {
  return json({ error, error_description: description }, status);
}

/**
 * Emit a structured event on both the logger and the metrics seam, which share
 * one event vocabulary (see `@dwk/log`): `warn` for handled-but-notable
 * rejections, `info` for normal outcomes, `error` for an unexpected exception
 * that escaped normal request handling. Honors the redaction policy — callers
 * pass only reason codes, sanitized hosts, and scopes, never codes or tokens.
 */
function emit(
  config: ResolvedConfig,
  level: "info" | "warn" | "error",
  event: string,
  fields?: LogFields,
): void {
  config.logger[level](event, fields);
  config.metrics.count(event, fields);
}

function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_BYTES));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Validate that the required secret binding is present (fail loudly). */
function assertSigningKey(env: IndieAuthEnv): string {
  if (!env.TOKEN_SIGNING_KEY || typeof env.TOKEN_SIGNING_KEY !== "string") {
    throw new Error(
      "@dwk/indieauth: missing required secret binding `TOKEN_SIGNING_KEY`",
    );
  }
  return env.TOKEN_SIGNING_KEY;
}

/** Build a redirect back to the client with error parameters. */
function redirectError(
  redirectUri: string,
  error: string,
  description: string,
  state: string,
  issuer: string,
): Response {
  const url = new URL(redirectUri);
  url.searchParams.set("error", error);
  url.searchParams.set("error_description", description);
  url.searchParams.set("state", state);
  url.searchParams.set("iss", issuer);
  return Response.redirect(url.toString(), 302);
}

/** Optional `ProfileInfo` keys, each required to be a string when present. */
const PROFILE_INFO_KEYS = ["name", "url", "photo", "email"] as const;

/**
 * Whether `value` has the {@link ProfileInfo} shape: a non-null, non-array
 * object whose `name`/`url`/`photo`/`email` keys, if present, are strings. All
 * keys are optional, so an empty object passes.
 */
function isProfileInfo(value: unknown): value is ProfileInfo {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return PROFILE_INFO_KEYS.every(
    (key) => !(key in record) || typeof record[key] === "string",
  );
}

function parseProfile(profile: string | null): ProfileInfo | undefined {
  if (profile === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(profile);
    return isProfileInfo(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Handle `GET` to the authorization endpoint: validate the request, delegate
 * authentication/consent, then mint a single-use authorization code and
 * redirect back to the client.
 */
async function handleAuthorizationGet(
  request: Request,
  config: ResolvedConfig,
  store: ReturnType<typeof createIndieAuthStore>,
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const state = params.get("state") ?? "";

  // client_id and redirect_uri must be valid, fragment-free URLs before we can
  // redirect anywhere.
  if (!isHttpUrl(clientId)) {
    emit(config, "warn", IndieAuthLogEvent.AuthorizeRejected, {
      reason: "client_id_invalid",
    });
    return oauthError(
      "invalid_request",
      "`client_id` must be a valid URL without a fragment",
    );
  }
  if (!isHttpUrl(redirectUri, config.clientIdMetadataDocuments)) {
    emit(config, "warn", IndieAuthLogEvent.AuthorizeRejected, {
      reason: "redirect_uri_invalid",
      clientHost: hostFromUrl(clientId),
    });
    return oauthError(
      "invalid_request",
      "`redirect_uri` must be a valid URL without a fragment",
    );
  }
  if (!(await config.redirectUriPolicy(clientId, redirectUri))) {
    emit(config, "warn", IndieAuthLogEvent.AuthorizeRejected, {
      reason: "redirect_uri_not_permitted",
      clientHost: hostFromUrl(clientId),
    });
    return oauthError(
      "invalid_request",
      "`redirect_uri` is not permitted for this `client_id`",
    );
  }

  // From here, protocol errors are reported by redirecting back to the client.
  // `state` is a REQUIRED authorization-request parameter per the IndieAuth
  // spec; the authorization response MUST echo back the exact value the client
  // sent, so a missing/empty `state` is rejected as `invalid_request`.
  if (!state) {
    emit(config, "warn", IndieAuthLogEvent.AuthorizeRejected, {
      reason: "state_required",
      clientHost: hostFromUrl(clientId),
    });
    return redirectError(
      redirectUri,
      "invalid_request",
      "`state` is required",
      state,
      config.issuer,
    );
  }

  const responseType = params.get("response_type") ?? "code";
  if (responseType !== "code") {
    emit(config, "warn", IndieAuthLogEvent.AuthorizeRejected, {
      reason: "unsupported_response_type",
      clientHost: hostFromUrl(clientId),
    });
    return redirectError(
      redirectUri,
      "unsupported_response_type",
      "only `response_type=code` is supported",
      state,
      config.issuer,
    );
  }

  const codeChallenge = params.get("code_challenge") ?? "";
  const codeChallengeMethod = params.get("code_challenge_method") ?? "";
  if (!codeChallenge || !isSupportedChallengeMethod(codeChallengeMethod)) {
    emit(config, "warn", IndieAuthLogEvent.AuthorizeRejected, {
      reason: "pkce_required",
      clientHost: hostFromUrl(clientId),
    });
    return redirectError(
      redirectUri,
      "invalid_request",
      "PKCE is required: supply `code_challenge` with `code_challenge_method=S256`",
      state,
      config.issuer,
    );
  }

  // RFC 8707 resource indicators: optional and repeatable. When supplied, each
  // must be a well-formed absolute URI and pass the configured policy; the token
  // minted from this grant is then audience-restricted (`aud`) to them so a
  // leaked token cannot be replayed at another resource server (RFC 9700 §2.3).
  // A bad resource is reported as `invalid_target` (RFC 8707 §2).
  const resources = dedupe(params.getAll("resource"));
  for (const resource of resources) {
    if (
      !isWellFormedResource(resource) ||
      !(await config.resourceIndicatorPolicy(resource, clientId))
    ) {
      emit(config, "warn", IndieAuthLogEvent.AuthorizeRejected, {
        reason: "resource_invalid",
        clientHost: hostFromUrl(clientId),
      });
      return redirectError(
        redirectUri,
        "invalid_target",
        "`resource` is not an acceptable resource indicator",
        state,
        config.issuer,
      );
    }
  }

  const scope = params.get("scope") ?? "";
  const scopes = scope.split(/\s+/).filter(Boolean);
  const authRequest: AuthorizationRequest = {
    clientId,
    redirectUri,
    state,
    codeChallenge,
    codeChallengeMethod,
    scope,
    scopes,
    ...(resources.length > 0 ? { resources } : {}),
    ...(params.get("me") ? { me: params.get("me") as string } : {}),
  };

  const decision = await config.approveAuthorization(authRequest, request);
  // The hook may take over the exchange (login/consent page, IdP redirect).
  if (decision instanceof Response) return decision;

  return issueCode(decision, authRequest, config, store);
}

/**
 * Constrain granted scopes to those the server advertises as supported. When
 * `scopesSupported` is empty the server declares no scope constraint (the
 * metadata document omits `scopes_supported`, see `metadata.ts`), so the
 * granted scopes pass through unchanged; otherwise any scope outside the
 * supported set is dropped, so neither the approval hook nor the client can
 * obtain a scope the server claims not to support — an over-broad scope here is
 * a privilege concern because `@dwk/micropub` consumes these scopes for authz.
 */
function constrainScopes(
  granted: readonly string[],
  supported: readonly string[],
): readonly string[] {
  if (supported.length === 0) return granted;
  const allowed = new Set(supported);
  return granted.filter((scope) => allowed.has(scope));
}

/** Persist the code and redirect back to the client with `code`/`state`/`iss`. */
async function issueCode(
  approval: AuthorizationApproval,
  authRequest: AuthorizationRequest,
  config: ResolvedConfig,
  store: ReturnType<typeof createIndieAuthStore>,
): Promise<Response> {
  // The approved `me` is the user's identity; canonicalize it per the IndieAuth
  // profile-URL rules and reject a hook that returns one we cannot canonicalize
  // rather than persisting/echoing it verbatim.
  const canonicalMe = canonicalizeProfileUrl(approval.me);
  if (canonicalMe === null) {
    emit(config, "warn", IndieAuthLogEvent.AuthorizeRejected, {
      reason: "me_invalid",
      clientHost: hostFromUrl(authRequest.clientId),
    });
    return redirectError(
      authRequest.redirectUri,
      "server_error",
      "the approved profile URL (`me`) is not a valid IndieAuth profile URL",
      authRequest.state,
      config.issuer,
    );
  }

  const grantedScopes = constrainScopes(
    approval.scopes ?? authRequest.scopes,
    config.scopesSupported,
  );
  const code = randomCode();
  await store.saveAuthorizationCode({
    code,
    clientId: authRequest.clientId,
    redirectUri: authRequest.redirectUri,
    scope: grantedScopes.join(" "),
    me: canonicalMe,
    codeChallenge: authRequest.codeChallenge,
    codeChallengeMethod: authRequest.codeChallengeMethod as "S256",
    profile: approval.profile ? JSON.stringify(approval.profile) : null,
    ...(authRequest.resources ? { resources: authRequest.resources } : {}),
    expiresAt:
      Math.floor(Date.now() / 1000) + config.authorizationCodeLifetimeSeconds,
  });

  emit(config, "info", IndieAuthLogEvent.AuthorizeApproved, {
    clientHost: hostFromUrl(authRequest.clientId),
  });
  const url = new URL(authRequest.redirectUri);
  url.searchParams.set("code", code);
  url.searchParams.set("state", authRequest.state);
  url.searchParams.set("iss", config.issuer);
  return Response.redirect(url.toString(), 302);
}

/**
 * Redeem an authorization code: parse the form body, redeem the code (single
 * use), check the redirect-URI/client-id match, and verify PKCE. Returns the
 * redeemed record, or an error `Response`.
 */
async function redeemCode(
  form: URLSearchParams,
  store: ReturnType<typeof createIndieAuthStore>,
  config: ResolvedConfig,
): Promise<AuthorizationCodeRecord | Response> {
  if (form.get("grant_type") !== "authorization_code") {
    emit(config, "warn", IndieAuthLogEvent.TokenRejected, {
      reason: "unsupported_grant_type",
    });
    return oauthError(
      "unsupported_grant_type",
      "only `grant_type=authorization_code` is supported",
    );
  }
  const code = form.get("code") ?? "";
  const clientId = form.get("client_id") ?? "";
  const redirectUri = form.get("redirect_uri") ?? "";
  const codeVerifier = form.get("code_verifier") ?? "";
  if (!code || !clientId || !redirectUri || !codeVerifier) {
    emit(config, "warn", IndieAuthLogEvent.TokenRejected, {
      reason: "invalid_request",
    });
    return oauthError(
      "invalid_request",
      "`code`, `client_id`, `redirect_uri`, and `code_verifier` are required",
    );
  }

  const record = await store.redeemAuthorizationCode(
    code,
    Math.floor(Date.now() / 1000),
  );
  if (record === null) {
    emit(config, "warn", IndieAuthLogEvent.TokenRejected, {
      reason: "invalid_grant",
      clientHost: hostFromUrl(clientId),
    });
    return oauthError(
      "invalid_grant",
      "authorization code is invalid or expired",
    );
  }
  if (record.clientId !== clientId || record.redirectUri !== redirectUri) {
    emit(config, "warn", IndieAuthLogEvent.TokenRejected, {
      reason: "client_mismatch",
      clientHost: hostFromUrl(clientId),
    });
    return oauthError(
      "invalid_grant",
      "`client_id`/`redirect_uri` do not match the authorization request",
    );
  }
  if (
    !(await verifyPkce(
      codeVerifier,
      record.codeChallenge,
      record.codeChallengeMethod,
    ))
  ) {
    emit(config, "warn", IndieAuthLogEvent.TokenRejected, {
      reason: "pkce_failed",
      clientHost: hostFromUrl(clientId),
    });
    return oauthError("invalid_grant", "PKCE `code_verifier` does not match");
  }
  return record;
}

/**
 * Handle `POST` to the token endpoint: redeem the code, verify the DPoP proof,
 * and issue a DPoP-bound access token — or, when the deployer opted in to
 * `bearerTokens` and the request carries no proof at all, an unbound Bearer
 * token narrowed to the policy's scopes and lifetime.
 */
async function handleToken(
  request: Request,
  config: ResolvedConfig,
  store: ReturnType<typeof createIndieAuthStore>,
  signingKey: string,
): Promise<Response> {
  const form = await readForm(request);
  const redeemed = await redeemCode(form, store, config);
  if (redeemed instanceof Response) return redeemed;

  // IndieAuth §5.3: a code issued with no scope gives no access token; such a
  // client exchanges it at the authorization endpoint.
  if (redeemed.scope.trim() === "") {
    emit(config, "warn", IndieAuthLogEvent.TokenRejected, {
      reason: "scope_missing",
      clientHost: hostFromUrl(redeemed.clientId),
    });
    return oauthError(
      "invalid_scope",
      "the authorization has no scope, so it gives no access token, and the authorization code is now spent: start a new authorization, and either request a scope or exchange the new code at the authorization endpoint",
    );
  }

  // RFC 8707 audience selection. The token request MAY narrow the audience to a
  // subset of the resources authorized at the code; any resource not authorized
  // there is rejected with `invalid_target`. With no token-request `resource`,
  // the full set bound at authorization is carried into the token's `aud`.
  const authorizedResources = redeemed.resources ?? [];
  const requestedResources = dedupe(form.getAll("resource"));
  let audience: readonly string[] = authorizedResources;
  if (requestedResources.length > 0) {
    const authorized = new Set(authorizedResources);
    if (!requestedResources.every((resource) => authorized.has(resource))) {
      emit(config, "warn", IndieAuthLogEvent.TokenRejected, {
        reason: "resource_invalid",
        clientHost: hostFromUrl(redeemed.clientId),
      });
      return oauthError(
        "invalid_target",
        "`resource` was not granted for this authorization",
      );
    }
    audience = requestedResources;
  }

  // Tokens issued here are DPoP-bound: require a valid proof for this request,
  // unless the deployer opted in to Bearer tokens and the client sent none.
  const proof = request.headers.get("DPoP");
  if (!proof && config.bearerTokens) {
    return issueBearerToken(
      config.bearerTokens,
      redeemed,
      audience,
      config,
      store,
      signingKey,
    );
  }
  if (!proof) {
    emit(config, "warn", IndieAuthLogEvent.TokenRejected, {
      reason: "dpop_missing",
      clientHost: hostFromUrl(redeemed.clientId),
    });
    return oauthError(
      "invalid_dpop_proof",
      "a DPoP proof is required at the token endpoint",
    );
  }
  const dpop = await verifyDpopProof({
    proof,
    htm: "POST",
    // Bind to the advertised token endpoint, not `request.url`: behind a
    // path-rewriting proxy or a differing public origin the latter can diverge
    // from the client's view of `token_endpoint` in the metadata document.
    htu: config.tokenEndpoint,
  });
  if (!dpop.valid || !dpop.jkt) {
    emit(config, "warn", IndieAuthLogEvent.TokenRejected, {
      reason: "dpop_invalid",
      clientHost: hostFromUrl(redeemed.clientId),
    });
    return oauthError(
      "invalid_dpop_proof",
      `DPoP proof verification failed: ${dpop.reason ?? "unknown"}`,
    );
  }

  const now = Math.floor(Date.now() / 1000);
  const minted = await signAccessToken(signingKey, {
    issuer: config.issuer,
    me: redeemed.me,
    clientId: redeemed.clientId,
    scope: redeemed.scope,
    jkt: dpop.jkt,
    audience,
    lifetimeSeconds: config.accessTokenLifetimeSeconds,
    now,
  });
  await store.recordToken({
    jti: minted.claims.jti,
    clientId: redeemed.clientId,
    me: redeemed.me,
    scope: redeemed.scope,
    jkt: dpop.jkt,
    issuedAt: minted.claims.iat,
    expiresAt: minted.claims.exp,
  });

  emit(config, "info", IndieAuthLogEvent.TokenIssued, {
    clientHost: hostFromUrl(redeemed.clientId),
    scope: redeemed.scope,
    tokenType: "DPoP",
  });
  const profile = parseProfile(redeemed.profile);
  return json({
    access_token: minted.token,
    token_type: "DPoP",
    scope: redeemed.scope,
    me: redeemed.me,
    expires_in: config.accessTokenLifetimeSeconds,
    ...(profile ? { profile } : {}),
  });
}

/**
 * Issue an unbound RFC 6750 Bearer token under the opt-in `bearerTokens`
 * policy: no `cnf` claim, the granted scope narrowed to the policy's scopes, and
 * the policy's (no longer than usual) lifetime. Recorded in the token store with
 * an empty `jkt`, so revocation applies as for any token.
 */
async function issueBearerToken(
  policy: NonNullable<ResolvedConfig["bearerTokens"]>,
  redeemed: Exclude<Awaited<ReturnType<typeof redeemCode>>, Response>,
  audience: readonly string[],
  config: ResolvedConfig,
  store: ReturnType<typeof createIndieAuthStore>,
  signingKey: string,
): Promise<Response> {
  const allowed = new Set(policy.scopes);
  const scope = redeemed.scope
    .split(/\s+/)
    .filter((s) => s !== "" && allowed.has(s))
    .join(" ");
  if (scope === "") {
    emit(config, "warn", IndieAuthLogEvent.TokenRejected, {
      reason: "bearer_scope",
      clientHost: hostFromUrl(redeemed.clientId),
    });
    // The code is already redeemed (its record holds the scope), so the client
    // must start over; say so rather than invite a retry with this code.
    return oauthError(
      "invalid_scope",
      "none of the granted scopes may be issued as a Bearer token, and the authorization code is now spent: start a new authorization, with a DPoP proof at the token request or a Bearer-eligible scope",
    );
  }
  const now = Math.floor(Date.now() / 1000);
  const minted = await signAccessToken(signingKey, {
    issuer: config.issuer,
    me: redeemed.me,
    clientId: redeemed.clientId,
    scope,
    audience,
    lifetimeSeconds: policy.lifetimeSeconds,
    now,
  });
  await store.recordToken({
    jti: minted.claims.jti,
    clientId: redeemed.clientId,
    me: redeemed.me,
    scope,
    jkt: "",
    issuedAt: minted.claims.iat,
    expiresAt: minted.claims.exp,
  });
  emit(config, "info", IndieAuthLogEvent.TokenIssued, {
    clientHost: hostFromUrl(redeemed.clientId),
    scope,
    tokenType: "Bearer",
  });
  const profile = parseProfile(redeemed.profile);
  return json({
    access_token: minted.token,
    token_type: "Bearer",
    scope,
    me: redeemed.me,
    expires_in: policy.lifetimeSeconds,
    ...(profile ? { profile } : {}),
  });
}

/**
 * Handle `POST` to the authorization endpoint: the IndieAuth profile-URL
 * exchange used by clients that only need to confirm the user's identity (no
 * access token, hence no DPoP). Returns `{ me, profile? }`.
 */
async function handleProfileExchange(
  request: Request,
  store: ReturnType<typeof createIndieAuthStore>,
  config: ResolvedConfig,
): Promise<Response> {
  const redeemed = await redeemCode(await readForm(request), store, config);
  if (redeemed instanceof Response) return redeemed;
  const profile = parseProfile(redeemed.profile);
  return json({ me: redeemed.me, ...(profile ? { profile } : {}) });
}

/** Handle `POST` to the revocation endpoint (RFC 7009). Always returns 200. */
async function handleRevocation(
  request: Request,
  store: ReturnType<typeof createIndieAuthStore>,
  config: ResolvedConfig,
  signingKey: string,
): Promise<Response> {
  const form = await readForm(request);
  const token = form.get("token") ?? "";
  if (token) {
    // Recover the jti from the token to revoke the stored record. An invalid
    // token is silently accepted per RFC 7009 §2.2.
    const result = await verifyAccessToken(token, signingKey, {
      issuer: config.issuer,
    });
    if (result.valid) {
      await store.revokeToken(result.claims.jti);
      emit(config, "info", IndieAuthLogEvent.TokenRevoked, {
        clientHost: hostFromUrl(result.claims.client_id),
      });
    }
  }
  return new Response(null, { status: 200 });
}

/**
 * Handle `POST` to the introspection endpoint (RFC 7662; IndieAuth §6.1). The
 * deployer's `authorizeIntrospection` hook gates every request (401 otherwise).
 * An active token — valid signature, issuer and time window, and still live in
 * the issued-token store — is described with its IndieAuth fields, its
 * `token_type`, and, when DPoP-bound, its `cnf.jkt` (RFC 9449 §6.2) so the
 * resource server still completes the binding. Anything else is
 * `{"active": false}`, never a reason.
 */
async function handleIntrospection(
  request: Request,
  store: ReturnType<typeof createIndieAuthStore>,
  config: ResolvedConfig,
  introspection: NonNullable<ResolvedConfig["introspection"]>,
  signingKey: string,
): Promise<Response> {
  // Never cached: a cached "active" would outlive a revocation.
  const answer = (body: unknown, status = 200, extra: HeadersInit = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...JSON_HEADERS, "cache-control": "no-store", ...extra },
    });
  if (!(await introspection.authorize(request))) {
    return answer(
      {
        error: "invalid_client",
        error_description: "introspection requires authorization",
      },
      401,
      { "www-authenticate": 'Bearer realm="introspection"' },
    );
  }
  const form = await readForm(request);
  const token = form.get("token") ?? "";
  const result = token
    ? await verifyAccessToken(token, signingKey, { issuer: config.issuer })
    : undefined;
  const now = Math.floor(Date.now() / 1000);
  if (!result?.valid || !(await store.isTokenActive(result.claims.jti, now))) {
    return answer({ active: false });
  }
  const { claims } = result;
  return answer({
    active: true,
    me: claims.sub,
    client_id: claims.client_id,
    scope: claims.scope,
    exp: claims.exp,
    iat: claims.iat,
    token_type: claims.cnf ? "DPoP" : "Bearer",
    ...(claims.cnf ? { cnf: { jkt: claims.cnf.jkt } } : {}),
    ...(claims.aud ? { aud: claims.aud } : {}),
  });
}

/** The largest form body of these endpoints. */
const MAX_FORM_BYTES = 64 * 1024;

/** Read an `application/x-www-form-urlencoded` body into `URLSearchParams`. */
async function readForm(request: Request): Promise<URLSearchParams> {
  const params = new URLSearchParams();
  try {
    const form = await limitRequestBody(request, MAX_FORM_BYTES).formData();
    for (const [key, value] of form) {
      // Append (not set) so repeatable parameters like RFC 8707 `resource`
      // survive; single-valued reads still use `.get`, which returns the first.
      if (typeof value === "string") params.append(key, value);
    }
  } catch {
    // A malformed, empty or too large body or wrong content-type yields empty params, so the
    // caller's validation fails gracefully with a 400 rather than throwing.
  }
  return params;
}

/** De-duplicate a list of strings, preserving first-seen order. */
function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * Whether `resource` is a well-formed RFC 8707 resource indicator: an absolute
 * URI with an `https` scheme (or `http` on a loopback host for local dev) and
 * **no fragment** (RFC 8707 §2). A path and/or query are permitted — a resource
 * server may live at a sub-path — so, unlike {@link canonicalizeProfileUrl}, no
 * dot-segment/credential/port constraints apply here. Acceptability beyond
 * well-formedness is decided by the configured resource-indicator policy.
 */
function isWellFormedResource(resource: string): boolean {
  try {
    const url = new URL(resource);
    if (url.hash !== "") return false;
    if (url.protocol === "https:") return true;
    if (url.protocol === "http:") return isLoopbackHost(url.hostname);
    return false;
  } catch {
    return false;
  }
}

/**
 * Whether `value` is an acceptable `client_id`/`redirect_uri`: an `https` URL,
 * or an `http` URL on a loopback host, with no fragment, no embedded
 * credentials, no dot path segments, and a non-IP (or loopback-IP) host.
 * IndieAuth requires both to be URLs carrying no fragment component (guarding
 * against fragment-injection on the redirect) and permits plain `http` only for
 * loopback clients (local development) — every other client must use `https`.
 * The credential/dot-segment/IP rules mirror {@link canonicalizeProfileUrl}, so
 * a `client_id` like `https://evil@good.example/` or an IP-literal host cannot
 * slip through as a confusable or unverifiable client identifier.
 *
 * The IndieAuth spec's "MUST contain a path component" rule needs no explicit
 * check here: WHATWG URL parsing always yields at least a `/` path for an
 * `http(s)` URL, and the spec treats `/` as a valid path, so the constraint is
 * satisfied by construction.
 *
 * `allowLocalhost` also takes `http://localhost`, for a `redirect_uri` that a
 * client metadata document must list. Without a document, the redirect policy
 * refuses it: no `client_id` is on that origin.
 */
function isHttpUrl(value: string, allowLocalhost = false): boolean {
  try {
    const url = new URL(value);
    if (url.hash !== "") return false;
    if (url.username !== "" || url.password !== "") return false;
    // No single-dot/double-dot path segments (inspect the raw input — the URL
    // parser silently resolves them away).
    if (/\/\.\.?(\/|$)/.test(value)) return false;
    // An IP-literal host (IPv4 or bracketed IPv6) is acceptable only when it is
    // a loopback address; otherwise the host must be a domain name.
    const isIpLiteral =
      url.hostname.startsWith("[") ||
      /^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname);
    if (isIpLiteral && !isLoopbackHost(url.hostname)) return false;
    if (url.protocol === "https:") return true;
    if (url.protocol === "http:") {
      return (
        isLoopbackHost(url.hostname) ||
        (allowLocalhost && url.hostname === "localhost")
      );
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Whether `hostname` is an IPv4/IPv6 loopback literal. Per the IndieAuth/OAuth
 * native-app guidance only the loopback IPs (`127.0.0.1`, `[::1]`) qualify;
 * `localhost` is intentionally excluded since it can resolve elsewhere.
 */
function isLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * Create the IndieAuth handler. The returned handler routes by pathname against
 * the configured endpoint URLs, so it is mountable under any path prefix.
 */
export function createIndieAuth(config: IndieAuthConfig): IndieAuthHandler {
  const resolved = resolveConfig(config);

  return async (request, env, _ctx) => {
    const signingKey = assertSigningKey(env);
    const store = createIndieAuthStore(env);
    const { pathname } = new URL(request.url);
    const method = request.method.toUpperCase();

    // Everything below can throw on an unexpected failure (e.g. D1 rejecting a
    // query) after the fail-loudly binding checks above have already run — a
    // bare exception here must not escape as an unhandled Worker crash, so it
    // is reported as a well-formed (and non-leaky) OAuth error instead.
    try {
      if (pathname === resolved.metadataPath) {
        if (method !== "GET") return methodNotAllowed("GET");
        return json(buildServerMetadata(resolved));
      }

      if (pathname === resolved.authorizationPath) {
        if (method === "GET") {
          return await handleAuthorizationGet(request, resolved, store);
        }
        if (method === "POST") {
          return await handleProfileExchange(request, store, resolved);
        }
        return methodNotAllowed("GET, POST");
      }

      if (pathname === resolved.tokenPath) {
        if (method !== "POST") return methodNotAllowed("POST");
        return await handleToken(request, resolved, store, signingKey);
      }

      if (pathname === resolved.revocationPath) {
        if (method !== "POST") return methodNotAllowed("POST");
        return await handleRevocation(request, store, resolved, signingKey);
      }

      const { introspection } = resolved;
      if (introspection && pathname === introspection.path) {
        if (method !== "POST") return methodNotAllowed("POST");
        return await handleIntrospection(
          request,
          store,
          resolved,
          introspection,
          signingKey,
        );
      }

      return new Response("Not Found", { status: 404 });
    } catch (err) {
      emit(resolved, "error", IndieAuthLogEvent.UnhandledError, {
        message: err instanceof Error ? err.message : "unknown error",
      });
      return oauthError("server_error", "an unexpected error occurred", 500);
    }
  };
}

function methodNotAllowed(allow: string): Response {
  return new Response("Method Not Allowed", {
    status: 405,
    headers: { allow },
  });
}

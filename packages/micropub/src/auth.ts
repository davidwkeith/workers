/**
 * Request authorization: validate the IndieAuth access token, complete its DPoP
 * proof-of-possession binding, honour revocation, and gate the action on the
 * token's scope.
 *
 * The token is an HS256 JWT minted by `@dwk/indieauth`; verification reuses
 * that package's `verifyAccessToken` (signature + `iss` + time window). The
 * token is **DPoP-bound** (RFC 9449): the request MUST carry a `DPoP` proof
 * whose key thumbprint matches the token's `cnf.jkt` and whose `ath` matches
 * the token, so a stolen bearer token alone is useless. The one exception is
 * opt-in (`acceptBearerTokens`): an unbound token from `@dwk/indieauth`'s
 * `bearerTokens` policy, accepted as a plain RFC 6750 Bearer token. Revocation
 * is checked against the strongly-consistent issued-token store — never a
 * cache.
 */

import { DEFAULT_MAX_AGE_SECONDS, verifyDpopProof } from "@dwk/dpop";
import {
  createIndieAuthStore,
  tokenIsForResource,
  verifyAccessToken,
  type AccessTokenClaims,
  type IndieAuthStoreEnv,
} from "@dwk/indieauth";

import type { ResolvedConfig } from "./config.js";
import { createDpopReplayStore } from "./replay.js";
import type { MicropubStoreEnv } from "./store.js";

/** Bindings the authorization path needs. */
export interface AuthEnv extends IndieAuthStoreEnv, MicropubStoreEnv {
  /** HMAC key the IndieAuth token endpoint signed access tokens with. */
  readonly TOKEN_SIGNING_KEY: string;
}

/** A failed authorization: an OAuth-style error to surface to the client. */
export interface AuthFailure {
  readonly ok: false;
  /** OAuth/Micropub error code (`invalid_request`, `invalid_token`, …). */
  readonly error: string;
  readonly description: string;
  /** HTTP status to respond with (401, 403, …). */
  readonly status: number;
  /** `WWW-Authenticate` value for a `401` (RFC 6750 §3, RFC 9449 §7.1). */
  readonly challenge?: string;
}

/** A successful authorization: the verified token claims. */
export interface AuthSuccess {
  readonly ok: true;
  readonly claims: AccessTokenClaims;
}

export type AuthResult = AuthSuccess | AuthFailure;

function failure(
  error: string,
  description: string,
  status: number,
  challenge?: string,
): AuthFailure {
  return challenge === undefined
    ? { ok: false, error, description, status }
    : { ok: false, error, description, status, challenge };
}

/** DPoP proof algorithms `@dwk/dpop` verifies, advertised as `algs`. */
const DPOP_ALGS = "ES256 ES384 ES512 EdDSA RS256 PS256";

/** RFC 6750 §3.1 error codes; anything else carries no `error` attribute. */
const CHALLENGE_ERRORS = new Set([
  "invalid_request",
  "invalid_token",
  "insufficient_scope",
]);

/**
 * The `WWW-Authenticate` value for a `401`, so a client can tell a bad token
 * (`invalid_token`) from one that is fine but lacks scope
 * (`insufficient_scope`, which Micropub also answers with 401). `scheme` is
 * the scheme the token needs; left unset (no token, or one that didn't verify)
 * it follows the scheme the request tried, and with none it offers every
 * scheme this server accepts. A request with no token gets no `error`
 * (RFC 6750 §3.1).
 */
function challenge(
  request: Request,
  config: ResolvedConfig,
  error: string,
  options: { scheme?: "DPoP" | "Bearer"; scope?: string } = {},
): string {
  let schemes: ("DPoP" | "Bearer")[];
  if (options.scheme) {
    schemes = [options.scheme];
  } else {
    const tried = /^(DPoP|Bearer)\s/i
      .exec(request.headers.get("Authorization") ?? "")?.[1]
      ?.toLowerCase();
    if (tried === "dpop") schemes = ["DPoP"];
    else if (tried === "bearer" && config.acceptBearerTokens)
      schemes = ["Bearer"];
    else schemes = config.acceptBearerTokens ? ["DPoP", "Bearer"] : ["DPoP"];
  }
  const params: string[] = [];
  if (CHALLENGE_ERRORS.has(error)) params.push(`error="${error}"`);
  if (options.scope) params.push(`scope="${options.scope}"`);
  return schemes
    .map((scheme) =>
      [scheme === "DPoP" ? `DPoP algs="${DPOP_ALGS}"` : "Bearer", ...params]
        .join(", ")
        .replace(/^(DPoP|Bearer), /, "$1 "),
    )
    .join(", ");
}

/** A `401` failure carrying its `WWW-Authenticate` challenge. */
function unauthorized(
  request: Request,
  config: ResolvedConfig,
  error: string,
  description: string,
  options?: { scheme?: "DPoP" | "Bearer"; scope?: string },
): AuthFailure {
  return failure(
    error,
    description,
    401,
    challenge(request, config, error, options),
  );
}

/**
 * The `401 insufficient_scope` failure for a verified token: the challenge
 * names the token's own scheme and the scopes that would have been accepted.
 */
export function insufficientScope(
  request: Request,
  config: ResolvedConfig,
  claims: AccessTokenClaims,
  scopes: readonly string[],
  description: string,
): AuthFailure {
  return unauthorized(request, config, "insufficient_scope", description, {
    scheme: claims.cnf === undefined ? "Bearer" : "DPoP",
    scope: scopes.join(" "),
  });
}

/**
 * Extract the bearer token from the `Authorization` header. Both the RFC 9449
 * `DPoP` scheme (which our tokens use) and the legacy `Bearer` scheme are
 * accepted. Returns `null` when the header is absent or malformed.
 */
export function tokenFromHeader(request: Request): string | null {
  const header = request.headers.get("Authorization");
  if (!header) return null;
  const match = /^(DPoP|Bearer)\s+(.+)$/i.exec(header.trim());
  return match ? (match[2] as string) : null;
}

/** Whether the granted scope string contains any of the acceptable scopes. */
export function hasScope(
  scope: string,
  acceptable: readonly string[],
): boolean {
  const granted = scope.split(/\s+/).filter(Boolean);
  return acceptable.some((s) => granted.includes(s));
}

/**
 * An unbound token (no `cnf`) is an RFC 6750 Bearer token, issued only under
 * `@dwk/indieauth`'s opt-in `bearerTokens` policy. Accept it only when this
 * server opted in too, and never under the `DPoP` scheme (RFC 9449 §7.1: that
 * scheme names a DPoP-bound token). Returns the failure, or `null` to accept.
 *
 * Kept identical to its twin in `@dwk/microsub`'s `auth.ts` (the packages don't
 * share code); change both together.
 */
function checkUnboundToken(
  request: Request,
  config: ResolvedConfig,
): AuthFailure | null {
  if (!config.acceptBearerTokens) {
    return unauthorized(
      request,
      config,
      "invalid_token",
      "access token is not DPoP-bound, and this server requires DPoP",
      { scheme: "DPoP" },
    );
  }
  if (/^DPoP\s/i.test(request.headers.get("Authorization") ?? "")) {
    return unauthorized(
      request,
      config,
      "invalid_token",
      "an unbound access token must use the Bearer scheme, not DPoP",
      { scheme: "Bearer" },
    );
  }
  return null;
}

/**
 * Authorize a request. Verifies the access token, completes the DPoP binding
 * against this request (`htm`/`htu`/`ath`/`cnf.jkt`), checks revocation, and —
 * when `requiredScopes` is non-empty — enforces scope.
 *
 * `expectedHtu` is the configured, public endpoint URL the DPoP proof's `htu`
 * must match — NOT `request.url`, which diverges from what the client signed
 * when the package is mounted behind a path-rewriting proxy (the mountable-
 * prefix deployment this repo targets). The caller passes the endpoint the
 * request semantically hit (Micropub vs. media).
 */
export async function authorize(
  request: Request,
  env: AuthEnv,
  config: ResolvedConfig,
  token: string | null,
  requiredScopes: readonly string[],
  expectedHtu: string,
): Promise<AuthResult> {
  if (!token) {
    return unauthorized(
      request,
      config,
      "unauthorized",
      "a bearer access token is required",
    );
  }

  const verified = await verifyAccessToken(token, env.TOKEN_SIGNING_KEY, {
    issuer: config.tokenIssuer,
  });
  if (!verified.valid) {
    return unauthorized(
      request,
      config,
      "invalid_token",
      `access token rejected: ${verified.reason}`,
    );
  }
  const claims = verified.claims;

  // The token's subject (`sub`) is the canonical `me` it was minted for. A
  // Micropub endpoint serves a single site, so reject any token whose subject
  // is not this site's owner — otherwise any token from the same issuer (for
  // any `me`) carrying the right scope could publish here. `config.me` and
  // `sub` are both canonicalized (at resolve and at mint), so this is an exact
  // compare.
  if (claims.sub !== config.me) {
    return failure(
      "invalid_token",
      "access token subject is not the owner of this site",
      403,
    );
  }

  // RFC 8707: a token that names other resource servers is not for this one.
  if (!tokenIsForResource(claims, [expectedHtu, config.micropubEndpoint])) {
    return unauthorized(
      request,
      config,
      "invalid_token",
      "access token is for another resource",
    );
  }

  if (claims.cnf === undefined) {
    const refused = checkUnboundToken(request, config);
    if (refused) return refused;
  } else {
    // Complete the DPoP proof-of-possession binding for this request. A bound
    // token always needs its matching proof: the "DPoP everywhere" posture (see
    // spec/packages/micropub.md "Auth / security" and
    // spec/non-functional-requirements.md) admits only the opt-in unbound
    // Bearer token above, never a bound token presented without its proof.
    const proof = request.headers.get("DPoP");
    if (!proof) {
      return unauthorized(
        request,
        config,
        "invalid_request",
        "a DPoP proof is required for token-bound requests",
        { scheme: "DPoP" },
      );
    }
    const dpop = await verifyDpopProof({
      proof,
      htm: request.method,
      htu: expectedHtu,
      accessToken: token,
      expectedJkt: claims.cnf.jkt,
    });
    if (!dpop.valid) {
      return unauthorized(
        request,
        config,
        "invalid_token",
        `DPoP proof verification failed: ${dpop.reason}`,
        { scheme: "DPoP" },
      );
    }

    // Replay: `@dwk/dpop` proves a single proof is fresh but, per RFC 9449,
    // delegates replay detection to the caller. Record the accepted `jti` in
    // the strongly-consistent store and reject a duplicate, so a captured proof
    // can't be replayed within its acceptance window to repeat this request.
    // The TTL spans `2 × DEFAULT_MAX_AGE_SECONDS` because a proof's `iat` may
    // sit anywhere in `±DEFAULT_MAX_AGE_SECONDS`, so it stays acceptable across
    // that full span.
    if (config.checkDpopReplay && dpop.jti) {
      const now = Math.floor(Date.now() / 1000);
      const fresh = await createDpopReplayStore(env).recordProof(
        dpop.jti,
        now + 2 * DEFAULT_MAX_AGE_SECONDS,
        now,
      );
      if (!fresh) {
        return unauthorized(
          request,
          config,
          "invalid_token",
          "DPoP proof has already been used (replay detected)",
          { scheme: "DPoP" },
        );
      }
    }
  }

  // Revocation: staleness here is a security bug, so hit the
  // strongly-consistent issued-token store rather than any cache.
  if (config.checkRevocation) {
    const store = createIndieAuthStore(env);
    const now = Math.floor(Date.now() / 1000);
    if (!(await store.isTokenActive(claims.jti, now))) {
      return unauthorized(
        request,
        config,
        "invalid_token",
        "access token has been revoked",
        { scheme: claims.cnf === undefined ? "Bearer" : "DPoP" },
      );
    }
  }

  // Micropub maps `insufficient_scope` to 401, not RFC 6750's 403
  // (https://micropub.spec.w3.org/#error-response); micropub.rocks test 804
  // checks for it.
  if (requiredScopes.length > 0 && !hasScope(claims.scope, requiredScopes)) {
    return insufficientScope(
      request,
      config,
      claims,
      requiredScopes,
      `this action requires one of the scopes: ${requiredScopes.join(", ")}`,
    );
  }

  return { ok: true, claims };
}

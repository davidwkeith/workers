/**
 * The sign-in handler: client metadata, start, callback, sign-out and session
 * endpoints. Routing matches the request pathname against the configured paths.
 */

import { hostFromUrl, type LogFields } from "@dwk/log";
import { readBodyCapped } from "@dwk/safe-fetch";

import {
  resolveConfig,
  SCOPE,
  type AtprotoOauthConfig,
  type ResolvedConfig,
} from "./config.js";
import { generateDpopKey } from "./dpop.js";
import { randomToken, sha256Base64url } from "./encoding.js";
import { SignInError, type SignInErrorCode } from "./errors.js";
import { normalizeIdentifier, resolveIdentity } from "./identity.js";
import { AtprotoOauthLogEvent } from "./log.js";
import {
  discoverAuthorizationServer,
  exchangeCode,
  pushAuthorizationRequest,
  revokeToken,
} from "./server.js";
import {
  createAtprotoSessionReader,
  isSameOriginRequest,
  readTokenCookie,
  tokenCookie,
} from "./session.js";
import {
  createAtprotoOauthStore,
  type AtprotoOauthEnv,
  type AtprotoOauthStore,
  type PendingSignIn,
} from "./store.js";

/** A `fetch`-compatible Worker handler. */
export type AtprotoOauthHandler = (
  request: Request,
  env: AtprotoOauthEnv,
  ctx: ExecutionContext,
) => Promise<Response>;

/** How long a visitor can take at their own server. */
const PENDING_LIFETIME_SECONDS = 600;
/** A handle and a path; anything longer is not a sign-in form. */
const MAX_FORM_BYTES = 8 * 1024;
const FORM_TYPE = "application/x-www-form-urlencoded";

/** Create the sign-in handler. Throws on an invalid configuration. */
export function createAtprotoOauth(
  config: AtprotoOauthConfig,
): AtprotoOauthHandler {
  const resolved = resolveConfig(config);
  const { paths } = resolved;
  const readSession = createAtprotoSessionReader({
    baseUrl: config.baseUrl,
    now: resolved.now,
  });

  return async (request, env, ctx) => {
    const store = createAtprotoOauthStore(env);
    const { pathname } = new URL(request.url);
    const method = request.method.toUpperCase();
    const allow = (
      methods: string,
      run: () => Response | Promise<Response>,
    ): Response | Promise<Response> =>
      methods.split(", ").includes(method)
        ? run()
        : text("Method Not Allowed", 405, { allow: methods });

    try {
      switch (pathname) {
        case paths.clientMetadata:
          return await allow("GET, HEAD", () =>
            clientMetadata(resolved, method),
          );
        case paths.login:
          return await allow("POST", () => login(request, resolved, store));
        case paths.callback:
          return await allow("GET", () =>
            callback(request, resolved, store, ctx),
          );
        case paths.logout:
          return await allow("POST", () => logout(request, resolved, store));
        case paths.session:
          return await allow("GET", async () =>
            json({ session: await readSession(request, env) }),
          );
        default:
          return text("Not Found", 404);
      }
    } catch (error) {
      emit(resolved, "error", AtprotoOauthLogEvent.UnhandledError, {
        message: error instanceof Error ? error.message : String(error),
      });
      return text("Internal Server Error", 500);
    }
  };
}

/** Emit one event on both observability seams. */
function emit(
  config: ResolvedConfig,
  level: "info" | "warn" | "error",
  event: AtprotoOauthLogEvent,
  fields?: LogFields,
): void {
  config.logger[level](event, fields);
  config.metrics.count(event, fields);
}

const BASE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

function text(
  body: string,
  status: number,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: {
      ...BASE_HEADERS,
      "content-type": "text/plain; charset=utf-8",
      ...headers,
    },
  });
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { ...BASE_HEADERS, "content-type": "application/json" },
  });
}

/** Redirect to an own page. 303, so that a POST continues as a GET. */
function redirect(url: string, cookies: readonly string[] = []): Response {
  const headers = new Headers({ ...BASE_HEADERS, location: url });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}

/** Back to the page of the sign-in form, which shows the message. */
function redirectWithError(returnTo: string, code: SignInErrorCode): Response {
  const url = new URL(returnTo);
  url.searchParams.set("atproto_error", code);
  return redirect(url.href);
}

/** Resolve `return_to` on this origin; anything else becomes the home page. */
function sameOriginUrl(value: string | null, origin: string): string {
  try {
    const url = new URL(value ?? "/", origin);
    // On the whole address, not `url.origin`: a `blob:` URL has an origin too.
    if (url.href.startsWith(`${origin}/`)) {
      // An error of an earlier attempt must not stay on the address.
      url.searchParams.delete("atproto_error");
      return url.href;
    }
  } catch {
    // Falls through to the home page.
  }
  return `${origin}/`;
}

/** The form fields of a same-origin POST, or the response that refuses it. */
async function readForm(
  request: Request,
  config: ResolvedConfig,
): Promise<URLSearchParams | { refusal: Response; reason: string }> {
  if (!isSameOriginRequest(request, config.origin)) {
    return { refusal: text("Forbidden", 403), reason: "cross_origin" };
  }
  const type = request.headers.get("content-type")?.split(";")[0]?.trim();
  if (type !== undefined && type.toLowerCase() !== FORM_TYPE) {
    return {
      refusal: text(`Expected ${FORM_TYPE}`, 415),
      reason: "content_type",
    };
  }
  const body = await readBodyCapped(new Response(request.body), MAX_FORM_BYTES);
  return body === null
    ? { refusal: text("Payload Too Large", 413), reason: "too_large" }
    : new URLSearchParams(body);
}

/** The OAuth client metadata document, whose URL is the client id. */
function clientMetadata(config: ResolvedConfig, method: string): Response {
  const document = {
    client_id: config.clientId,
    ...(config.clientName !== undefined
      ? { client_name: config.clientName }
      : {}),
    client_uri: config.origin,
    redirect_uris: [config.redirectUri],
    // No `refresh_token`: the site keeps no access to the account.
    grant_types: ["authorization_code"],
    response_types: ["code"],
    scope: SCOPE,
    application_type: config.loopback ? "native" : "web",
    token_endpoint_auth_method: "none",
    dpop_bound_access_tokens: true,
  };
  return new Response(method === "HEAD" ? null : JSON.stringify(document), {
    headers: {
      ...BASE_HEADERS,
      "content-type": "application/json",
      "cache-control": "public, max-age=300",
      "access-control-allow-origin": "*",
    },
  });
}

/** Start a sign-in: resolve the account, and send the visitor to its server. */
async function login(
  request: Request,
  config: ResolvedConfig,
  store: AtprotoOauthStore,
): Promise<Response> {
  const form = await readForm(request, config);
  if (!(form instanceof URLSearchParams)) {
    emit(config, "warn", AtprotoOauthLogEvent.LoginRejected, {
      reason: form.reason,
    });
    return form.refusal;
  }
  const returnTo = sameOriginUrl(form.get("return_to"), config.origin);

  try {
    const identifier = normalizeIdentifier(form.get("handle") ?? "");
    if (identifier === null) {
      throw new SignInError("invalid_handle", "identifier_invalid");
    }
    const identity = await resolveIdentity(config, identifier);
    const server = await discoverAuthorizationServer(config, identity.pds);

    const state = randomToken();
    const codeVerifier = randomToken();
    const dpopKey = await generateDpopKey();
    const { url, nonce } = await pushAuthorizationRequest(config, server, {
      state,
      codeChallenge: await sha256Base64url(codeVerifier),
      loginHint: identifier,
      dpopKey,
    });

    // One browser token for all tabs, so that a second sign-in in another tab
    // does not break the first one.
    const browserToken =
      readTokenCookie(request, "browser", config.loopback) ?? randomToken();
    const now = nowSeconds(config);
    await store.savePending(
      state,
      browserToken,
      {
        did: identity.did,
        handle: identity.handle,
        issuer: server.issuer,
        tokenEndpoint: server.tokenEndpoint,
        revocationEndpoint: server.revocationEndpoint,
        codeVerifier,
        dpopKey,
        dpopNonce: nonce,
        returnTo,
      },
      now + PENDING_LIFETIME_SECONDS,
      now,
    );
    emit(config, "info", AtprotoOauthLogEvent.LoginStarted, {
      serverHost: hostFromUrl(server.issuer),
    });
    return continuePage(
      url,
      tokenCookie(
        "browser",
        browserToken,
        PENDING_LIFETIME_SECONDS,
        config.loopback,
      ),
    );
  } catch (error) {
    if (!(error instanceof SignInError)) throw error;
    emit(config, "warn", AtprotoOauthLogEvent.LoginRejected, {
      reason: error.reason,
    });
    return redirectWithError(returnTo, error.code);
  }
}

/**
 * Send the browser to the authorization server with a page, not a redirect:
 * Chromium applies the `form-action` policy of the page with the form to the
 * redirects after it, so `form-action 'self'` blocks a redirect to a server that
 * the site cannot know in advance.
 */
function continuePage(url: string, cookie: string): Response {
  const href = escapeHtml(url);
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="refresh" content="0;url=${href}"><title>Sign in</title></head>
<body><p><a href="${href}">Continue to ${escapeHtml(new URL(url).host)}</a></p></body></html>
`,
    {
      headers: {
        ...BASE_HEADERS,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "referrer-policy": "no-referrer",
        "set-cookie": cookie,
      },
    },
  );
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Complete a sign-in: check the response, then make the session. */
async function callback(
  request: Request,
  config: ResolvedConfig,
  store: AtprotoOauthStore,
  ctx: ExecutionContext,
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const state = params.get("state");
  const browserToken = readTokenCookie(request, "browser", config.loopback);
  const pending =
    state !== null && browserToken !== null
      ? await store.takePending(state, browserToken, nowSeconds(config))
      : null;
  if (pending === null) {
    // Unknown, expired, used, or started in another browser. There is no
    // trusted page to go back to.
    emit(config, "warn", AtprotoOauthLogEvent.CallbackRejected, {
      reason: "state_invalid",
    });
    return text(
      "This sign-in has expired or was already used. Go back to the site and sign in again.",
      400,
    );
  }

  const serverHost = hostFromUrl(pending.issuer);
  try {
    // First, before any parameter is trusted (RFC 9207).
    if (params.get("iss") !== pending.issuer) {
      throw new SignInError("verification_failed", "iss_mismatch");
    }
    const error = params.get("error");
    if (error !== null) {
      throw error === "access_denied"
        ? new SignInError("access_denied", "access_denied")
        : new SignInError("server_error", "authorization_error");
    }
    const code = params.get("code");
    if (!code) throw new SignInError("verification_failed", "code_missing");

    const grant = await exchangeCode(config, pending, {
      code,
      codeVerifier: pending.codeVerifier,
      dpop: { key: pending.dpopKey, nonce: pending.dpopNonce },
    });
    // The grant did its work: it named the account. Nothing keeps the token.
    ctx.waitUntil(discardToken(config, pending, grant));

    // The check that the whole flow exists for. The issuer was found from this
    // DID, so only the server that is responsible for it can pass.
    if (grant.sub !== pending.did) {
      throw new SignInError("verification_failed", "sub_mismatch");
    }
  } catch (error) {
    if (!(error instanceof SignInError)) throw error;
    emit(config, "warn", AtprotoOauthLogEvent.CallbackRejected, {
      reason: error.reason,
      serverHost,
    });
    return redirectWithError(pending.returnTo, error.code);
  }

  // Always a new token, and the old session ends: no session fixation.
  const previous = readTokenCookie(request, "session", config.loopback);
  if (previous !== null) await store.deleteSession(previous);
  const token = randomToken();
  const now = nowSeconds(config);
  await store.saveSession(
    token,
    {
      did: pending.did,
      handle: pending.handle,
      expiresAt: now + config.sessionLifetimeSeconds,
    },
    now,
  );
  emit(config, "info", AtprotoOauthLogEvent.CallbackApproved, { serverHost });
  return redirect(pending.returnTo, [
    tokenCookie(
      "session",
      token,
      config.sessionLifetimeSeconds,
      config.loopback,
    ),
  ]);
}

async function discardToken(
  config: ResolvedConfig,
  pending: PendingSignIn,
  grant: { readonly accessToken: string; readonly nonce: string },
): Promise<void> {
  if (pending.revocationEndpoint === null) return;
  const revoked = await revokeToken(
    config,
    pending.revocationEndpoint,
    grant.accessToken,
    { key: pending.dpopKey, nonce: grant.nonce },
  );
  if (!revoked) {
    emit(config, "warn", AtprotoOauthLogEvent.RevocationFailed, {
      serverHost: hostFromUrl(pending.issuer),
    });
  }
}

/** End the session on the server and in the browser. */
async function logout(
  request: Request,
  config: ResolvedConfig,
  store: AtprotoOauthStore,
): Promise<Response> {
  const form = await readForm(request, config);
  if (!(form instanceof URLSearchParams)) {
    emit(config, "warn", AtprotoOauthLogEvent.LogoutRejected, {
      reason: form.reason,
    });
    return form.refusal;
  }
  const token = readTokenCookie(request, "session", config.loopback);
  if (token !== null) {
    await store.deleteSession(token);
    emit(config, "info", AtprotoOauthLogEvent.LoggedOut);
  }
  return redirect(sameOriginUrl(form.get("return_to"), config.origin), [
    tokenCookie("session", "", 0, config.loopback),
  ]);
}

function nowSeconds(config: ResolvedConfig): number {
  return Math.floor(config.now() / 1000);
}

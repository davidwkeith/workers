/**
 * The endpoints: the address that verifies the publication, the OAuth client
 * metadata, and the owner's page, where the owner connects the account.
 */

import { isSameOriginRequest } from "@dwk/atproto-oauth";
import {
  discoverAuthorizationServer,
  exchangeCode,
  generateDpopKey,
  isRandomToken,
  pushAuthorizationRequest,
  randomToken,
  resolveIdentity,
  sha256Base64url,
  SignInError,
  verifyGrant,
} from "@dwk/atproto-oauth/client";
import { hostFromUrl, type LogFields } from "@dwk/log";
import { readBodyCapped } from "@dwk/safe-fetch";

import { createClient, grantTokens, revokeAccess } from "./account.js";
import {
  resolveConfig,
  type ResolvedConfig,
  type StandardSiteConfig,
  type StandardSiteEnv,
} from "./config.js";
import { StandardSiteLogEvent } from "./log.js";
import { publicationUri } from "./records.js";
import {
  createStore,
  type Connection,
  type ConnectionStatus,
  type StandardSiteStore,
} from "./store.js";

/** A `fetch`-compatible Worker handler. */
export type StandardSiteHandler = (
  request: Request,
  env: StandardSiteEnv,
  ctx?: ExecutionContext,
) => Promise<Response>;

/** How long the owner can take at their own server. */
const PENDING_LIFETIME_MS = 10 * 60 * 1000;
const MAX_FORM_BYTES = 1024;
/** `__Host-`: the browser refuses it from a subdomain or without `Secure`. */
const COOKIE = "__Host-standard-site";
const ERROR_PARAMETER = "standard_site_error";

/** Create the handler. Throws on an invalid configuration. */
export function createStandardSite(
  config: StandardSiteConfig,
): StandardSiteHandler {
  const resolved = resolveConfig(config);
  const { paths, publication } = resolved;
  const uri = publicationUri(publication);
  const ownerPath = new URL(resolved.ownerUrl).pathname;

  return async (request, env) => {
    const store = createStore(env, uri);
    const { pathname } = new URL(request.url);
    const isRead = request.method === "GET" || request.method === "HEAD";
    try {
      if (pathname === paths.verification) {
        return isRead
          ? publicDocument(request, uri, "text/plain; charset=utf-8")
          : notAllowed("GET, HEAD");
      }
      if (pathname === paths.clientMetadata) {
        return isRead
          ? publicDocument(
              request,
              JSON.stringify(await clientMetadata(resolved, store)),
              "application/json",
            )
          : notAllowed("GET, HEAD");
      }
      if (pathname === paths.callback) {
        return request.method === "GET"
          ? await callback(request, resolved, store)
          : notAllowed("GET");
      }
      if (pathname === ownerPath) {
        const owner = await resolved.authenticateOwner(request);
        if (owner !== true) return owner;
        if (isRead) return await ownerPage(request, resolved, store);
        return request.method === "POST"
          ? await act(request, resolved, store)
          : notAllowed("GET, HEAD, POST");
      }
      if (pathname === paths.base) return redirect(resolved.ownerUrl);
      return text("Not Found", 404);
    } catch (error) {
      emit(resolved, "error", StandardSiteLogEvent.UnhandledError, {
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
  event: StandardSiteLogEvent,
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

function notAllowed(allow: string): Response {
  return text("Method Not Allowed", 405, { allow });
}

/** A document that other sites read. */
function publicDocument(
  request: Request,
  body: string,
  contentType: string,
): Response {
  return new Response(request.method === "HEAD" ? null : body, {
    headers: {
      ...BASE_HEADERS,
      "content-type": contentType,
      "cache-control": "public, max-age=300",
      "access-control-allow-origin": "*",
    },
  });
}

/** 303, so that a POST continues as a GET. */
function redirect(url: string): Response {
  return new Response(null, {
    status: 303,
    headers: { ...BASE_HEADERS, location: url },
  });
}

function toOwnerPage(config: ResolvedConfig, error?: string): Response {
  const url = new URL(config.ownerUrl);
  if (error !== undefined) url.searchParams.set(ERROR_PARAMETER, error);
  return redirect(url.href);
}

function html(body: string, headers: Record<string, string> = {}): Response {
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
${body}</html>
`,
    {
      headers: {
        ...BASE_HEADERS,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        "referrer-policy": "no-referrer",
        ...headers,
      },
    },
  );
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** The OAuth client metadata document, whose URL is the client id. */
async function clientMetadata(
  config: ResolvedConfig,
  store: StandardSiteStore,
): Promise<object> {
  const { kid, key } = await store.clientKey(config.clientId);
  const { kty, crv, x, y } = key;
  return {
    client_id: config.clientId,
    ...(config.clientName !== undefined
      ? { client_name: config.clientName }
      : {}),
    client_uri: config.origin,
    redirect_uris: [config.redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    scope: config.scope,
    application_type: "web",
    token_endpoint_auth_method: "private_key_jwt",
    token_endpoint_auth_signing_alg: "ES256",
    // Never `d`, the private half.
    jwks: { keys: [{ kty, crv, x, y, kid, alg: "ES256", use: "sig" }] },
    dpop_bound_access_tokens: true,
  };
}

const ERRORS: Readonly<Record<string, string>> = {
  access_denied: "You did not approve the connection.",
  handle_not_found: "The account could not be found.",
  server_error: "The account's server did not answer as expected. Try again.",
  verification_failed:
    "The answer was not from the account of this site. Sign in with that account.",
  old_not_revoked:
    "The account is connected. The account's server did not confirm that the earlier access of this site ended.",
  not_revoked:
    "This site has deleted its access, but the account's server did not confirm it. Remove this site in the settings of the account too.",
};

/** What the owner can do about a reason code of a run. */
const PROBLEMS: Readonly<Record<string, string>> = {
  access_insufficient:
    "The account does not let this site write the records. Connect it again.",
  article_invalid:
    "One or more articles have no title, or a date that is not valid. Their records are not up to date.",
  icon_invalid: "The icon of the publication could not be used.",
  publication_refused:
    "The account's server refused the publication, so no article is written.",
  record_refused:
    "The account's server refused a change of one or more articles.",
};

/** Say how the connection is, and offer what can be done. */
async function ownerPage(
  request: Request,
  config: ResolvedConfig,
  store: StandardSiteStore,
): Promise<Response> {
  const status = await store.readStatus();
  const error = new URL(request.url).searchParams.get(ERROR_PARAMETER);
  const message =
    error !== null && Object.hasOwn(ERRORS, error) ? ERRORS[error] : undefined;
  const button = (action: string, label: string): string =>
    `<p><button name="action" value="${action}">${label}</button></p>`;
  const buttons =
    status === null || status.state === "lost"
      ? button("connect", "Connect the account")
      : status.state === "removing"
        ? button("disconnect", "Disconnect now, and leave the other records")
        : button("connect", "Connect the account again") +
          button("disconnect", "Disconnect, and leave the records") +
          button("remove", "Delete all records of this site, then disconnect");
  return html(`<title>Standard.site</title></head>
<body><h1>Standard.site</h1>
${message ? `<p role="alert">${escapeHtml(message)}</p>` : ""}
${describe(status)}
<p>Publication: ${escapeHtml(config.publication.name)}, ${escapeHtml(config.publication.url)}<br>
Account: <code>${escapeHtml(config.publication.did)}</code></p>
<p>The records are public. This site can write only its publication and its articles to the account${config.icon ? ", and upload images" : ""}. It cannot read messages, post, or change the profile.</p>
<form method="post" action="${escapeHtml(config.ownerUrl)}">${buttons}</form></body>`);
}

function describe(status: ConnectionStatus | null): string {
  if (status === null) {
    return "<p>No account is connected. This site writes no records.</p>";
  }
  const time = (ms: number): string => {
    const iso = new Date(ms).toISOString();
    return `<time datetime="${iso}">${iso.slice(0, 16).replace("T", " ")} UTC</time>`;
  };
  const count = `${status.records} ${status.records === 1 ? "record" : "records"}`;
  if (status.state === "lost") {
    return `<p>The connection ended. The account has ${count} of this site, which do not change until you connect again.</p>`;
  }
  const problem = status.error
    ? `<p role="alert">${escapeHtml(PROBLEMS[status.error] ?? "The last run did not complete. The next one tries again.")}</p>`
    : "";
  if (status.state === "removing") {
    return `<p>This site deletes its records. ${count} left. The next scheduled run goes on.</p>${problem}`;
  }
  return `<p>Connected since ${time(status.connectedAt)}, with ${count}. ${
    status.syncedAt === null
      ? "The next scheduled run writes the first records."
      : `Last change or check: ${time(status.syncedAt)}.`
  }</p>${problem}`;
}

/** An action of the owner's page. The owner is known at this point. */
async function act(
  request: Request,
  config: ResolvedConfig,
  store: StandardSiteStore,
): Promise<Response> {
  if (!isSameOriginRequest(request, config.origin)) {
    return text("Forbidden", 403);
  }
  const body = await readBodyCapped(new Response(request.body), MAX_FORM_BYTES);
  if (body === null) return text("Payload Too Large", 413);
  switch (new URLSearchParams(body).get("action")) {
    case "connect":
      return connect(config, store);
    case "disconnect": {
      const connection = await store.disconnect();
      const revoked =
        !!connection &&
        (await revokeAccess(createClient(config, store), connection));
      emit(config, "info", StandardSiteLogEvent.Disconnected, {
        revoked: String(revoked),
      });
      return toOwnerPage(
        config,
        connection !== null && !revoked ? "not_revoked" : undefined,
      );
    }
    case "remove":
      await store.startRemoval();
      return toOwnerPage(config);
    default:
      return text("Unknown action", 400);
  }
}

/** Send the owner to the account's server. */
async function connect(
  config: ResolvedConfig,
  store: StandardSiteStore,
): Promise<Response> {
  const client = createClient(config, store);
  const { did } = config.publication;
  try {
    const { pds } = await resolveIdentity(client, did);
    const server = await discoverAuthorizationServer(client, pds);
    const state = randomToken();
    const codeVerifier = randomToken();
    const dpopKey = await generateDpopKey();
    const { url, nonce } = await pushAuthorizationRequest(client, server, {
      state,
      codeChallenge: await sha256Base64url(codeVerifier),
      loginHint: did,
      dpopKey,
    });
    const browserToken = randomToken();
    const now = config.now();
    await store.savePending(
      state,
      browserToken,
      {
        issuer: server.issuer,
        tokenEndpoint: server.tokenEndpoint,
        revocationEndpoint: server.revocationEndpoint,
        pds,
        codeVerifier,
        dpopKey,
        dpopNonce: nonce,
      },
      now,
      now + PENDING_LIFETIME_MS,
    );
    emit(config, "info", StandardSiteLogEvent.ConnectStarted, {
      serverHost: hostFromUrl(server.issuer),
    });
    // A page, not a redirect: Chromium applies `form-action` to the redirects
    // after a form, and the account's server is not known in advance.
    const href = escapeHtml(url);
    return html(
      `<meta http-equiv="refresh" content="0;url=${href}"><title>Connect the account</title></head>
<body><p><a href="${href}">Continue to ${escapeHtml(new URL(url).host)}</a></p></body>`,
      {
        // Lax: the callback is a navigation from the account's server.
        "set-cookie": `${COOKIE}=${browserToken}; Path=/; Max-Age=${PENDING_LIFETIME_MS / 1000}; HttpOnly; Secure; SameSite=Lax`,
      },
    );
  } catch (error) {
    return refuse(config, error);
  }
}

function refuse(config: ResolvedConfig, error: unknown): Response {
  if (!(error instanceof SignInError)) throw error;
  emit(config, "warn", StandardSiteLogEvent.ConnectRejected, {
    reason: error.reason,
  });
  return toOwnerPage(config, error.code);
}

function browserTokenOf(request: Request): string | null {
  for (const pair of (request.headers.get("cookie") ?? "").split(";")) {
    const [name = "", value = ""] = pair.trim().split("=");
    if (name === COOKIE) return isRandomToken(value) ? value : null;
  }
  return null;
}

/**
 * Complete a connection. There is no owner sign-in here, because it can guard
 * only its own address. Three things stand in for it: the owner started this in
 * the same browser, `state` works once, and the account must be the site's.
 */
async function callback(
  request: Request,
  config: ResolvedConfig,
  store: StandardSiteStore,
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const state = params.get("state");
  const browserToken = browserTokenOf(request);
  const pending =
    state !== null && browserToken !== null
      ? await store.takePending(state, browserToken, config.now())
      : null;
  if (pending === null) {
    emit(config, "warn", StandardSiteLogEvent.ConnectRejected, {
      reason: "state_invalid",
    });
    return text(
      "This request has expired or was already used. Go back to the site and connect again.",
      400,
    );
  }

  const client = createClient(config, store);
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

    const grant = await exchangeCode(client, pending, {
      code,
      codeVerifier: pending.codeVerifier,
      dpop: { key: pending.dpopKey, nonce: pending.dpopNonce },
    });
    const { issuer, tokenEndpoint, revocationEndpoint, pds, dpopKey } = pending;
    const server = { issuer, tokenEndpoint, revocationEndpoint, pds, dpopKey };
    let old: Connection | null;
    try {
      verifyGrant(grant, config.publication.did);
      const now = config.now();
      old = await store.connect({ ...server, ...grantTokens(grant, now) }, now);
    } catch (cause) {
      // Access to an account that is not this site's, for example: give it back.
      const token = grant.body.refresh_token ?? grant.accessToken;
      if (typeof token === "string") {
        await revokeAccess(client, {
          ...server,
          accessToken: "",
          accessExpiresAt: 0,
          refreshToken: token,
          dpopNonce: grant.nonce,
        });
      }
      throw cause;
    }
    // The site has forgotten these tokens, and they would still work.
    const ended = old === null || (await revokeAccess(client, old));
    emit(config, "info", StandardSiteLogEvent.Connected, {
      serverHost: hostFromUrl(issuer),
    });
    return toOwnerPage(config, ended ? undefined : "old_not_revoked");
  } catch (error) {
    return refuse(config, error);
  }
}

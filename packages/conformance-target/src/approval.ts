/**
 * The owner's sign-in and consent, for the two OAuth servers and the
 * remote-interaction page. Each library owns its own protocol and leaves
 * authentication to the deployer. Here the owner signs in at one path,
 * {@link LOGIN_PATH}, the only one that Cloudflare Access guards (access.ts):
 *
 * - `GET /authorize` (IndieAuth) and `GET /oauth/authorize` (Mastodon apps) →
 *   the approval hook redirects to the login path, with the request's own
 *   parameters and the name of the flow.
 * - `GET /auth/login` (`createLogin`) shows the owner what the app asks for.
 *   The Approve button goes back to the authorization endpoint with the same
 *   parameters and a signed consent token, and the hook then approves.
 * - `/authorize_interaction` redirects to the login path too, and
 *   `@dwk/activitypub` shows its page there.
 *
 * Consent is not a `POST` to the authorization endpoint, because the library
 * owns that method (it redeems codes). Only the owner's page holds a consent
 * token, so no other site can make the owner's browser approve something; the
 * page cannot be framed.
 *
 * The token covers everything that the approval grants, and the flow, so
 * neither a parameter edited afterwards nor a consent for the other server is
 * accepted. The key is TOKEN_SIGNING_KEY, domain-separated by the
 * `conformance-consent:v1` prefix. Replay within the 5-minute TTL is
 * acceptable for a test identity.
 */

import type { IndieAuthConfig } from "@dwk/indieauth";
import type { ApproveMastodonAuthorization } from "@dwk/mastodon-api";

import { isOwner } from "./access.js";
import type { ConformanceEnv } from "./config.js";
import { timingSafeEqual } from "./timing-safe-equal.js";

/** Where the owner signs in: the path of the Access application. */
export const LOGIN_PATH = "/auth/login";

/** The `flow` that shows the remote-interaction page on the login path. */
const INTERACTION_FLOW = "interaction";

/** Each OAuth server's authorization endpoint, by the `flow` of its sign-ins. */
const AUTHORIZE_PATHS = {
  indieauth: "/authorize",
  mastodon: "/oauth/authorize",
} as const;
type Flow = keyof typeof AUTHORIZE_PATHS;

/** Consent-token lifetime: 5 minutes. */
const CONSENT_TTL_MS = 300_000;

/** Everything that an approval grants. */
interface Grant {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  /** Empty for a Mastodon app: PKCE is optional there, and not in what the hook gets. */
  readonly codeChallenge: string;
  readonly scope: string;
  readonly resources: readonly string[];
}

/** The grant that `flow`'s library reads from the same query. */
function grantFromQuery(flow: Flow, params: URLSearchParams): Grant {
  const param = (name: string) => params.get(name) ?? "";
  const indieauth = flow === "indieauth";
  return {
    clientId: param("client_id"),
    redirectUri: param("redirect_uri"),
    state: param("state"),
    codeChallenge: indieauth ? param("code_challenge") : "",
    scope: param("scope"),
    resources: indieauth ? [...new Set(params.getAll("resource"))] : [],
  };
}

function base64url(bytes: ArrayBuffer): string {
  let binary = "";
  for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** A consent token: `<expiry>.<HMAC-SHA256 over the flow, expiry and grant>`. */
async function signConsent(
  env: ConformanceEnv,
  flow: Flow,
  grant: Grant,
  expires: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.TOKEN_SIGNING_KEY),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  // JSON keeps the fields apart whatever they contain.
  const message = JSON.stringify([
    "conformance-consent:v1",
    flow,
    expires,
    grant.clientId,
    grant.redirectUri,
    grant.state,
    grant.codeChallenge,
    grant.scope,
    grant.resources,
  ]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return `${expires}.${base64url(mac)}`;
}

/** Send the browser to the login path, with the query for `flow`. */
function redirectToLogin(
  env: ConformanceEnv,
  flow: Flow | typeof INTERACTION_FLOW,
  params: URLSearchParams,
): Response {
  params.set("flow", flow);
  return new Response(null, {
    status: 303,
    headers: {
      location: `${env.BASE_URL}${LOGIN_PATH}?${params}`,
      "cache-control": "no-store",
    },
  });
}

/**
 * `true` when the request carries the owner's unexpired consent to exactly
 * `grant`; a redirect to the login path otherwise. `grant` holds the fields
 * that the library validated, not the raw query.
 */
async function requireConsent(
  env: ConformanceEnv,
  flow: Flow,
  grant: Grant,
  httpRequest: Request,
): Promise<true | Response> {
  const params = new URL(httpRequest.url).searchParams;
  const token = params.get("consent") ?? "";
  const [expires = ""] = token.split(".");
  if (
    Number(expires) > Date.now() &&
    timingSafeEqual(token, await signConsent(env, flow, grant, expires))
  ) {
    return true;
  }
  params.delete("consent");
  // An app can leave `scope` out and then gets the scopes that it registered.
  // Name them, so that the owner sees and signs what is granted.
  if (grant.scope) params.set("scope", grant.scope);
  return redirectToLogin(env, flow, params);
}

/** The approval hook that `createIndieAuth` calls on `GET /authorize`. */
export function approveAuthorization(
  env: ConformanceEnv,
): IndieAuthConfig["approveAuthorization"] {
  return async (request, httpRequest) => {
    const { clientId, redirectUri, state, codeChallenge, scope } = request;
    const grant: Grant = {
      clientId,
      redirectUri,
      state,
      codeChallenge,
      scope,
      resources: request.resources ?? [],
    };
    const consent = await requireConsent(env, "indieauth", grant, httpRequest);
    return consent === true ? { me: `${env.BASE_URL}/` } : consent;
  };
}

/** The approval hook that `createMastodonApi` calls on `GET /oauth/authorize`. */
export function approveMastodonAuthorization(
  env: ConformanceEnv,
): ApproveMastodonAuthorization {
  return async (request, httpRequest) => {
    const { clientId, redirectUri, state = "", scope } = request;
    const grant: Grant = {
      clientId,
      redirectUri,
      state,
      codeChallenge: "",
      scope,
      resources: [],
    };
    const consent = await requireConsent(env, "mastodon", grant, httpRequest);
    return consent === true ? { approved: true } : consent;
  };
}

/**
 * The owner check for the remote-interaction page (`createRemoteInteraction`).
 * Access guards only the login path, so the page shows there, and its public
 * address redirects to it with the query intact.
 */
export function authenticateRemoteInteraction(
  env: ConformanceEnv,
): (request: Request) => Promise<true | Response> {
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname !== LOGIN_PATH) {
      return redirectToLogin(env, INTERACTION_FLOW, url.searchParams);
    }
    return (await isOwner(request, env)) || notAuthorized();
  };
}

/** Whether `url` is the remote-interaction page on the login path. */
export function isInteractionLogin(url: URL): boolean {
  return (
    url.pathname === LOGIN_PATH &&
    url.searchParams.get("flow") === INTERACTION_FLOW
  );
}

/** `GET /auth/login`: show the owner the authorization request, to approve. */
export function createLogin(
  env: ConformanceEnv,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { allow: "GET" },
      });
    }
    if (!(await isOwner(request, env))) return notAuthorized();

    const params = new URL(request.url).searchParams;
    const flow = params.get("flow");
    if (flow !== "indieauth" && flow !== "mastodon") {
      return page(
        400,
        "Nothing to approve",
        "<p>Start the sign-in again from the app.</p>",
      );
    }
    // Not validated yet: the authorization endpoint does that again when the
    // owner approves, and only then redirects to the app.
    const grant = grantFromQuery(flow, params);
    const expires = String(Date.now() + CONSENT_TTL_MS);
    params.delete("flow");
    params.set("consent", await signConsent(env, flow, grant, expires));
    const fields = [...params]
      .map(
        ([name, value]) =>
          `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`,
      )
      .join("\n");
    return page(
      200,
      "Approve this app?",
      `<p><strong>${escapeHtml(grant.clientId)}</strong> asks to sign in as ${escapeHtml(env.BASE_URL)}/.</p>
<p>Requested scopes: ${escapeHtml(grant.scope || "none")}</p>${
        grant.resources.length === 0
          ? ""
          : `\n<p>For use at: ${escapeHtml(grant.resources.join(" "))}</p>`
      }
<p>Your browser then goes to ${escapeHtml(grant.redirectUri)}</p>
<form action="${AUTHORIZE_PATHS[flow]}">
${fields}
<button>Approve</button>
</form>`,
    );
  };
}

/** The answer on the login path to a request that Access does not vouch for. */
function notAuthorized(): Response {
  return page(
    403,
    "Not authorized",
    "<p>Only the owner can use this page, signed in through Cloudflare Access.</p>",
  );
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function page(status: number, title: string, body: string): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body>
<h1>${title}</h1>
${body}
</body>
</html>
`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        // No form-action: browsers apply it to the redirects after the form
        // too, and an app can have a scheme of its own (`icecubesapp://`).
        "content-security-policy":
          "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      },
    },
  );
}

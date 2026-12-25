/**
 * The browser side of a sign-in: cookies, the same-origin check, and the session
 * reader that other handlers in the composed Worker use.
 */

import { resolveOrigin } from "./config.js";
import { isRandomToken } from "./encoding.js";
import {
  createAtprotoOauthStore,
  type AtprotoOauthEnv,
  type AtprotoSession,
} from "./store.js";

/** `session` holds a signed-in visitor; `browser` ties a callback to its start. */
export type CookieKind = "session" | "browser";

/**
 * The `__Host-` prefix makes the browser refuse the cookie from a subdomain or
 * without `Secure`. It cannot work over the plain HTTP of local development.
 */
function cookieName(kind: CookieKind, loopback: boolean): string {
  return `${loopback ? "" : "__Host-"}atproto-${kind}`;
}

/** Read a token cookie. Anything that is not a token of ours reads as absent. */
export function readTokenCookie(
  request: Request,
  kind: CookieKind,
  loopback: boolean,
): string | null {
  const name = cookieName(kind, loopback);
  for (const pair of (request.headers.get("cookie") ?? "").split(";")) {
    const separator = pair.indexOf("=");
    if (separator === -1 || pair.slice(0, separator).trim() !== name) continue;
    const value = pair.slice(separator + 1).trim();
    return isRandomToken(value) ? value : null;
  }
  return null;
}

/** `Set-Cookie` value for a token; `maxAge` 0 with an empty token removes it. */
export function tokenCookie(
  kind: CookieKind,
  token: string,
  maxAge: number,
  loopback: boolean,
): string {
  // Lax, not Strict: the callback is a navigation from another site, and it
  // must carry both cookies.
  return `${cookieName(kind, loopback)}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${loopback ? "" : "; Secure"}`;
}

/**
 * Whether a page of the site `baseUrl` itself made this request. Use it before any action
 * that relies on the session cookie: `SameSite=Lax` does not stop a request from
 * a subdomain. A request that carries no evidence is refused.
 */
export function isSameOriginRequest(
  request: Request,
  baseUrl: string,
): boolean {
  const { origin } = resolveOrigin(baseUrl);
  const from = request.headers.get("origin");
  if (from !== null && from !== "null") return from === origin;
  // A page with `Referrer-Policy: no-referrer` sends `Origin: null`.
  return request.headers.get("sec-fetch-site") === "same-origin";
}

/** Gives the signed-in visitor of a request, or `null`. */
export type AtprotoSessionReader = (
  request: Request,
  env: AtprotoOauthEnv,
) => Promise<AtprotoSession | null>;

/**
 * Create the reader that other handlers use to learn who a visitor is. Pass the
 * same `baseUrl` as to `createAtprotoOauth`.
 */
export function createAtprotoSessionReader(options: {
  readonly baseUrl: string;
  readonly now?: () => number;
}): AtprotoSessionReader {
  const { loopback } = resolveOrigin(options.baseUrl);
  const now = options.now ?? Date.now;
  return async (request, env) => {
    const store = createAtprotoOauthStore(env);
    const token = readTokenCookie(request, "session", loopback);
    return token === null
      ? null
      : store.readSession(token, Math.floor(now() / 1000));
  };
}

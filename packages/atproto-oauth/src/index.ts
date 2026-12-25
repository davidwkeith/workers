/**
 * `@dwk/atproto-oauth` — sign in to a site with an Atmosphere (Bluesky) handle.
 *
 * Endpoint package: exports a factory returning a `fetch`-compatible handler,
 * mountable next to other `@dwk` packages in one Worker. It is the **client**
 * side of the AT Protocol OAuth profile, and is used for one thing: to prove
 * that a visitor controls an account. It resolves the handle to a DID and the
 * DID to its authorization server, runs the pushed, DPoP-bound, PKCE flow there,
 * and checks that the account that comes back is the one that was asked for.
 * Then it drops the token and keeps its own session, so the site never holds
 * access to anybody's account.
 *
 * It is not a PDS and does not need one: `@dwk/atproto-pds` is independent.
 * State (sign-ins in progress, sessions) lives in D1, never KV.
 *
 * @see spec/packages/atproto-oauth.md
 * @packageDocumentation
 */

export { createAtprotoOauth, type AtprotoOauthHandler } from "./handler.js";
export type { AtprotoOauthConfig } from "./config.js";
export type { SignInErrorCode } from "./errors.js";
export {
  createAtprotoSessionReader,
  isSameOriginRequest,
  type AtprotoSessionReader,
} from "./session.js";
export {
  createAtprotoOauthStore,
  type AtprotoOauthEnv,
  type AtprotoOauthStore,
  type AtprotoSession,
  type PendingSignIn,
} from "./store.js";
export { AtprotoOauthLogEvent } from "./log.js";
export type { Logger, Metrics } from "@dwk/log";

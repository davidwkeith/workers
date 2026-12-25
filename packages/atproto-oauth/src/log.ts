/**
 * `@dwk/atproto-oauth` — structured observability event taxonomy.
 *
 * The injected `Logger` and `Metrics` (see `@dwk/log`) share these names.
 * Fields follow the redaction policy in `spec/observability.md`: reason codes
 * and the authorization server's host only. A handle, DID, `state`, code, token
 * or key is **never** logged.
 *
 * @packageDocumentation
 */

/** Stable event names emitted by `@dwk/atproto-oauth`. */
export const AtprotoOauthLogEvent = {
  /** A visitor was sent to their authorization server. Field: `serverHost`. */
  LoginStarted: "atproto-oauth.login.started",
  /** A sign-in could not start. Field: `reason`. */
  LoginRejected: "atproto-oauth.login.rejected",
  /** A visitor proved control of their account. Field: `serverHost`. */
  CallbackApproved: "atproto-oauth.callback.approved",
  /**
   * An authorization response was refused. Fields: `reason`, and `serverHost`
   * once the response matched a sign-in that this browser started.
   */
  CallbackRejected: "atproto-oauth.callback.rejected",
  /** A visitor signed out. */
  LoggedOut: "atproto-oauth.logout.completed",
  /** A sign-out was refused. Field: `reason`. */
  LogoutRejected: "atproto-oauth.logout.rejected",
  /**
   * The unused access token could not be revoked. It expires by itself within
   * 30 minutes. Field: `serverHost`.
   */
  RevocationFailed: "atproto-oauth.revocation.failed",
  /**
   * An outbound fetch was blocked on SSRF grounds. Fields: `reason`, and `host`
   * unless that is the visitor's handle or DID.
   */
  SsrfBlocked: "atproto-oauth.ssrf.blocked",
  /** An unexpected exception (e.g. a D1 failure). Field: `message`. */
  UnhandledError: "atproto-oauth.error.unhandled",
} as const;

/** Union of the event-name string literals in {@link AtprotoOauthLogEvent}. */
export type AtprotoOauthLogEvent =
  (typeof AtprotoOauthLogEvent)[keyof typeof AtprotoOauthLogEvent];

/**
 * The structured-logging vocabulary for `@dwk/solid-oidc`.
 *
 * Only security-relevant rejections are logged (a request that never reaches
 * a state worth alerting on stays silent) — a rejected DPoP proof, an
 * invalid/replayed/expired code, or a failed PKCE verification.
 */

/** Stable, dotted event names emitted on the logger and metrics seams. */
export const SolidOidcLogEvent = {
  /** The token endpoint rejected a request's DPoP proof (missing or invalid). */
  DpopRejected: "solid_oidc.token.dpop_rejected",
  /** The token endpoint rejected an unknown, already-used, or expired code,
   * or a code/redirect_uri/client_id mismatch. */
  InvalidGrant: "solid_oidc.token.invalid_grant",
  /** The token endpoint rejected a PKCE verifier that didn't match the
   * stored challenge. */
  PkceMismatch: "solid_oidc.token.pkce_mismatch",
  /** The client did not register the `redirect_uri` of a request. */
  RedirectRejected: "solid_oidc.authorize.redirect_rejected",
  /** The `client_id` is on a host that the server must not fetch from, or its
   * address redirects (`too_many_redirects`). */
  SsrfBlocked: "solid_oidc.client_document.blocked",
} as const;

/** Union of the event-name string literals in {@link SolidOidcLogEvent}. */
export type SolidOidcLogEvent =
  (typeof SolidOidcLogEvent)[keyof typeof SolidOidcLogEvent];

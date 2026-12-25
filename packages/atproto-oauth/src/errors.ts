/**
 * Sign-in failures. The visitor gets a coarse, stable {@link SignInErrorCode}
 * in the `atproto_error` query parameter; the finer `reason` goes to the logs
 * only.
 */

/** Values of the `atproto_error` query parameter. Stable: pages match on them. */
export type SignInErrorCode =
  /** The text is not a handle or a DID. */
  | "invalid_handle"
  /** The handle or DID does not resolve, or its two directions disagree. */
  | "handle_not_found"
  /** The account's server did not answer, or does not follow the profile. */
  | "server_error"
  /** The visitor said no at the account's server. */
  | "access_denied"
  /** The server's answer did not prove control of the account. */
  | "verification_failed";

/** A sign-in that failed for a known reason. */
export class SignInError extends Error {
  readonly code: SignInErrorCode;
  /** Machine-readable cause for the logs. Never contains visitor input. */
  readonly reason: string;
  constructor(code: SignInErrorCode, reason: string, options?: ErrorOptions) {
    super(`${code}: ${reason}`, options);
    this.name = "SignInError";
    this.code = code;
    this.reason = reason;
  }
}

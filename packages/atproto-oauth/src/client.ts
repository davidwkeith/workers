/**
 * `@dwk/atproto-oauth/client` — the protocol steps of the AT Protocol OAuth
 * profile, without the sign-in that this package builds on them.
 *
 * For a `@dwk` package that needs **access** to the account of the site's owner,
 * which the sign-in must never have. Such a package is an OAuth client of its
 * own: it brings an {@link OauthClient} with its id, scope and client key, keeps
 * its own tokens, and has its own rules for them. Nothing here stores anything.
 *
 * @see spec/packages/atproto-oauth.md § Other clients
 * @packageDocumentation
 */

export {
  DEFAULT_DOH_URL,
  DEFAULT_PLC_DIRECTORY_URL,
  type OauthClient,
} from "./config.js";
export {
  createDpopProof,
  generateDpopKey,
  signJwt,
  type DpopKey,
} from "./dpop.js";
export {
  isRandomToken,
  randomToken,
  sha256Base64url,
  textToBase64url,
} from "./encoding.js";
export { SignInError, type SignInErrorCode } from "./errors.js";
export {
  fetchText,
  parseJsonObject,
  type FetchedText,
  type FetchTextOptions,
} from "./http.js";
export { isDid, resolveIdentity, type Identity } from "./identity.js";
export {
  discoverAuthorizationServer,
  exchangeCode,
  pushAuthorizationRequest,
  refreshGrant,
  revokeToken,
  verifyGrant,
  type AuthorizationServer,
  type DpopSession,
  type TokenGrant,
} from "./server.js";

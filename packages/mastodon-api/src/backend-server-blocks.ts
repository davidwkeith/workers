/**
 * The part of the {@link MastodonBackend} seam for the servers that the owner
 * blocked. The list is the owner's own: a backend MUST NOT tell anyone that a
 * server is blocked.
 *
 * @see spec/packages/mastodon-api.md § Blocked servers
 */

import type {
  BackendCursorPage,
  BackendPageQuery,
  BackendRefusal,
} from "./backend.js";

/**
 * The routes call this for the owner alone, and the writes only with
 * `allowWrites`. A `host` is a name in lower case, with no port, and in the form
 * that a URL has (`xn--…` for a name with other letters than ASCII).
 */
export interface BackendServerBlocks {
  /** The latest first. */
  list(query: BackendPageQuery): Promise<BackendCursorPage<string>>;
  /**
   * Hide every account of this server, take nothing more from it, and end the
   * follows in both directions. Only the server with this whole name is meant. A
   * second block changes nothing. Answers why when it cannot be blocked.
   */
  block(host: string): Promise<BackendRefusal | null>;
  /** One that is not blocked is no error. The follows MUST NOT come back. */
  unblock(host: string): Promise<void>;
}

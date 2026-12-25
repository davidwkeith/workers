/**
 * The part of the {@link MastodonBackend} seam for the owner's lists of
 * accounts. A list is the owner's own: a backend MUST NOT send anything about it
 * to anyone.
 *
 * @see spec/packages/mastodon-api.md § Lists
 */

import type {
  BackendCursorPage,
  BackendEntry,
  BackendListedAccount,
  BackendPage,
  BackendPageQuery,
  BackendRefusal,
} from "./backend.js";

/**
 * Which replies of its members a list shows: those to other `list` members, to
 * all `followed` accounts, or `none`. A reply to the owner or to the author's own
 * post always shows.
 */
export const REPLIES_POLICIES = ["list", "followed", "none"] as const;

export interface BackendListSettings {
  readonly title: string;
  readonly repliesPolicy: (typeof REPLIES_POLICIES)[number];
  /** The home timeline leaves the posts of the members out. */
  readonly exclusive: boolean;
}

export interface BackendList extends BackendListSettings {
  /** Decimal digits. */
  readonly id: string;
}

/**
 * The routes call this for the owner alone, and the writes only with
 * `allowWrites`. They first look a list up with {@link get}, so the other members
 * get the id of a list that is there.
 */
export interface BackendLists {
  /** All lists, or those that have this actor IRI, the oldest first. */
  all(member?: string): Promise<readonly BackendList[]>;
  get(id: string): Promise<BackendList | null>;
  create(settings: BackendListSettings): Promise<BackendList | BackendRefusal>;
  /** An absent setting stays as it is. */
  update(
    id: string,
    change: Partial<BackendListSettings>,
  ): Promise<BackendList | null>;
  delete(id: string): Promise<void>;
  /** The latest first. All of them when `query.limit` is `Infinity`. */
  members(
    id: string,
    query: BackendPageQuery,
  ): Promise<BackendCursorPage<BackendListedAccount>>;
  /**
   * Add these actor IRIs to a list. It adds none of them and answers why when the
   * owner does not follow one, or when one is in the list already. A member MUST
   * leave all lists when the owner stops following it.
   */
  add(id: string, actors: readonly string[]): Promise<BackendRefusal | null>;
  /** Take these out of a list. One that is not in it is no error. */
  remove(id: string, actors: readonly string[]): Promise<void>;
  /** Newest-first page of the held posts of the members. */
  timeline(
    id: string,
    query: BackendPageQuery,
  ): Promise<BackendPage<BackendEntry>>;
}

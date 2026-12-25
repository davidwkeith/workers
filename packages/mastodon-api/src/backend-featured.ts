/**
 * The part of the {@link MastodonBackend} seam for the accounts and hashtags that
 * the owner shows on the profile.
 *
 * Both lists are public: the routes give them to everyone. So a backend MUST put
 * nothing in them that the owner did not choose for this.
 *
 * @see spec/packages/mastodon-api.md § Featured accounts and hashtags
 */

import type {
  BackendActorProfile,
  BackendCursorPage,
  BackendHashtag,
  BackendPageQuery,
  BackendRefusal,
  BackendRelationship,
} from "./backend.js";

/** Most hashtags that the owner can feature, as in Mastodon. */
export const MAX_FEATURED_HASHTAGS = 10;

/** A hashtag on the profile of the owner. */
export interface BackendFeaturedHashtag {
  /** Decimal digits. */
  readonly id: string;
  /** Without `#`; as the owner wrote it when they featured it. */
  readonly name: string;
  /**
   * How many public posts of the owner have it. It MUST NOT count another post,
   * because everyone can read the number.
   */
  readonly posts: number;
  /** When the owner published the last one of them, in ms since the epoch. */
  readonly lastPostAt?: number;
}

/** What it writes is `allowWrites`-gated. */
export interface BackendFeatured {
  /**
   * The featured accounts, the latest first; all of them when `query.limit` is
   * `Infinity`. Anyone can ask for them, so this MUST NOT make a request to
   * another server.
   */
  accounts(
    query: BackendPageQuery,
  ): Promise<BackendCursorPage<BackendActorProfile>>;
  /**
   * Feature an account or end that, and answer the new relationship; `null` when
   * the owner does not follow the account that they want to feature. A featured
   * account MUST leave the list when that follow ends.
   */
  setAccount(
    actor: string,
    featured: boolean,
  ): Promise<BackendRelationship | null>;
  /** The most used first. */
  hashtags(): Promise<readonly BackendFeaturedHashtag[]>;
  /**
   * Feature a hashtag; one that is featured already is no error. More than
   * {@link MAX_FEATURED_HASHTAGS} are refused.
   */
  addHashtag(name: string): Promise<BackendFeaturedHashtag | BackendRefusal>;
  /** `false` when there is no featured hashtag with this id or name. */
  removeHashtag(
    hashtag: { readonly id: string } | { readonly name: string },
  ): Promise<boolean>;
  /** Hashtags that the owner uses and does not feature, the most used first. */
  suggestedHashtags(): Promise<readonly BackendHashtag[]>;
}

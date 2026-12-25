/**
 * The part of the {@link MastodonBackend} seam for collections: public lists of
 * accounts that their curator recommends (FEP-7aa9, Mastodon 4.6). They are not
 * the private lists of `backend-lists.ts`.
 *
 * @see spec/packages/mastodon-api.md § Collections
 */

import type { BackendActorProfile, BackendRefusal } from "./backend.js";

/** Mastodon's own limits, for the collections of the owner. */
export const COLLECTION_LIMITS = {
  collections: 10,
  items: 25,
  nameCharacters: 40,
  descriptionCharacters: 100,
} as const;

/**
 * Whether an account agreed to be in a collection: not yet (`pending`), yes, no
 * (`rejected`), or not any more (`revoked`).
 */
export type BackendCollectionItemState =
  "pending" | "accepted" | "rejected" | "revoked";

export interface BackendCollectionSettings {
  readonly name: string;
  /** Plain text for a collection of the owner, unsafe HTML for another. */
  readonly description: string;
  readonly language: string | null;
  /** The name of one hashtag, without `#`. */
  readonly tag: string | null;
  readonly sensitive: boolean;
  /** The collection shows on the profile of its curator. */
  readonly discoverable: boolean;
}

/** One account of a collection. `profile` is `null` for the owner. */
export interface BackendCollectionItem {
  readonly profile: BackendActorProfile | null;
  readonly state: BackendCollectionItemState;
  /** Epoch ms. */
  readonly createdAt: number;
}

export interface BackendCollection extends BackendCollectionSettings {
  /** What the routes get back in `get()`. It has no `/`. */
  readonly id: string;
  /** The address of the collection between servers. */
  readonly uri: string;
  /** The page for people, when it is not the `uri`. */
  readonly url?: string;
  /** `null` for a collection of the owner. */
  readonly curator: BackendActorProfile | null;
  readonly items: readonly BackendCollectionItem[];
  /** When `items` does not have all of them. */
  readonly itemCount?: number;
  /** Epoch ms. */
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A part of a list, counted from its start, as Mastodon asks for it here. */
export interface BackendOffsetQuery {
  readonly offset: number;
  readonly limit: number;
}

export interface BackendCollectionPage {
  readonly collections: readonly BackendCollection[];
  readonly hasMore: boolean;
}

/**
 * The routes call the writes only with `allowWrites`, and only for the owner. They
 * check the lengths of the texts; the numbers of collections and items are for the
 * backend.
 */
export interface BackendCollections {
  /**
   * The collections of the owner, the latest first. The owner also gets those
   * that are not `discoverable`, and the items that are `pending`.
   */
  own(
    query: BackendOffsetQuery,
    forOwner: boolean,
  ): Promise<BackendCollectionPage>;
  /**
   * The collections of another account, which its server gives to anyone. Only for
   * the owner, because it can send requests to that server.
   */
  of(actor: string, query: BackendOffsetQuery): Promise<BackendCollectionPage>;
  /** The collections that have the owner, the latest first. Only for the owner. */
  withOwner(query: BackendOffsetQuery): Promise<BackendCollectionPage>;
  /**
   * One collection. For a guest, only one of the owner, without its `pending`
   * items: it MUST NOT send a request then.
   */
  get(id: string, forOwner: boolean): Promise<BackendCollection | null>;
  /**
   * Make a collection with these actor IRIs (`null` is the owner), and ask each
   * account whether it agrees. It makes nothing and answers why when one cannot be
   * in it.
   */
  create(
    settings: BackendCollectionSettings,
    actors: readonly (string | null)[],
  ): Promise<BackendCollection | BackendRefusal>;
  /** An absent setting stays as it is. `null` when it is not the owner's. */
  update(
    id: string,
    change: Partial<BackendCollectionSettings>,
  ): Promise<BackendCollection | null>;
  /** `false` when it is not the owner's. */
  delete(id: string): Promise<boolean>;
  /** Ask one account more. */
  add(
    id: string,
    actor: string | null,
  ): Promise<BackendCollectionItem | BackendRefusal | null>;
  /** Take an account out. `false` when it is not in a collection of the owner. */
  remove(id: string, actor: string | null): Promise<boolean>;
  /** Take the owner out, of any collection. `false` when the owner is not in it. */
  leave(id: string): Promise<boolean>;
}

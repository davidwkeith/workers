/**
 * The part of the {@link MastodonBackend} seam for the owner's direct posts and
 * the conversations that they make. What the owner read and removed is the
 * owner's own: a backend MUST NOT send it to anyone.
 *
 * @see spec/packages/mastodon-api.md § Conversations
 */

import type {
  BackendActorProfile,
  BackendCursorPage,
  BackendEntry,
  BackendPage,
  BackendPageQuery,
} from "./backend.js";

/** The direct posts of one thread that the same accounts can read. */
export interface BackendConversation {
  /** Decimal digits. */
  readonly id: string;
  /** Whether the last post is from another account and the owner did not read it. */
  readonly unread: boolean;
  /** The other accounts in it. Empty when the owner writes to nobody else. */
  readonly participants: readonly BackendActorProfile[];
  readonly lastPost: BackendEntry;
}

/**
 * The routes call this for the owner alone, and {@link markRead} and
 * {@link remove} only with `allowWrites`. Only direct posts may show here: those
 * that name their readers, and neither the public nor a list of followers.
 */
export interface BackendConversations {
  /** The one with the latest post first; the cursors are ids of last posts. */
  all(query: BackendPageQuery): Promise<BackendCursorPage<BackendConversation>>;
  /** `null` when there is no such conversation. */
  markRead(id: string): Promise<BackendConversation | null>;
  /**
   * Take a conversation out of the list; `false` when it is not there. Its posts
   * MUST stay, and the next post in the thread makes a new conversation.
   */
  remove(id: string): Promise<boolean>;
  /** Newest-first page of the direct posts, those of removed ones too. */
  posts(query: BackendPageQuery): Promise<BackendPage<BackendEntry>>;
}

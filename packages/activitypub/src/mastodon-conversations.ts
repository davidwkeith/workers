/**
 * The direct posts and their conversations in the {@link MastodonBackend} that
 * `mastodon-api.ts` builds: a thin layer over `__client/conversations` and
 * `__client/direct`.
 *
 * @see spec/packages/activitypub.md § Conversations
 */

import type {
  BackendActorProfile,
  BackendConversation,
  BackendConversations,
  BackendCursorPage,
  BackendEntry,
  BackendPageQuery,
} from "@dwk/mastodon-api";

/** Wire shape of a conversation; `Row` is that of a stored post. */
interface ConversationItem<Row> {
  readonly id: number;
  readonly unread: boolean;
  readonly participants: readonly BackendActorProfile[];
  readonly lastPost: Row;
}

/** What `mastodon-api.ts` has for its own routes. */
export interface ConversationTransport<Row> {
  readonly write: (id: string, method: "POST" | "DELETE") => Promise<Response>;
  readonly page: <Item, T>(
    route: string,
    query: BackendPageQuery,
    render: (item: Item) => T,
  ) => Promise<BackendCursorPage<T>>;
  readonly toEntry: (row: Row) => BackendEntry;
}

export function createConversations<Row>({
  write,
  page,
  toEntry,
}: ConversationTransport<Row>): BackendConversations {
  const render = (item: ConversationItem<Row>): BackendConversation => ({
    ...item,
    id: String(item.id),
    lastPost: toEntry(item.lastPost),
  });

  /** The answer to a write, or `null` when there is no such conversation. */
  const change = async (
    id: string,
    method: "POST" | "DELETE",
  ): Promise<Response | null> => {
    if (!/^\d{1,15}$/.test(id)) return null;
    const response = await write(id, method);
    if (response.ok) return response;
    const message = await response.text();
    if (response.status === 404) return null;
    throw new Error(
      `a change to a conversation failed (${response.status}): ${message}`,
    );
  };

  return {
    all: (query) => page("conversations", query, render),

    async markRead(id) {
      const answer = await change(id, "POST");
      return answer && render(await answer.json());
    },

    async remove(id) {
      const answer = await change(id, "DELETE");
      await answer?.body?.cancel();
      return answer !== null;
    },

    posts: (query) => page("direct", query, toEntry),
  };
}

/**
 * The owner's direct messages for the Mastodon client API: which stored posts are
 * direct, the conversations that they make, and which of those the owner read or
 * removed. Known to nobody but the owner.
 *
 * @see spec/packages/activitypub.md § Conversations
 */

import { onBlockedServer } from "./server-blocks.js";

/** Most posts above a new one that are read to find its thread. */
const MAX_ANCESTORS = 40;

/** A stored `Create` of a direct post. */
export interface DirectPost {
  readonly object: string;
  /** The post that it answers. */
  readonly parent: string | null;
  readonly author: string;
  /** Everyone but the owner who can read it, with its author. */
  readonly participants: readonly string[];
  /** `inbox` (0) or `outbox` (1), and the row there. */
  readonly source: 0 | 1;
  readonly seq: number;
  readonly at: number;
  /**
   * What this makes of its conversation, when no later post is in it; `null` leaves
   * it as it is.
   */
  readonly unread: boolean | null;
}

/** The row of a direct post. */
export interface DirectRow {
  readonly source: 0 | 1;
  readonly seq: number;
  /** The id of the post in an app. Too large for a JavaScript number. */
  readonly cursor: string;
}

export interface ConversationRow extends DirectRow {
  readonly id: number;
  readonly unread: boolean;
  readonly participants: readonly string[];
}

/** Status ids, each a string of digits. */
export interface DirectQuery {
  readonly limit: number;
  readonly before: string | null;
  readonly after: string | null;
  /** The oldest page above this one. */
  readonly nextAfter: string | null;
}

const MUTED = `SELECT actor FROM muted WHERE until IS NULL OR until > ?`;
/**
 * SQL for the posts by an account that is not blocked, alone or with its server, or
 * muted; takes the time. As in Mastodon, a post whose notification the policy took
 * out of the list is not here until the owner accepts the account.
 */
const SHOWN = `author NOT IN (SELECT actor FROM blocked UNION ALL ${MUTED})
  AND NOT ${onBlockedServer("author")}
  AND NOT EXISTS (SELECT 1 FROM inbox WHERE client_direct.source = 0
    AND inbox.seq = client_direct.seq AND inbox.filtered IS NOT NULL)`;

export class ClientConversations {
  readonly #sql: SqlStorage;

  /**
   * The tables `inbox`, `outbox`, `blocked`, `blocked_server` and `muted` must be
   * there.
   */
  constructor(sql: SqlStorage) {
    this.#sql = sql;
    // `thread` is the address of the first post in the thread that was known, and
    // `participants` a sorted JSON list of actor IRIs. As in Mastodon, the same
    // thread with other readers is another conversation.
    sql.exec(
      `CREATE TABLE IF NOT EXISTS client_conversation (
         id INTEGER PRIMARY KEY AUTOINCREMENT, thread TEXT NOT NULL,
         participants TEXT NOT NULL, unread INTEGER NOT NULL,
         UNIQUE (thread, participants))`,
    );
    // Each direct post that is stored. `status` is its id in an app, which gives
    // the order. `conversation` is NULL after the owner removed that: the row
    // stays, because the next reply finds its thread through it.
    sql.exec(
      `CREATE TABLE IF NOT EXISTS client_direct (
         object TEXT PRIMARY KEY, status INTEGER NOT NULL,
         source INTEGER NOT NULL, seq INTEGER NOT NULL, author TEXT NOT NULL,
         thread TEXT NOT NULL, conversation INTEGER, UNIQUE (source, seq))`,
    );
    for (const columns of ["conversation, status", "status", "thread"]) {
      sql.exec(
        `CREATE INDEX IF NOT EXISTS idx_client_direct_${columns.split(",")[0]}
           ON client_direct (${columns})`,
      );
    }
    // A post is deleted in more than one place, so these are triggers and not a
    // call that a new one could forget. `removed_at` is a delete by a moderator.
    for (const [name, event] of [
      ["delete", "DELETE"],
      ["remove", "UPDATE OF removed_at"],
    ]) {
      sql.exec(
        `CREATE TRIGGER IF NOT EXISTS client_direct_inbox_${name}
           AFTER ${event} ON inbox BEGIN
             DELETE FROM client_direct WHERE source = 0 AND seq = OLD.seq;
           END`,
      );
    }
    sql.exec(
      `CREATE TRIGGER IF NOT EXISTS client_direct_own_delete
         AFTER INSERT ON outbox
         WHEN json_extract(NEW.json, '$.type') = 'Delete' BEGIN
           DELETE FROM client_direct WHERE source = 1
             AND object IN (json_extract(NEW.json, '$.object.id'),
                            json_extract(NEW.json, '$.object'));
         END`,
    );
    sql.exec(
      `CREATE TRIGGER IF NOT EXISTS client_conversation_empty
         AFTER DELETE ON client_direct BEGIN
           DELETE FROM client_conversation WHERE id = OLD.conversation
             AND NOT EXISTS (SELECT 1 FROM client_direct
                               WHERE conversation = OLD.conversation);
         END`,
    );
  }

  /**
   * Put a post in its conversation, once. `parentOf` gives the address that a held
   * post answers, for a thread that starts with posts that are not direct.
   */
  add(post: DirectPost, parentOf: (iri: string) => string | null): void {
    if (this.#threadOf(post.object)) return;
    const thread = this.#findThread(post, parentOf);
    this.#joinReplies(post.object, thread);
    const { id } = this.#sql
      .exec<{ id: number }>(
        `INSERT INTO client_conversation (thread, participants, unread)
           VALUES (?1, ?2, COALESCE(?3, 0))
           ON CONFLICT (thread, participants)
             DO UPDATE SET unread = CASE
               WHEN EXISTS (SELECT 1 FROM client_direct
                              WHERE conversation = client_conversation.id
                                AND status >= (?4 + 1) << 16) THEN unread
               ELSE COALESCE(?3, unread) END
           RETURNING id`,
        thread,
        JSON.stringify([...new Set(post.participants)].sort()),
        post.unread === null ? null : Number(post.unread),
        // The site can publish a post with an older date.
        post.at,
      )
      .one();
    this.#sql.exec(
      // The bits of `encodeSnowflake`.
      `INSERT INTO client_direct
         (object, status, source, seq, author, thread, conversation)
         VALUES (?1, (?2 << 16) | (?3 << 15) | (?4 & 32767), ?3, ?4, ?5, ?6, ?7)`,
      post.object,
      post.at,
      post.source,
      post.seq,
      post.author,
      thread,
      id,
    );
  }

  /** The conversations, the one with the latest post first. */
  list(query: DirectQuery): ConversationRow[] {
    return this.#conversations(query);
  }

  /** `null` when it is not in {@link list}. */
  get(id: number): ConversationRow | null {
    const query = { limit: 1, before: null, after: null, nextAfter: null };
    return this.#conversations(query, id)[0] ?? null;
  }

  markRead(id: number): void {
    this.#sql.exec(
      `UPDATE client_conversation SET unread = 0 WHERE id = ?`,
      id,
    );
  }

  /** The posts stay. The next one in the thread makes a new conversation. */
  remove(id: number): void {
    this.#sql.exec(
      `UPDATE client_direct SET conversation = NULL WHERE conversation = ?`,
      id,
    );
    this.#sql.exec(`DELETE FROM client_conversation WHERE id = ?`, id);
  }

  /** The direct posts, newest first, also those of removed conversations. */
  posts(query: DirectQuery): DirectRow[] {
    return this.#page<DirectRow & Record<string, SqlStorageValue>>(
      "source, seq",
      `SELECT source, seq, status FROM client_direct WHERE ${SHOWN}`,
      [Date.now()],
      query,
    );
  }

  /**
   * As in Mastodon, a blocked participant hides the conversation. A muted one
   * hides only their own posts, and the conversation when nobody else is in it.
   */
  #conversations(query: DirectQuery, id?: number): ConversationRow[] {
    const now = Date.now();
    return this.#page<{
      id: number;
      participants: string;
      unread: number;
      source: 0 | 1;
      seq: number;
      cursor: string;
    }>(
      "id, participants, unread, source, seq",
      // SQLite takes the other columns from the row that has the `MAX`.
      `SELECT * FROM client_conversation JOIN (
           SELECT conversation, source, seq, MAX(status) AS status
             FROM client_direct
             WHERE conversation IS NOT NULL AND ${SHOWN}
               ${id === undefined ? "" : "AND conversation = ?"}
             GROUP BY conversation) ON conversation = id
         WHERE NOT EXISTS (SELECT 1 FROM json_each(participants)
             WHERE value IN (SELECT actor FROM blocked)
                OR ${onBlockedServer("value")})
           AND (participants = '[]' OR EXISTS (
             SELECT 1 FROM json_each(participants)
               WHERE value NOT IN (${MUTED})))`,
      [now, ...(id === undefined ? [] : [id]), now],
      query,
    ).map((row) => ({
      ...row,
      unread: row.unread === 1,
      participants: JSON.parse(row.participants) as string[],
    }));
  }

  /** One page of `source`, trusted SQL with a `status`, newest first. */
  #page<T extends Record<string, SqlStorageValue>>(
    columns: string,
    source: string,
    params: readonly number[],
    { limit, before, after, nextAfter }: DirectQuery,
  ): T[] {
    const isUpward = nextAfter !== null;
    const bounds = [
      ["<", before],
      [">", nextAfter ?? after],
    ].filter((bound): bound is [string, string] => bound[1] !== null);
    const rows = this.#sql
      .exec<T>(
        `SELECT ${columns}, CAST(status AS TEXT) AS cursor FROM (${source})
           WHERE 1 ${bounds
             .map(([is]) => `AND status ${is} CAST(? AS INTEGER)`)
             .join(" ")}
           ORDER BY status ${isUpward ? "ASC" : "DESC"} LIMIT ?`,
        ...params,
        ...bounds.map(([, cursor]) => cursor),
        limit,
      )
      .toArray();
    return isUpward ? rows.reverse() : rows;
  }

  /** The thread of a direct post that is held. */
  #threadOf(object: string): string | undefined {
    return this.#sql
      .exec<{ thread: string }>(
        `SELECT thread FROM client_direct WHERE object = ?`,
        object,
      )
      .toArray()[0]?.thread;
  }

  #findThread(
    { object, parent }: DirectPost,
    parentOf: (iri: string) => string | null,
  ): string {
    // Peers choose what a post answers, so a thread can be a loop.
    const seen = new Set([object]);
    let first = object;
    let above = parent;
    while (above && !seen.has(above) && seen.size <= MAX_ANCESTORS) {
      const thread = this.#threadOf(above);
      if (thread) return thread;
      seen.add(above);
      first = above;
      above = parentOf(above);
    }
    return first;
  }

  /**
   * Replies can arrive before the post that they answer. Their thread then starts
   * at the address of that post, until it arrives and tells its own thread.
   */
  #joinReplies(object: string, thread: string): void {
    if (thread === object) return;
    for (const { id } of this.#sql
      .exec<{ id: number }>(
        `SELECT id FROM client_conversation WHERE thread = ?`,
        object,
      )
      .toArray()) {
      const [same] = this.#sql
        .exec<{ id: number }>(
          `UPDATE client_conversation
             SET unread = MAX(unread, (SELECT unread FROM client_conversation
                                         WHERE id = ?1))
             WHERE thread = ?2 AND participants = (
               SELECT participants FROM client_conversation WHERE id = ?1)
             RETURNING id`,
          id,
          thread,
        )
        .toArray();
      if (same) {
        this.#sql.exec(
          `UPDATE client_direct SET conversation = ? WHERE conversation = ?`,
          same.id,
          id,
        );
        this.#sql.exec(`DELETE FROM client_conversation WHERE id = ?`, id);
      } else {
        this.#sql.exec(
          `UPDATE client_conversation SET thread = ? WHERE id = ?`,
          thread,
          id,
        );
      }
    }
    this.#sql.exec(
      `UPDATE client_direct SET thread = ? WHERE thread = ?`,
      thread,
      object,
    );
  }
}

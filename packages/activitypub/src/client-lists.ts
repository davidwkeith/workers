/**
 * The owner's lists of accounts for the Mastodon client API: their tables in the
 * actor's Durable Object, and which stored posts a list shows. Known to nobody
 * but the owner.
 *
 * @see spec/packages/activitypub.md § Lists of accounts
 */

import type { BackendList, BackendListSettings } from "@dwk/mastodon-api";

/** Most lists that one owner can have, as in Mastodon. */
const MAX_LISTS = 50;

/** Why a change was refused. */
export interface ListRefusal {
  readonly refused: 404 | 422;
  readonly message: string;
}

/** Who wrote a reply, and what it answers. */
export interface ListedReply {
  readonly author: string;
  readonly parent: string;
  /** The author of the parent, when the parent is held. */
  readonly parentAuthor?: string | null;
}

/**
 * SQL for the actors that `accounts` selects, with the addresses from which they
 * moved: their older posts still have the old one. `moved_follow` can be a chain.
 */
const withOldAddresses = (accounts: string): string =>
  `(WITH RECURSIVE known(actor) AS (
      ${accounts}
      UNION SELECT moved_follow.actor FROM moved_follow
        JOIN known ON moved_follow.target = known.actor)
    SELECT actor FROM known)`;

/** SQL for the actors whose posts belong to a list; takes its id. */
const LISTED_ACTORS = withOldAddresses(
  "SELECT actor FROM client_list_member WHERE list = ?",
);

/**
 * SQL for the inbox rows by the members of a list; takes its id twice. `actor` is
 * the SQL for the actor of a row. A member that is a group has the posts that it
 * relayed. A member's own post can arrive through a group that is not in the
 * list, and then `trustedRow` says whether its origin confirmed it.
 */
export const listedRows = (actor: string, trustedRow: string): string =>
  `(relayed_by IN ${LISTED_ACTORS}
    OR (${actor} IN ${LISTED_ACTORS} AND ${trustedRow}))`;

/**
 * SQL for the inbox rows that no exclusive list takes out of the home timeline.
 * What it took out stays out when the owner stops following the account.
 */
export const notExclusive = (actor: string): string =>
  `NOT EXISTS (
     SELECT 1 FROM (
       WITH RECURSIVE hidden(actor, last_seq) AS (
         SELECT member.actor, ${Number.MAX_SAFE_INTEGER}
           FROM client_list_member member
           JOIN client_list ON client_list.id = member.list
           WHERE client_list.exclusive = 1
         UNION SELECT actor, last_seq FROM client_list_left
         UNION SELECT moved_follow.actor, hidden.last_seq FROM moved_follow
           JOIN hidden ON moved_follow.target = hidden.actor)
       SELECT actor, last_seq FROM hidden
     ) hidden
     WHERE hidden.actor = COALESCE(relayed_by, ${actor})
       AND inbox.seq <= hidden.last_seq)`;

type ListRow = {
  id: number;
  title: string;
  replies_policy: string;
  exclusive: number;
};

function toList(row: ListRow): BackendList {
  return {
    id: String(row.id),
    title: row.title,
    repliesPolicy: row.replies_policy as BackendList["repliesPolicy"],
    exclusive: row.exclusive === 1,
  };
}

export class ClientLists {
  readonly #sql: SqlStorage;

  /** The tables `following`, `moved_follow` and `inbox` must be there. */
  constructor(sql: SqlStorage) {
    this.#sql = sql;
    sql.exec(
      `CREATE TABLE IF NOT EXISTS client_list (
         id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL,
         replies_policy TEXT NOT NULL, exclusive INTEGER NOT NULL)`,
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS client_list_member (
         seq INTEGER PRIMARY KEY AUTOINCREMENT, list INTEGER NOT NULL,
         actor TEXT NOT NULL, UNIQUE (list, actor))`,
    );
    sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_client_list_member_actor
         ON client_list_member (actor)`,
    );
    // The accounts that the owner stopped following while they were in an
    // exclusive list. The home timeline also has the stored posts of accounts that
    // are not followed any more, so without this it would now show the posts up to
    // `last_seq`, which the list kept out of it.
    sql.exec(
      `CREATE TABLE IF NOT EXISTS client_list_left (
         actor TEXT PRIMARY KEY, last_seq INTEGER NOT NULL)`,
    );
    // Only accounts that the owner follows are in a list. A follow ends in many
    // ways (an unfollow, a block, a rejection, a move), so this is a trigger and
    // not a call that a new one could forget.
    sql.exec(
      `CREATE TRIGGER IF NOT EXISTS client_list_unfollow
         AFTER DELETE ON following BEGIN
           INSERT OR REPLACE INTO client_list_left (actor, last_seq)
             SELECT OLD.actor, COALESCE((SELECT MAX(seq) FROM inbox), 0)
               WHERE EXISTS (SELECT 1 FROM client_list_member member
                 JOIN client_list ON client_list.id = member.list
                 WHERE member.actor = OLD.actor AND client_list.exclusive = 1);
           DELETE FROM client_list_member WHERE actor = OLD.actor;
         END`,
    );
    sql.exec(
      `CREATE TRIGGER IF NOT EXISTS client_list_follow
         AFTER INSERT ON following BEGIN
           DELETE FROM client_list_left WHERE actor = NEW.actor;
         END`,
    );
  }

  /** All lists, or those that have `member`, the oldest first. */
  all(member?: string): BackendList[] {
    return this.#sql
      .exec<ListRow>(
        `SELECT * FROM client_list
           ${member === undefined ? "" : "WHERE id IN (SELECT list FROM client_list_member WHERE actor = ?)"}
           ORDER BY id`,
        ...(member === undefined ? [] : [member]),
      )
      .toArray()
      .map(toList);
  }

  get(id: string): BackendList | null {
    const [row] = this.#sql
      .exec<ListRow>(`SELECT * FROM client_list WHERE id = ?`, Number(id))
      .toArray();
    return row ? toList(row) : null;
  }

  create(settings: BackendListSettings): BackendList | ListRefusal {
    if (this.all().length >= MAX_LISTS) {
      return {
        refused: 422,
        message:
          "Validation failed: You have reached the maximum number of lists",
      };
    }
    return toList(
      this.#sql
        .exec<ListRow>(
          `INSERT INTO client_list (title, replies_policy, exclusive)
             VALUES (?, ?, ?) RETURNING *`,
          settings.title,
          settings.repliesPolicy,
          settings.exclusive ? 1 : 0,
        )
        .one(),
    );
  }

  update(id: string, change: Partial<BackendListSettings>): BackendList | null {
    const list = this.get(id);
    if (!list) return null;
    const { title, repliesPolicy, exclusive } = { ...list, ...change };
    this.#sql.exec(
      `UPDATE client_list SET title = ?, replies_policy = ?, exclusive = ?
         WHERE id = ?`,
      title,
      repliesPolicy,
      exclusive ? 1 : 0,
      Number(id),
    );
    return this.get(id);
  }

  delete(id: string): void {
    this.#sql.exec(`DELETE FROM client_list_member WHERE list = ?`, Number(id));
    this.#sql.exec(`DELETE FROM client_list WHERE id = ?`, Number(id));
  }

  /** Whether the posts of an actor, perhaps at an old address, are in a list. */
  has(id: string, actor: string): boolean {
    return (
      this.#sql
        .exec<{ n: number }>(
          `SELECT ? IN ${LISTED_ACTORS} AS n`,
          actor,
          Number(id),
        )
        .one().n > 0
    );
  }

  /** Add all of these accounts, or none. The caller checks that they are followed. */
  add(id: string, actors: readonly string[]): ListRefusal | null {
    if (actors.some((actor) => this.has(id, actor))) {
      return {
        refused: 422,
        message: "Validation failed: Account has already been taken",
      };
    }
    for (const actor of new Set(actors)) {
      this.#sql.exec(
        `INSERT INTO client_list_member (list, actor) VALUES (?, ?)`,
        Number(id),
        actor,
      );
    }
    return null;
  }

  remove(id: string, actors: readonly string[]): void {
    for (const actor of actors) {
      this.#sql.exec(
        `DELETE FROM client_list_member WHERE list = ? AND actor = ?`,
        Number(id),
        actor,
      );
    }
  }

  /** The owner now follows `to` in place of `from`, and so do the lists. */
  move(from: string, to: string): void {
    this.#sql.exec(
      `INSERT OR IGNORE INTO client_list_member (list, actor)
         SELECT list, ? FROM client_list_member WHERE actor = ? ORDER BY seq`,
      to,
      from,
    );
    this.#sql.exec(`DELETE FROM client_list_member WHERE actor = ?`, from);
  }

  /**
   * Whether the policy of a list lets a member's reply through. As in Mastodon, a
   * reply to `owner` or to the author's own post always shows, and one to a post
   * whose author is not known never does. The address of a post that is not held
   * tells its author when it is under the actor's IRI (`/users/kim/statuses/1`).
   */
  showsReply(list: BackendList, reply: ListedReply, owner: string): boolean {
    const { author, parent, parentAuthor } = reply;
    const isBy = (actor: string): boolean =>
      parentAuthor ? parentAuthor === actor : parent.startsWith(`${actor}/`);
    if (isBy(author) || isBy(owner)) return true;
    if (list.repliesPolicy === "none") return false;
    const match = parentAuthor
      ? { sql: "actor = ?", value: parentAuthor }
      : {
          sql: "substr(?, 1, length(actor) + 1) = actor || '/'",
          value: parent,
        };
    const isInList = list.repliesPolicy === "list";
    const accounts = isInList
      ? LISTED_ACTORS
      : withOldAddresses(
          "SELECT actor FROM following WHERE state = 'accepted'",
        );
    return (
      this.#sql
        .exec<{ n: number }>(
          `SELECT EXISTS (SELECT 1 FROM ${accounts} WHERE ${match.sql}) AS n`,
          ...(isInList ? [Number(list.id)] : []),
          match.value,
        )
        .one().n > 0
    );
  }
}

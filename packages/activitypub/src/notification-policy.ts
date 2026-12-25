/**
 * The notification policy of the owner's Mastodon apps: which notifications go
 * into the list, which wait in a request for each account, and which are not
 * shown at all. It is decided when a notification arrives, so a change of the
 * policy is for the next ones, as in Mastodon.
 *
 * The state of a notification is `inbox.filtered`: `NULL` shows it, `FILTERED`
 * puts it in the request of its account, and `HELD` waits for the profile of the
 * account, whose age decides. `notification_request` has the id of the request of
 * each account.
 *
 * @see spec/packages/activitypub.md § Notification policy
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Until when an account is new, and a follower does not count, as in Mastodon. */
const NEW_ACCOUNT_MS = 30 * DAY_MS;
const NEW_FOLLOWER_MS = 3 * DAY_MS;
/** Larger numbers say nothing more, as in Mastodon. */
const MAX_COUNT = 100;
/** Tries to read a profile that a notification waits for: about five minutes. */
const MAX_PROFILE_TRIES = 3;
/** Rows in one read of the held notifications. */
const HELD_BATCH = 100;

export const FILTERED = 1;
export const HELD = 2;

const POLICY_KEYS = [
  "notFollowing",
  "notFollowers",
  "newAccounts",
  "privateMentions",
  "limitedAccounts",
] as const;
const POLICY_VALUES = ["accept", "filter", "drop"] as const;

type PolicyValue = (typeof POLICY_VALUES)[number];
/** What to do with the notifications of each kind of account. */
export type NotificationPolicy = Readonly<
  Record<(typeof POLICY_KEYS)[number], PolicyValue>
>;

/** What the policy asks about a notification and the account that caused it. */
export interface NotificationSender {
  readonly isFollowed: boolean;
  /** Since when the account follows the owner; `null` when it does not. */
  readonly followerSince: number | null;
  /** When the account was created; `null` while its profile is not read. */
  readonly createdAt: () => number | null;
  /** Whether this is a direct mention that answers no direct post to it. */
  readonly isPrivateMention: () => boolean;
}

/** The policy in a stored or sent object; what it does not say is `known`. */
export function readPolicy(
  value: unknown,
  known?: NotificationPolicy,
): NotificationPolicy {
  const given = (value ?? {}) as Readonly<Record<string, unknown>>;
  return Object.fromEntries(
    POLICY_KEYS.map((key) => [
      key,
      POLICY_VALUES.find((each) => each === given[key]) ??
        known?.[key] ??
        "accept",
    ]),
  ) as NotificationPolicy;
}

/** Whether the policy lets everything through, which needs no other check. */
export const isOpen = (policy: NotificationPolicy): boolean =>
  POLICY_KEYS.every((key) => policy[key] === "accept");

/**
 * What to do with a notification. `"hold"` when only the age of the account can
 * tell, and it is not known. Nobody limits an account here, so `limitedAccounts`
 * is for none.
 */
export function judge(
  policy: NotificationPolicy,
  sender: NotificationSender,
  now: number,
): PolicyValue | "hold" {
  const applies = (key: keyof NotificationPolicy): boolean | null => {
    switch (key) {
      case "notFollowing":
        return !sender.isFollowed;
      case "notFollowers":
        return (sender.followerSince ?? now) > now - NEW_FOLLOWER_MS;
      case "newAccounts": {
        if (sender.isFollowed) return false;
        const createdAt = sender.createdAt();
        return createdAt === null ? null : createdAt > now - NEW_ACCOUNT_MS;
      }
      case "privateMentions":
        return !sender.isFollowed && sender.isPrivateMention();
      case "limitedAccounts":
        return false;
    }
  };
  let isHeld = false;
  for (const value of ["drop", "filter"] as const) {
    const results = POLICY_KEYS.filter((key) => policy[key] === value).map(
      applies,
    );
    if (results.includes(true)) return isHeld ? "hold" : value;
    isHeld ||= results.includes(null);
  }
  return isHeld ? "hold" : "accept";
}

/** What the Durable Object knows that is not in this file. */
export interface RequestSource {
  readonly sql: SqlStorage;
  /** SQL for the actor of an inbox row. */
  readonly actor: string;
  /** SQL for the inbox rows that the owner's apps can show. */
  readonly shown: string;
}

/** The waiting notifications of one account. */
export type NotificationRequest = {
  readonly actor: string;
  readonly count: number;
  readonly firstAt: number;
  readonly lastAt: number;
  /** The `seq` of its last mention, or `null` when it has none. */
  readonly post: number | null;
};

/**
 * The requests as a subquery: one for each account with a filtered notification.
 * Its `seq` names it. It stays the same when the first notification goes away.
 */
export const requestRows = ({ actor, shown }: RequestSource): string =>
  `(SELECT request.seq AS seq, request.actor AS actor,
       MIN(COUNT(*), ${MAX_COUNT}) AS count,
       MIN(inbox.received_at) AS firstAt, MAX(inbox.received_at) AS lastAt,
       MAX(CASE WHEN inbox.type = 'Create' THEN inbox.seq END) AS post
     FROM inbox JOIN notification_request request ON request.actor = ${actor}
     WHERE inbox.filtered = ${FILTERED} AND ${shown}
     GROUP BY request.seq)`;

/** The account of a request by its id, or `undefined` when there is none. */
export function requestActor(
  { sql, actor, shown }: RequestSource,
  id: number,
): string | undefined {
  return sql
    .exec<{ actor: string }>(
      `SELECT request.actor AS actor FROM notification_request request
         WHERE request.seq = ? AND EXISTS (SELECT 1 FROM inbox
           WHERE inbox.filtered = ${FILTERED} AND ${shown}
             AND ${actor} = request.actor)`,
      id,
    )
    .toArray()[0]?.actor;
}

/** How many requests there are, and how many notifications they have. */
export function requestTotals(source: RequestSource): {
  requests: number;
  notifications: number;
} {
  return source.sql
    .exec<{ requests: number; notifications: number }>(
      `SELECT COUNT(*) AS requests, COALESCE(SUM(count), 0) AS notifications
         FROM (SELECT count FROM ${requestRows(source)} LIMIT ${MAX_COUNT})`,
    )
    .one();
}

/** Show the notifications of an account, and all that it causes from now on. */
export function acceptRequest(
  { sql, actor }: RequestSource,
  from: string,
): void {
  sql.exec(
    `INSERT OR IGNORE INTO notification_permission (actor) VALUES (?)`,
    from,
  );
  sql.exec(
    `UPDATE inbox SET filtered = NULL
       WHERE filtered IS NOT NULL AND ${actor} = ?`,
    from,
  );
  sql.exec(`DELETE FROM notification_request WHERE actor = ?`, from);
}

/** Take the notifications in the request of an account away for good. */
export function dismissRequest(
  { sql, actor }: RequestSource,
  from: string,
  now: number,
): void {
  sql.exec(
    `UPDATE inbox SET dismissed_at = ?
       WHERE filtered = ${FILTERED} AND dismissed_at IS NULL AND ${actor} = ?`,
    now,
    from,
  );
  sql.exec(`DELETE FROM notification_request WHERE actor = ?`, from);
}

export function isPermitted(sql: SqlStorage, actor: string): boolean {
  return (
    sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM notification_permission WHERE actor = ?`,
        actor,
      )
      .one().n > 0
  );
}

/** Keep what `judge` said about the notification in an inbox row. */
export function settle(
  { sql, actor }: RequestSource,
  seq: number,
  decision: PolicyValue | "hold",
  now: number,
): void {
  if (decision === "drop") {
    sql.exec(
      `UPDATE inbox SET filtered = ${FILTERED}, dismissed_at = ? WHERE seq = ?`,
      now,
      seq,
    );
    return;
  }
  sql.exec(
    `UPDATE inbox SET filtered = ? WHERE seq = ?`,
    decision === "accept" ? null : decision === "hold" ? HELD : FILTERED,
    seq,
  );
  if (decision === "filter") {
    sql.exec(
      `INSERT OR IGNORE INTO notification_request (actor)
         SELECT ${actor} FROM inbox WHERE seq = ?`,
      seq,
    );
  }
}

/** The held notifications that have waited long enough for the profile. */
export function heldRows({ sql, actor }: RequestSource): {
  seq: number;
  json: string;
}[] {
  return sql
    .exec<{ seq: number; json: string }>(
      `SELECT inbox.seq, inbox.json FROM inbox WHERE inbox.filtered = ${HELD}
         AND ${actor} NOT IN (SELECT actor FROM actor_profile_queue
           WHERE attempts < ${MAX_PROFILE_TRIES})
         ORDER BY inbox.seq LIMIT ${HELD_BATCH}`,
    )
    .toArray();
}

/** The tables and index of this file. After the columns of `inbox` are there. */
export function createPolicyTables(sql: SqlStorage): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS notification_permission (actor TEXT PRIMARY KEY)`,
  );
  // An id is never used again, so an old one in an app names nothing.
  sql.exec(
    `CREATE TABLE IF NOT EXISTS notification_request (
       seq INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL UNIQUE)`,
  );
  sql.exec(
    `CREATE INDEX IF NOT EXISTS idx_inbox_filtered
       ON inbox (filtered, seq) WHERE filtered IS NOT NULL`,
  );
}

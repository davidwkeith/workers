/**
 * How much accounts that the owner does not follow can store in a day.
 *
 * The object keeps what the inbox accepts, and its storage has a limit. Without
 * a quota, one server could fill it, and then nothing works any more. A server
 * that is over the quota gets `429`, and tries again later.
 */

/** Per server and day. Thousands of replies to one post fit into it. */
export const HOST_QUOTA_BYTES = 10 * 1024 * 1024;
/** Per day for all servers together. */
export const TOTAL_QUOTA_BYTES = 100 * 1024 * 1024;
/** What one activity costs in addition to its text: rows, indexes, queues. */
const ROW_BYTES = 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The row for all servers together. No host has this name. */
const ALL = "";

export class InboxQuota {
  readonly #sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
    sql.exec(
      `CREATE TABLE IF NOT EXISTS inbox_quota (
         day INTEGER NOT NULL, host TEXT NOT NULL, bytes INTEGER NOT NULL,
         PRIMARY KEY (day, host))`,
    );
  }

  /** Count `bytes` from `host`, or return `false` when that is too much. */
  take(host: string, bytes: number, now = Date.now()): boolean {
    const day = Math.floor(now / DAY_MS);
    const cost = bytes + ROW_BYTES;
    if (
      this.#used(day, host) + cost > HOST_QUOTA_BYTES ||
      this.#used(day, ALL) + cost > TOTAL_QUOTA_BYTES
    ) {
      return false;
    }
    this.add(host, cost, now);
    return true;
  }

  /** Count `bytes` that are stored for `host` already. */
  add(host: string, bytes: number, now = Date.now()): void {
    const day = Math.floor(now / DAY_MS);
    this.#sql.exec(`DELETE FROM inbox_quota WHERE day < ?`, day);
    for (const name of [host, ALL]) {
      this.#sql.exec(
        `INSERT INTO inbox_quota (day, host, bytes) VALUES (?, ?, ?)
           ON CONFLICT (day, host) DO UPDATE SET bytes = bytes + excluded.bytes`,
        day,
        name,
        bytes,
      );
    }
  }

  #used(day: number, host: string): number {
    return (
      this.#sql
        .exec<{ bytes: number }>(
          `SELECT bytes FROM inbox_quota WHERE day = ? AND host = ?`,
          day,
          host,
        )
        .toArray()[0]?.bytes ?? 0
    );
  }
}

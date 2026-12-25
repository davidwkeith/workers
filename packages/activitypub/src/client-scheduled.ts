/**
 * The owner's posts that go out later, for the Mastodon client API: their table
 * in the actor's Durable Object. The alarm publishes them. Until then a post is
 * only here, so nothing else that reads the outbox has to know about it.
 *
 * @see spec/packages/activitypub.md § Scheduled posts
 */

import {
  MAX_SCHEDULED_STATUSES,
  MIN_SCHEDULE_MS,
  SCHEDULED_TOO_SOON,
  type BackendPublishInput,
} from "@dwk/mastodon-api";

/** How long a post that could not be stored waits for the next try. */
const RETRY_MS = 5 * 60 * 1000;

/** What one alarm run publishes at most. */
const BATCH = 10;

/** The body of `POST __client/scheduled`. */
export interface ScheduleRequest {
  readonly at: number;
  /** What the app sent, which it gets back. */
  readonly input: BackendPublishInput;
  /** The body of `__client/publish`, which goes out. */
  readonly post: unknown;
}

/** A post that waits, as `__client/scheduled` answers it. */
export interface ScheduledPost {
  readonly seq: number;
  readonly at: number;
  readonly input: BackendPublishInput;
}

export interface ScheduledRow extends Record<string, SqlStorageValue> {
  seq: number;
  next_at: number;
  activity_id: string;
  input: string;
  post: string;
}

export const toScheduledPost = (row: ScheduledRow): ScheduledPost => ({
  seq: row.seq,
  at: row.next_at,
  input: JSON.parse(row.input) as BackendPublishInput,
});

/** Why a post cannot go out at this time, or `null` when it can. */
export const refusedTime = (at: number, now: number): string | null =>
  at > now + MIN_SCHEDULE_MS ? null : SCHEDULED_TOO_SOON;

export class ClientScheduled {
  readonly #sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
    // `next_at` is the time that the owner chose; the actor alarm is armed from
    // it. `activity_id` is the id that the post gets in the outbox. Its `UNIQUE`
    // there is the second guard against a post that goes out twice.
    sql.exec(
      `CREATE TABLE IF NOT EXISTS scheduled_post (
         seq INTEGER PRIMARY KEY AUTOINCREMENT, next_at INTEGER NOT NULL,
         activity_id TEXT NOT NULL UNIQUE, input TEXT NOT NULL,
         post TEXT NOT NULL)`,
    );
    sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_scheduled_post_next
         ON scheduled_post (next_at)`,
    );
  }

  #read(where: string, ...bound: (string | number)[]): ScheduledRow[] {
    return this.#sql
      .exec<ScheduledRow>(
        `SELECT * FROM scheduled_post WHERE ${where}`,
        ...bound,
      )
      .toArray();
  }

  get(id: string): ScheduledRow | null {
    return this.#read("seq = ?", Number(id))[0] ?? null;
  }

  byActivity(activityId: string): ScheduledRow | null {
    return this.#read("activity_id = ?", activityId)[0] ?? null;
  }

  isFull(): boolean {
    const { n } = this.#sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM scheduled_post`)
      .one();
    return n >= MAX_SCHEDULED_STATUSES;
  }

  add(activityId: string, { at, input, post }: ScheduleRequest): void {
    this.#sql.exec(
      `INSERT INTO scheduled_post (next_at, activity_id, input, post)
         VALUES (?, ?, ?, ?)`,
      at,
      activityId,
      JSON.stringify(input),
      JSON.stringify(post),
    );
  }

  move(seq: number, at: number): void {
    this.#sql.exec(
      `UPDATE scheduled_post SET next_at = ? WHERE seq = ?`,
      at,
      seq,
    );
  }

  /** Try again later. An app shows the new time. */
  retry(seq: number, now: number): void {
    this.move(seq, now + RETRY_MS);
  }

  remove(seq: number): void {
    this.#sql.exec(`DELETE FROM scheduled_post WHERE seq = ?`, seq);
  }

  /** The posts whose time has come, the earliest first. */
  due(now: number): ScheduledRow[] {
    return this.#read(`next_at <= ? ORDER BY next_at, seq LIMIT ${BATCH}`, now);
  }
}

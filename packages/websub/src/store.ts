/**
 * `@dwk/websub` — D1-backed subscription store.
 *
 * The set of active subscriptions is authoritative state: a stale or lost row
 * means a subscriber stops receiving pushes (or keeps receiving them past lease
 * expiry), which is a correctness bug, not a safe-to-be-stale cache. It therefore
 * lives in **D1 (strongly consistent), never KV** — see
 * `spec/non-functional-requirements.md`. A subscription is keyed on the
 * `(callback, topic)` pair so re-subscribing renews the lease in place. Rows are
 * written only **after** intent verification succeeds. See
 * `spec/packages/websub.md`.
 *
 * @packageDocumentation
 */

import type { D1Database } from "@cloudflare/workers-types";

import { ensureTables, hasTables, readRows, tablesMade } from "./schema.js";

/** A verified, active subscription. */
export interface Subscription {
  readonly callback: string;
  readonly topic: string;
  /** HMAC secret to sign deliveries with, or `null` when none was registered. */
  readonly secret: string | null;
  /** Granted lease length, in seconds. */
  readonly leaseSeconds: number;
  /** Lease expiry, epoch milliseconds. After this the subscription is dead. */
  readonly expiresAt: number;
  /** Creation/last-renewal time, epoch milliseconds. */
  readonly createdAt: number;
}

/** Fields needed to upsert (create or renew) a subscription. */
export interface SubscriptionUpsert {
  readonly callback: string;
  readonly topic: string;
  readonly secret?: string | undefined;
  readonly leaseSeconds: number;
  /** Now, epoch milliseconds; `expiresAt` is derived as `now + leaseSeconds*1000`. */
  readonly now: number;
}

/** Persistence surface for subscriptions. */
export interface SubscriptionStore {
  /**
   * Upsert (create or renew) a verified subscription, keyed on `(callback,
   * topic)`. Gives `false` when the topic has too many subscriptions for a new
   * one.
   */
  upsert(subscription: SubscriptionUpsert): Promise<void | boolean>;
  /**
   * Remove a subscription; no-op when absent. With `createdAt`, remove it only
   * when that is still its {@link Subscription.createdAt}: the hub gives it after
   * a `410`, so that a renewal at the same moment stays. A store that ignores
   * `createdAt` works, without that protection.
   */
  remove(callback: string, topic: string, createdAt?: number): Promise<void>;
  /** List subscriptions for `topic` that are still within their lease at `now`. */
  listActive(topic: string, now: number): Promise<Subscription[]>;
  /** Look up one subscription, or `null` when absent. */
  get(callback: string, topic: string): Promise<Subscription | null>;
  /** Delete every subscription whose lease expired at or before `now`; returns the count removed. */
  pruneExpired(now: number): Promise<number>;
  /**
   * The digest of what the hub last distributed for `topic`, or `null`. A store
   * without this and `setDigest` distributes the same content again each time.
   */
  getDigest?(topic: string): Promise<string | null>;
  /** Remember `digest` for {@link SubscriptionStore.getDigest}. */
  setDigest?(topic: string, digest: string): Promise<void>;
}

/** Options for {@link createD1SubscriptionStore}. */
export interface D1StoreOptions {
  /** Table name to use; created if absent. Defaults to `websub_subscriptions`. */
  readonly table?: string;
  /** How many subscriptions a topic can have. Defaults to 1000. */
  readonly maxPerTopic?: number;
  /**
   * How many of them can have a callback on the same origin. Defaults to 100: a
   * hosted reader has one callback for each of its users.
   */
  readonly maxPerOrigin?: number;
}

interface SubscriptionRow {
  readonly callback: string;
  readonly topic: string;
  readonly secret: string | null;
  readonly lease_seconds: number;
  readonly expires_at: number;
  readonly created_at: number;
}

function rowToSubscription(row: SubscriptionRow): Subscription {
  return {
    callback: row.callback,
    topic: row.topic,
    secret: row.secret,
    leaseSeconds: row.lease_seconds,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

/**
 * Build a D1-backed {@link SubscriptionStore}. The backing table is created on
 * first use if it does not already exist.
 */
export function createD1SubscriptionStore(
  db: D1Database,
  options?: D1StoreOptions,
): SubscriptionStore {
  const table = options?.table ?? "websub_subscriptions";
  const maxPerTopic = options?.maxPerTopic ?? 1000;
  const maxPerOrigin = options?.maxPerOrigin ?? 100;
  // Guard the identifier: it is interpolated into DDL, so only allow a safe
  // set of characters rather than trusting the caller blindly.
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) {
    throw new Error(`@dwk/websub: invalid subscription table name "${table}".`);
  }

  const subscriptions = [
    `CREATE TABLE IF NOT EXISTS ${table} (` +
      `callback TEXT NOT NULL, ` +
      `topic TEXT NOT NULL, ` +
      `secret TEXT, ` +
      `lease_seconds INTEGER NOT NULL, ` +
      `expires_at INTEGER NOT NULL, ` +
      `created_at INTEGER NOT NULL, ` +
      // Not from the callback column: the same origin has many spellings.
      `origin TEXT, ` +
      `PRIMARY KEY (callback, topic))`,
  ];
  const topics = [
    `CREATE TABLE IF NOT EXISTS ${table}_topics ` +
      `(topic TEXT PRIMARY KEY, digest TEXT NOT NULL)`,
  ];
  const tableInfo = `PRAGMA table_info(${table})`;
  /** The subscriptions with the `origin` column, that only `upsert` uses. */
  const withOrigin = [...subscriptions, tableInfo];

  /**
   * Make the table for a new subscription. One from before the `origin` column
   * gets it here, and a row there gets its origin when the subscriber renews it.
   */
  const ensureOrigin = async (): Promise<void> => {
    if (hasTables(db, withOrigin)) return;
    const results = await db.batch<{ name: string }>(
      withOrigin.map((sql) => db.prepare(sql)),
    );
    const hasOrigin = (columns: readonly { name: string }[] = []): boolean =>
      columns.some(({ name }) => name === "origin");
    if (!hasOrigin(results.at(-1)?.results)) {
      try {
        await db.prepare(`ALTER TABLE ${table} ADD COLUMN origin TEXT`).run();
      } catch (err) {
        // Another request can add it at the same time.
        const { results: now } = await db
          .prepare(tableInfo)
          .all<{ name: string }>();
        if (!hasOrigin(now)) throw err;
      }
    }
    tablesMade(db, subscriptions);
    tablesMade(db, withOrigin);
  };

  return {
    async upsert(subscription) {
      await ensureOrigin();
      const expiresAt = subscription.now + subscription.leaseSeconds * 1000;
      const { origin } = new URL(subscription.callback);
      const { meta } = await db
        .prepare(
          `INSERT INTO ${table} ` +
            `(callback, topic, secret, lease_seconds, expires_at, created_at, origin) ` +
            `SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?8 WHERE EXISTS ` +
            `(SELECT 1 FROM ${table} WHERE callback = ?1 AND topic = ?2) OR (` +
            `(SELECT COUNT(*) FROM ${table} ` +
            `WHERE topic = ?2 AND expires_at > ?6) < ?7 AND ` +
            `(SELECT COUNT(*) FROM ${table} WHERE topic = ?2 AND expires_at > ?6 ` +
            `AND origin = ?8) < ?9) ` +
            `ON CONFLICT (callback, topic) DO UPDATE SET ` +
            `secret = excluded.secret, ` +
            `lease_seconds = excluded.lease_seconds, ` +
            `expires_at = excluded.expires_at, ` +
            `created_at = excluded.created_at, ` +
            `origin = excluded.origin`,
        )
        .bind(
          subscription.callback,
          subscription.topic,
          subscription.secret ?? null,
          subscription.leaseSeconds,
          expiresAt,
          subscription.now,
          maxPerTopic,
          origin,
          maxPerOrigin,
        )
        .run();
      return meta.changes !== 0;
    },

    async remove(callback, topic, createdAt) {
      await ensureTables(db, subscriptions);
      await db
        .prepare(
          `DELETE FROM ${table} WHERE callback = ?1 AND topic = ?2 ` +
            `AND (?3 IS NULL OR created_at = ?3)`,
        )
        .bind(callback, topic, createdAt ?? null)
        .run();
    },

    async listActive(topic, now) {
      const rows = await readRows<SubscriptionRow>(
        db,
        subscriptions,
        db
          .prepare(
            `SELECT callback, topic, secret, lease_seconds, expires_at, created_at ` +
              `FROM ${table} WHERE topic = ?1 AND expires_at > ?2 ` +
              `ORDER BY created_at ASC`,
          )
          .bind(topic, now),
      );
      return rows.map(rowToSubscription);
    },

    async get(callback, topic) {
      const [row] = await readRows<SubscriptionRow>(
        db,
        subscriptions,
        db
          .prepare(
            `SELECT callback, topic, secret, lease_seconds, expires_at, created_at ` +
              `FROM ${table} WHERE callback = ?1 AND topic = ?2`,
          )
          .bind(callback, topic),
      );
      return row === undefined ? null : rowToSubscription(row);
    },

    async pruneExpired(now) {
      await ensureTables(db, subscriptions);
      const result = await db
        .prepare(`DELETE FROM ${table} WHERE expires_at <= ?1`)
        .bind(now)
        .run();
      return result.meta.changes ?? 0;
    },

    async getDigest(topic) {
      const [row] = await readRows<{ digest: string }>(
        db,
        topics,
        db
          .prepare(`SELECT digest FROM ${table}_topics WHERE topic = ?1`)
          .bind(topic),
      );
      return row?.digest ?? null;
    },

    async setDigest(topic, digest) {
      await ensureTables(db, topics);
      await db
        .prepare(
          `INSERT INTO ${table}_topics (topic, digest) VALUES (?1, ?2) ` +
            `ON CONFLICT (topic) DO UPDATE SET digest = excluded.digest`,
        )
        .bind(topic, digest)
        .run();
    },
  };
}

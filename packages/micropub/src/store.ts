/**
 * D1-backed authoritative state for published posts: each post's microformats2
 * source keyed by its canonical URL, plus a soft-delete flag so `delete` and
 * `undelete` are reversible.
 *
 * Published content is correctness-sensitive (a `q=source` read must reflect the
 * last write), so it lives in D1 — a strongly-consistent store — and **never**
 * KV (see `spec/non-functional-requirements.md`). Media blob bodies live in R2;
 * only their metadata-free URLs ever appear in post properties.
 */

import type { Mf2Object } from "./mf2.js";
import type { PageRequest } from "./pagination.js";
import { ensureTables, makeTables, readRows } from "./schema.js";
import type { SourceListCursor, SourceListFilters } from "./source-filters.js";

/** Cloudflare binding required by the Micropub post store. */
export interface MicropubStoreEnv {
  /** D1 database holding published post records. */
  readonly MICROPUB_DB: D1Database;
}

/** A stored post: its mf2 source plus bookkeeping. */
export interface PostRecord {
  /** Canonical URL (primary key). */
  readonly url: string;
  /** Primary mf2 type, e.g. `"h-entry"`. */
  readonly type: string;
  /** mf2 property map. */
  readonly properties: Record<string, unknown[]>;
  /** Whether the post is currently soft-deleted. */
  readonly deleted: boolean;
  /** Creation time (seconds since the epoch). */
  readonly createdAt: number;
  /** Last-modification time (seconds since the epoch). */
  readonly updatedAt: number;
}

/** Additional proposed filters for the `q=source` list store query. */
export interface SourceListQuery {
  readonly filters: SourceListFilters;
  /** Exclusive keyset position from the preceding response. */
  readonly cursor?: SourceListCursor;
  /** Fetch one extra row so the handler can issue a next cursor. */
  readonly lookahead?: boolean;
}

/** A fediverse copy that is still to be retracted. */
export interface OpenRetraction {
  /** The copy: an object IRI in the actor's outbox. */
  readonly object: string;
  /** The post that it is a copy of. */
  readonly url: string;
}

/** Storage interface over published posts. */
export interface MicropubStore {
  /** Create the schema if absent. Idempotent. */
  init(): Promise<void>;
  /**
   * Insert a new post. Returns `false` (without overwriting) if the URL is
   * already taken, so the caller can pick another.
   */
  insertPost(record: {
    url: string;
    type: string;
    properties: Record<string, unknown[]>;
    now: number;
  }): Promise<boolean>;
  /** Read a post (including soft-deleted ones), or `null` if unknown. */
  getPost(url: string): Promise<PostRecord | null>;
  /**
   * Overwrite a live post's properties. Returns `false` if it is
   * unknown/deleted. `retract` are the fediverse copies that the post must lose,
   * recorded with the same write (see `claimRetractions`). Without it the post
   * is open to the public, and keeps the copies that it still has: those that
   * wait for a retraction go back to its `syndication`.
   */
  updateProperties(
    url: string,
    properties: Record<string, unknown[]>,
    now: number,
    retract?: readonly string[],
  ): Promise<boolean>;
  /**
   * Append values to one of a live post's properties, skipping any it already
   * has, in a single atomic write (no read-modify-write, so a concurrent edit
   * is never overwritten). Leaves `updated_at` alone: recording where the
   * post was syndicated is not an edit of it. Returns `false` if the post is
   * unknown or deleted.
   */
  addPropertyValues(
    url: string,
    property: string,
    values: readonly string[],
  ): Promise<boolean>;
  /**
   * Take values out of one of a post's properties, as atomic as
   * `addPropertyValues`, also when the post is deleted: a copy that is gone must
   * not be there after an undelete. A property with no value left is removed.
   * Returns `false` if nothing changed.
   */
  removePropertyValues(
    url: string,
    property: string,
    values: readonly string[],
  ): Promise<boolean>;
  /**
   * Set a post's soft-delete flag. Returns `false` if the URL is unknown.
   * `retract` as for `updateProperties`.
   */
  setDeleted(
    url: string,
    deleted: boolean,
    now: number,
    retract?: readonly string[],
  ): Promise<boolean>;
  /**
   * Record fediverse copies to retract. The caller tries at once, so the first
   * further try is due a minute after `now`.
   */
  addRetractions(
    url: string,
    objects: readonly string[],
    now: number,
  ): Promise<void>;
  /**
   * Take up to `limit` retractions that are due, oldest first. The next try of
   * each is set in the same write, later each time and at most a day away, so no
   * other request takes it, and one that fails or stops is tried again.
   */
  claimRetractions(
    now: number,
    limit: number,
  ): Promise<readonly OpenRetraction[]>;
  /** Forget retractions that are done. */
  removeRetractions(objects: readonly string[]): Promise<void>;
  /**
   * Distinct string `category` (tag) values across all live posts, for the
   * `q=category` autocomplete extension. `filter` narrows to values that
   * contain the substring (case-insensitive); `limit` caps the count. Ordered
   * alphabetically for a stable response. Non-string categories (e.g. nested
   * `h-card` tag objects) are excluded.
   */
  listCategories(options?: {
    filter?: string;
    limit?: number;
  }): Promise<string[]>;
  /**
   * List live (non-deleted) posts newest-first, for the `q=source` list query.
   * Offset-based pagination; the caller owns limit/offset validation.
   */
  listPosts(
    page: PageRequest,
    query?: SourceListQuery,
  ): Promise<readonly PostRecord[]>;
}

const TABLES = [
  `CREATE TABLE IF NOT EXISTS posts (
   url TEXT PRIMARY KEY,
   type TEXT NOT NULL,
   properties TEXT NOT NULL,
   deleted INTEGER NOT NULL DEFAULT 0,
   created_at INTEGER NOT NULL,
   updated_at INTEGER NOT NULL
 )`,
  "CREATE INDEX IF NOT EXISTS posts_live_created_url ON posts (deleted, created_at, url)",
  "CREATE INDEX IF NOT EXISTS posts_live_type_created_url ON posts (deleted, type, created_at, url)",
  `CREATE TABLE IF NOT EXISTS micropub_retractions (
   object TEXT PRIMARY KEY,
   url TEXT NOT NULL,
   attempts INTEGER NOT NULL DEFAULT 1,
   next_at INTEGER NOT NULL
 )`,
  "CREATE INDEX IF NOT EXISTS micropub_retractions_next ON micropub_retractions (next_at)",
];

/** Seconds until the second try of a retraction. It doubles with each try. */
const RETRACTION_RETRY_SECONDS = 60;
/** The longest time between two tries. */
const RETRACTION_RETRY_MAX_SECONDS = 86_400;

interface PostRow {
  readonly url: string;
  readonly type: string;
  readonly properties: string;
  readonly deleted: number;
  readonly created_at: number;
  readonly updated_at: number;
}

function rowToRecord(row: PostRow): PostRecord {
  return {
    url: row.url,
    type: row.type,
    properties: JSON.parse(row.properties) as Record<string, unknown[]>,
    deleted: row.deleted !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Create the D1-backed {@link MicropubStore}. Fails loudly if the required
 * `MICROPUB_DB` binding is missing — no silent degradation (composition
 * contract).
 */
export function createMicropubStore(env: MicropubStoreEnv): MicropubStore {
  if (!env.MICROPUB_DB) {
    throw new Error("@dwk/micropub: missing required D1 binding `MICROPUB_DB`");
  }
  const db = env.MICROPUB_DB;

  const insertRetractions = (
    url: string,
    objects: readonly string[],
    now: number,
  ): D1PreparedStatement =>
    db
      .prepare(
        `INSERT INTO micropub_retractions (object, url, next_at)
           SELECT value, ?1, ?2 FROM json_each(?3) WHERE true
         ON CONFLICT (object) DO UPDATE SET next_at = excluded.next_at`,
      )
      .bind(url, now + RETRACTION_RETRY_SECONDS, JSON.stringify(objects));

  /** What a write of a post does to the open retractions of its copies. */
  const retractionsOf = (
    url: string,
    retract: readonly string[] | undefined,
    now: number,
  ): D1PreparedStatement[] => {
    if (retract === undefined) {
      // Only when the write found a live post: it changes no deleted one. The
      // row can be the only record of a copy, so the post gets the copy back.
      return [
        db
          .prepare(
            `UPDATE posts SET properties = json_set(properties, '$.syndication', json((
                 SELECT json_group_array(
                          CASE WHEN type IN ('object', 'array')
                               THEN json(value) ELSE value END)
                   FROM (SELECT type, value
                           FROM json_each(posts.properties, '$.syndication')
                         UNION ALL
                         SELECT 'text', object FROM micropub_retractions
                           WHERE url = ?1 AND object NOT IN (
                             SELECT value
                               FROM json_each(posts.properties, '$.syndication'))))))
               WHERE url = ?1 AND deleted = 0
                 AND EXISTS (SELECT 1 FROM micropub_retractions WHERE url = ?1)`,
          )
          .bind(url),
        db
          .prepare(
            `DELETE FROM micropub_retractions WHERE url = ?1
               AND EXISTS (SELECT 1 FROM posts WHERE url = ?1 AND deleted = 0)`,
          )
          .bind(url),
      ];
    }
    return retract.length > 0 ? [insertRetractions(url, retract, now)] : [];
  };

  return {
    async init() {
      await makeTables(db, TABLES);
    },

    async insertPost({ url, type, properties, now }) {
      await ensureTables(db, TABLES);
      // `INSERT OR IGNORE` leaves an existing row untouched; `meta.changes`
      // tells us whether this URL was free.
      const result = await db
        .prepare(
          `INSERT OR IGNORE INTO posts
             (url, type, properties, deleted, created_at, updated_at)
           VALUES (?, ?, ?, 0, ?, ?)`,
        )
        .bind(url, type, JSON.stringify(properties), now, now)
        .run();
      return result.meta.changes > 0;
    },

    async getPost(url) {
      const [row] = await readRows<PostRow>(
        db,
        TABLES,
        db
          .prepare(
            `SELECT url, type, properties, deleted, created_at, updated_at
             FROM posts WHERE url = ?`,
          )
          .bind(url),
      );
      return row ? rowToRecord(row) : null;
    },

    async updateProperties(url, properties, now, retract) {
      await ensureTables(db, TABLES);
      const [updated] = await db.batch([
        db
          .prepare(
            `UPDATE posts SET properties = ?, updated_at = ?
               WHERE url = ? AND deleted = 0`,
          )
          .bind(JSON.stringify(properties), now, url),
        ...retractionsOf(url, retract, now),
      ]);
      return updated!.meta.changes > 0;
    },

    async addPropertyValues(url, property, values) {
      await ensureTables(db, TABLES);
      const isLive = async () =>
        (await db
          .prepare(`SELECT 1 FROM posts WHERE url = ? AND deleted = 0`)
          .bind(url)
          .first()) !== null;
      if (values.length === 0) return isLive();
      const path = `$.${JSON.stringify(property)}`;
      const results = await db.batch(
        values.map((value) =>
          db
            .prepare(
              `UPDATE posts SET properties = json_set(properties, ?1,
                   json_insert(COALESCE(json_extract(properties, ?1), '[]'), '$[#]', ?2))
                 WHERE url = ?3 AND deleted = 0
                   AND NOT EXISTS (
                     SELECT 1 FROM json_each(posts.properties, ?1) WHERE value = ?2)`,
            )
            .bind(path, value, url),
        ),
      );
      return results.some((r) => r.meta.changes > 0) || isLive();
    },

    async removePropertyValues(url, property, values) {
      await ensureTables(db, TABLES);
      const path = `$.${JSON.stringify(property)}`;
      const gone = JSON.stringify(values);
      const [changed] = await db.batch([
        db
          .prepare(
            `UPDATE posts SET properties = json_set(properties, ?1, json((
                 SELECT json_group_array(
                          CASE WHEN je.type IN ('object', 'array')
                               THEN json(je.value) ELSE je.value END)
                   FROM json_each(posts.properties, ?1) je
                   WHERE je.value NOT IN (SELECT value FROM json_each(?2)))))
               WHERE url = ?3
                 AND EXISTS (
                   SELECT 1 FROM json_each(posts.properties, ?1)
                     WHERE value IN (SELECT value FROM json_each(?2)))`,
          )
          .bind(path, gone, url),
        db
          .prepare(
            `UPDATE posts SET properties = json_remove(properties, ?1)
               WHERE url = ?2
                 AND json_array_length(properties, ?1) = 0`,
          )
          .bind(path, url),
      ]);
      return changed!.meta.changes > 0;
    },

    async setDeleted(url, deleted, now, retract) {
      await ensureTables(db, TABLES);
      const [updated] = await db.batch([
        db
          .prepare(`UPDATE posts SET deleted = ?, updated_at = ? WHERE url = ?`)
          .bind(deleted ? 1 : 0, now, url),
        ...retractionsOf(url, retract, now),
      ]);
      return updated!.meta.changes > 0;
    },

    async addRetractions(url, objects, now) {
      if (objects.length === 0) return;
      await ensureTables(db, TABLES);
      await insertRetractions(url, objects, now).run();
    },

    async claimRetractions(now, limit) {
      await ensureTables(db, TABLES);
      const { results } = await db
        .prepare(
          `UPDATE micropub_retractions
              SET next_at = ?1 + MIN(?2 << MIN(attempts, 20), ?3),
                  attempts = attempts + 1
            WHERE object IN (
              SELECT object FROM micropub_retractions
               WHERE next_at <= ?1 ORDER BY next_at LIMIT ?4)
          RETURNING object, url`,
        )
        .bind(
          now,
          RETRACTION_RETRY_SECONDS,
          RETRACTION_RETRY_MAX_SECONDS,
          limit,
        )
        .all<OpenRetraction>();
      return results;
    },

    async removeRetractions(objects) {
      if (objects.length === 0) return;
      await ensureTables(db, TABLES);
      await db
        .prepare(
          `DELETE FROM micropub_retractions
             WHERE object IN (SELECT value FROM json_each(?))`,
        )
        .bind(JSON.stringify(objects))
        .run();
    },

    async listCategories(options = {}) {
      const { filter, limit } = options;
      // Walk each live post's `category` array with SQLite's json_each; a post
      // without the property (or a non-array value) simply contributes no rows.
      // `je.type = 'text'` keeps plain-string tags and drops nested objects.
      const clauses = ["p.deleted = 0", "je.type = 'text'"];
      const binds: unknown[] = [];
      if (filter) {
        clauses.push("instr(lower(je.value), lower(?)) > 0");
        binds.push(filter);
      }
      let sql = `SELECT DISTINCT je.value AS category
           FROM posts AS p, json_each(p.properties, '$.category') AS je
          WHERE ${clauses.join(" AND ")}
          ORDER BY category ASC`;
      if (limit !== undefined) {
        sql += " LIMIT ?";
        binds.push(limit);
      }
      const rows = await readRows<{ category: string }>(
        db,
        TABLES,
        db.prepare(sql).bind(...binds),
      );
      return rows.map((row) => row.category);
    },

    async listPosts({ limit, offset }, query) {
      const filters = query?.filters;
      const clauses = ["deleted = 0"];
      const binds: unknown[] = [];
      if (filters) {
        if (filters.after !== undefined) {
          clauses.push("created_at > ?");
          binds.push(filters.after);
        }
        if (filters.before !== undefined) {
          clauses.push("created_at < ?");
          binds.push(filters.before);
        }
        if (filters.postTypes.length > 0) {
          clauses.push(
            `type IN (${filters.postTypes.map(() => "?").join(", ")})`,
          );
          binds.push(...filters.postTypes);
        }
        if (filters.postStatuses.length > 0) {
          clauses.push(
            `COALESCE(json_extract(properties, '$."post-status"[0]'), 'published') IN (${filters.postStatuses.map(() => "?").join(", ")})`,
          );
          binds.push(...filters.postStatuses);
        }
        if (filters.visibilities.length > 0) {
          clauses.push(
            `COALESCE(json_extract(properties, '$.visibility[0]'), 'public') IN (${filters.visibilities.map(() => "?").join(", ")})`,
          );
          binds.push(...filters.visibilities);
        }
        for (const property of filters.propertyExists) {
          clauses.push(`json_type(properties, '$.${property}') IS NOT NULL`);
        }
        for (const { property, values } of filters.propertyValues) {
          clauses.push(
            `EXISTS (SELECT 1 FROM json_each(properties, '$.${property}') AS value WHERE value.type = 'text' AND value.value IN (${values.map(() => "?").join(", ")}))`,
          );
          binds.push(...values);
        }
        if (query?.cursor) {
          const comparison = filters.order === "desc" ? "<" : ">";
          clauses.push(
            `(created_at ${comparison} ? OR (created_at = ? AND url ${comparison} ?))`,
          );
          binds.push(
            query.cursor.createdAt,
            query.cursor.createdAt,
            query.cursor.url,
          );
        }
      }
      const order = filters?.order === "asc" ? "ASC" : "DESC";
      const requestedLimit = limit + (query?.lookahead ? 1 : 0);
      const rows = await readRows<PostRow>(
        db,
        TABLES,
        db
          .prepare(
            `SELECT url, type, properties, deleted, created_at, updated_at
             FROM posts
            WHERE ${clauses.join(" AND ")}
            ORDER BY created_at ${order}, url ${order}
            LIMIT ? OFFSET ?`,
          )
          .bind(...binds, requestedLimit, offset),
      );
      return rows.map(rowToRecord);
    },
  };
}

/** A post's mf2 source view, reconstructed from a {@link PostRecord}. */
export function recordToMf2(record: PostRecord): Mf2Object {
  return { type: [record.type], properties: record.properties };
}

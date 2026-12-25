/**
 * The owner's filters in D1: a filter has keywords, and posts that it names. An
 * owner has few of them, so they are read all together.
 *
 * @see spec/packages/mastodon-api.md § Filters
 */

import type { MastodonApiEnv } from "./config.js";
import { hasTables, tablesMade } from "./schema.js";

/** Where an app applies a filter. */
export const FILTER_CONTEXTS = [
  "home",
  "notifications",
  "public",
  "thread",
  "account",
] as const;
export type FilterContext = (typeof FILTER_CONTEXTS)[number];

/**
 * What an app does with a post that matches. Mastodon 4.4 added `blur`. It is
 * not here: apps for the version that this package reports do not know it, and
 * Ice Cubes drops a whole page of posts for it.
 */
export const FILTER_ACTIONS = ["warn", "hide"] as const;
export type FilterAction = (typeof FILTER_ACTIONS)[number];

/** What the owner can set on a filter. */
export interface FilterSettings {
  readonly title: string;
  readonly context: readonly FilterContext[];
  readonly action: FilterAction;
  /** Milliseconds since the epoch, or `null` for a filter without an end. */
  readonly expiresAt: number | null;
}

export interface NewKeyword {
  readonly keyword: string;
  readonly wholeWord: boolean;
}

export interface KeywordRecord extends NewKeyword {
  readonly id: number;
}

/** A post that a filter names. */
export interface FilterStatusRecord {
  readonly id: number;
  readonly statusId: string;
}

export interface FilterRecord extends FilterSettings {
  readonly id: number;
  readonly keywords: readonly KeywordRecord[];
  readonly statuses: readonly FilterStatusRecord[];
}

/** What one request changes in the keywords of a filter. */
export interface KeywordChanges {
  readonly add: readonly NewKeyword[];
  readonly change: readonly (Partial<NewKeyword> & { readonly id: number })[];
  readonly remove: readonly number[];
}

/** An id that is not there is no error here: nothing changes. */
export interface FilterStore {
  /** Every filter, the oldest first, also those that expired. */
  list(): Promise<readonly FilterRecord[]>;
  /** Answers the id of the new filter. */
  create(
    settings: FilterSettings,
    keywords: readonly NewKeyword[],
  ): Promise<number>;
  /** Changes all of it, or nothing. */
  update(
    id: number,
    settings: Partial<FilterSettings>,
    keywords?: KeywordChanges,
  ): Promise<void>;
  /** With its keywords and its list of posts. */
  remove(id: number): Promise<void>;
  /** Answers the id of the new keyword, or `null` when there is no filter. */
  addKeyword(filterId: number, keyword: NewKeyword): Promise<number | null>;
  /** Answers the id of the new row, or `null` when the filter has the post. */
  addStatus(filterId: number, statusId: string): Promise<number | null>;
  removeStatus(id: number): Promise<void>;
}

// AUTOINCREMENT, so that an app that still shows a deleted filter never changes
// a later one that got the same id.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mastodon_filters (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     title TEXT NOT NULL,
     context TEXT NOT NULL,
     action TEXT NOT NULL,
     expires_at INTEGER
   )`,
  `CREATE TABLE IF NOT EXISTS mastodon_filter_keywords (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     filter_id INTEGER NOT NULL,
     keyword TEXT NOT NULL,
     whole_word INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS mastodon_filter_statuses (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     filter_id INTEGER NOT NULL,
     status_id TEXT NOT NULL,
     UNIQUE (filter_id, status_id)
   )`,
] as const;

interface FilterRow {
  readonly id: number;
  readonly title: string;
  readonly context: string;
  readonly action: FilterAction;
  readonly expires_at: number | null;
}

interface KeywordRow {
  readonly id: number;
  readonly filter_id: number;
  readonly keyword: string;
  readonly whole_word: number;
}

interface StatusRow {
  readonly id: number;
  readonly filter_id: number;
  readonly status_id: string;
}

type Value = string | number | null;

export function createFilterStore({
  AUTH_DB: db,
}: MastodonApiEnv): FilterStore {
  /**
   * Run the statements as one transaction, and in one request to the database,
   * the first time together with those that make the tables. Each page of posts
   * reads the filters, so a second request would slow all of them down.
   */
  const run = async (
    ...statements: readonly (readonly [sql: string, ...values: Value[]])[]
  ): Promise<unknown[][]> => {
    const tables = hasTables(db, SCHEMA) ? [] : SCHEMA;
    const results = await db.batch([
      ...tables.map((ddl) => db.prepare(ddl)),
      ...statements.map(([sql, ...values]) => db.prepare(sql).bind(...values)),
    ]);
    tablesMade(db, SCHEMA);
    return results.slice(tables.length).map(({ results: rows }) => rows);
  };
  const newId = (rows: unknown[] | undefined): number | null =>
    (rows?.[0] as { readonly id: number } | undefined)?.id ?? null;

  /** All new keywords in one statement, in their order. */
  const insertKeywords = (
    keywords: readonly NewKeyword[],
    filterId: "(SELECT MAX(id) FROM mastodon_filters)" | "?",
    ...values: Value[]
  ): [string, ...Value[]][] =>
    keywords.length === 0
      ? []
      : [
          [
            `INSERT INTO mastodon_filter_keywords (filter_id, keyword, whole_word)
             SELECT ${filterId}, value ->> 'keyword', value ->> 'wholeWord'
               FROM json_each(?) ORDER BY key`,
            ...values,
            JSON.stringify(keywords),
          ],
        ];

  return {
    async list() {
      const [filters, keywords, statuses] = (await run(
        ["SELECT * FROM mastodon_filters ORDER BY id"],
        ["SELECT * FROM mastodon_filter_keywords ORDER BY id"],
        ["SELECT * FROM mastodon_filter_statuses ORDER BY id"],
      )) as [FilterRow[], KeywordRow[], StatusRow[]];
      return filters.map((filter) => ({
        id: filter.id,
        title: filter.title,
        context: JSON.parse(filter.context) as FilterContext[],
        action: filter.action,
        expiresAt: filter.expires_at,
        keywords: keywords
          .filter((row) => row.filter_id === filter.id)
          .map((row) => ({
            id: row.id,
            keyword: row.keyword,
            wholeWord: row.whole_word !== 0,
          })),
        statuses: statuses
          .filter((row) => row.filter_id === filter.id)
          .map((row) => ({ id: row.id, statusId: row.status_id })),
      }));
    },

    async create({ title, context, action, expiresAt }, keywords) {
      const [rows] = await run(
        [
          `INSERT INTO mastodon_filters (title, context, action, expires_at)
             VALUES (?, ?, ?, ?) RETURNING id`,
          ...[title, JSON.stringify(context), action, expiresAt],
        ],
        // The highest id is the new one, because this is one transaction.
        ...insertKeywords(keywords, "(SELECT MAX(id) FROM mastodon_filters)"),
      );
      const id = newId(rows);
      if (id === null) {
        throw new Error("@dwk/mastodon-api: filter insert returned no row");
      }
      return id;
    },

    async update(id, { title, context, action, expiresAt }, keywords) {
      await run(
        [
          `UPDATE mastodon_filters
              SET title = COALESCE(?, title),
                  context = COALESCE(?, context),
                  action = COALESCE(?, action),
                  expires_at = CASE WHEN ? THEN ? ELSE expires_at END
            WHERE id = ?`,
          ...[title ?? null, context ? JSON.stringify(context) : null],
          ...[action ?? null],
          ...[expiresAt === undefined ? 0 : 1, expiresAt ?? null],
          id,
        ],
        [
          `DELETE FROM mastodon_filter_keywords
            WHERE filter_id = ? AND id IN (SELECT value FROM json_each(?))`,
          ...[id, JSON.stringify(keywords?.remove ?? [])],
        ],
        [
          `UPDATE mastodon_filter_keywords
              SET keyword = COALESCE(new.value ->> 'keyword', keyword),
                  whole_word = COALESCE(new.value ->> 'wholeWord', whole_word)
             FROM json_each(?) AS new
            WHERE filter_id = ?
              AND mastodon_filter_keywords.id = new.value ->> 'id'`,
          ...[JSON.stringify(keywords?.change ?? []), id],
        ],
        ...insertKeywords(keywords?.add ?? [], "?", id),
      );
    },

    async remove(id) {
      await run(
        ["DELETE FROM mastodon_filter_keywords WHERE filter_id = ?", id],
        ["DELETE FROM mastodon_filter_statuses WHERE filter_id = ?", id],
        ["DELETE FROM mastodon_filters WHERE id = ?", id],
      );
    },

    async addKeyword(filterId, { keyword, wholeWord }) {
      const [rows] = await run([
        `INSERT INTO mastodon_filter_keywords (filter_id, keyword, whole_word)
           SELECT id, ?, ? FROM mastodon_filters WHERE id = ? RETURNING id`,
        ...[keyword, wholeWord ? 1 : 0, filterId],
      ]);
      return newId(rows);
    },

    async addStatus(filterId, statusId) {
      const [rows] = await run([
        `INSERT OR IGNORE INTO mastodon_filter_statuses (filter_id, status_id)
           SELECT id, ? FROM mastodon_filters WHERE id = ? RETURNING id`,
        ...[statusId, filterId],
      ]);
      return newId(rows);
    },

    async removeStatus(id) {
      await run(["DELETE FROM mastodon_filter_statuses WHERE id = ?", id]);
    },
  };
}

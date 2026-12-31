/**
 * Makes the D1 tables of a store on first use, so that a new database needs no
 * separate migration step.
 */

import type {
  D1Database,
  D1PreparedStatement,
} from "@cloudflare/workers-types";

/**
 * The tables that each database has, as far as this isolate knows. A store lives
 * for one request, and a binding for as long as the isolate, so without this each
 * request would send the statements again. It holds no promise: one request must
 * not wait for the I/O of another.
 */
const made = new WeakMap<D1Database, Set<string>>();

/** Whether this isolate made the tables of `ddl` in `db`. */
export function hasTables(db: D1Database, ddl: readonly string[]): boolean {
  return made.get(db)?.has(ddl.join(";")) ?? false;
}

/** Record that `db` has the tables of `ddl`. */
export function tablesMade(db: D1Database, ddl: readonly string[]): void {
  const known = made.get(db) ?? new Set();
  made.set(db, known.add(ddl.join(";")));
}

/** Send the statements of `ddl` in one request. */
export async function makeTables(
  db: D1Database,
  ddl: readonly string[],
): Promise<void> {
  await db.batch(ddl.map((statement) => db.prepare(statement)));
  tablesMade(db, ddl);
}

/** Send the statements of `ddl` in one request, unless this isolate did. */
export async function ensureTables(
  db: D1Database,
  ddl: readonly string[],
): Promise<void> {
  if (hasTables(db, ddl)) return;
  await makeTables(db, ddl);
}

/**
 * Read the rows of `statement`. The first time, the statements of `ddl` go in the
 * same request to the database, so that they never make a reader wait.
 */
export async function readRows<Row>(
  db: D1Database,
  ddl: readonly string[],
  statement: D1PreparedStatement,
): Promise<Row[]> {
  if (hasTables(db, ddl)) return (await statement.all<Row>()).results;
  const results = await db.batch<Row>([
    ...ddl.map((sql) => db.prepare(sql)),
    statement,
  ]);
  tablesMade(db, ddl);
  return results[ddl.length]?.results ?? [];
}

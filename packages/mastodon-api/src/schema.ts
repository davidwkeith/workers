/**
 * Makes the D1 tables of a store on first use, so that a new database needs no
 * separate migration step.
 */

/**
 * The tables that each database has, as far as this isolate knows. A store lives
 * for one request, and a binding for as long as the isolate, so without this each
 * request would send the statements again. It holds no promise: one request must
 * not wait for the I/O of another.
 */
const made = new WeakMap<D1Database, Set<readonly string[]>>();

/** Whether this isolate made the tables of `ddl` in `db`. */
export function hasTables(db: D1Database, ddl: readonly string[]): boolean {
  return made.get(db)?.has(ddl) ?? false;
}

/** Record that the statements of `ddl` succeeded in `db`. */
export function tablesMade(db: D1Database, ddl: readonly string[]): void {
  const known = made.get(db) ?? new Set();
  made.set(db, known.add(ddl));
}

/** Send the statements of `ddl` in one request, unless this isolate did. */
export async function ensureTables(
  db: D1Database,
  ddl: readonly string[],
): Promise<void> {
  if (hasTables(db, ddl)) return;
  await db.batch(ddl.map((statement) => db.prepare(statement)));
  tablesMade(db, ddl);
}

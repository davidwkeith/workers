/**
 * Empty the tables of `@dwk/mastodon-api` between tests. They stay, because the
 * package makes them one time for each isolate.
 */
export async function emptyMastodonTables(db: D1Database): Promise<void> {
  const { results } = await db
    .prepare(
      `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name LIKE 'mastodon_%'`,
    )
    .all<{ name: string }>();
  for (const { name } of results) await db.exec(`DELETE FROM ${name}`);
}

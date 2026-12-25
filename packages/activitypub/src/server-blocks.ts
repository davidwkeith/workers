/**
 * The servers that the owner blocked, in the actor's Durable Object. Known to
 * nobody but the owner.
 *
 * Two tests say whether an account is on one of them: {@link ServerBlocks.has}
 * for one actor, and {@link onBlockedServer} in a query. Every list that leaves
 * out blocked accounts uses one of the two.
 *
 * @see spec/packages/activitypub.md § Blocked servers
 */

/**
 * The name of the server that an address is on, without a port, as in the handle
 * that an app shows. `null` when it is not an address.
 */
export function serverOf(iri: string): string | null {
  return URL.canParse(iri)
    ? new URL(iri).hostname.replace(/\.$/, "") || null
    : null;
}

/**
 * SQL that is true when one of `iris` (SQL for an address, which can be NULL) is
 * on a blocked server. Only the whole name counts: a block of `b.example` is not
 * one of `a.b.example` or `b.example.org`. A final dot and the `:` before a port
 * end the name too, so each of them becomes a `/` first.
 *
 * SQL cannot write a name in its `xn--` form. So a stored address that has other
 * letters than ASCII in its host is not found here, although
 * {@link ServerBlocks.has} finds it. Servers put the `xn--` form in an address.
 */
export const onBlockedServer = (...iris: readonly string[]): string =>
  `EXISTS (SELECT 1 FROM blocked_server WHERE ${iris
    .map(
      (iri) =>
        `instr(replace(replace(lower(${iri}), ':', '/') || '/', './', '//'), 'https///' || blocked_server.host || '/') = 1`,
    )
    .join(" OR ")})`;

export class ServerBlocks {
  readonly #sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
    sql.exec(
      `CREATE TABLE IF NOT EXISTS blocked_server (
         seq INTEGER PRIMARY KEY AUTOINCREMENT, host TEXT NOT NULL UNIQUE)`,
    );
  }

  /** Whether this actor is on a blocked server. */
  has(actor: string): boolean {
    const host = serverOf(actor);
    return (
      host !== null &&
      this.#sql
        .exec(`SELECT 1 FROM blocked_server WHERE host = ?`, host)
        .toArray().length > 0
    );
  }

  /** `false` when it was blocked already. */
  add(host: string): boolean {
    return (
      this.#sql
        .exec(
          `INSERT OR IGNORE INTO blocked_server (host) VALUES (?) RETURNING seq`,
          host,
        )
        .toArray().length > 0
    );
  }

  delete(host: string): void {
    this.#sql.exec(`DELETE FROM blocked_server WHERE host = ?`, host);
  }
}

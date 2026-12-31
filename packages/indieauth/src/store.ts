/**
 * D1-backed authoritative state for the IndieAuth endpoints: short-lived,
 * single-use authorization codes and a record of issued access tokens (for
 * revocation/introspection).
 *
 * Authorization state is correctness- and security-sensitive — a code must be
 * redeemable exactly once — so it lives in D1, a strongly-consistent store, and
 * **never** KV (see `spec/non-functional-requirements.md`). Single-use
 * redemption is enforced with a conditional `UPDATE ... WHERE used = 0
 * RETURNING`, so two concurrent redemptions cannot both win.
 */

import type { CodeChallengeMethod } from "./pkce.js";
import { hasTables, readRows, tablesMade } from "./schema.js";

/** Cloudflare bindings required by the IndieAuth token/code store. */
export interface IndieAuthStoreEnv {
  /** D1 database holding authorization codes and issued-token records. */
  readonly AUTH_DB: D1Database;
}

/** A stored authorization code awaiting redemption. */
export interface AuthorizationCodeRecord {
  readonly code: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scope: string;
  readonly me: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: CodeChallengeMethod;
  /** JSON-encoded profile information returned at redemption, or `null`. */
  readonly profile: string | null;
  /**
   * RFC 8707 resource indicators the grant is bound to, if any. The token minted
   * at redemption is audience-restricted (`aud`) to these. Absent/empty means an
   * unrestricted token.
   */
  readonly resources?: readonly string[];
  /** Expiry (seconds since the epoch). */
  readonly expiresAt: number;
}

/** A record of an issued access token, keyed by its `jti`. */
export interface IssuedTokenRecord {
  readonly jti: string;
  readonly clientId: string;
  readonly me: string;
  readonly scope: string;
  /** The bound DPoP key's thumbprint; `""` for an opt-in Bearer token. */
  readonly jkt: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

/** Storage interface over the IndieAuth authorization codes and issued tokens. */
export interface IndieAuthStore {
  /** Create the schema if absent. Idempotent. */
  init(): Promise<void>;

  /** Persist a freshly issued authorization code. */
  saveAuthorizationCode(record: AuthorizationCodeRecord): Promise<void>;

  /**
   * Atomically redeem a code: mark it used and return it, but only if it was
   * still unused and unexpired at `now`. Returns `null` otherwise (unknown,
   * already redeemed, or expired), so redemption is single-use even under
   * concurrent requests.
   */
  redeemAuthorizationCode(
    code: string,
    now: number,
  ): Promise<AuthorizationCodeRecord | null>;

  /** Record an issued access token so it can later be revoked/introspected. */
  recordToken(record: IssuedTokenRecord): Promise<void>;

  /** Whether a token is currently valid (recorded, unexpired, not revoked). */
  isTokenActive(jti: string, now: number): Promise<boolean>;

  /** Revoke a token by `jti`. No-op if it is unknown. */
  revokeToken(jti: string): Promise<void>;
}

// Each table has an index on its expiry for `pruneExpired`: without it, the
// delete on each save or issuance reads the full table.
const CODE_TABLES = [
  `CREATE TABLE IF NOT EXISTS authorization_codes (
     code TEXT PRIMARY KEY,
     client_id TEXT NOT NULL,
     redirect_uri TEXT NOT NULL,
     scope TEXT NOT NULL,
     me TEXT NOT NULL,
     code_challenge TEXT NOT NULL,
     code_challenge_method TEXT NOT NULL,
     profile TEXT,
     resource TEXT,
     expires_at INTEGER NOT NULL,
     used INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS idx_authorization_codes_expires_at
     ON authorization_codes(expires_at)`,
] as const;

/** Apart from the codes, so that a token check needs no look at their columns. */
const TOKEN_TABLES = [
  `CREATE TABLE IF NOT EXISTS access_tokens (
     jti TEXT PRIMARY KEY,
     client_id TEXT NOT NULL,
     me TEXT NOT NULL,
     scope TEXT NOT NULL,
     jkt TEXT NOT NULL,
     issued_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL,
     revoked INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS idx_access_tokens_expires_at
     ON access_tokens(expires_at)`,
] as const;

const CODE_COLUMNS = "PRAGMA table_info(authorization_codes)";

interface AuthCodeRow {
  readonly code: string;
  readonly client_id: string;
  readonly redirect_uri: string;
  readonly scope: string;
  readonly me: string;
  readonly code_challenge: string;
  readonly code_challenge_method: string;
  readonly profile: string | null;
  readonly resource: string | null;
  readonly expires_at: number;
}

function rowToRecord(row: AuthCodeRow): AuthorizationCodeRecord {
  const resources = parseResources(row.resource);
  return {
    code: row.code,
    clientId: row.client_id,
    redirectUri: row.redirect_uri,
    scope: row.scope,
    me: row.me,
    codeChallenge: row.code_challenge,
    codeChallengeMethod: row.code_challenge_method as CodeChallengeMethod,
    profile: row.profile,
    ...(resources ? { resources } : {}),
    expiresAt: row.expires_at,
  };
}

/**
 * Make the tables. A database from before the RFC 8707 `resource` column gets it
 * here, so that a code can be saved and redeemed.
 */
async function makeSchema(db: D1Database): Promise<void> {
  const results = await db.batch<{ name: string }>(
    [...TOKEN_TABLES, ...CODE_TABLES, CODE_COLUMNS].map((sql) =>
      db.prepare(sql),
    ),
  );
  const hasResource = (columns: readonly { name: string }[] = []): boolean =>
    columns.some(({ name }) => name === "resource");
  if (!hasResource(results.at(-1)?.results)) {
    try {
      await db
        .prepare("ALTER TABLE authorization_codes ADD COLUMN resource TEXT")
        .run();
    } catch (err) {
      // Another request can add it at the same time.
      const { results: now } = await db
        .prepare(CODE_COLUMNS)
        .all<{ name: string }>();
      if (!hasResource(now)) throw err;
    }
  }
  tablesMade(db, TOKEN_TABLES);
  tablesMade(db, CODE_TABLES);
}

/**
 * The statements that delete expired rows from both tables. They go with the two
 * inserts (a fresh authorization code or a newly issued token) rather than on a
 * schedule — this package has no cron entrypoint of its own — so that
 * `authorization_codes` and `access_tokens` don't grow unbounded as a deployment
 * accumulates history. A `used` authorization code or a `revoked` token is only
 * actually reclaimed once it also expires, matching
 * `redeemAuthorizationCode`/`isTokenActive`'s own expiry check — nothing here
 * changes what those two already treat as expired.
 */
function pruneExpired(
  db: D1Database,
  nowSeconds: number,
): D1PreparedStatement[] {
  return [
    db
      .prepare("DELETE FROM authorization_codes WHERE expires_at <= ?")
      .bind(nowSeconds),
    db
      .prepare("DELETE FROM access_tokens WHERE expires_at <= ?")
      .bind(nowSeconds),
  ];
}

/** Parse the JSON-encoded `resource` column into a non-empty list, or `undefined`. */
function parseResources(raw: string | null): readonly string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((value) => typeof value === "string")
    ) {
      return parsed as string[];
    }
  } catch {
    // Fall through to undefined on a malformed column value.
  }
  return undefined;
}

/**
 * Create the D1-backed {@link IndieAuthStore}. Fails loudly if the required
 * `AUTH_DB` binding is missing — no silent degradation (composition contract).
 */
export function createIndieAuthStore(env: IndieAuthStoreEnv): IndieAuthStore {
  if (!env.AUTH_DB) {
    throw new Error("@dwk/indieauth: missing required D1 binding `AUTH_DB`");
  }
  const db = env.AUTH_DB;

  // The tables are made on first use, so that a new D1 needs no separate
  // migration step.
  const ensureSchema = async (): Promise<void> => {
    if (hasTables(db, CODE_TABLES)) return;
    await makeSchema(db);
  };

  return {
    init: () => makeSchema(db),

    async saveAuthorizationCode(record) {
      await ensureSchema();
      await db.batch([
        ...pruneExpired(db, Math.floor(Date.now() / 1000)),
        db
          .prepare(
            `INSERT INTO authorization_codes
             (code, client_id, redirect_uri, scope, me,
              code_challenge, code_challenge_method, profile, resource,
              expires_at, used)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
          )
          .bind(
            record.code,
            record.clientId,
            record.redirectUri,
            record.scope,
            record.me,
            record.codeChallenge,
            record.codeChallengeMethod,
            record.profile,
            record.resources && record.resources.length > 0
              ? JSON.stringify(record.resources)
              : null,
            record.expiresAt,
          ),
      ]);
    },

    async redeemAuthorizationCode(code, now) {
      await ensureSchema();
      // Flip used 0→1 and read the row back in one statement so a code can only
      // ever be redeemed once, even under concurrent token requests.
      const row = await db
        .prepare(
          `UPDATE authorization_codes
             SET used = 1
           WHERE code = ? AND used = 0 AND expires_at > ?
           RETURNING code, client_id, redirect_uri, scope, me,
                     code_challenge, code_challenge_method, profile, resource,
                     expires_at`,
        )
        .bind(code, now)
        .first<AuthCodeRow>();
      return row ? rowToRecord(row) : null;
    },

    async recordToken(record) {
      await ensureSchema();
      // `record.issuedAt` is the caller's own "now" for this issuance — reuse
      // it instead of a fresh `Date.now()` read, matching the file's
      // injectable-clock convention without a public interface change.
      await db.batch([
        ...pruneExpired(db, record.issuedAt),
        db
          .prepare(
            `INSERT INTO access_tokens
             (jti, client_id, me, scope, jkt, issued_at, expires_at, revoked)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
          )
          .bind(
            record.jti,
            record.clientId,
            record.me,
            record.scope,
            record.jkt,
            record.issuedAt,
            record.expiresAt,
          ),
      ]);
    },

    async isTokenActive(jti, now) {
      const rows = await readRows(
        db,
        TOKEN_TABLES,
        db
          .prepare(
            `SELECT 1 AS ok FROM access_tokens
           WHERE jti = ? AND revoked = 0 AND expires_at > ?`,
          )
          .bind(jti, now),
      );
      return rows.length > 0;
    },

    async revokeToken(jti) {
      await ensureSchema();
      await db
        .prepare("UPDATE access_tokens SET revoked = 1 WHERE jti = ?")
        .bind(jti)
        .run();
    },
  };
}

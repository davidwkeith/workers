/**
 * D1-backed state: sign-ins in progress, and signed-in sessions.
 *
 * Both are security state, so they live in D1 and never in KV
 * (`spec/non-functional-requirements.md`). A sign-in in progress is consumed by
 * the `DELETE … RETURNING` that reads it, so two concurrent callbacks cannot
 * both win. The browser's tokens are stored as SHA-256 hashes: someone who reads
 * the database cannot use them.
 */

import type { DpopKey } from "./dpop.js";
import { sha256Base64url } from "./encoding.js";

/** Cloudflare bindings required by `@dwk/atproto-oauth`. */
export interface AtprotoOauthEnv {
  /** D1 database for sign-in state; can be the one `@dwk/indieauth` uses. */
  readonly AUTH_DB: D1Database;
}

/** What the callback needs to know about the sign-in it completes. */
export interface PendingSignIn {
  /** The account that must come back. */
  readonly did: string;
  readonly handle: string | null;
  readonly issuer: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint: string | null;
  readonly codeVerifier: string;
  readonly dpopKey: DpopKey;
  readonly dpopNonce: string;
  /** Same-origin URL to go to afterwards. */
  readonly returnTo: string;
}

/** A signed-in visitor. */
export interface AtprotoSession {
  /** The account's permanent identifier. Base every permission on this. */
  readonly did: string;
  /**
   * The verified handle at the time of the sign-in, or `null` when the account
   * had none that verifies. For display only: a handle can move to another
   * account.
   */
  readonly handle: string | null;
  /** Expiry, in seconds since the epoch. */
  readonly expiresAt: number;
}

/** Storage over sign-ins in progress and sessions. */
export interface AtprotoOauthStore {
  /** Create the schema if absent. Idempotent; also happens on first use. */
  init(): Promise<void>;
  savePending(
    state: string,
    browserToken: string,
    pending: PendingSignIn,
    expiresAt: number,
    now: number,
  ): Promise<void>;
  /**
   * Read and delete the sign-in of `state`, only if this browser started it and
   * it has not expired.
   */
  takePending(
    state: string,
    browserToken: string,
    now: number,
  ): Promise<PendingSignIn | null>;
  saveSession(
    token: string,
    session: AtprotoSession,
    now: number,
  ): Promise<void>;
  readSession(token: string, now: number): Promise<AtprotoSession | null>;
  deleteSession(token: string): Promise<void>;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS atproto_oauth_pending (
     state TEXT PRIMARY KEY,
     browser_hash TEXT NOT NULL,
     data TEXT NOT NULL,
     expires_at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_atproto_oauth_pending_expires_at
     ON atproto_oauth_pending(expires_at)`,
  `CREATE TABLE IF NOT EXISTS atproto_oauth_sessions (
     token_hash TEXT PRIMARY KEY,
     did TEXT NOT NULL,
     handle TEXT,
     expires_at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_atproto_oauth_sessions_expires_at
     ON atproto_oauth_sessions(expires_at)`,
] as const;

/** One store per database and isolate, so the schema check runs once. */
const stores = new WeakMap<D1Database, AtprotoOauthStore>();

/**
 * The D1-backed {@link AtprotoOauthStore}. Fails loudly if the required
 * `AUTH_DB` binding is missing (composition contract).
 */
export function createAtprotoOauthStore(
  env: AtprotoOauthEnv,
): AtprotoOauthStore {
  if (!env.AUTH_DB) {
    throw new Error(
      "@dwk/atproto-oauth: missing required D1 binding `AUTH_DB`",
    );
  }
  let store = stores.get(env.AUTH_DB);
  if (store === undefined) {
    store = build(env.AUTH_DB);
    stores.set(env.AUTH_DB, store);
  }
  return store;
}

function build(db: D1Database): AtprotoOauthStore {
  let ready: Promise<void> | null = null;
  const ensureSchema = (): Promise<void> => {
    ready ??= (async () => {
      await db.batch(SCHEMA.map((ddl) => db.prepare(ddl)));
    })().catch((error: unknown) => {
      // A transient D1 error must not wedge the store.
      ready = null;
      throw error;
    });
    return ready;
  };

  return {
    init: ensureSchema,

    async savePending(state, browserToken, pending, expiresAt, now) {
      await ensureSchema();
      const browserHash = await sha256Base64url(browserToken);
      await db.batch([
        db
          .prepare("DELETE FROM atproto_oauth_pending WHERE expires_at <= ?")
          .bind(now),
        db
          .prepare(
            `INSERT INTO atproto_oauth_pending
               (state, browser_hash, data, expires_at) VALUES (?, ?, ?, ?)`,
          )
          .bind(state, browserHash, JSON.stringify(pending), expiresAt),
      ]);
    },

    async takePending(state, browserToken, now) {
      await ensureSchema();
      const row = await db
        .prepare(
          `DELETE FROM atproto_oauth_pending
           WHERE state = ? AND browser_hash = ? AND expires_at > ?
           RETURNING data`,
        )
        .bind(state, await sha256Base64url(browserToken), now)
        .first<{ data: string }>();
      return row ? (JSON.parse(row.data) as PendingSignIn) : null;
    },

    async saveSession(token, session, now) {
      await ensureSchema();
      const tokenHash = await sha256Base64url(token);
      await db.batch([
        db
          .prepare("DELETE FROM atproto_oauth_sessions WHERE expires_at <= ?")
          .bind(now),
        db
          .prepare(
            `INSERT INTO atproto_oauth_sessions
               (token_hash, did, handle, expires_at) VALUES (?, ?, ?, ?)`,
          )
          .bind(tokenHash, session.did, session.handle, session.expiresAt),
      ]);
    },

    async readSession(token, now) {
      await ensureSchema();
      const row = await db
        .prepare(
          `SELECT did, handle, expires_at FROM atproto_oauth_sessions
           WHERE token_hash = ? AND expires_at > ?`,
        )
        .bind(await sha256Base64url(token), now)
        .first<{ did: string; handle: string | null; expires_at: number }>();
      return row
        ? { did: row.did, handle: row.handle, expiresAt: row.expires_at }
        : null;
    },

    async deleteSession(token) {
      await ensureSchema();
      await db
        .prepare("DELETE FROM atproto_oauth_sessions WHERE token_hash = ?")
        .bind(await sha256Base64url(token))
        .run();
    },
  };
}

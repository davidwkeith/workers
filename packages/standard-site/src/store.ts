/**
 * D1-backed state: the client key, connections in progress, the connection to
 * the owner's account, and which records are there.
 *
 * Tokens and private keys are sealed (`seal.ts`). A connection in progress is
 * consumed by the `DELETE … RETURNING` that reads it. A refresh token works once,
 * so whoever uses the connection holds a lease on it, and every write to the
 * connection names that lease: a run that lost it changes nothing.
 */

import {
  generateDpopKey,
  randomToken,
  sha256Base64url,
  type DpopKey,
} from "@dwk/atproto-oauth/client";

import type { StandardSiteEnv } from "./config.js";
import { createSealer } from "./seal.js";

/** Longer than a run can take, so that a run that was killed blocks little. */
const LEASE_MS = 5 * 60 * 1000;

/** The key with which this site authenticates to authorization servers. */
export interface ClientKey {
  readonly kid: string;
  readonly key: DpopKey;
}

/** What the callback needs to know about the connection it completes. */
export interface PendingConnection {
  readonly issuer: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint: string | null;
  readonly pds: string;
  readonly codeVerifier: string;
  readonly dpopKey: DpopKey;
  readonly dpopNonce: string;
}

/** Access to the owner's account. */
export interface Connection {
  readonly issuer: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint: string | null;
  readonly pds: string;
  readonly dpopKey: DpopKey;
  readonly dpopNonce: string | null;
  readonly accessToken: string;
  /** Epoch ms. */
  readonly accessExpiresAt: number;
  readonly refreshToken: string;
}

/**
 * - `connected`: runs keep the records equal to the articles.
 * - `removing`: runs delete all records, then the connection.
 * - `lost`: the account's server ended the access. The owner must connect again.
 */
export type ConnectionState = "connected" | "removing" | "lost";

export interface ConnectionStatus {
  readonly state: ConnectionState;
  readonly connectedAt: number;
  /** When a run last completed, or `null`. */
  readonly syncedAt: number | null;
  /** Reason code of the last run's failure, or `null`. */
  readonly error: string | null;
  readonly records: number;
}

/** The right of one run to use the connection. */
export interface Lease {
  readonly id: number;
  readonly state: "connected" | "removing";
  /** `null` when the secret that sealed it has changed. */
  readonly connection: Connection | null;
}

/** A record in the account: its collection, its key, and a hash of its content. */
export interface StoredRecord {
  readonly collection: string;
  readonly rkey: string;
  readonly hash: string;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS standard_site_clients (
     client_id TEXT PRIMARY KEY,
     sealed TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS standard_site_pending (
     state TEXT PRIMARY KEY,
     browser_hash TEXT NOT NULL,
     sealed TEXT NOT NULL,
     expires_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS standard_site_connections (
     publication TEXT PRIMARY KEY,
     sealed TEXT,
     state TEXT NOT NULL,
     connected_at INTEGER NOT NULL,
     lease_until INTEGER NOT NULL DEFAULT 0,
     synced_at INTEGER,
     error TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS standard_site_records (
     publication TEXT NOT NULL,
     collection TEXT NOT NULL,
     rkey TEXT NOT NULL,
     hash TEXT NOT NULL,
     PRIMARY KEY (publication, collection, rkey)
   )`,
] as const;

/** One schema check per database and isolate. */
const ready = new WeakMap<D1Database, Promise<void>>();

function ensureSchema(db: D1Database): Promise<void> {
  let done = ready.get(db);
  if (done === undefined) {
    done = db
      .batch(SCHEMA.map((ddl) => db.prepare(ddl)))
      .then(() => undefined)
      .catch((error: unknown) => {
        // A transient D1 error must not wedge the store.
        ready.delete(db);
        throw error;
      });
    ready.set(db, done);
  }
  return done;
}

export type StandardSiteStore = ReturnType<typeof createStore>;

/**
 * The store of one publication. Fails loudly if a required binding is missing
 * (composition contract).
 */
export function createStore(env: StandardSiteEnv, publication: string) {
  const db = env.AUTH_DB;
  if (!db) {
    throw new Error(
      "@dwk/standard-site: missing required D1 binding `AUTH_DB`",
    );
  }
  if (!env.TOKEN_SIGNING_KEY) {
    throw new Error(
      "@dwk/standard-site: missing required secret `TOKEN_SIGNING_KEY`",
    );
  }
  const sealer = createSealer(env.TOKEN_SIGNING_KEY);
  const run = async (sql: string, ...values: unknown[]): Promise<number> => {
    await ensureSchema(db);
    const { meta } = await db
      .prepare(sql)
      .bind(...values)
      .run();
    return meta.changes;
  };
  const open = async (
    row: { readonly sealed: string | null } | null | undefined,
  ): Promise<Connection | null> =>
    row?.sealed ? sealer.open(row.sealed, `connection ${publication}`) : null;

  return {
    /**
     * The client key, made on first use, and again when the stored one does not
     * open. Two requests that make one at the same time both get the same.
     */
    async clientKey(clientId: string): Promise<ClientKey> {
      await ensureSchema(db);
      const context = `client ${clientId}`;
      const read = async (): Promise<string | null> => {
        const row = await db
          .prepare(
            "SELECT sealed FROM standard_site_clients WHERE client_id = ?",
          )
          .bind(clientId)
          .first<{ sealed: string }>();
        return row?.sealed ?? null;
      };
      const stored = await read();
      const known =
        stored === null ? null : await sealer.open<ClientKey>(stored, context);
      if (known) return known;
      const fresh = { kid: randomToken(), key: await generateDpopKey() };
      await run(
        `INSERT INTO standard_site_clients (client_id, sealed) VALUES (?1, ?2)
         ON CONFLICT (client_id) DO UPDATE SET sealed = ?2 WHERE sealed = ?3`,
        clientId,
        await sealer.seal(fresh, context),
        stored ?? "",
      );
      const saved = await sealer.open<ClientKey>((await read()) ?? "", context);
      if (!saved) throw new Error("the client key could not be stored");
      return saved;
    },

    async savePending(
      state: string,
      browserToken: string,
      pending: PendingConnection,
      now: number,
      expiresAt: number,
    ): Promise<void> {
      await run("DELETE FROM standard_site_pending WHERE expires_at <= ?", now);
      await run(
        `INSERT INTO standard_site_pending
           (state, browser_hash, sealed, expires_at) VALUES (?, ?, ?, ?)`,
        state,
        await sha256Base64url(browserToken),
        await sealer.seal(pending, `pending ${state}`),
        expiresAt,
      );
    },

    /** Read and delete, only if this browser started it and it has not expired. */
    async takePending(
      state: string,
      browserToken: string,
      now: number,
    ): Promise<PendingConnection | null> {
      await ensureSchema(db);
      const row = await db
        .prepare(
          `DELETE FROM standard_site_pending
           WHERE state = ? AND browser_hash = ? AND expires_at > ?
           RETURNING sealed`,
        )
        .bind(state, await sha256Base64url(browserToken), now)
        .first<{ sealed: string }>();
      return row ? sealer.open(row.sealed, `pending ${state}`) : null;
    },

    async readStatus(): Promise<ConnectionStatus | null> {
      await ensureSchema(db);
      const row = await db
        .prepare(
          `SELECT state, connected_at, synced_at, error,
             (SELECT COUNT(*) FROM standard_site_records r
              WHERE r.publication = c.publication) AS records
           FROM standard_site_connections c WHERE publication = ?`,
        )
        .bind(publication)
        .first<{
          state: ConnectionState;
          connected_at: number;
          synced_at: number | null;
          error: string | null;
          records: number;
        }>();
      return row
        ? {
            state: row.state,
            connectedAt: row.connected_at,
            syncedAt: row.synced_at,
            error: row.error,
            records: row.records,
          }
        : null;
    },

    /**
     * A new connection replaces an old one, and ends the lease on it. Gives the
     * old one. The next runs write all records again, because the account can
     * have changed while nothing was connected.
     */
    async connect(
      connection: Connection,
      now: number,
    ): Promise<Connection | null> {
      await ensureSchema(db);
      const sealed = await sealer.seal(connection, `connection ${publication}`);
      const [old] = await db.batch<{ sealed: string | null }>([
        db
          .prepare(
            "SELECT sealed FROM standard_site_connections WHERE publication = ?",
          )
          .bind(publication),
        db
          .prepare(
            `INSERT OR REPLACE INTO standard_site_connections
               (publication, sealed, state, connected_at)
             VALUES (?, ?, 'connected', ?)`,
          )
          .bind(publication, sealed, now),
        db
          .prepare(
            "UPDATE standard_site_records SET hash = '' WHERE publication = ?",
          )
          .bind(publication),
      ]);
      return open(old?.results[0]);
    },

    /**
     * Delete the connection. The records stay, and stay known. `undefined` when
     * there was access, and the secret that sealed it has changed.
     */
    async disconnect(): Promise<Connection | null | undefined> {
      await ensureSchema(db);
      const row = await db
        .prepare(
          `DELETE FROM standard_site_connections WHERE publication = ?
           RETURNING sealed`,
        )
        .bind(publication)
        .first<{ sealed: string | null }>();
      return row?.sealed ? ((await open(row)) ?? undefined) : null;
    },

    /** Disconnect at the end of a removal, if the run still has the lease. */
    async finishRemoval(lease: number): Promise<Connection | null> {
      await ensureSchema(db);
      const row = await db
        .prepare(
          `DELETE FROM standard_site_connections
           WHERE publication = ? AND lease_until = ? AND state = 'removing'
           RETURNING sealed`,
        )
        .bind(publication, lease)
        .first<{ sealed: string | null }>();
      return open(row);
    },

    /** Make the next runs delete all records. */
    async startRemoval(): Promise<void> {
      await run(
        `UPDATE standard_site_connections SET state = 'removing'
         WHERE publication = ? AND state = 'connected'`,
        publication,
      );
    },

    /** Take the connection for one run; `null` when another run has it. */
    async lease(now: number): Promise<Lease | null> {
      await ensureSchema(db);
      const id = now + LEASE_MS;
      const row = await db
        .prepare(
          `UPDATE standard_site_connections SET lease_until = ?
           WHERE publication = ? AND sealed IS NOT NULL AND lease_until <= ?
           RETURNING sealed, state`,
        )
        .bind(id, publication, now)
        .first<{ sealed: string; state: "connected" | "removing" }>();
      return row
        ? {
            id,
            state: row.state,
            connection: await open(row),
          }
        : null;
    },

    /** Store refreshed tokens. Gives whether the run still has the lease. */
    async saveConnection(
      lease: number,
      connection: Connection,
    ): Promise<boolean> {
      const changes = await run(
        `UPDATE standard_site_connections SET sealed = ?
         WHERE publication = ? AND lease_until = ?`,
        await sealer.seal(connection, `connection ${publication}`),
        publication,
        lease,
      );
      return changes > 0;
    },

    /** End a run: with an `error`, or as completed at `syncedAt`. */
    async release(
      lease: number,
      result: { readonly error: string | null; readonly syncedAt?: number },
    ): Promise<void> {
      await run(
        `UPDATE standard_site_connections
         SET lease_until = 0, error = ?, synced_at = COALESCE(?, synced_at)
         WHERE publication = ? AND lease_until = ?`,
        result.error,
        result.syncedAt ?? null,
        publication,
        lease,
      );
    },

    /** The access is gone: forget the tokens, and keep that it is so. */
    async markLost(lease: number): Promise<void> {
      await run(
        `UPDATE standard_site_connections
         SET sealed = NULL, state = 'lost', lease_until = 0, error = NULL
         WHERE publication = ? AND lease_until = ?`,
        publication,
        lease,
      );
    },

    async listRecords(): Promise<StoredRecord[]> {
      await ensureSchema(db);
      const { results } = await db
        .prepare(
          `SELECT collection, rkey, hash FROM standard_site_records
           WHERE publication = ?`,
        )
        .bind(publication)
        .all<StoredRecord>();
      return results;
    },

    async saveRecord(record: StoredRecord): Promise<void> {
      await run(
        `INSERT OR REPLACE INTO standard_site_records
           (publication, collection, rkey, hash) VALUES (?, ?, ?, ?)`,
        publication,
        record.collection,
        record.rkey,
        record.hash,
      );
    },

    async deleteRecord(
      record: Pick<StoredRecord, "collection" | "rkey">,
    ): Promise<void> {
      await run(
        `DELETE FROM standard_site_records
         WHERE publication = ? AND collection = ? AND rkey = ?`,
        publication,
        record.collection,
        record.rkey,
      );
    },
  };
}

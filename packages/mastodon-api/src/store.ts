/**
 * D1-backed authoritative state: registered apps (as `@dwk/oauth`
 * `ClientRecord`s — `clientSecret` holds the SHA-256 hash), single-use
 * authorization codes (conditional `UPDATE … RETURNING`), SHA-256-hashed
 * opaque bearer tokens, per-timeline read markers, and Web Push
 * subscriptions. Auth state is
 * security-sensitive, so it lives in D1 — **never KV**
 * (spec/non-functional-requirements.md).
 */

import type { ClientRecord, ClientStore } from "@dwk/oauth";

import type { MastodonApiEnv } from "./config.js";
import { ensureTables } from "./schema.js";

/** A stored authorization code awaiting redemption. */
export interface MastodonCodeRecord {
  readonly code: string;
  readonly clientId: string;
  readonly redirectUri: string;
  /** Space-separated scopes the grant covers (echoed as granted). */
  readonly scope: string;
  /** PKCE S256 challenge when the client sent one, else `null`. */
  readonly codeChallenge: string | null;
  /** Expiry (seconds since the epoch). */
  readonly expiresAt: number;
}

/** An issued opaque access token, stored only as its SHA-256 hash. */
export interface MastodonTokenRecord {
  readonly tokenHash: string;
  readonly clientId: string;
  readonly scope: string;
  /** `OWNER_ACCOUNT_ID` for user tokens; `null` for `client_credentials`. */
  readonly accountId: string | null;
  /** Issued-at (seconds since the epoch) — Mastodon's `created_at`. */
  readonly createdAt: number;
  readonly revoked: boolean;
}

/** One approval of an app by the owner. */
export interface MastodonApproval {
  readonly clientId: string;
  /** What the app registered. */
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly scope: string;
  /** Seconds since the epoch. */
  readonly createdAt: number;
}

/** A saved read position for one timeline (`/api/v1/markers`). */
export interface MastodonMarkerRecord {
  readonly timeline: "home" | "notifications";
  readonly lastReadId: string;
  readonly version: number;
  /** Last update (seconds since the epoch). */
  readonly updatedAt: number;
}

/** What an app wants to get a push for. */
export interface PushSettings {
  /** By notification type; a type that is not here is off. */
  readonly alerts: Readonly<Record<string, boolean>>;
  /** From whom. */
  readonly policy: PushPolicy;
}

/** Mastodon's `policy` of a subscription. */
export type PushPolicy = "all" | "followed" | "follower" | "none";

/** One Web Push subscription. A token has one at most. */
export interface NewPushSubscription extends PushSettings {
  readonly tokenHash: string;
  /** The access token, sealed with a key that is not in the database. */
  readonly sealedToken: string;
  /** The public VAPID key that the app subscribed with. */
  readonly serverKey: string;
  /** Where to send, as the app gave it. */
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  /** RFC 8291 encryption, and not the draft before it. */
  readonly standard: boolean;
}

export interface PushSubscriptionRecord extends NewPushSubscription {
  /** Never used again after the subscription is gone. */
  readonly id: number;
}

/**
 * Storage over apps, codes, tokens, and markers. The app half implements
 * `@dwk/oauth`'s {@link ClientStore} seam directly.
 */
export interface MastodonStore extends ClientStore {
  /** Create the schema if absent. Idempotent. */
  init(): Promise<void>;
  /** Persist a freshly issued authorization code. */
  saveCode(record: MastodonCodeRecord): Promise<void>;
  /**
   * Atomically redeem a code: mark it used and return it, but only if it was
   * still unused and unexpired at `now`. Returns `null` otherwise, so
   * redemption is single-use even under concurrent token requests.
   */
  redeemCode(code: string, now: number): Promise<MastodonCodeRecord | null>;
  /**
   * Record an issued token (hash only — never the token itself). With `code`, the
   * redeemed code that it is for, only when the owner did not end the access of
   * the app since. Returns whether it is recorded.
   */
  saveToken(record: MastodonTokenRecord, code?: string): Promise<boolean>;
  /** Look up a token by its SHA-256 hash, or `null` when unknown. */
  getToken(tokenHash: string): Promise<MastodonTokenRecord | null>;
  /**
   * Revoke a token by hash, and delete its push subscription. No-op if it is
   * unknown (RFC 7009 semantics).
   */
  revokeToken(tokenHash: string): Promise<void>;
  /** The valid tokens that the owner approved, the newest first. */
  listApprovals(): Promise<readonly MastodonApproval[]>;
  /**
   * Revoke every token and code of an app, and delete its push subscriptions.
   * Answers the hashes of the tokens that were valid.
   */
  revokeApp(clientId: string): Promise<readonly string[]>;
  /** Saved markers for the requested timelines (missing ones omitted). */
  getMarkers(
    timelines: readonly string[],
  ): Promise<readonly MastodonMarkerRecord[]>;
  /** Upsert a marker, bumping its version; returns the stored row. */
  saveMarker(
    timeline: "home" | "notifications",
    lastReadId: string,
    now: number,
  ): Promise<MastodonMarkerRecord>;
  /**
   * Store the subscription of a token in place of the one that it had, and of
   * any other with the same endpoint: that is the same app on the same device,
   * which would show everything twice.
   */
  savePushSubscription(
    subscription: NewPushSubscription,
  ): Promise<PushSubscriptionRecord>;
  /** The subscription of a token, made with this public VAPID key. */
  getPushSubscription(
    tokenHash: string,
    serverKey: string,
  ): Promise<PushSubscriptionRecord | null>;
  /** Every subscription with this public VAPID key whose token is valid. */
  listPushSubscriptions(
    serverKey: string,
  ): Promise<readonly PushSubscriptionRecord[]>;
  updatePushSettings(id: number, settings: PushSettings): Promise<void>;
  /** Delete the subscription of a token, or the one with this id. */
  deletePushSubscription(
    which: { readonly tokenHash: string } | { readonly id: number },
  ): Promise<void>;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mastodon_apps (
     client_id TEXT PRIMARY KEY,
     client_secret_hash TEXT NOT NULL,
     metadata TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS mastodon_codes (
     code TEXT PRIMARY KEY,
     client_id TEXT NOT NULL,
     redirect_uri TEXT NOT NULL,
     scope TEXT NOT NULL,
     code_challenge TEXT,
     expires_at INTEGER NOT NULL,
     used INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS mastodon_tokens (
     token_hash TEXT PRIMARY KEY,
     client_id TEXT NOT NULL,
     scope TEXT NOT NULL,
     account_id TEXT,
     created_at INTEGER NOT NULL,
     revoked INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS mastodon_markers (
     timeline TEXT PRIMARY KEY,
     last_read_id TEXT NOT NULL,
     version INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
  // AUTOINCREMENT, so that a push that waits for a retry never goes to a later
  // subscription that got the same id.
  `CREATE TABLE IF NOT EXISTS mastodon_push_subscriptions (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     token_hash TEXT NOT NULL UNIQUE,
     sealed_token TEXT NOT NULL,
     server_key TEXT NOT NULL,
     endpoint TEXT NOT NULL,
     p256dh TEXT NOT NULL,
     auth TEXT NOT NULL,
     standard INTEGER NOT NULL,
     alerts TEXT NOT NULL,
     policy TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_mastodon_codes_expires_at
     ON mastodon_codes(expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_mastodon_apps_created_at
     ON mastodon_apps(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_mastodon_tokens_client_id
     ON mastodon_tokens(client_id)`,
] as const;

/** An unauthorized registration is reclaimed after 30 days (Decision 2). */
const STALE_APP_SECONDS = 30 * 24 * 60 * 60;
/** Of the apps that the owner did not authorize, only the newest are kept. */
const MAX_OPEN_APPS = 200;
/** An app can ask for a token without the owner. It keeps its newest ones. */
const MAX_APP_TOKENS = 5;
/** Apps that are old or too many, and that the owner did not authorize. */
const UNWANTED_APPS = `SELECT app.client_id FROM mastodon_apps AS app
  WHERE (app.created_at <= ?1
      OR app.rowid NOT IN (SELECT rowid FROM mastodon_apps
                             ORDER BY created_at DESC, rowid DESC LIMIT ?2))
    AND NOT EXISTS (SELECT 1 FROM mastodon_tokens AS token
                      WHERE token.client_id = app.client_id
                        AND token.account_id IS NOT NULL)`;

interface CodeRow {
  readonly code: string;
  readonly client_id: string;
  readonly redirect_uri: string;
  readonly scope: string;
  readonly code_challenge: string | null;
  readonly expires_at: number;
}

interface TokenRow {
  readonly token_hash: string;
  readonly client_id: string;
  readonly scope: string;
  readonly account_id: string | null;
  readonly created_at: number;
  readonly revoked: number;
}

interface MarkerRow {
  readonly timeline: string;
  readonly last_read_id: string;
  readonly version: number;
  readonly updated_at: number;
}

function markerFromRow(row: MarkerRow): MastodonMarkerRecord {
  return {
    timeline: row.timeline as "home" | "notifications",
    lastReadId: row.last_read_id,
    version: row.version,
    updatedAt: row.updated_at,
  };
}

interface PushRow {
  readonly id: number;
  readonly token_hash: string;
  readonly sealed_token: string;
  readonly server_key: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly standard: number;
  readonly alerts: string;
  readonly policy: string;
}

function pushFromRow(row: PushRow): PushSubscriptionRecord {
  return {
    id: row.id,
    tokenHash: row.token_hash,
    sealedToken: row.sealed_token,
    serverKey: row.server_key,
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
    standard: row.standard !== 0,
    alerts: JSON.parse(row.alerts) as Record<string, boolean>,
    policy: row.policy as PushPolicy,
  };
}

/** A subscription counts only while its token does. */
const LIVE_PUSH = `SELECT push.* FROM mastodon_push_subscriptions AS push
  JOIN mastodon_tokens AS token
    ON token.token_hash = push.token_hash AND token.revoked = 0
  WHERE push.server_key = ?`;

/**
 * Create the D1-backed {@link MastodonStore}. Fails loudly if the required
 * `AUTH_DB` binding is missing — no silent degradation (composition contract).
 */
export function createMastodonStore(env: MastodonApiEnv): MastodonStore {
  if (!env.AUTH_DB) {
    throw new Error("@dwk/mastodon-api: missing required D1 binding `AUTH_DB`");
  }
  const db = env.AUTH_DB;

  const ensureSchema = (): Promise<void> => ensureTables(db, SCHEMA);

  return {
    async init() {
      await ensureSchema();
    },

    async saveClient(record) {
      await ensureSchema();
      const now = Math.floor(Date.now() / 1000);
      // Opportunistic housekeeping on the one unauthenticated write path:
      // expired codes, and registrations that the owner did not authorize —
      // Mastodon app registration is open, so this bounds its cost. A token
      // that the app got without the owner does not keep the app.
      // With the new one, `MAX_OPEN_APPS` are left.
      const unwanted = [now - STALE_APP_SECONDS, MAX_OPEN_APPS - 1] as const;
      await db.batch([
        db
          .prepare("DELETE FROM mastodon_codes WHERE expires_at <= ?")
          .bind(now),
        db
          .prepare(
            `DELETE FROM mastodon_tokens WHERE client_id IN (${UNWANTED_APPS})`,
          )
          .bind(...unwanted),
        db
          .prepare(
            `DELETE FROM mastodon_apps WHERE client_id IN (${UNWANTED_APPS})`,
          )
          .bind(...unwanted),
      ]);
      await db
        .prepare(
          `INSERT OR REPLACE INTO mastodon_apps
             (client_id, client_secret_hash, metadata, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(
          record.clientId,
          record.clientSecret ?? "",
          JSON.stringify(record.metadata),
          record.clientIdIssuedAt,
        )
        .run();
    },

    async getClient(clientId) {
      await ensureSchema();
      const row = await db
        .prepare(
          `SELECT client_id, client_secret_hash, metadata, created_at
             FROM mastodon_apps WHERE client_id = ?`,
        )
        .bind(clientId)
        .first<{
          client_id: string;
          client_secret_hash: string;
          metadata: string;
          created_at: number;
        }>();
      if (!row) return null;
      const record: ClientRecord = {
        clientId: row.client_id,
        clientIdIssuedAt: row.created_at,
        ...(row.client_secret_hash
          ? { clientSecret: row.client_secret_hash }
          : {}),
        metadata: JSON.parse(row.metadata) as Record<string, unknown>,
      };
      return record;
    },

    async saveCode(record) {
      await ensureSchema();
      await db
        .prepare(
          `INSERT INTO mastodon_codes
             (code, client_id, redirect_uri, scope, code_challenge,
              expires_at, used)
           VALUES (?, ?, ?, ?, ?, ?, 0)`,
        )
        .bind(
          record.code,
          record.clientId,
          record.redirectUri,
          record.scope,
          record.codeChallenge,
          record.expiresAt,
        )
        .run();
    },

    async redeemCode(code, now) {
      await ensureSchema();
      // Flip used 0→1 and read the row back in one statement so a code can
      // only ever be redeemed once, even under concurrent token requests.
      const row = await db
        .prepare(
          `UPDATE mastodon_codes SET used = 1
            WHERE code = ? AND used = 0 AND expires_at > ?
            RETURNING code, client_id, redirect_uri, scope, code_challenge,
                      expires_at`,
        )
        .bind(code, now)
        .first<CodeRow>();
      if (!row) return null;
      return {
        code: row.code,
        clientId: row.client_id,
        redirectUri: row.redirect_uri,
        scope: row.scope,
        codeChallenge: row.code_challenge,
        expiresAt: row.expires_at,
      };
    },

    async saveToken(record, code) {
      await ensureSchema();
      const { meta } = await db
        .prepare(
          `INSERT INTO mastodon_tokens
             (token_hash, client_id, scope, account_id, created_at, revoked)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6
             WHERE ?7 IS NULL
                OR EXISTS (SELECT 1 FROM mastodon_codes WHERE code = ?7)`,
        )
        .bind(
          record.tokenHash,
          record.clientId,
          record.scope,
          record.accountId,
          record.createdAt,
          record.revoked ? 1 : 0,
          code ?? null,
        )
        .run();
      if (record.accountId !== null) return meta.changes > 0;
      await db
        .prepare(
          `DELETE FROM mastodon_tokens
            WHERE client_id = ?1 AND account_id IS NULL AND rowid NOT IN (
              SELECT rowid FROM mastodon_tokens
                WHERE client_id = ?1 AND account_id IS NULL
                ORDER BY rowid DESC LIMIT ?2)`,
        )
        .bind(record.clientId, MAX_APP_TOKENS)
        .run();
      return true;
    },

    async getToken(tokenHash) {
      await ensureSchema();
      const row = await db
        .prepare(
          `SELECT token_hash, client_id, scope, account_id, created_at, revoked
             FROM mastodon_tokens WHERE token_hash = ?`,
        )
        .bind(tokenHash)
        .first<TokenRow>();
      if (!row) return null;
      return {
        tokenHash: row.token_hash,
        clientId: row.client_id,
        scope: row.scope,
        accountId: row.account_id,
        createdAt: row.created_at,
        revoked: row.revoked !== 0,
      };
    },

    async revokeToken(tokenHash) {
      await ensureSchema();
      await db.batch([
        db
          .prepare(
            "UPDATE mastodon_tokens SET revoked = 1 WHERE token_hash = ?",
          )
          .bind(tokenHash),
        db
          .prepare(
            "DELETE FROM mastodon_push_subscriptions WHERE token_hash = ?",
          )
          .bind(tokenHash),
      ]);
    },

    async listApprovals() {
      await ensureSchema();
      const { results } = await db
        .prepare(
          `SELECT token.client_id, token.scope, token.created_at, app.metadata
             FROM mastodon_tokens AS token
             JOIN mastodon_apps AS app ON app.client_id = token.client_id
            WHERE token.account_id IS NOT NULL AND token.revoked = 0
            ORDER BY token.created_at DESC, token.rowid DESC`,
        )
        .all<{
          client_id: string;
          scope: string;
          created_at: number;
          metadata: string;
        }>();
      return results.map((row) => ({
        clientId: row.client_id,
        metadata: JSON.parse(row.metadata) as Record<string, unknown>,
        scope: row.scope,
        createdAt: row.created_at,
      }));
    },

    async revokeApp(clientId) {
      await ensureSchema();
      const [, , revoked] = await db.batch<{ token_hash: string }>([
        // Also the used codes: `saveToken` asks for the one of its token.
        db
          .prepare("DELETE FROM mastodon_codes WHERE client_id = ?")
          .bind(clientId),
        db
          .prepare(
            `DELETE FROM mastodon_push_subscriptions WHERE token_hash IN (
               SELECT token_hash FROM mastodon_tokens WHERE client_id = ?)`,
          )
          .bind(clientId),
        db
          .prepare(
            `UPDATE mastodon_tokens SET revoked = 1
              WHERE client_id = ? AND revoked = 0 RETURNING token_hash`,
          )
          .bind(clientId),
      ]);
      return revoked!.results.map((row) => row.token_hash);
    },

    async getMarkers(timelines) {
      await ensureSchema();
      if (timelines.length === 0) return [];
      const placeholders = timelines.map(() => "?").join(", ");
      const result = await db
        .prepare(
          `SELECT timeline, last_read_id, version, updated_at
             FROM mastodon_markers WHERE timeline IN (${placeholders})`,
        )
        .bind(...timelines)
        .all<MarkerRow>();
      return result.results.map(markerFromRow);
    },

    async saveMarker(timeline, lastReadId, now) {
      await ensureSchema();
      const row = await db
        .prepare(
          `INSERT INTO mastodon_markers (timeline, last_read_id, version, updated_at)
             VALUES (?, ?, 1, ?)
           ON CONFLICT(timeline) DO UPDATE SET
             last_read_id = excluded.last_read_id,
             version = mastodon_markers.version + 1,
             updated_at = excluded.updated_at
           RETURNING timeline, last_read_id, version, updated_at`,
        )
        .bind(timeline, lastReadId, now)
        .first<MarkerRow>();
      if (!row) {
        throw new Error("@dwk/mastodon-api: marker upsert returned no row");
      }
      return markerFromRow(row);
    },

    async savePushSubscription(subscription) {
      await ensureSchema();
      const { tokenHash, endpoint } = subscription;
      const [, inserted] = await db.batch<PushRow>([
        db
          .prepare(
            `DELETE FROM mastodon_push_subscriptions
              WHERE token_hash = ? OR endpoint = ?`,
          )
          .bind(tokenHash, endpoint),
        db
          .prepare(
            `INSERT INTO mastodon_push_subscriptions
               (token_hash, sealed_token, server_key, endpoint, p256dh, auth,
                standard, alerts, policy)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             RETURNING *`,
          )
          .bind(
            tokenHash,
            subscription.sealedToken,
            subscription.serverKey,
            endpoint,
            subscription.p256dh,
            subscription.auth,
            subscription.standard ? 1 : 0,
            JSON.stringify(subscription.alerts),
            subscription.policy,
          ),
      ]);
      const row = inserted?.results[0];
      if (!row) {
        throw new Error("@dwk/mastodon-api: push insert returned no row");
      }
      return pushFromRow(row);
    },

    async getPushSubscription(tokenHash, serverKey) {
      await ensureSchema();
      const row = await db
        .prepare(`${LIVE_PUSH} AND push.token_hash = ?`)
        .bind(serverKey, tokenHash)
        .first<PushRow>();
      return row ? pushFromRow(row) : null;
    },

    async listPushSubscriptions(serverKey) {
      await ensureSchema();
      const { results } = await db
        .prepare(LIVE_PUSH)
        .bind(serverKey)
        .all<PushRow>();
      return results.map(pushFromRow);
    },

    async updatePushSettings(id, { alerts, policy }) {
      await ensureSchema();
      await db
        .prepare(
          `UPDATE mastodon_push_subscriptions SET alerts = ?, policy = ?
            WHERE id = ?`,
        )
        .bind(JSON.stringify(alerts), policy, id)
        .run();
    },

    async deletePushSubscription(which) {
      await ensureSchema();
      const [column, value] =
        "id" in which ? ["id", which.id] : ["token_hash", which.tokenHash];
      await db
        .prepare(`DELETE FROM mastodon_push_subscriptions WHERE ${column} = ?`)
        .bind(value)
        .run();
    },
  };
}

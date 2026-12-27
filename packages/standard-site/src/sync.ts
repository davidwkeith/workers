/**
 * Keep the records in the owner's account equal to the site's articles.
 *
 * Reconciliation, not events: each run gets all articles, compares them with what
 * earlier runs wrote, and changes the difference. So an edit, a deletion, an
 * article that became private and a failed run need no special case. A run with
 * no difference makes no request to the account.
 */

import { sha256Base64url } from "@dwk/atproto-oauth/client";

import {
  Account,
  AccountError,
  createClient,
  revokeAccess,
  type AccountErrorReason,
} from "./account.js";
import {
  resolveConfig,
  type ResolvedConfig,
  type StandardSiteConfig,
  type StandardSiteEnv,
} from "./config.js";
import { StandardSiteLogEvent } from "./log.js";
import {
  DOCUMENT_COLLECTION,
  documentRecord,
  documentRkey,
  PUBLICATION_COLLECTION,
  publicationRecord,
  publicationUri,
  type StandardDocument,
  type StandardSiteRecord,
} from "./records.js";
import { createStore, type StoredRecord } from "./store.js";

const MAX_ICON_BYTES = 1_000_000;

/** What a run did. */
export interface SyncResult {
  readonly status:
    /** Nothing is left to do, or `remaining` says how much. */
    | "synced"
    /** The owner has not connected an account, or the access ended. */
    | "not_connected"
    /** Another run is at work. */
    | "busy"
    /** The run stopped at `reason`. The next one goes on. */
    | "failed";
  readonly written: number;
  readonly deleted: number;
  /** Articles that cannot be records, and records that the server refused. */
  readonly refused: number;
  /** Changes for the next run. */
  readonly remaining: number;
  readonly reason?:
    | AccountErrorReason
    | "secret_changed"
    | "icon_invalid"
    /** The server does not accept the publication, so no article is written. */
    | "publication_refused"
    /** An article cannot be a record. If it has one, that stays as it is. */
    | "article_invalid";
}

interface Wanted extends StoredRecord {
  readonly record: StandardSiteRecord;
}

/** Write `record`, or delete what is there when it is `null`. */
interface Change extends StoredRecord {
  readonly record: StandardSiteRecord | null;
  /** It did not work in an earlier run. */
  readonly isLate: boolean;
}

interface Articles {
  readonly wanted: readonly Wanted[];
  /** Records of articles that are public, but not valid at the moment. */
  readonly keep: ReadonlySet<string>;
  readonly hasInvalid: boolean;
  /** Articles that are not in `wanted`. */
  readonly refused: number;
}

/** In place of a hash: the account can have this content, another one, or none. */
const UNCONFIRMED = "";

/**
 * In place of a hash: this change did not work at `at`. For a write, with the hash
 * of the content, because other content can work.
 */
const failedAt = (at: number, change: Change): string =>
  `failed ${at} ${change.record === null ? "" : change.hash}`;

/** When this same change last did not work, or `null`. */
function lastFailure(stored: string | undefined, hash: string): number | null {
  const [mark, at, failed] = (stored ?? "").split(" ");
  return mark === "failed" && failed === hash ? Number(at) : null;
}

/** Start no change this shortly before the lease ends. */
const LEASE_MARGIN_MS = 60_000;

const IDLE = { written: 0, deleted: 0, refused: 0, remaining: 0 } as const;

/**
 * Do one run. `documents` MUST be **all** public articles, and nothing that is
 * not public: an article that is not in the list loses its record. When the list
 * cannot be read, throw; do not pass an empty one.
 */
export async function syncStandardSite(
  config: StandardSiteConfig,
  env: StandardSiteEnv,
  documents: readonly StandardDocument[],
): Promise<SyncResult> {
  const resolved = resolveConfig(config);
  const { publication } = resolved;
  const store = createStore(env, publicationUri(publication));

  const status = await store.readStatus();
  if (status === null || status.state === "lost") {
    return { status: "not_connected", ...IDLE };
  }
  const articles = await wantedRecords(resolved, documents);
  const { refused } = articles;
  const invalid = articles.hasInvalid ? "article_invalid" : null;
  const first = plan(status.state, articles, await store.listRecords());
  if (
    first.length === 0 &&
    status.state === "connected" &&
    status.error === invalid &&
    status.syncedAt !== null
  ) {
    return {
      status: "synced",
      ...IDLE,
      refused,
      ...(invalid ? { reason: invalid } : {}),
    };
  }

  const lease = await store.lease(resolved.now());
  if (lease === null) {
    return { status: "busy", ...IDLE, remaining: first.length };
  }
  if (lease.connection === null) {
    await store.markLost(lease.id);
    emit(resolved, "warn", StandardSiteLogEvent.ConnectionLost);
    return {
      status: "failed",
      ...IDLE,
      remaining: first.length,
      reason: "secret_changed",
    };
  }
  const client = createClient(resolved, store);
  const account = new Account({
    client,
    did: publication.did,
    connection: lease.connection,
    save: (connection) => store.saveConnection(lease.id, connection),
  });

  const counts = { written: 0, deleted: 0, refused };
  let changes = first;
  let done = 0;
  let attempts = 0;
  let unavailable = false;
  let error: SyncResult["reason"] | null =
    lease.state === "connected" ? invalid : null;
  try {
    // Again, now that no other run can change it: the owner or another run was
    // possibly at work between the first look and the lease.
    changes = plan(lease.state, articles, await store.listRecords());
    for (const change of changes.slice(0, resolved.maxWritesPerRun)) {
      // Another run can start when the lease ends.
      if (resolved.now() >= lease.id - LEASE_MARGIN_MS) break;
      attempts++;
      // Not confirmed until the server answers: if the answer gets lost, a later
      // run does it again. And known before it exists, so that it can be deleted.
      await store.saveRecord({ ...change, hash: UNCONFIRMED });
      try {
        if (change.record === null) {
          await account.deleteRecord(change.collection, change.rkey);
          await store.deleteRecord(change);
          counts.deleted++;
        } else {
          const icon =
            change.collection === PUBLICATION_COLLECTION
              ? await uploadIcon(resolved, account)
              : {};
          await account.putRecord(change.collection, change.rkey, {
            ...change.record,
            ...icon,
          });
          await store.saveRecord(change);
          counts.written++;
        }
        done++;
      } catch (cause) {
        if (!(cause instanceof AccountError)) throw cause;
        const { reason } = cause;
        const isRefused = reason === "record_refused";
        if (
          change.record !== null &&
          change.collection === PUBLICATION_COLLECTION
        ) {
          // Without a publication, the articles belong to nothing.
          throw isRefused ? new PublicationError("refused", { cause }) : cause;
        }
        // One record that does not work must not hold back the others. But the
        // second time that the server does not answer, it is the server.
        if (!isRefused && reason !== "server_unavailable") throw cause;
        await store.saveRecord({
          ...change,
          hash: failedAt(resolved.now(), change),
        });
        if (!isRefused && unavailable) throw cause;
        error = reason;
        if (!isRefused) {
          unavailable = true;
          continue;
        }
        // A record that is still there keeps a removal open.
        if (change.record !== null) done++;
        counts.refused++;
        emit(resolved, "warn", StandardSiteLogEvent.DocumentRefused, {
          reason,
        });
      }
    }
    if (error === null && changes.slice(attempts).some((c) => c.isLate)) {
      error = "record_refused";
    }
  } catch (cause) {
    if (!(
      cause instanceof AccountError ||
      cause instanceof IconError ||
      cause instanceof PublicationError
    )) {
      await store.release(lease.id, { error: "unexpected" });
      throw cause;
    }
    const { reason } = cause;
    if (reason === "access_lost") {
      await store.markLost(lease.id);
      emit(resolved, "warn", StandardSiteLogEvent.ConnectionLost);
    } else {
      await store.release(lease.id, { error: reason });
    }
    emit(resolved, "warn", StandardSiteLogEvent.SyncFailed, { reason });
    return {
      status: "failed",
      ...counts,
      remaining: changes.length - done,
      reason,
    };
  }

  const remaining = changes.length - done;
  if (lease.state === "removing" && remaining === 0) {
    const connection = await store.finishRemoval(lease.id);
    if (connection) {
      emit(resolved, "info", StandardSiteLogEvent.Disconnected, {
        revoked: String(await revokeAccess(client, connection)),
      });
    }
  } else {
    await store.release(lease.id, { error, syncedAt: resolved.now() });
  }
  emit(resolved, "info", StandardSiteLogEvent.Synced, { ...counts, remaining });
  return {
    status: "synced",
    ...counts,
    remaining,
    ...(error ? { reason: error } : {}),
  };
}

const idOf = (r: { collection: string; rkey: string }): string =>
  `${r.collection}/${r.rkey}`;

/**
 * What a run has to do, in order. Deletions first: an article that is not public
 * any more matters most. What did not work in an earlier run comes last, the
 * oldest attempt first, so that it cannot use up the limit of each run.
 */
function plan(
  state: "connected" | "removing",
  articles: Articles,
  stored: readonly StoredRecord[],
): Change[] {
  const wanted = state === "removing" ? [] : articles.wanted;
  const keep = new Set(wanted.map(idOf));
  if (state === "connected") articles.keep.forEach((id) => keep.add(id));
  const hashes = new Map(stored.map((r) => [idOf(r), r.hash]));
  const changes = [
    ...stored
      .filter((r) => !keep.has(idOf(r)))
      .map((r) => ({ ...r, record: null, failed: lastFailure(r.hash, "") })),
    ...wanted
      .filter((r) => hashes.get(idOf(r)) !== r.hash)
      .map((r) => ({ ...r, failed: lastFailure(hashes.get(idOf(r)), r.hash) })),
  ];
  return changes
    .map(({ failed, ...change }) => ({
      change: { ...change, isLate: failed !== null },
      order: failed ?? 0,
    }))
    .sort((a, b) => a.order - b.order)
    .map(({ change }) => change);
}

/** The records that should be in the account, the publication first. */
async function wantedRecords(
  config: ResolvedConfig,
  documents: readonly StandardDocument[],
): Promise<Articles> {
  const { publication, icon } = config;
  const record = publicationRecord(publication);
  const wanted: Wanted[] = [
    {
      collection: PUBLICATION_COLLECTION,
      rkey: publication.rkey,
      hash: await hashOf({ record, icon: icon?.key }),
      record,
    },
  ];
  const seen = new Set<string>();
  const keep = new Set<string>();
  let hasInvalid = false;
  let refused = 0;
  for (const document of documents) {
    let reason = "invalid";
    let rkey: string | undefined;
    try {
      rkey = documentRkey(publication, document);
      if (!seen.has(rkey)) {
        const value = documentRecord(publication, document);
        seen.add(rkey);
        wanted.push({
          collection: DOCUMENT_COLLECTION,
          rkey,
          hash: await hashOf({ record: value }),
          record: value,
        });
        continue;
      }
      reason = "duplicate";
    } catch {
      // Counted below: one bad article must not stop the others. If its address
      // is known, a mistake in an edit does not delete its record.
      hasInvalid = true;
      if (rkey) keep.add(idOf({ collection: DOCUMENT_COLLECTION, rkey }));
    }
    refused++;
    emit(config, "warn", StandardSiteLogEvent.DocumentRefused, { reason });
  }
  return { wanted, keep, hasInvalid, refused };
}

function hashOf(value: unknown): Promise<string> {
  return sha256Base64url(JSON.stringify(value));
}

class IconError extends Error {
  readonly reason = "icon_invalid";
}

class PublicationError extends Error {
  readonly reason = "publication_refused";
}

async function uploadIcon(
  config: ResolvedConfig,
  account: Account,
): Promise<{ icon?: unknown }> {
  const { icon } = config;
  if (!icon) return {};
  let bytes: Uint8Array;
  try {
    bytes = await icon.load();
  } catch (cause) {
    throw new IconError("the icon could not be loaded", { cause });
  }
  if (bytes.length === 0 || bytes.length >= MAX_ICON_BYTES) {
    throw new IconError("the icon must be under 1 MB");
  }
  return { icon: await account.uploadBlob(bytes, icon.mimeType) };
}

/** Emit one event on both observability seams. */
function emit(
  config: ResolvedConfig,
  level: "info" | "warn",
  event: StandardSiteLogEvent,
  fields?: Record<string, string | number>,
): void {
  config.logger[level](event, fields);
  config.metrics.count(event, fields);
}

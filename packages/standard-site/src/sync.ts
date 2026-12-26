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
  readonly reason?: AccountErrorReason | "secret_changed" | "icon_invalid";
}

interface Wanted {
  readonly collection: string;
  readonly rkey: string;
  readonly hash: string;
  readonly record: StandardSiteRecord;
}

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
  const { wanted, refused } =
    status.state === "removing"
      ? { wanted: [], refused: 0 }
      : await wantedRecords(resolved, documents);

  const stored = await store.listRecords();
  const id = (r: { collection: string; rkey: string }): string =>
    `${r.collection}/${r.rkey}`;
  const hashes = new Map(stored.map((r) => [id(r), r.hash]));
  const wantedIds = new Set(wanted.map(id));
  const deletions = stored.filter((r) => !wantedIds.has(id(r)));
  const writes = wanted.filter((r) => hashes.get(id(r)) !== r.hash);
  const changes = deletions.length + writes.length;
  if (
    changes === 0 &&
    status.state === "connected" &&
    status.error === null &&
    status.syncedAt !== null
  ) {
    return { status: "synced", ...IDLE, refused };
  }

  const lease = await store.lease(resolved.now());
  if (lease === null) return { status: "busy", ...IDLE, remaining: changes };
  if (lease.connection === null) {
    await store.markLost(lease.id);
    emit(resolved, "warn", StandardSiteLogEvent.ConnectionLost);
    return {
      status: "failed",
      ...IDLE,
      remaining: changes,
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
  let budget = resolved.maxWritesPerRun;
  let error: SyncResult["reason"] | null = null;
  try {
    // Deletions first: an article that is not public any more matters most.
    for (const record of deletions) {
      if (budget-- <= 0) break;
      await account.deleteRecord(record.collection, record.rkey);
      await store.deleteRecord(record);
      counts.deleted++;
    }
    for (const change of writes) {
      if (budget-- <= 0) break;
      // Known before it exists: if this run is killed after the write, a later
      // one still finds the record to delete.
      if (!hashes.has(id(change))) {
        await store.saveRecord({ ...toStored(change), hash: "" });
      }
      try {
        const icon =
          change.collection === PUBLICATION_COLLECTION
            ? await uploadIcon(resolved, account)
            : {};
        await account.putRecord(change.collection, change.rkey, {
          ...change.record,
          ...icon,
        });
      } catch (cause) {
        // One record that the server refuses must not hold back the others.
        const isDocument = change.collection === DOCUMENT_COLLECTION;
        if (
          isDocument &&
          cause instanceof AccountError &&
          cause.reason === "record_refused"
        ) {
          counts.refused++;
          error = "record_refused";
          emit(resolved, "warn", StandardSiteLogEvent.DocumentRefused, {
            reason: "record_refused",
          });
          continue;
        }
        throw cause;
      }
      await store.saveRecord(toStored(change));
      counts.written++;
    }
  } catch (cause) {
    if (!(cause instanceof AccountError || cause instanceof IconError)) {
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
      remaining: changes - counts.written - counts.deleted,
      reason,
    };
  }

  const remaining = Math.max(
    0,
    changes - counts.written - counts.deleted - (counts.refused - refused),
  );
  await store.release(lease.id, { error, syncedAt: resolved.now() });
  if (lease.state === "removing" && remaining === 0) {
    const connection = await store.disconnect();
    if (connection) await revokeAccess(client, connection);
  }
  emit(resolved, "info", StandardSiteLogEvent.Synced, { ...counts, remaining });
  return {
    status: "synced",
    ...counts,
    remaining,
    ...(error ? { reason: error } : {}),
  };
}

function toStored({ collection, rkey, hash }: Wanted): StoredRecord {
  return { collection, rkey, hash };
}

/** The records that should be in the account, the publication first. */
async function wantedRecords(
  config: ResolvedConfig,
  documents: readonly StandardDocument[],
): Promise<{ wanted: Wanted[]; refused: number }> {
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
  let refused = 0;
  for (const document of documents) {
    let reason = "invalid";
    try {
      const rkey = documentRkey(publication, document);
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
      // Counted below: one bad article must not stop the others.
    }
    refused++;
    emit(config, "warn", StandardSiteLogEvent.DocumentRefused, { reason });
  }
  return { wanted, refused };
}

function hashOf(value: unknown): Promise<string> {
  return sha256Base64url(JSON.stringify(value));
}

class IconError extends Error {
  readonly reason = "icon_invalid";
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

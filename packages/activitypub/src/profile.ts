/**
 * Telling followers' servers that the actor's own profile changed (#644).
 *
 * The profile is configuration, so nothing calls the package when it changes.
 * The front door reports the current profile to the actor's Durable Object
 * (`__profile`), and the DO compares it with the last one its followers were
 * told about. Pure data: this module holds what the two sides share.
 */

import { PUBLIC_AUDIENCE, type JsonValue } from "./as2.js";
import type { ActivityPubConfig } from "./config.js";

/**
 * How long a changed profile must stay unchanged before its `Update` is sent,
 * so several quick changes give one `Update`.
 */
export const PROFILE_UPDATE_DELAY_MS = 5 * 60_000;

/**
 * What the DO does with a reported profile:
 * - `compare`: schedule an `Update` if it differs from the last one sent.
 * - `send`: send an `Update` now, changed or not (the owner asked).
 * - `record`: treat it as already sent (the owner asked, `?skipDelivery=1`).
 */
export type ProfileReportAction = "compare" | "send" | "record";

/** The body the front door posts to the DO's internal `__profile` route. */
export interface ProfileReport {
  readonly action: ProfileReportAction;
  /** {@link profileSource} of the current config: what changes are detected on. */
  readonly source: string;
  /**
   * When the reporting isolate first saw this profile (epoch ms). Isolates of
   * the previous deploy can keep answering for a while, and must not pass for
   * the owner changing the profile back: the DO ignores a different profile
   * that was first seen before the one it holds.
   */
  readonly since: number;
  /** The actor document as served now: what an `Update` carries. */
  readonly document: Record<string, JsonValue>;
}

/**
 * The owner's side of the actor document, as canonical JSON.
 *
 * Built from the config **as the owner wrote it**, never from the emitted
 * document or the resolved config. A release that only changes how this package
 * renders a profile (a new context term, a different default) must leave this
 * string unchanged, or every deployment would send an `Update` to all of its
 * followers at the same time. A new option that reaches the actor document
 * belongs here, and must be absent when unset.
 */
export function profileSource(config: ActivityPubConfig): string {
  return canonicalJson({
    actor: config.actor,
    acctDomain: config.acctDomain,
    sharedInbox: config.sharedInbox,
    publicKeyPem: config.publicKeyPem,
    // The public half only: this string is stored and compared, never secret.
    integrityKey: config.integrityKey?.x,
  });
}

/** JSON with object keys sorted, so key order in the config is not a change. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : entry,
  );
}

/**
 * The `Update` of the actor itself. Its `id` is a fragment of the actor IRI,
 * like the package's other activities that are never stored in the outbox. The
 * document's `@context` moves to the activity, which embeds the rest whole.
 */
export function buildProfileUpdate(
  document: Record<string, JsonValue>,
): Record<string, JsonValue> {
  const { "@context": context, ...object } = document;
  const actor = object.id as string;
  return {
    "@context": context as JsonValue,
    id: `${actor}#updates/${crypto.randomUUID()}`,
    type: "Update",
    actor,
    to: [PUBLIC_AUDIENCE],
    cc: [object.followers as string],
    object,
  };
}

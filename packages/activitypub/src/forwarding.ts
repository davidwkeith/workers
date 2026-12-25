/**
 * Which received activities `@dwk/activitypub` sends on unchanged (inbox
 * forwarding, ActivityPub §7.1.2).
 *
 * Some receivers read an activity as plain JSON, and others as JSON-LD. An
 * activity goes on only when both read the same `actor`, `id` and object in it:
 * its names are the usual ones, and its `@context` leaves them as they are.
 *
 * Pure data, no Workers runtime.
 */
import {
  AS2_NS,
  DATA_INTEGRITY_CONTEXT,
  MULTIKEY_CONTEXT,
  SECURITY_NS,
  sameOrigin,
  type ActivityObject,
  type JsonValue,
} from "./as2.js";

/** Contexts that keep the meaning of every name in {@link ENVELOPE}. */
const KNOWN_CONTEXTS: ReadonlySet<string> = new Set([
  AS2_NS,
  SECURITY_NS,
  DATA_INTEGRITY_CONTEXT,
  "https://w3id.org/security/data-integrity/v1",
  MULTIKEY_CONTEXT,
  "https://www.w3.org/ns/did/v1",
]);

/** The names that a forwarded activity can have at its top level. */
const ENVELOPE: ReadonlySet<string> = new Set([
  "id",
  "type",
  "actor",
  "object",
  "target",
  "to",
  "cc",
  "audience",
  "tag",
  "inReplyTo",
  "published",
  "updated",
  "name",
  "summary",
  "content",
  "signature",
  "proof",
]);

/** Whether an inline context leaves the meaning of {@link ENVELOPE} as it is. */
function isHarmlessContext(context: Record<string, JsonValue>): boolean {
  return Object.entries(context).every(([term, definition]) => {
    // A keyword (`@vocab`, `@base`, `@import`) or the `as` prefix changes many
    // names at once.
    if (term.startsWith("@") || term === "as" || ENVELOPE.has(term)) {
      return false;
    }
    // A context inside a definition applies to the whole node when the term is
    // the node's `type`.
    return !(
      definition !== null &&
      typeof definition === "object" &&
      (Array.isArray(definition) || "@context" in definition)
    );
  });
}

/** Whether the names in {@link ENVELOPE} mean the same in JSON and in JSON-LD. */
function hasPlainEnvelope(activity: ActivityObject): boolean {
  const { "@context": context, ...rest } = activity as Record<
    string,
    JsonValue
  >;
  if (!Object.keys(rest).every((name) => ENVELOPE.has(name))) return false;
  if (context === undefined) return true;
  return (Array.isArray(context) ? context : [context]).every((entry) => {
    if (typeof entry === "string") return KNOWN_CONTEXTS.has(entry);
    return (
      entry !== null &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      isHarmlessContext(entry)
    );
  });
}

/** Whether `self` can forward `activity`, which came from its own `actor`. */
export function isForwardable(activity: ActivityObject, self: string): boolean {
  const { actor, id } = activity;
  return (
    typeof actor === "string" &&
    actor !== self &&
    typeof id === "string" &&
    sameOrigin(id, actor) &&
    hasPlainEnvelope(activity)
  );
}

/**
 * `@dwk/activitypub` — structured observability event taxonomy.
 *
 * An ActivityPub actor verifies HTTP signatures at the edge and federates
 * activities from the Durable Object; a rejected signature or a failed delivery
 * that is silently swallowed is an operational and security blind spot. Logging
 * and metrics are opt-in via an injected {@link Logger}/{@link Metrics} (see
 * `@dwk/log`), wired once at the composition boundary — the stateless front
 * door — and **share this one vocabulary** so a log line and its counter line
 * up.
 *
 * Because the Durable Object cannot receive injected functions across the
 * isolate boundary, it signals its inbound outcomes back to the front door via
 * an internal response header ({@link ApOutcome}); the front door emits the
 * events and strips the header. Alarm-driven delivery outcomes have no HTTP
 * response to hang that header off, so they use two channels: the log line
 * goes straight to `console` (visible in `wrangler tail`), and the matching
 * counter is accumulated durably in the DO's SQLite and drained — as
 * {@link PendingMetric} deltas on the {@link METRICS_HEADER} response header —
 * by the next front-door-forwarded request (which opts in via
 * {@link METRICS_DRAIN_HEADER}); the front door replays the deltas into the
 * injected `Metrics` and strips the header. Counters are delay-tolerant
 * aggregates, so riding the next request instead of firing at the moment of
 * the alarm loses nothing an operator charts. Fields follow the redaction
 * policy — only machine-readable reason codes, activity types, and sanitized
 * hosts; never key material, tokens, or full bodies. See
 * `spec/observability.md`.
 *
 * @packageDocumentation
 */

/** Stable event names emitted by `@dwk/activitypub`. */
export const ActivityPubLogEvent = {
  /**
   * An inbound `POST /inbox` signature failed verification. Field: `reason`.
   * An account's own `Delete` whose key did not resolve, answered `202`, adds
   * `activityType: "Delete"` and `outcome: "dropped"`.
   */
  SignatureRejected: "activitypub.signature.rejected",
  /** An inbound `POST /inbox` signature verified. Field: `actorHost`. */
  SignatureAccepted: "activitypub.signature.accepted",
  /** An inbound activity was accepted by the DO. Fields: `activity` (type). */
  InboxAccepted: "activitypub.inbox.accepted",
  /** An inbound activity was a duplicate (deduped by `id`). */
  InboxDuplicate: "activitypub.inbox.duplicate",
  /** A delivery to a remote inbox succeeded. Field: `targetHost`. */
  DeliverySucceeded: "activitypub.delivery.succeeded",
  /** A delivery attempt failed and will be retried or dropped. Fields: `targetHost`, `dropped`. */
  DeliveryFailed: "activitypub.delivery.failed",
  /** A delivery target was refused on SSRF grounds. Field: `reason`. */
  DeliveryBlocked: "activitypub.delivery.blocked",
  /**
   * A delivery was not attempted because its host's circuit is open (the host
   * keeps failing); the row was pushed back to when the circuit half-opens,
   * without spending a retry attempt. Field: `targetHost`.
   */
  DeliveryDeferred: "activitypub.delivery.deferred",
  /**
   * A host's delivery circuit opened after consecutive retryable failures.
   * Fields: `targetHost`, `failures`, `cooldownMs`.
   */
  CircuitOpened: "activitypub.delivery.circuit_opened",
  /** A host whose circuit had opened is reachable again. Field: `targetHost`. */
  CircuitClosed: "activitypub.delivery.circuit_closed",
  /**
   * The configured FEP-8b32 `integrityKey` could not be imported, so this
   * actor's deliveries go out without an integrity proof (they still carry the
   * HTTP signature). Logged once per distinct key. Field: `errorName`.
   */
  IntegrityKeyInvalid: "activitypub.integrity.key_invalid",
  /**
   * An account this actor followed moved (Mastodon `Move`), or the owner
   * followed an account whose actor document has `movedTo`, and the target
   * proved the alias: this actor now follows the target and unfollowed the
   * mover. Fields: `fromHost`, `toHost`, `alreadyFollowing`.
   */
  MoveFollowed: "activitypub.move.followed",
  /**
   * The new address of a moved account was not followed. Fields: `fromHost`,
   * `toHost`, `reason`: `alias_missing` (the target's `alsoKnownAs` does not
   * list the mover). For an owner `Follow` of a moved account, which then goes
   * to the old address, also `target_moved` (the target moved too),
   * `target_invalid` (`movedTo` is not a public `https` address, or is this
   * actor), `target_blocked` (the owner blocks the target), and
   * `target_unreachable` (every try to fetch the target failed). Each failed
   * try surfaces as `DeliveryFailed` with `stage: "resolve"`; for an inbound
   * `Move` that is the only record of an unreachable target.
   */
  MoveRejected: "activitypub.move.rejected",
  /**
   * A follower whose own origin answered `410 Gone` for its actor document
   * (a deleted account) was checked again from the alarm. Fields: `host`,
   * `outcome`: `removed` (the alarm's own fetch also got `410` from that
   * origin, so the `followers` row was deleted; `purged` counts the queued
   * deliveries to its personal inbox that were deleted with it) or `kept` (the document
   * answered `2xx` again); or, from the front door, `report_failed` (the
   * inbox could not hand the report to the Durable Object). A check whose
   * fetch fails or answers any other status is retried and surfaces as
   * `DeliveryFailed` with `stage: "gone"`.
   */
  FollowerGone: "activitypub.follower.gone",
  /**
   * The actor's profile changed (or the owner asked), and an `Update` of the
   * actor was handed to the delivery queue. Fields: `outcome`: `queued`, with
   * `trigger` (`change` or `owner`) and `inboxes` (how many it goes to); or,
   * from the front door, `report_failed` (the current profile could not be
   * reported to the Durable Object; a later request tries again).
   */
  ProfileUpdate: "activitypub.profile.update",
  /**
   * The default key resolver could not resolve an inbound signer's key —
   * surfaces *why*, since `SignatureRejected`'s `key_unresolved` reason alone
   * doesn't say whether it was a network error, an HTTP status, a malformed
   * document, or an origin mismatch (e.g. a redirect loop from an anti-scraper
   * challenge the remote host runs in front of its actor documents). Fields:
   * `reason`; `host`, when derivable from the `keyId` (absent only for
   * `bad_key_id`, where it never parsed); and `status`, when an HTTP response
   * was received. `gone` (the key document answered `410`, so the
   * inbox drops the activity with `202`), `bad_key_id`, `bad_shape`, and
   * `no_public_key` log at
   * `debug` rather than `warn` — the `keyId` and the fetched document are
   * both fully attacker-controlled, so spamming malformed ones costs an
   * attacker nothing and shouldn't generate operator-facing noise.
   */
  KeyResolutionFailed: "activitypub.key_resolution.failed",
  /**
   * An owner-authorized request was refused (bad/absent token): a publish, or
   * the owner blocklist read that shares the same token gate.
   */
  PublishRejected: "activitypub.publish.rejected",
  /**
   * The owner used the remote-interaction page (see `remote-interaction.ts`).
   * Fields: `outcome`: `followed` (a `Follow` was handed to the delivery
   * queue), `unchanged` (the account was already followed, requested or
   * blocked), `failed` (the Durable Object did not answer as it should), `refused` (the form's
   * token was wrong or old, or another site sent it), or `unreachable` (no
   * account could be read at the address); and `host`, except for `refused`.
   */
  RemoteInteraction: "activitypub.remote_interaction",
  /**
   * A live update did not go out to the open apps. Fields: `type` (the event)
   * and `errorName`.
   */
  StreamFailed: "activitypub.stream.failed",
  /**
   * A scheduled post of the owner could not be stored when its time came. It
   * still waits, and is tried again after some minutes. Field: `errorName`.
   */
  ScheduledPostFailed: "activitypub.scheduled_post.failed",
  /**
   * A push service took a Web Push message. Fields: `targetHost`, `status`,
   * `type` (the notification type).
   */
  PushSent: "activitypub.push.sent",
  /**
   * A Web Push message did not go out. Fields: `type`, `attempts`, `dropped`;
   * and either `targetHost` and `status` (`0` when no answer came), or
   * `reason`: `unverified` (the origin did not confirm a relayed activity in
   * time) or `error` (such as a database that does not answer; `errorName`).
   */
  PushFailed: "activitypub.push.failed",
  /**
   * A push service refused a subscription, which was then deleted. Fields:
   * `targetHost`, `status`, `type`.
   */
  PushSubscriptionRemoved: "activitypub.push.subscription_removed",
  /**
   * A pending counter delta could not be recorded under its own `(event,
   * fields)` key because the DO's pending-metrics table hit its cardinality
   * cap, and was tallied here instead. A non-zero count means delivery
   * counters are being under-attributed (never silently lost). No fields.
   */
  MetricsOverflow: "activitypub.metrics.overflow",
} as const;

/** Union of the event-name string literals in {@link ActivityPubLogEvent}. */
export type ActivityPubLogEvent =
  (typeof ActivityPubLogEvent)[keyof typeof ActivityPubLogEvent];

/**
 * Machine-readable outcome values the DO sets on the internal outcome header so
 * the front door can emit the matching {@link ActivityPubLogEvent}. Internal to
 * the DO↔front-door contract; stripped before the response reaches the client.
 */
export const ApOutcome = {
  InboxAccepted: "inbox_accepted",
  InboxDuplicate: "inbox_duplicate",
} as const;

/** Union of the outcome string literals in {@link ApOutcome}. */
export type ApOutcome = (typeof ApOutcome)[keyof typeof ApOutcome];

/** Internal header the DO uses to report an inbound outcome to the front door. */
export const OUTCOME_HEADER = "x-ap-outcome";
/** Internal header carrying the accepted activity type for logging. */
export const OUTCOME_ACTIVITY_HEADER = "x-ap-outcome-activity";

/**
 * One accumulated counter delta the DO hands back across the isolate boundary:
 * `n` occurrences of `event` with this exact field bag, coalesced since the
 * last drain. The front door replays it as `n` `Metrics.count(event, fields)`
 * calls so per-occurrence data-point semantics (e.g. Analytics Engine's one
 * `writeDataPoint` per count) are preserved.
 */
export interface PendingMetric {
  readonly event: string;
  readonly fields: Record<string, string | number | boolean>;
  readonly n: number;
}

/**
 * Internal request header the front door sets to ask the DO to drain its
 * accumulated counter deltas onto {@link METRICS_HEADER}. Opt-in per request so
 * an internal caller that does not relay the response header (e.g. the MCP tool
 * contributions, which build their own DO requests) never causes deltas to be
 * deleted without ever reaching the injected `Metrics`.
 */
export const METRICS_DRAIN_HEADER = "x-ap-metrics-drain";

/**
 * Internal response header carrying a JSON array of {@link PendingMetric}
 * deltas from the DO to the front door, which replays them into the injected
 * `Metrics` seam and strips the header before the response reaches the client.
 */
export const METRICS_HEADER = "x-ap-metrics";

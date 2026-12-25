/**
 * `@dwk/websub` — structured observability event taxonomy.
 *
 * Like the rest of the cohort, this package's logging and metrics are opt-in via
 * an injected {@link Logger} and {@link Metrics} (see `@dwk/log`) and **share one
 * vocabulary**: the same dotted event name is passed to `logger.*(...)` and
 * `metrics.count(...)` so a log line and its counter line up. Event names are
 * stable, dotted, and queryable. Security-relevant events (a blocked SSRF
 * attempt, a verification rejection) are first-class so being actively probed
 * produces a distinct signal rather than silence. See `spec/observability.md`.
 *
 * @packageDocumentation
 */

/**
 * Stable event names emitted by `@dwk/websub`. Fields logged alongside each
 * event use `hostFromUrl` for any URL so an attacker-supplied path/query is
 * never recorded; secrets and bodies are never logged.
 */
export const WebSubLogEvent = {
  /**
   * An outbound fetch was refused on SSRF grounds. Fields: `reason`
   * (machine-readable cause), `host` (sanitized, when known).
   */
  SsrfBlocked: "websub.ssrf.blocked",
  /** A subscribe/unsubscribe request passed validation and was enqueued. Fields: `mode`, `callbackHost`, `topicHost`. */
  RequestAccepted: "websub.request.accepted",
  /** A subscribe/unsubscribe request was rejected at validation. Field: `reason`. */
  RequestRejected: "websub.request.rejected",
  /** A publish ping passed validation and distribution was enqueued. Field: `topicHost`. */
  PublishAccepted: "websub.publish.accepted",
  /** A publish ping was rejected at validation. Field: `reason`. */
  PublishRejected: "websub.publish.rejected",
  /** Intent verification of a callback completed. Fields: `mode`, `callbackHost`, `confirmed`, `status`. */
  VerifyCompleted: "websub.verify.completed",
  /** The verification GET to the callback failed/was blocked. Field: `error`. */
  VerifyFetchFailed: "websub.verify.fetch_failed",
  /** A subscription was activated (verified subscribe). Fields: `callbackHost`, `topicHost`, `leaseSeconds`. */
  SubscriptionActivated: "websub.subscription.activated",
  /** A subscription was removed (verified unsubscribe, or a `410` from the callback). Fields: `callbackHost`, `topicHost`, `reason`. */
  SubscriptionRemoved: "websub.subscription.removed",
  /** A subscription was denied (`hub.mode=denied`). Emitted whether or not the callback was reachable; `notified` records whether it accepted the GET. Fields: `callbackHost`, `topicHost`, `notified`, `reason`. */
  SubscriptionDenied: "websub.subscription.denied",
  /** A distribution plan fanned out into per-subscriber deliver jobs. Fields: `topicHost`, `subscriberCount`, `staged` (whether the snapshot was staged in R2 vs. inlined). */
  DeliveryScheduled: "websub.delivery.scheduled",
  /** A distribution had the same content as the last one, so nothing went out. Field: `topicHost`. */
  DeliverySkipped: "websub.delivery.skipped",
  /** A deliver job was dropped, because its subscription ended after the fan-out. Fields: `callbackHost`, `topicHost`, `reason` (`unsubscribed` or `expired`). */
  DeliveryCancelled: "websub.delivery.cancelled",
  /** A content-distribution delivery to one subscriber finished. Fields: `callbackHost`, `delivered`, `status`. */
  DeliveryCompleted: "websub.delivery.completed",
  /** A per-subscriber deliver job referenced an R2-staged snapshot that was absent (reclaimed before the delivery retried), so the delivery was dropped. Fields: `callbackHost`. */
  StagedContentMissing: "websub.staged.missing",
  /** A distribution job could not fetch the topic content. Fields: `topicHost`, `status`. */
  TopicFetchFailed: "websub.topic.fetch_failed",
  /** The topic declared no `Content-Type` and no fallback was configured, so distribution was refused rather than mislabeled (WebSub §7). Fields: `topicHost`, `status`. */
  TopicContentTypeMissing: "websub.topic.content_type_missing",
  /** A queue message threw and is being retried. Fields: `kind`, `error`. */
  QueueRetry: "websub.queue.retry",
} as const;

/** Union of the event-name string literals in {@link WebSubLogEvent}. */
export type WebSubLogEvent =
  (typeof WebSubLogEvent)[keyof typeof WebSubLogEvent];

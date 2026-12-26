/**
 * `@dwk/standard-site` — structured observability event taxonomy.
 *
 * Fields follow the redaction policy in `spec/observability.md`: reason codes,
 * counts and the server's host only. A path, title, DID, `state`, code, token or
 * key is **never** logged.
 *
 * @packageDocumentation
 */

/** Stable event names emitted by `@dwk/standard-site`. */
export const StandardSiteLogEvent = {
  /** The owner was sent to their authorization server. Field: `serverHost`. */
  ConnectStarted: "standard-site.connect.started",
  /** A connection could not start or finish. Field: `reason`. */
  ConnectRejected: "standard-site.connect.rejected",
  /** The site can write records now. Field: `serverHost`. */
  Connected: "standard-site.connect.completed",
  /** The owner ended the connection. Field: `revoked`. */
  Disconnected: "standard-site.disconnect.completed",
  /** The account's server ended the connection. The owner must connect again. */
  ConnectionLost: "standard-site.connection.lost",
  /** Records changed. Fields: `written`, `deleted`, `refused`, `remaining`. */
  Synced: "standard-site.sync.completed",
  /** A run stopped early. The next one goes on. Field: `reason`. */
  SyncFailed: "standard-site.sync.failed",
  /** An article cannot become a record. Field: `reason`. */
  DocumentRefused: "standard-site.document.refused",
  /** An unexpected exception (e.g. a D1 failure). Field: `message`. */
  UnhandledError: "standard-site.error.unhandled",
} as const;

/** Union of the event-name string literals in {@link StandardSiteLogEvent}. */
export type StandardSiteLogEvent =
  (typeof StandardSiteLogEvent)[keyof typeof StandardSiteLogEvent];

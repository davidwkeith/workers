/**
 * The part of the {@link MastodonBackend} seam for the owner's scheduled posts: a
 * post that an app sent, and that the backend publishes later. Until then nobody
 * else can see it, and a backend MUST NOT send anything about it to anyone.
 *
 * @see spec/packages/mastodon-api.md § Scheduled posts
 */

import type {
  BackendCursorPage,
  BackendPageQuery,
  BackendPublishInput,
  BackendRefusal,
} from "./backend.js";

/** A post goes out this long after the request at the earliest, as in Mastodon. */
export const MIN_SCHEDULE_MS = 5 * 60 * 1000;

/** Most posts that can wait at the same time, as in Mastodon. */
export const MAX_SCHEDULED_STATUSES = 300;

/** Mastodon's own text for a time that is less than {@link MIN_SCHEDULE_MS} away. */
export const SCHEDULED_TOO_SOON =
  "Validation failed: Scheduled at The scheduled date must be in the future";

export interface BackendScheduledStatus {
  /** Decimal digits. Not the id that the status has once it is out. */
  readonly id: string;
  /** When it goes out, in milliseconds. */
  readonly scheduledAt: number;
  /** What the app sent, for the app to show and to change. */
  readonly input: BackendPublishInput;
}

/**
 * Each `at` is in milliseconds. A backend MUST refuse one that is less than
 * {@link MIN_SCHEDULE_MS} from now with {@link SCHEDULED_TOO_SOON}, but first
 * answer a repeat of the same request, whose time can be too near by then.
 */
export interface BackendScheduled {
  /**
   * Keep a status, and publish it at `at` one time, as `publishStatus` does. A
   * status that `publishStatus` refuses is refused here, and not later, when
   * nobody would learn of it. A repeat of the request, as `repeatSeconds` says,
   * answers the first one.
   */
  create(
    input: BackendPublishInput,
    at: number,
  ): Promise<BackendScheduledStatus | BackendRefusal>;
  /** Those that wait, the latest made first. Cursors are their ids. */
  page(
    query: BackendPageQuery,
  ): Promise<BackendCursorPage<BackendScheduledStatus>>;
  /** `null` for an unknown id, also of a status that is out. */
  get(id: string): Promise<BackendScheduledStatus | null>;
  /** Give it another time. */
  reschedule(
    id: string,
    at: number,
  ): Promise<BackendScheduledStatus | BackendRefusal | null>;
  /** Drop it, and answer it as it was. After that it MUST NOT go out. */
  cancel(id: string): Promise<BackendScheduledStatus | null>;
}

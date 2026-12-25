/**
 * A poll as ActivityPub servers send it: an AS2 `Question` with its options in
 * `oneOf` or `anyOf`. Plain data, also for a backend that counts votes.
 *
 * @see https://docs.joinmastodon.org/spec/activitypub/#Question
 * @see spec/packages/mastodon-api.md § Polls
 */

import type { BackendEntry, BackendPollInput } from "./backend.js";
import { asBoolean, asList, asText } from "./params.js";
import { parseTime } from "./time.js";

/** Mastodon's limits for a new poll, which `Instance` tells to apps. */
export const POLL_LIMITS = {
  max_options: 4,
  max_characters_per_option: 50,
  /** In seconds: 5 minutes, and one month. */
  min_expiration: 300,
  max_expiration: 2_629_746,
} as const;

/** Most options that are read of a poll from another server, as in Mastodon. */
const MAX_READ_OPTIONS = 500;

export interface PollOption {
  readonly title: string;
  /** `null` while the author does not show the result. */
  readonly votes: number | null;
}

export interface Poll {
  /** Whether one person can choose more than one option. */
  readonly multiple: boolean;
  readonly options: readonly PollOption[];
  /** In ms since the epoch; `null` for a poll without an end. */
  readonly endsAt: number | null;
  /** Closed, with no time that says when. */
  readonly closed: boolean;
  /** How many people voted, when the author's server tells it. */
  readonly voters: number | null;
}

const count = (value: unknown): number | null =>
  Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null;

/** The poll in an AS2 object, or `null`. Every field can be a stranger's. */
export function readPoll(object: unknown): Poll | null {
  if (!object || typeof object !== "object") return null;
  const { type, oneOf, anyOf, endTime, closed, votersCount } = object as Record<
    string,
    unknown
  >;
  if (![type].flat().includes("Question")) return null;
  const options = asItems(anyOf ?? oneOf)
    .slice(0, MAX_READ_OPTIONS)
    .flatMap(({ name, content, replies }) => {
      const title = [name, content].find(
        (text) => typeof text === "string" && text !== "",
      ) as string | undefined;
      const { totalItems } = (replies ?? {}) as { totalItems?: unknown };
      return title === undefined ? [] : [{ title, votes: count(totalItems) }];
    });
  if (options.length === 0) return null;
  const closedAt = parseTime(closed);
  const endsAt = Number.isNaN(closedAt) ? parseTime(endTime) : closedAt;
  return {
    multiple: anyOf !== undefined && anyOf !== null,
    options,
    endsAt: Number.isNaN(endsAt) ? null : endsAt,
    closed: !!closed && Number.isNaN(closedAt),
    voters: count(votersCount),
  };
}

/** One option can come without a list around it. */
function asItems(value: unknown): Record<string, unknown>[] {
  return [value]
    .flat()
    .filter(
      (item): item is Record<string, unknown> =>
        !!item && typeof item === "object",
    );
}

/** Whether nobody can vote any more. */
export function isPollEnded(poll: Poll, now = Date.now()): boolean {
  return poll.closed || (poll.endsAt !== null && poll.endsAt <= now);
}

/** Whether two versions ask for the same choice, so that the votes still stand. */
export function isSamePoll(a: Poll | null, b: Poll | null): boolean {
  const choice = (poll: Poll | null) =>
    poll && [poll.multiple, ...poll.options.map(({ title }) => title)];
  return JSON.stringify(choice(a)) === JSON.stringify(choice(b));
}

/** The `Poll` entity of a post, or `null` for a post without one. */
export function pollEntity({
  id,
  activity,
  source,
  viewer,
}: Pick<BackendEntry, "id" | "activity" | "source" | "viewer">): Record<
  string,
  unknown
> | null {
  const poll = readPoll(activity.object);
  if (!poll) return null;
  const { multiple, options, endsAt, voters } = poll;
  const ownVotes = options.flatMap(({ title }, index) =>
    viewer?.pollVotes?.includes(title) ? [index] : [],
  );
  const known = options.flatMap(({ votes }) => votes ?? []);
  return {
    // A post has at most one poll, so its id is that of the post.
    id,
    expires_at: endsAt === null ? null : new Date(endsAt).toISOString(),
    expired: isPollEnded(poll),
    multiple,
    votes_count:
      known.length > 0
        ? known.reduce((sum, votes) => sum + votes, 0)
        : (voters ?? 0),
    voters_count: voters,
    // As in Mastodon, so that no app offers the owner to vote in their own.
    voted: source === 1 || ownVotes.length > 0,
    own_votes: ownVotes,
    options: options.map(({ title, votes }) => ({
      title,
      votes_count: votes,
    })),
    emojis: [],
  };
}

/** Characters as a person counts them. */
const length = (text: string): number =>
  [...new Intl.Segmenter().segment(text)].length;

/** Whether a request has a `poll`. It can be there and empty. */
export function hasPoll(raw: unknown): boolean {
  return !!raw && Object.keys(raw).length > 0;
}

const inputOptions = (raw: unknown): string[] =>
  asList((raw as { options?: unknown } | null)?.options)
    .map((option) => (asText(option) ?? "").trim())
    .filter((option) => option !== "");

/**
 * Whether the `poll` in the request of an edit is the one that the post has. None
 * is no change: Ice Cubes leaves the poll out of each edit.
 */
export function isPollOf(raw: unknown, poll: Poll | null): boolean {
  if (!hasPoll(raw)) return true;
  if (!poll) return false;
  const { multiple } = raw as { multiple?: unknown };
  const titles = poll.options.map(({ title }) => title);
  return (
    (asBoolean(multiple) ?? false) === poll.multiple &&
    JSON.stringify(inputOptions(raw)) === JSON.stringify(titles)
  );
}

/** The `poll` of a new post, or why it cannot be one, in Mastodon's words. */
export function pollInput(raw: unknown): BackendPollInput | string {
  const {
    expires_in: seconds,
    multiple,
    hide_totals: hideTotals,
  } = raw as Record<string, unknown>;
  const options = inputOptions(raw);
  const expiresIn = Number(asText(seconds) || NaN);
  const {
    max_options: maxOptions,
    max_characters_per_option: maxLength,
    min_expiration: min,
    max_expiration: max,
  } = POLL_LIMITS;
  if (options.length < 2) return "Poll must have more than one item";
  if (options.length > maxOptions) {
    return `Poll can't contain more than ${maxOptions} items`;
  }
  if (options.some((option) => length(option) > maxLength)) {
    return `Poll items cannot be longer than ${maxLength} characters each`;
  }
  if (new Set(options).size < options.length) {
    return "Poll contains duplicate items";
  }
  if (!Number.isFinite(expiresIn)) return "Poll must have an end";
  if (expiresIn < min) return "Poll duration is too short";
  if (expiresIn > max) return "Poll duration is too long";
  return {
    options,
    expiresIn: Math.floor(expiresIn),
    multiple: asBoolean(multiple) ?? false,
    hideTotals: asBoolean(hideTotals) ?? false,
  };
}

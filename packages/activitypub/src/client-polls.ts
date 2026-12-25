/**
 * The polls of the actor: who voted in one of the owner's, what the owner chose
 * in one of someone else, and when the readers must get new results. The numbers
 * themselves are in the stored post (`oneOf` or `anyOf`, and `votersCount`), so
 * that every reader of the post has them.
 *
 * @see spec/packages/activitypub.md § Polls
 */

import { isSamePoll, readPoll, type Poll } from "@dwk/mastodon-api";

import {
  actorIri,
  objectId,
  type ActivityObject,
  type JsonValue,
} from "./as2.js";

type Json = Record<string, JsonValue>;

/** The fields of a `Question` that its votes and its end change. */
const POLL_FIELDS = [
  "oneOf",
  "anyOf",
  "votersCount",
  "endTime",
  "closed",
] as const;

/** How long votes are collected before the readers get the results, as in Mastodon. */
const RESULTS_DELAY_MS = 3 * 60_000;

/** The AS2 fields of a new poll that ends at `endsAt`. */
export function pollFields(
  {
    options,
    multiple,
    hideTotals,
  }: {
    readonly options: readonly string[];
    readonly multiple: boolean;
    readonly hideTotals: boolean;
  },
  endsAt: string,
): Json {
  return {
    [multiple ? "anyOf" : "oneOf"]: options.map((name) => ({
      type: "Note",
      name,
      // As Mastodon does, `null` hides the result. It is there until the end.
      replies: { type: "Collection", totalItems: hideTotals ? null : 0 },
    })),
    endTime: endsAt,
    votersCount: 0,
  };
}

/** Whether nobody sees the results yet. */
export const isHidden = (poll: Poll): boolean =>
  poll.options.every(({ votes }) => votes === null);

/** The fields of the poll in `post` with other numbers. */
export function withResults(
  post: Json,
  votesFor: (option: string, before: number | null) => number | null,
  votersCount: number | null,
): Json {
  const poll = readPoll(post);
  const list = post.anyOf ? "anyOf" : "oneOf";
  const before = new Map(
    poll?.options.map(({ title, votes }) => [title, votes]),
  );
  return {
    ...pick(post),
    [list]: ([post[list]] as JsonValue[]).flat().map((option) => {
      // `readPoll` leaves the same ones out: another server can send anything.
      if (!option || typeof option !== "object") return option;
      const item = option as Json;
      const title = String(item.name || item.content);
      return {
        ...item,
        replies: {
          type: "Collection",
          totalItems: votesFor(title, before.get(title) ?? null),
        },
      };
    }),
    ...(votersCount === null ? {} : { votersCount }),
  };
}

const pick = (post: Json): Json =>
  Object.fromEntries(
    POLL_FIELDS.flatMap((field) =>
      post[field] === undefined ? [] : [[field, post[field]]],
    ),
  );

/** A stored `Create` or `Update` of a post. */
interface Version {
  readonly seq: number;
  readonly activity: Json;
}

export class ClientPolls {
  readonly #sql: SqlStorage;

  /** The tables `inbox` and `outbox` must be there. */
  constructor(sql: SqlStorage) {
    this.#sql = sql;
    // `choice` is the title of the option, because that is what a vote names.
    // The votes of others are deleted at the end of the poll.
    sql.exec(
      `CREATE TABLE IF NOT EXISTS poll_vote (
         poll TEXT NOT NULL, actor TEXT NOT NULL, choice TEXT NOT NULL,
         PRIMARY KEY (poll, actor, choice)) WITHOUT ROWID`,
    );
    // The owner's polls whose readers must get the results at `next_at`: some
    // time after a vote, and at the end.
    sql.exec(
      `CREATE TABLE IF NOT EXISTS poll_update (
         poll TEXT PRIMARY KEY, next_at INTEGER NOT NULL)`,
    );
  }

  /** The titles that an actor chose. */
  choices(iri: string, actor: string): string[] {
    return this.#sql
      .exec<{ choice: string }>(
        `SELECT choice FROM poll_vote WHERE poll = ? AND actor = ?`,
        iri,
        actor,
      )
      .toArray()
      .map(({ choice }) => choice);
  }

  /** Keep a vote; `false` when this actor has no such vote left. */
  cast(
    iri: string,
    { multiple }: Poll,
    actor: string,
    titles: readonly string[],
  ): boolean {
    const before = this.choices(iri, actor);
    if (
      multiple
        ? titles.some((title) => before.includes(title))
        : before.length + titles.length > 1
    ) {
      return false;
    }
    for (const title of titles) {
      this.#sql.exec(
        `INSERT OR IGNORE INTO poll_vote (poll, actor, choice) VALUES (?, ?, ?)`,
        iri,
        actor,
        title,
      );
    }
    return true;
  }

  /** Everyone who voted in one of the owner's polls that is still open. */
  voters(iri: string): string[] {
    return this.#sql
      .exec<{ actor: string }>(
        `SELECT DISTINCT actor FROM poll_vote WHERE poll = ?`,
        iri,
      )
      .toArray()
      .map(({ actor }) => actor);
  }

  /** The votes for each option that has one. */
  count(iri: string): ReadonlyMap<string, number> {
    return new Map(
      this.#sql
        .exec<{ choice: string; n: number }>(
          `SELECT choice, COUNT(*) AS n FROM poll_vote WHERE poll = ?
             GROUP BY choice`,
          iri,
        )
        .toArray()
        .map(({ choice, n }) => [choice, n]),
    );
  }

  /** Forget the votes and the results that wait. */
  forget(iri: string): void {
    this.#sql.exec(`DELETE FROM poll_vote WHERE poll = ?`, iri);
    this.#sql.exec(`DELETE FROM poll_update WHERE poll = ?`, iri);
  }

  /** The readers get the results soon, or at the end when that is sooner. */
  scheduleResults(iri: string): void {
    this.schedule(iri, Date.now() + RESULTS_DELAY_MS);
  }

  /** The readers get the results at this time, or before it. */
  schedule(iri: string, at: number): void {
    this.#sql.exec(
      `INSERT INTO poll_update (poll, next_at) VALUES (?, ?)
         ON CONFLICT (poll) DO UPDATE SET next_at = MIN(next_at, excluded.next_at)`,
      iri,
      at,
    );
  }

  /** Take the polls whose results are due. */
  takeDue(): string[] {
    return this.#sql
      .exec<{ poll: string }>(
        `DELETE FROM poll_update WHERE next_at <= ? RETURNING poll`,
        Date.now(),
      )
      .toArray()
      .map(({ poll }) => poll);
  }

  /**
   * The stored versions of a post, the last one first, as its author sent them;
   * only those up to the row `last`.
   */
  #versions(
    table: "inbox" | "outbox",
    iri: string,
    author: string,
    last: number,
  ): Version[] {
    return this.#sql
      .exec<{ seq: number; json: string }>(
        `SELECT seq, json FROM ${table}
           WHERE json_extract(json, '$.object.id') = ?
             AND json_extract(json, '$.type') IN ('Create', 'Update')
             AND seq <= ? ORDER BY seq DESC`,
        iri,
        last,
      )
      .toArray()
      .map(({ seq, json }) => ({ seq, activity: JSON.parse(json) as Json }))
      .filter(({ activity }) => actorIri(activity.actor) === author);
  }

  /**
   * Put new results and a new end into each stored version of a post that has the
   * same options. Answers the last version as it was, or `null` when none is held.
   */
  store(
    table: "inbox" | "outbox",
    iri: string,
    author: string,
    post: Json,
    last = Number.MAX_SAFE_INTEGER,
  ): Json | null {
    const versions = this.#versions(table, iri, author, last);
    const poll = readPoll(post);
    const results = pick(post);
    for (const { seq, activity } of versions) {
      const object = activity.object as Json;
      if (!isSamePoll(readPoll(object), poll)) continue;
      const kept = Object.fromEntries(
        Object.entries(object).filter(
          ([field]) => !(POLL_FIELDS as readonly string[]).includes(field),
        ),
      );
      this.#sql.exec(
        `UPDATE ${table} SET json = ? WHERE seq = ?`,
        JSON.stringify({ ...activity, object: { ...kept, ...results } }),
        seq,
      );
    }
    return (versions[0]?.activity.object as Json | undefined) ?? null;
  }
}

/** What a vote names: the poll and the option. `null` for any other activity. */
export function readVote(
  activity: ActivityObject,
): { readonly poll: string; readonly choice: string } | null {
  const { object } = activity;
  if (activity.type !== "Create" || !object || typeof object !== "object") {
    return null;
  }
  const { name, content, inReplyTo } = object as Json;
  const poll = objectId(inReplyTo);
  // A reply can have a title too, but it says something.
  return typeof name === "string" &&
    poll !== undefined &&
    (content === undefined || content === null || content === "")
    ? { poll, choice: name }
    : null;
}

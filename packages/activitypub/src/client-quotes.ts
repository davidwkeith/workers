/**
 * Which held post quotes which one, and whether the author of the quoted post
 * permits it (FEP-044f). The posts themselves are in `inbox` and `outbox`; a post
 * can say anything about its permission, so only this table decides what shows.
 *
 * @see spec/packages/activitypub.md § Quotes
 */

import type {
  BackendQuoteApproval,
  QuotePolicy,
  QuoteState,
} from "@dwk/mastodon-api";

import {
  PUBLIC_AUDIENCE,
  actorIri,
  objectId,
  quotedObjectIri,
  sameOrigin,
  type ActivityObject,
  type ActorIris,
  type JsonValue,
} from "./as2.js";
import { MAX_INBOX_BODY_BYTES } from "./body.js";

type Json = Record<string, JsonValue>;

/** The JSON-LD terms of quotes and of their permission, as Mastodon has them. */
export const QUOTE_TERMS: JsonValue = {
  gts: "https://gotosocial.org/ns#",
  QuoteRequest: "https://w3id.org/fep/044f#QuoteRequest",
  QuoteAuthorization: "https://w3id.org/fep/044f#QuoteAuthorization",
  quote: { "@id": "https://w3id.org/fep/044f#quote", "@type": "@id" },
  quoteAuthorization: {
    "@id": "https://w3id.org/fep/044f#quoteAuthorization",
    "@type": "@id",
  },
  quoteUri: "http://fedibird.com/ns#quoteUri",
  _misskey_quote: "https://misskey-hub.net/ns#_misskey_quote",
  interactionPolicy: { "@id": "gts:interactionPolicy", "@type": "@id" },
  canQuote: { "@id": "gts:canQuote", "@type": "@id" },
  automaticApproval: { "@id": "gts:automaticApproval", "@type": "@id" },
  manualApproval: { "@id": "gts:manualApproval", "@type": "@id" },
  interactingObject: { "@id": "gts:interactingObject", "@type": "@id" },
  interactionTarget: { "@id": "gts:interactionTarget", "@type": "@id" },
};

/** A quote as it is stored. An app gets more states, from who is blocked now. */
export type StoredQuoteState = Exclude<
  QuoteState,
  "blocked_account" | "blocked_domain" | "muted_account"
>;

interface Quote {
  /** The post that quotes, and its author. */
  readonly post: string;
  readonly actor: string;
  readonly quoted: string;
  /** The author of the quoted post. `null` when it is the owner, or not known. */
  readonly author: string | null;
  readonly state: StoredQuoteState;
  /** The `QuoteRequest` that the owner sent. */
  readonly request: string | null;
  /** The address of the permission, also while it is not checked. */
  readonly approval: string | null;
}

export type QuoteRow = {
  [K in keyof Quote]: Quote[K];
} & { readonly seq: number; readonly attempts: number };

/** The rules for a new post, as `interactionPolicy`. */
export function interactionPolicy(policy: QuotePolicy, iris: ActorIris): Json {
  const reader = {
    public: PUBLIC_AUDIENCE,
    followers: iris.followers,
    // As in Mastodon. An empty list would be the same as no policy at all.
    nobody: iris.id,
  }[policy];
  return { canQuote: { automaticApproval: [reader] } };
}

/** The fields of a post that quotes `iri`, for each kind of server. */
export const quoteFields = (iri: string): Json => ({
  quote: iri,
  quoteUri: iri,
  _misskey_quote: iri,
});

const asRecord = (value: JsonValue | undefined): Json | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;

function approvers(object: JsonValue | undefined, kind: string): string[] {
  const { canQuote } = asRecord(asRecord(object)?.interactionPolicy) ?? {};
  return [asRecord(canQuote)?.[kind]]
    .flat()
    .flatMap((value) => objectId(value) ?? []);
}

/** How an actor is related to the author of a post. */
export interface Reader {
  readonly actor: string;
  readonly isFollower: () => boolean;
  readonly isFollowed: () => boolean;
}

/** What a policy names, by Mastodon's name for it. The author needs no name. */
function groupOf(iri: string, author: string): string | null {
  if (iri === PUBLIC_AUDIENCE || iri === "as:Public" || iri === "Public") {
    return "public";
  }
  if (iri === author) return null;
  // The author's document is not at hand; this is the name on most servers.
  const [, name] = /\/(followers|following)\/?$/.exec(iri) ?? [];
  return (sameOrigin(iri, author) && name) || "unsupported_policy";
}

/** Who can quote a post that everyone can read, and whether `reader` can. */
export function quoteApproval(
  object: JsonValue | undefined,
  author: string,
  reader: Reader,
): BackendQuoteApproval {
  const names = (kind: string): string[] => [
    ...new Set(
      approvers(object, kind).flatMap((iri) => groupOf(iri, author) ?? []),
    ),
  ];
  const permits = (kind: string): boolean => {
    const groups = names(kind);
    return (
      approvers(object, kind).includes(reader.actor) ||
      groups.includes("public") ||
      (groups.includes("followers") && reader.isFollower()) ||
      (groups.includes("following") && reader.isFollowed())
    );
  };
  return {
    automatic: names("automaticApproval"),
    manual: names("manualApproval"),
    currentUser:
      reader.actor === author || permits("automaticApproval")
        ? "automatic"
        : permits("manualApproval")
          ? "manual"
          : asRecord(asRecord(object)?.interactionPolicy)?.canQuote
            ? "denied"
            : "unknown",
  };
}

/**
 * Whether the post asks for permission. Misskey and Pleroma do not: only
 * FEP-044f has the field `quote`.
 */
export const asksPermission = (post: Json): boolean =>
  objectId(post.quote) !== undefined;

/** What a `QuoteRequest` asks, or `null` when it is not one to answer. */
export function readQuoteRequest(activity: ActivityObject): {
  readonly id: string;
  readonly actor: string;
  readonly quoted: string;
  readonly post: string;
} | null {
  const { id, object } = activity;
  const instrument = activity.instrument as JsonValue | undefined;
  const actor = actorIri(activity.actor);
  const quoted = objectId(object);
  const post = objectId(instrument);
  if (typeof id !== "string" || !actor || !quoted || !post) return null;
  if (!sameOrigin(id, actor) || !sameOrigin(post, actor)) return null;
  const sent = asRecord(instrument);
  if (
    sent &&
    (quotedObjectIri(sent) !== quoted ||
      (actorIri(sent.attributedTo) ?? actor) !== actor)
  ) {
    return null;
  }
  return { id, actor, quoted, post };
}

/** The `QuoteAuthorization` of a permitted quote of one of the owner's posts. */
export const quoteAuthorization = (
  { post, quoted, approval }: Pick<QuoteRow, "post" | "quoted" | "approval">,
  owner: string,
): Json => ({
  id: approval,
  type: "QuoteAuthorization",
  attributedTo: owner,
  interactingObject: post,
  interactionTarget: quoted,
});

/** Whether a document from the quoted author's server permits this quote. */
export function permitsQuote(doc: unknown, row: QuoteRow): boolean {
  const record = asRecord(doc as JsonValue);
  const author = record && objectId(record.attributedTo);
  return (
    !!author &&
    [record.type].flat().includes("QuoteAuthorization") &&
    record.id === row.approval &&
    objectId(record.interactingObject) === row.post &&
    objectId(record.interactionTarget) === row.quoted &&
    (row.author === null
      ? sameOrigin(author, row.quoted)
      : author === row.author)
  );
}

export class ClientQuotes {
  readonly #sql: SqlStorage;

  /** The tables `inbox` and `outbox` must be there. */
  constructor(sql: SqlStorage) {
    this.#sql = sql;
    // Nothing proves who wrote a post before it arrives, so each actor that names
    // one has a row of its own, and none can stand in the way of the author.
    // `next_at` is there only while the alarm must check `approval`.
    sql.exec(
      `CREATE TABLE IF NOT EXISTS quote (
         seq INTEGER PRIMARY KEY AUTOINCREMENT, post TEXT NOT NULL,
         actor TEXT NOT NULL, quoted TEXT NOT NULL, author TEXT,
         state TEXT NOT NULL, request TEXT, approval TEXT,
         attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER,
         UNIQUE (post, actor))`,
    );
    // What the owner took back. The row in `quote` follows the post, which can
    // quote something else for a while, or be deleted and sent again.
    sql.exec(
      `CREATE TABLE IF NOT EXISTS quote_revoked (
         post TEXT NOT NULL, quoted TEXT NOT NULL,
         PRIMARY KEY (post, quoted)) WITHOUT ROWID`,
    );
    sql.exec(`CREATE INDEX IF NOT EXISTS idx_quote_quoted ON quote (quoted)`);
    sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_quote_approval ON quote (approval)
         WHERE approval IS NOT NULL`,
    );
    sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_quote_next_at ON quote (next_at)
         WHERE next_at IS NOT NULL`,
    );
  }

  #rows(where: string, ...params: (string | number)[]): QuoteRow[] {
    return this.#sql
      .exec<QuoteRow>(
        `SELECT seq, post, actor, quoted, author, state, request, approval, attempts
           FROM quote WHERE ${where}`,
        ...params,
      )
      .toArray();
  }

  /** The quote in a post by this actor. */
  of(post: string, actor: string): QuoteRow | undefined {
    return this.#rows(`post = ? AND actor = ?`, post, actor)[0];
  }

  /** The quote that this `QuoteRequest` of the owner is for. */
  requested(request: string): QuoteRow | undefined {
    return this.#rows(`request = ?`, request)[0];
  }

  /** Each quote that names this permission; anyone can name one. */
  withApproval(approval: string): QuoteRow[] {
    return this.#rows(`approval = ?`, approval);
  }

  /**
   * Store the quote in a post by this actor, in place of what is there for that
   * post. `check` has the alarm read the permission.
   */
  put(quote: Quote, { check = false } = {}): void {
    const { post, actor, quoted, author, state, request, approval } = quote;
    this.#sql.exec(
      `INSERT INTO quote
           (post, actor, quoted, author, state, request, approval, next_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (post, actor) DO UPDATE SET
           quoted = excluded.quoted,
           author = excluded.author, state = excluded.state,
           request = excluded.request, approval = excluded.approval,
           attempts = 0, next_at = excluded.next_at`,
      post,
      actor,
      quoted,
      author,
      state,
      request,
      approval,
      check ? Date.now() : null,
    );
  }

  /** Give a quote another state; no check waits any more. */
  settle(
    { seq }: Pick<QuoteRow, "seq">,
    state: StoredQuoteState,
    approval: string | null,
  ): void {
    this.#sql.exec(
      `UPDATE quote SET state = ?, approval = ?, next_at = NULL WHERE seq = ?`,
      state,
      approval,
      seq,
    );
  }

  /**
   * The owner takes the permission for this quote back, for ever. Each permission
   * that names these two posts ends, and is in the answer.
   */
  revoke({ post, quoted }: QuoteRow): QuoteRow[] {
    this.#sql.exec(
      `INSERT OR IGNORE INTO quote_revoked (post, quoted) VALUES (?, ?)`,
      post,
      quoted,
    );
    const ended = this.#rows(
      `post = ? AND quoted = ? AND state = 'accepted' AND approval IS NOT NULL`,
      post,
      quoted,
    );
    for (const row of ended) this.settle(row, "revoked", row.approval);
    return ended;
  }

  /** Whether the owner took the permission for this quote back. */
  isRevoked(post: string, quoted: string): boolean {
    return (
      this.#sql
        .exec<{ n: number }>(
          `SELECT EXISTS (SELECT 1 FROM quote_revoked
             WHERE post = ? AND quoted = ?) AS n`,
          post,
          quoted,
        )
        .one().n > 0
    );
  }

  /** The quotes whose permission the alarm must read now. */
  due(limit: number): QuoteRow[] {
    return this.#rows(
      `next_at <= ? ORDER BY next_at LIMIT ?`,
      Date.now(),
      limit,
    );
  }

  /** Read the permission again after `delay`, or never again. */
  retry({ seq, attempts }: QuoteRow, delay: number | null): void {
    this.#sql.exec(
      `UPDATE quote SET attempts = ?, next_at = ? WHERE seq = ?`,
      attempts + 1,
      delay === null ? null : Date.now() + delay,
      seq,
    );
  }

  /** How many held posts quote this one with permission. */
  count(quoted: string): number {
    return this.#sql
      .exec<{ n: number }>(
        `SELECT COUNT(DISTINCT post) AS n FROM quote
           WHERE quoted = ? AND state = 'accepted'`,
        quoted,
      )
      .one().n;
  }

  /** This post by `actor` quotes nothing any more. */
  forget(post: string, actor: string): void {
    this.#sql.exec(
      `DELETE FROM quote WHERE post = ? AND actor = ?`,
      post,
      actor,
    );
  }

  /** `actor` deleted this post. */
  onDeleted(post: string, actor: string): void {
    this.forget(post, actor);
    this.#sql.exec(
      `UPDATE quote SET state = 'deleted', next_at = NULL
         WHERE quoted = ?1 AND COALESCE(author, ?2) = ?2`,
      post,
      actor,
    );
  }

  /**
   * Put these fields into each stored version of a post by `author`, and take an
   * `undefined` one out. The text stays, so this makes no version of its own. A
   * version that would be too large for the inbox stays as it is.
   */
  patch(
    table: "inbox" | "outbox",
    iri: string,
    author: string,
    fields: Readonly<Record<string, JsonValue | undefined>>,
  ): void {
    // One version at a time: all of them can be too much for the memory.
    const rows = this.#sql
      .exec<{ seq: number }>(
        `SELECT seq FROM ${table}
           WHERE json_extract(json, '$.object.id') = ?
             AND json_extract(json, '$.type') IN ('Create', 'Update')`,
        iri,
      )
      .toArray();
    for (const { seq } of rows) {
      const stored = this.#sql
        .exec<{ json: string }>(`SELECT json FROM ${table} WHERE seq = ?`, seq)
        .one();
      const activity = JSON.parse(stored.json) as Json;
      if (actorIri(activity.actor) !== author) continue;
      // `JSON.stringify` leaves an `undefined` field out.
      const object = { ...(activity.object as Json), ...fields } as Json;
      const patched = { ...activity, object };
      const json = JSON.stringify(
        table === "outbox" ? withQuoteTerms(patched) : patched,
      );
      if (table === "inbox" && json.length > MAX_INBOX_BODY_BYTES) continue;
      this.#sql.exec(`UPDATE ${table} SET json = ? WHERE seq = ?`, json, seq);
    }
  }
}

/** An activity of the owner with the JSON-LD terms for a quote or a policy. */
export function withQuoteTerms(activity: Json): Json {
  const terms = JSON.stringify(QUOTE_TERMS);
  const context = [activity["@context"] ?? []].flat() as JsonValue[];
  return context.some((entry) => JSON.stringify(entry) === terms)
    ? activity
    : { ...activity, "@context": [...context, QUOTE_TERMS] };
}

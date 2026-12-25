/**
 * Typed post objects for `@dwk/activitypub` (fediverse interop phase 1, #274).
 *
 * The canonical owner-publish shape ({@link PostInput}) and the builders that
 * turn it into correctly-addressed ActivityStreams 2.0 `Note` / `Article` /
 * `Page` objects, plus the inbound classification helper that tags stored
 * activities with their object type and community audience. Content shaping is
 * what multi-platform interop actually needs — Pixelfed renders only posts
 * carrying media attachments, Lemmy expects titled `Page`s — so these builders
 * encode vocabulary (AS2 + the `toot:` extensions), never platform switches.
 *
 * Pure data: every function takes plain values and returns plain JSON, so this
 * module unit-tests without a Workers runtime.
 *
 * @see spec/fediverse-interop.md
 */

import type { QuotePolicy } from "@dwk/mastodon-api";

import {
  AS2_NS,
  PUBLIC_AUDIENCE,
  objectType,
  type ActivityObject,
  type ActorIris,
  type JsonValue,
} from "./as2.js";
import { pollFields } from "./client-polls.js";
import {
  interactionPolicy,
  QUOTE_TERMS,
  quoteFields,
} from "./client-quotes.js";

/** Attachment media kinds a post may carry (AS2 `Document` subtypes). */
export const ATTACHMENT_TYPES = [
  "Image",
  "Video",
  "Audio",
  "Document",
] as const;
export type AttachmentType = (typeof ATTACHMENT_TYPES)[number];

/** Post kinds and the AS2 object type each maps to. */
export const POST_KINDS = {
  note: "Note",
  article: "Article",
  page: "Page",
} as const;
export type PostKind = keyof typeof POST_KINDS;

/** Who can see a post, in Mastodon's terms. */
export const VISIBILITIES = [
  "public",
  "unlisted",
  "private",
  "direct",
] as const;
export type Visibility = (typeof VISIBILITIES)[number];

/** An account that a post mentions. */
export interface PostMention {
  /** The actor IRI. */
  readonly actor: string;
  /** The handle, `@user@host`. */
  readonly name: string;
}

/** One media attachment on a post. */
export interface PostAttachment {
  readonly type: AttachmentType;
  /** Where the media bytes live (the AP package never hosts blobs itself). */
  readonly url: string;
  /** e.g. `image/jpeg`. */
  readonly mediaType?: string;
  /** Alt text (AS2 `name`). Always supply it for images. */
  readonly name?: string;
  /** Blurhash placeholder (`toot:blurhash`), passed through when supplied. */
  readonly blurhash?: string;
  readonly width?: number;
  readonly height?: number;
  /**
   * The point that a cropped preview must show (`toot:focalPoint`), from -1 to 1
   * on each axis.
   */
  readonly focalPoint?: readonly [x: number, y: number];
}

/** The post that a post quotes. */
export interface PostQuote {
  /** The IRI of the AS2 object. */
  readonly object: string;
  /** The actor IRI of its author, whose permission the quote needs. */
  readonly author: string;
}

/** The poll of a post. */
export interface PostPoll {
  readonly options: readonly string[];
  /** Whether one person can choose more than one option. */
  readonly multiple: boolean;
  /** Nobody sees the votes for each option before the end. */
  readonly hideTotals: boolean;
  /** How long it is open, in seconds. */
  readonly expiresIn: number;
}

/**
 * The canonical publish shape accepted by `POST <actor>/publish` (and, later,
 * the micropub adapter and the `activitypub_publish` MCP tool). One input, one
 * vocabulary — the builders decide the AS2 shape.
 */
export interface PostInput {
  readonly kind: PostKind;
  /** Sanitized HTML body. Empty only when there are {@link attachments}. */
  readonly content: string;
  /** Title (AS2 `name`). REQUIRED when {@link kind} is `"page"`. */
  readonly name?: string;
  /** Content warning (AS2 `summary`). */
  readonly summary?: string;
  /** Marks attached media / content sensitive (`as:sensitive`). */
  readonly sensitive?: boolean;
  readonly attachments?: readonly PostAttachment[];
  /** IRI of the object this post replies to. */
  readonly inReplyTo?: string;
  /**
   * The post's original, human-facing URL (AS2 `url`) — e.g. the permalink of
   * the page it was syndicated from (POSSE), which fediverse clients link to.
   */
  readonly url?: string;
  /**
   * A `Group` actor IRI (community target, FEP-1b12). Emitted as `audience`
   * and added to `to`; delivery to the group's own inbox lands with phase 2
   * (#275) — until then the post still reaches followers and the public.
   */
  readonly audience?: string;
  /** Hashtags, with or without the leading `#`. */
  readonly tags?: readonly string[];
  /** Accounts the post mentions: addressed, tagged and delivered to. */
  readonly mentions?: readonly PostMention[];
  /**
   * Who can see the post. `"private"` is for followers, `"direct"` for the
   * mentioned accounts only. It derives the collections in `to` and `cc`; an
   * explicit `to` is then ignored, and `cc` names more actors.
   */
  readonly visibility?: Visibility;
  /** Advanced addressing override; replaces the derived `to` entirely. */
  readonly to?: readonly string[];
  /** Advanced addressing override — mentions / secondary audiences (`cc`). */
  readonly cc?: readonly string[];
  /**
   * Blind direct recipients (AS2 `bto`): actor IRIs each delivered to
   * individually and stripped from every delivered or served copy (AP §6.1).
   * A post carrying `bto` with no explicit `to`/`cc` derives **restricted**
   * (empty) addressing rather than the public default, so a contacts-only
   * post is expressed by `bto` alone (#496). Best-effort, honor-system
   * distribution: addressing is a delivery hint, not access control.
   */
  readonly bto?: readonly string[];
  /**
   * A poll (AS2 `Question`). Only a Mastodon app can send one:
   * {@link parseAppPost} reads it, and {@link parsePostInput} does not.
   */
  readonly poll?: PostPoll;
  /** As {@link poll}, only from an app. {@link content} has the link to it. */
  readonly quote?: PostQuote;
  /** Who can quote the post. As {@link poll}, only from an app. */
  readonly quotePolicy?: QuotePolicy;
  /**
   * ISO-8601 publish timestamp override. Defaults to `now`; used to backdate
   * backfilled historical content so it doesn't sort as newly posted (#451).
   */
  readonly published?: string;
}

/**
 * The `@context` published posts carry: AS2 plus the `toot:` extension terms
 * (`sensitive` is an AS2 extension property, `blurhash` is Mastodon's) so
 * consumers that compact against the context resolve both.
 */
export const POST_CONTEXT: readonly JsonValue[] = [
  AS2_NS,
  {
    toot: "http://joinmastodon.org/ns#",
    sensitive: "as:sensitive",
    blurhash: "toot:blurhash",
    votersCount: "toot:votersCount",
    focalPoint: { "@container": "@list", "@id": "toot:focalPoint" },
  },
  QUOTE_TERMS,
];

/** Result of {@link parsePostInput}: a validated input or a client-facing error. */
export type ParsedPostInput =
  | { readonly ok: true; readonly input: PostInput }
  | { readonly ok: false; readonly error: string };

const MAX_ATTACHMENTS = 16;
const MAX_TAGS = 32;
const MAX_MENTIONS = 32;

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function isAddressable(value: string): boolean {
  return value === PUBLIC_AUDIENCE || isHttpUrl(value);
}

/**
 * Whether `value` is a non-empty string `Date.parse` can interpret — the
 * shared validity check for a caller-supplied `published` override on both
 * the raw-AS2 and shaped-post publish paths (#451). Deliberately
 * `Date.parse`-permissive rather than a strict ISO-8601 validator (callers
 * are asked for ISO-8601 in error text, but e.g. `"2019"` or
 * `"March 1 2019"` also pass here) — every accepted value is renormalized to
 * canonical `xsd:dateTime` via `.toISOString()` before it's stored or
 * served, so looseness here never reaches the outbox unnormalized.
 */
export function isValidPublished(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !Number.isNaN(Date.parse(value))
  );
}

function optionalString(
  record: Record<string, unknown>,
  key: string,
): string | undefined | { error: string } {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    return { error: `\`${key}\` must be a non-empty string` };
  }
  return value;
}

function parseAttachment(
  value: unknown,
  index: number,
): PostAttachment | string {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return `attachments[${index}] must be an object`;
  }
  const record = value as Record<string, unknown>;
  const type = record.type;
  if (
    typeof type !== "string" ||
    !(ATTACHMENT_TYPES as readonly string[]).includes(type)
  ) {
    return `attachments[${index}].type must be one of ${ATTACHMENT_TYPES.join(", ")}`;
  }
  const url = record.url;
  if (typeof url !== "string" || !isHttpUrl(url)) {
    return `attachments[${index}].url must be an http(s) URL`;
  }
  const attachment: {
    type: AttachmentType;
    url: string;
    mediaType?: string;
    name?: string;
    blurhash?: string;
    width?: number;
    height?: number;
    focalPoint?: readonly [number, number];
  } = { type: type as AttachmentType, url };
  for (const key of ["mediaType", "name", "blurhash"] as const) {
    const parsed = optionalString(record, key);
    if (parsed && typeof parsed === "object") {
      return `attachments[${index}].${key} must be a non-empty string`;
    }
    if (parsed !== undefined) attachment[key] = parsed;
  }
  for (const key of ["width", "height"] as const) {
    const dim = record[key];
    if (dim === undefined) continue;
    if (typeof dim !== "number" || !Number.isInteger(dim) || dim <= 0) {
      return `attachments[${index}].${key} must be a positive integer`;
    }
    attachment[key] = dim;
  }
  const focus: unknown = record.focalPoint;
  if (focus !== undefined) {
    const isPoint =
      Array.isArray(focus) &&
      focus.length === 2 &&
      focus.every((n) => typeof n === "number" && Math.abs(n) <= 1);
    if (!isPoint) {
      return `attachments[${index}].focalPoint must be two numbers from -1 to 1`;
    }
    attachment.focalPoint = focus as unknown as readonly [number, number];
  }
  return attachment;
}

/**
 * The same for a post from a Mastodon app, which can have a poll, a quote and a
 * policy. The adapter made this body, so these are good.
 */
export function parseAppPost(value: unknown): ParsedPostInput {
  const parsed = parsePostInput(value);
  if (!parsed.ok) return parsed;
  const { poll, quote, quotePolicy } = value as Partial<PostInput>;
  return {
    ok: true,
    input: {
      ...parsed.input,
      ...(poll ? { poll } : {}),
      ...(quote ? { quote } : {}),
      ...(quotePolicy ? { quotePolicy } : {}),
    },
  };
}

/**
 * Validate an untrusted publish body into a {@link PostInput}. Returns a
 * client-facing error message (never throws) so the endpoint can answer 400
 * with a precise reason.
 */
export function parsePostInput(value: unknown): ParsedPostInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: "post must be a JSON object" };
  }
  const record = value as Record<string, unknown>;

  const kind = record.kind;
  if (typeof kind !== "string" || !(kind in POST_KINDS)) {
    return {
      ok: false,
      error: `\`kind\` must be one of ${Object.keys(POST_KINDS).join(", ")}`,
    };
  }
  const content = record.content;
  const hasAttachments =
    Array.isArray(record.attachments) && record.attachments.length > 0;
  if (typeof content !== "string" || (!content && !hasAttachments)) {
    return { ok: false, error: "`content` must be a non-empty string" };
  }

  const input: {
    kind: PostKind;
    content: string;
    name?: string;
    summary?: string;
    sensitive?: boolean;
    attachments?: PostAttachment[];
    inReplyTo?: string;
    url?: string;
    audience?: string;
    tags?: string[];
    mentions?: PostMention[];
    visibility?: Visibility;
    to?: string[];
    cc?: string[];
    bto?: string[];
    published?: string;
  } = { kind: kind as PostKind, content };

  for (const key of ["name", "summary"] as const) {
    const parsed = optionalString(record, key);
    if (parsed && typeof parsed === "object") {
      return { ok: false, error: parsed.error };
    }
    if (parsed !== undefined) input[key] = parsed;
  }
  if (input.kind === "page" && input.name === undefined) {
    return {
      ok: false,
      error: '`name` (title) is required when `kind` is "page"',
    };
  }

  if (record.sensitive !== undefined) {
    if (typeof record.sensitive !== "boolean") {
      return { ok: false, error: "`sensitive` must be a boolean" };
    }
    input.sensitive = record.sensitive;
  }

  if (record.published !== undefined) {
    const published = record.published;
    if (!isValidPublished(published)) {
      return {
        ok: false,
        error: "`published` must be a valid date-time (ISO-8601 recommended)",
      };
    }
    input.published = published;
  }

  for (const key of ["inReplyTo", "url", "audience"] as const) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !isHttpUrl(value)) {
      return { ok: false, error: `\`${key}\` must be an http(s) IRI` };
    }
    input[key] = value;
  }

  if (record.attachments !== undefined) {
    if (!Array.isArray(record.attachments)) {
      return { ok: false, error: "`attachments` must be an array" };
    }
    if (record.attachments.length > MAX_ATTACHMENTS) {
      return {
        ok: false,
        error: `\`attachments\` must have at most ${MAX_ATTACHMENTS} entries`,
      };
    }
    const attachments: PostAttachment[] = [];
    for (const [index, entry] of record.attachments.entries()) {
      const parsed = parseAttachment(entry, index);
      if (typeof parsed === "string") return { ok: false, error: parsed };
      attachments.push(parsed);
    }
    if (attachments.length > 0) input.attachments = attachments;
  }

  if (record.tags !== undefined) {
    if (
      !Array.isArray(record.tags) ||
      record.tags.some((t) => typeof t !== "string")
    ) {
      return { ok: false, error: "`tags` must be an array of strings" };
    }
    if (record.tags.length > MAX_TAGS) {
      return {
        ok: false,
        error: `\`tags\` must have at most ${MAX_TAGS} entries`,
      };
    }
    const tags = (record.tags as string[])
      .map((tag) => (tag.startsWith("#") ? tag.slice(1) : tag))
      .filter((tag) => tag.length > 0);
    if (tags.length > 0) input.tags = tags;
  }

  if (record.mentions !== undefined) {
    const value = record.mentions;
    const isMention = (entry: unknown): entry is PostMention => {
      const { actor, name } = (entry ?? {}) as Record<string, unknown>;
      return (
        typeof actor === "string" &&
        actor !== PUBLIC_AUDIENCE &&
        isHttpUrl(actor) &&
        typeof name === "string" &&
        name.length > 0
      );
    };
    if (!Array.isArray(value) || !value.every(isMention)) {
      return {
        ok: false,
        error: "`mentions` must be an array of { actor, name }",
      };
    }
    if (value.length > MAX_MENTIONS) {
      return {
        ok: false,
        error: `\`mentions\` must have at most ${MAX_MENTIONS} entries`,
      };
    }
    if (value.length > 0) input.mentions = value;
  }

  if (record.visibility !== undefined) {
    const visibility = VISIBILITIES.find((v) => v === record.visibility);
    if (!visibility) {
      return {
        ok: false,
        error: `\`visibility\` must be one of ${VISIBILITIES.join(", ")}`,
      };
    }
    // A community announces what it gets to all its members.
    if (
      input.audience &&
      (visibility === "private" || visibility === "direct")
    ) {
      return {
        ok: false,
        error: `a ${visibility} post cannot have an \`audience\``,
      };
    }
    input.visibility = visibility;
  }

  for (const key of ["to", "cc"] as const) {
    const value = record[key];
    if (value === undefined) continue;
    if (
      !Array.isArray(value) ||
      value.some((v) => typeof v !== "string" || !isAddressable(v))
    ) {
      return {
        ok: false,
        error: `\`${key}\` must be an array of IRIs (or the Public collection)`,
      };
    }
    if (value.length > 0) input[key] = value as string[];
  }

  if (record.bto !== undefined) {
    const value = record.bto;
    // A blind recipient is an actor to deliver to — the Public collection is
    // not deliverable, so unlike `to`/`cc` it is not addressable here (and
    // being an https URL itself, it must be excluded by name).
    if (
      !Array.isArray(value) ||
      value.some(
        (v) => typeof v !== "string" || v === PUBLIC_AUDIENCE || !isHttpUrl(v),
      )
    ) {
      return {
        ok: false,
        error: "`bto` must be an array of actor IRIs",
      };
    }
    if (value.length > 0) input.bto = value as string[];
  }

  return { ok: true, input };
}

/**
 * The `to`/`cc` a post derives when the input does not override them. A post
 * carrying `bto` derives **empty** defaults instead of the public ones: blind
 * recipients alone mean a restricted post, and implicitly adding `as:Public`
 * or the followers collection would silently publish it (#496). Explicit
 * `to`/`cc` overrides still win either way.
 *
 * With a `visibility`, only that decides about the public and the followers, so
 * that a post for a few accounts can never fall back to the public default.
 */
export function postAddressing(
  input: Pick<
    PostInput,
    "mentions" | "visibility" | "audience" | "to" | "cc" | "bto"
  >,
  iris: ActorIris,
): { to: readonly string[]; cc: readonly string[] } {
  const mentioned = (input.mentions ?? []).map(({ actor }) => actor);
  if (input.visibility) {
    const group = input.audience ? [input.audience] : [];
    const people = [...new Set([...mentioned, ...(input.cc ?? [])])].filter(
      (iri) => iri !== PUBLIC_AUDIENCE && iri !== iris.followers,
    );
    switch (input.visibility) {
      case "public":
        return {
          to: [...group, PUBLIC_AUDIENCE],
          cc: [iris.followers, ...people],
        };
      case "unlisted":
        return {
          to: [...group, iris.followers],
          cc: [PUBLIC_AUDIENCE, ...people],
        };
      case "private":
        return { to: [iris.followers], cc: people };
      case "direct":
        return { to: people, cc: [] };
    }
  }
  if (input.bto?.length) {
    return { to: input.to ?? [], cc: [...(input.cc ?? []), ...mentioned] };
  }
  const to =
    input.to ??
    (input.audience ? [input.audience, PUBLIC_AUDIENCE] : [PUBLIC_AUDIENCE]);
  const cc = [...(input.cc ?? [iris.followers]), ...mentioned];
  return { to, cc };
}

/** Identifiers the server mints for one published post. */
export interface PostIds {
  /** The `Create` activity IRI (server-assigned, under the outbox). */
  readonly activityId: string;
  /** The object IRI (server-assigned, under the activity). */
  readonly objectId: string;
  /** ISO-8601 publication timestamp. */
  readonly published: string;
}

/** Build the AS2 object (`Note`/`Article`/`Page`) for a validated post. */
export function buildPostObject(
  input: PostInput,
  iris: ActorIris,
  ids: PostIds,
): Record<string, JsonValue> {
  const { to, cc } = postAddressing(input, iris);
  const object: Record<string, JsonValue> = {
    id: ids.objectId,
    type: POST_KINDS[input.kind],
    attributedTo: iris.id,
    content: input.content,
    published: ids.published,
    to: to as JsonValue,
    cc: cc as JsonValue,
  };
  if (input.name !== undefined) object.name = input.name;
  if (input.summary !== undefined) object.summary = input.summary;
  if (input.sensitive !== undefined) object.sensitive = input.sensitive;
  if (input.inReplyTo !== undefined) object.inReplyTo = input.inReplyTo;
  if (input.url !== undefined) object.url = input.url;
  if (input.audience !== undefined) object.audience = input.audience;
  if (input.bto !== undefined) object.bto = input.bto as JsonValue;
  if (input.attachments !== undefined) {
    object.attachment = input.attachments.map((attachment) => {
      const entry: Record<string, JsonValue> = {
        type: attachment.type,
        url: attachment.url,
      };
      if (attachment.mediaType !== undefined) {
        entry.mediaType = attachment.mediaType;
      }
      if (attachment.name !== undefined) entry.name = attachment.name;
      if (attachment.blurhash !== undefined) {
        entry.blurhash = attachment.blurhash;
      }
      if (attachment.width !== undefined) entry.width = attachment.width;
      if (attachment.height !== undefined) entry.height = attachment.height;
      if (attachment.focalPoint !== undefined) {
        entry.focalPoint = attachment.focalPoint;
      }
      return entry;
    });
  }
  if (input.quote) Object.assign(object, quoteFields(input.quote.object));
  if (input.quotePolicy) {
    object.interactionPolicy = interactionPolicy(input.quotePolicy, iris);
  }
  if (input.poll !== undefined) {
    const { poll } = input;
    const endsAt = Date.parse(ids.published) + poll.expiresIn * 1000;
    object.type = "Question";
    Object.assign(object, pollFields(poll, new Date(endsAt).toISOString()));
  }
  if (input.tags !== undefined || input.mentions !== undefined) {
    object.tag = [
      ...(input.mentions ?? []).map(({ actor, name }) => ({
        type: "Mention",
        href: actor,
        name,
      })),
      ...(input.tags ?? []).map((tag) => ({
        type: "Hashtag",
        name: `#${tag}`,
      })),
    ];
  }
  return object;
}

/**
 * Build the complete `Create` activity for a validated post — the shape the
 * publish endpoint stores in the outbox and fans out to followers.
 */
export function buildPostActivity(
  input: PostInput,
  iris: ActorIris,
  ids: PostIds,
): Record<string, JsonValue> {
  const { to, cc } = postAddressing(input, iris);
  const activity: Record<string, JsonValue> = {
    "@context": POST_CONTEXT as JsonValue,
    id: ids.activityId,
    type: "Create",
    actor: iris.id,
    published: ids.published,
    to: to as JsonValue,
    cc: cc as JsonValue,
    object: buildPostObject(input, iris, ids),
  };
  if (input.audience !== undefined) activity.audience = input.audience;
  if (input.bto !== undefined) activity.bto = input.bto as JsonValue;
  return activity;
}

/**
 * Build a `Group`-authored `Announce` wrapping a member's activity (FEP-1b12
 * producer side, #376): a hosted community boosts everything a validated
 * member posts to its inbox, fanned out to the membership (`followers`) —
 * the "member-post → Announce" half of hosting a `Group` actor.
 */
export function buildAnnounceActivity(
  iris: ActorIris,
  id: string,
  published: string,
  inner: ActivityObject,
): Record<string, JsonValue> {
  return {
    "@context": AS2_NS,
    id,
    type: "Announce",
    actor: iris.id,
    published,
    to: [PUBLIC_AUDIENCE] as JsonValue,
    cc: [iris.followers] as JsonValue,
    object: inner as JsonValue,
  };
}

/** Classification of one stored inbound activity (nullable DO columns). */
export interface ActivityClassification {
  /** The embedded object's AS2 `type` (`Note`, `Page`, `Video`, …), if any. */
  readonly objectType?: string;
  /** The community (`Group`) audience the activity names, if any. */
  readonly audience?: string;
}

/**
 * The first IRI a value names, whether it is a string, an embedded object
 * (its `id` — AS2 lets `audience` carry a full `Group` object), or an array
 * of either.
 */
function firstIri(value: JsonValue | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const iri = firstIri(entry);
      if (iri !== undefined) return iri;
    }
    return undefined;
  }
  if (value && typeof value === "object") {
    const id = (value as Record<string, JsonValue>).id;
    if (typeof id === "string") return id;
  }
  return undefined;
}

/**
 * Classify an inbound activity for storage: the wrapped object's type and the
 * `audience` it names (on the activity, or on the embedded object). Pure
 * annotation — unknown shapes yield an empty classification, never an error,
 * preserving the inbox's liberal store-and-ignore behavior.
 */
export function classifyActivity(
  activity: ActivityObject,
): ActivityClassification {
  const classification: { objectType?: string; audience?: string } = {};
  const type = objectType(activity.object);
  if (type !== undefined) classification.objectType = type;

  let audience = firstIri(activity.audience);
  if (audience === undefined) {
    const inner = activity.object;
    if (inner && typeof inner === "object" && !Array.isArray(inner)) {
      audience = firstIri((inner as Record<string, JsonValue>).audience);
    }
  }
  if (audience !== undefined && audience !== PUBLIC_AUDIENCE) {
    classification.audience = audience;
  }
  return classification;
}

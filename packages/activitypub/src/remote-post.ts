/**
 * A post that another server describes, for the remote-interaction page: who
 * wrote it, who can see it, and its text in plain words.
 *
 * @see spec/packages/activitypub.md § Remote interactions
 */

import {
  objectId,
  PUBLIC_AUDIENCE,
  sameOrigin,
  type JsonValue,
} from "./as2.js";
import { addressees } from "./object.js";
import { classifyActivity } from "./objects.js";
import type { ObjectDocument } from "./remote-object.js";

/** What people write. Not an activity, a collection or a tombstone. */
const POST_TYPES: ReadonlySet<unknown> = new Set([
  "Note",
  "Article",
  "Page",
  "Question",
  "Event",
  "Image",
  "Audio",
  "Video",
]);

/** Types whose `summary` is a content warning, with or without `sensitive`. */
const SHORT_TYPES: ReadonlySet<unknown> = new Set(["Note", "Question"]);

const MAX_TEXT_LENGTH = 500;

/** A post, by its own server. */
export interface PostDocument {
  readonly id: string;
  readonly author: string;
  /** The community that the post is in. */
  readonly audience?: string;
  /**
   * `"private"` only for the owner's own post for the followers. Any other post
   * that is not for the public is `"direct"`.
   */
  readonly widest: "public" | "unlisted" | "private" | "direct";
  /** The content warning, or `undefined` when it has none. */
  readonly warning?: string;
  /** The start of the text, one entry for each line. */
  readonly lines: readonly string[];
  readonly isPoll: boolean;
  /** The accounts that it mentions: `@user@host`, and their ids. */
  readonly mentions: readonly {
    readonly handle: string;
    readonly id: string;
  }[];
}

/**
 * The post in `doc`, or `null` when it is something else. `followers` is the
 * owner's own collection, for a post of the owner: never for another one, which
 * could name that collection without being for it.
 */
export function toPost(
  doc: ObjectDocument,
  followers?: string,
): PostDocument | null {
  const types = Array.isArray(doc.type) ? doc.type : [doc.type];
  if (!types.some((type) => POST_TYPES.has(type))) return null;
  const authors = Array.isArray(doc.attributedTo)
    ? doc.attributedTo
    : [doc.attributedTo];
  const author = authors
    .map((value) => objectId(value as JsonValue | undefined))
    // A server can speak only for its own accounts.
    .find((id) => id !== undefined && sameOrigin(id, doc.id));
  if (!author) return null;
  const record = {
    ...doc,
    to: fullIris(doc.to),
    cc: fullIris(doc.cc),
    audience: fullIris(doc.audience),
  } as Record<string, JsonValue>;
  const to = addressees({ to: record.to ?? null });
  const everyone = addressees(record);
  const { audience } = classifyActivity({ type: "Create", object: record });
  // On an `Article`, say, `summary` is only a summary when it is not marked.
  const isWarning =
    doc.sensitive === true || types.some((type) => SHORT_TYPES.has(type));
  const warning =
    isWarning && typeof doc.summary === "string"
      ? htmlToLines(doc.summary).join(" ")
      : "";
  return {
    id: doc.id,
    author,
    ...(audience ? { audience } : {}),
    widest: to.has(PUBLIC_AUDIENCE)
      ? "public"
      : everyone.has(PUBLIC_AUDIENCE)
        ? "unlisted"
        : followers !== undefined && everyone.has(followers)
          ? "private"
          : "direct",
    ...(warning ? { warning } : {}),
    lines: htmlToLines(
      [doc.name, doc.content]
        .filter((part) => typeof part === "string")
        .join("<br>"),
    ),
    isPoll: types.includes("Question"),
    mentions: (Array.isArray(doc.tag) ? doc.tag : [doc.tag]).flatMap(
      (tag: unknown) => {
        const { type, name, href } = (tag ?? {}) as Record<string, unknown>;
        return type === "Mention" &&
          typeof name === "string" &&
          /^@[^\s@]+@[^\s@]+$/.test(name) &&
          typeof href === "string"
          ? [{ handle: name, id: href }]
          : [];
      },
    ),
  };
}

/** An addressing field, with the short names of the Public collection expanded. */
function fullIris(value: unknown): unknown[] {
  return (Array.isArray(value) ? value : [value])
    .filter((entry) => entry !== undefined)
    .map((entry: unknown) =>
      entry === "as:Public" || entry === "Public" ? PUBLIC_AUDIENCE : entry,
    );
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/**
 * The words of an HTML text, cut to a readable length. Only for display: the
 * result can hold `<` and `&`, so the caller still escapes it.
 */
export function htmlToLines(html: string): string[] {
  const [first = "", ...rest] = html.slice(0, 50_000).split("<");
  const text = rest.reduce((before, part) => {
    const end = part.indexOf(">");
    const isBreak = /^(?:br|\/?(?:p|div|li|h[1-6]|blockquote))\b/i.test(part);
    return (
      before + (isBreak ? "\n" : "") + (end < 0 ? "" : part.slice(end + 1))
    );
  }, first);
  const words = [
    ...text.replace(
      /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi,
      (entity, decimal?: string, hex?: string, name?: string) => {
        if (name) return ENTITIES[name.toLowerCase()] ?? entity;
        const point = decimal ? Number(decimal) : parseInt(hex!, 16);
        return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
      },
    ),
  ];
  const cut =
    words.length > MAX_TEXT_LENGTH
      ? `${words.slice(0, MAX_TEXT_LENGTH).join("")}…`
      : words.join("");
  return cut
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

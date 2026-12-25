/**
 * `@dwk/mf2` — `h-entry` / `h-card` microformats extraction.
 *
 * Extracts a document's [microformats2](https://microformats.org/wiki/h-entry)
 * `h-entry` items (usually inside an `h-feed`) into JF2 `entry` objects, using
 * the runtime's built-in streaming `HTMLRewriter` rather than a regex or a
 * bundled parser (zero script-size cost; see
 * `spec/non-functional-requirements.md`). Because `HTMLRewriter` is a runtime
 * global, this parser is async and exercised under the Workers test pool.
 *
 * It is a pragmatic extractor of the common `h-entry` properties — `u-url`,
 * `p-name`, `e-content` (plain text **and** inner HTML), `dt-published`,
 * `p-author` / nested `h-card`, `u-photo`, `p-category`, and the
 * response-post URLs `u-in-reply-to`, `u-like-of`, `u-repost-of`,
 * `u-bookmark-of` — not a full mf2 engine. Extracted from `@dwk/microsub`'s
 * `hfeed.ts` so `@dwk/webmention` can share it (issue #412).
 *
 * @packageDocumentation
 */

import { decodeEntities } from "./entities.js";
import { fnv1aBase36 } from "./jf2.js";
import type { Jf2Author, Jf2Content, Jf2Entry } from "./jf2.js";
import { atElementEnd, scan, VOID_ELEMENTS } from "./elements.js";

interface MutableCard {
  name?: string;
  url?: string;
  photo?: string;
}

interface MutableEntry {
  url?: string;
  name?: string;
  /** `e-content` text. */
  content?: string;
  /** `p-summary` text, for an entry that has no content. */
  summary?: string;
  /** `e-content` inner HTML, reconstructed from the stream. Unsanitized. */
  contentHtml?: string;
  published?: string;
  photo: string[];
  category: string[];
  inReplyTo?: string;
  likeOf?: string;
  repostOf?: string;
  bookmarkOf?: string;
  author?: MutableCard;
  /** Whether the author has the `p-author` class, and is not a bare `h-card`. */
  authorIsExplicit?: boolean;
}

type PropFormat = "p" | "u" | "e" | "dt";

interface Prop {
  readonly name: string;
  readonly format: PropFormat;
}

/**
 * The microformat that properties belong to: the innermost open root. A root
 * other than `h-entry`/`h-card` (an `h-cite` reply context, say) gets a card of
 * its own, so that its name and URL never become those of the entry around it.
 */
interface Scope {
  readonly kind: "entry" | "card" | "other";
  readonly target: MutableEntry | MutableCard;
}

interface PropFrame extends Prop {
  readonly target: MutableEntry | MutableCard;
  buf: string;
  /** Reconstructed inner HTML — only accumulated for `e-*` frames. */
  html: string;
}

/**
 * Cap on the text, and on the inner HTML, captured per property. The extractor takes
 * arbitrary (attacker-supplied) pages, so an enormous `e-content`, or many
 * nested properties, must not balloon memory — consumers truncate far below this anyway.
 */
const MAX_CAPTURED = 65536;

/** The same for all properties of a document together, in characters. */
const MAX_CAPTURED_TOTAL = 8 * 1024 * 1024;

/** The longest URL or date that a property can have. */
const MAX_ATTRIBUTE_VALUE = 8192;

/** How many photos, and how many categories, an entry can have. */
const MAX_VALUES = 100;

/** How many properties can be open at one point of the document. */
const MAX_OPEN_PROPERTIES = 32;

/**
 * How deep the elements that matter can nest. The extractor looks through all
 * open ones at each tag. It stops reading where a document goes past this.
 */
const MAX_OPEN_ELEMENTS = 512;

/** The properties that the extractor reads. */
const PROPERTY_NAMES: ReadonlySet<string> = new Set([
  "author",
  "bookmark-of",
  "category",
  "content",
  "in-reply-to",
  "like-of",
  "name",
  "photo",
  "published",
  "repost-of",
  "summary",
  "url",
]);

/** Elements whose text is not part of a property's plain text. */
const TEXTLESS_ELEMENTS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "template",
]);

/**
 * The microformats2 roots. A fixed list, because utility classes such as
 * `h-full` and `h-auto` look the same.
 * https://microformats.org/wiki/microformats2#v2_vocabularies
 */
const ROOT_CLASSES: ReadonlySet<string> = new Set([
  "h-adr",
  "h-app",
  "h-card",
  "h-cite",
  "h-entry",
  "h-event",
  "h-feed",
  "h-geo",
  "h-item",
  "h-listing",
  "h-product",
  "h-recipe",
  "h-resume",
  "h-review",
  "h-review-aggregate",
]);

/**
 * HTML lets an author omit some end tags, and `HTMLRewriter` does not add them.
 * These are the open elements that a start tag closes, in the same list or
 * table. https://html.spec.whatwg.org/multipage/syntax.html#optional-tags
 */
const CLOSED_BY: ReadonlyMap<string, readonly string[]> = new Map([
  ["li", ["li"]],
  ["dt", ["dt", "dd"]],
  ["dd", ["dt", "dd"]],
  ["td", ["td", "th"]],
  ["th", ["td", "th"]],
  ["tr", ["tr", "td", "th"]],
]);

/** The elements that hold the ones above. */
const CONTAINERS: ReadonlySet<string> = new Set([
  "dl",
  "menu",
  "ol",
  "table",
  "ul",
]);

/** The start tags that close an open `p`. */
const CLOSES_PARAGRAPH: ReadonlySet<string> = new Set(
  (
    "address article aside blockquote dd details dialog div dl dt fieldset " +
    "figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li main " +
    "menu nav ol p pre search section table ul"
  ).split(" "),
);

/** An open element that has something to do when it closes. */
interface OpenElement {
  readonly tagName: string;
  /** How many lists and tables were open around it. */
  readonly depth: number;
  readonly close: () => void;
}

function classes(value: string | null): string[] {
  return value === null ? [] : value.trim().split(/\s+/).filter(Boolean);
}

function absolute(href: string, base: string): string {
  try {
    return new URL(href, base).toString();
  } catch {
    return href;
  }
}

/** Every `(p|u|e|dt)-name` microformats class on an element. */
function propertyClasses(classList: string[]): Prop[] {
  return classList.flatMap((cls) => {
    const match = /^(p|u|e|dt)-(.+)$/.exec(cls);
    return match
      ? [{ name: match[2] as string, format: match[1] as PropFormat }]
      : [];
  });
}

/** Whether an element has a microformats root class. */
function isRoot(classList: string[]): boolean {
  return classList.some((cls) => ROOT_CLASSES.has(cls));
}

/** The URL that an element itself has, as `u-*` parsing takes it. */
function ownUrl(el: Element): string | undefined {
  const raw =
    el.getAttribute("href") ??
    el.getAttribute("src") ??
    el.getAttribute("data") ??
    el.getAttribute("poster");
  return raw === null ? undefined : decodeEntities(raw);
}

/** Encode a decoded attribute value for serialization. */
function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;");
}

/**
 * Serialize an element's start tag. Attribute values arrive raw (entities as
 * written), so they are decoded before re-encoding — escaping the raw value
 * directly would double-escape `&amp;` into `&amp;amp;`.
 */
function serializeStartTag(el: Element, tagName: string): string {
  let out = `<${tagName}`;
  for (const [name, value] of el.attributes) {
    out += ` ${name}="${escapeAttribute(decodeEntities(value ?? ""))}"`;
  }
  return out + ">";
}

function commitEntry(entry: MutableEntry, baseUrl: string): Jf2Entry {
  const url = entry.url ? absolute(entry.url, baseUrl) : undefined;
  const text = entry.content ?? (entry.contentHtml ? undefined : entry.summary);
  const content: Jf2Content | undefined =
    text || entry.contentHtml
      ? {
          ...(entry.contentHtml ? { html: entry.contentHtml } : {}),
          ...(text ? { text } : {}),
        }
      : undefined;
  const author: Jf2Author | undefined = entry.author
    ? (() => {
        const card: Jf2Author = {
          type: "card",
          ...(entry.author.name ? { name: entry.author.name } : {}),
          ...(entry.author.url
            ? { url: absolute(entry.author.url, baseUrl) }
            : {}),
          ...(entry.author.photo
            ? { photo: absolute(entry.author.photo, baseUrl) }
            : {}),
        };
        return card.name || card.url || card.photo ? card : undefined;
      })()
    : undefined;
  const id = url ?? fnv1aBase36(`${entry.name ?? ""}${text ?? ""}`);

  const out: Record<string, unknown> = { type: "entry", _id: id };
  if (url) out.url = url;
  if (entry.published) out.published = entry.published;
  if (entry.name) out.name = entry.name;
  if (content) out.content = content;
  if (author) out.author = author;
  if (entry.category.length > 0) out.category = entry.category;
  if (entry.photo.length > 0)
    out.photo = entry.photo.map((p) => absolute(p, baseUrl));
  if (entry.inReplyTo) out["in-reply-to"] = absolute(entry.inReplyTo, baseUrl);
  if (entry.likeOf) out["like-of"] = absolute(entry.likeOf, baseUrl);
  if (entry.repostOf) out["repost-of"] = absolute(entry.repostOf, baseUrl);
  if (entry.bookmarkOf)
    out["bookmark-of"] = absolute(entry.bookmarkOf, baseUrl);
  return out as unknown as Jf2Entry;
}

/**
 * Extract JF2 entries from an HTML document's `h-entry` microformats. Entries
 * are returned in document order. Returns `[]` when the document has none.
 */
export async function parseHEntries(
  html: string,
  baseUrl: string,
): Promise<Jf2Entry[]> {
  if (html === "") return [];

  const entries: Jf2Entry[] = [];
  const scopes: Scope[] = [];
  const propStack: PropFrame[] = [];
  /** How many script-like elements are open. */
  let textless = 0;
  const openElements: OpenElement[] = [];
  /** How many lists and tables are open. */
  let depth = 0;
  /** Set where the document is past a limit: nothing after it is read. */
  let stopped = false;
  let captured = 0;

  /** Add `value` to what `frame` captures, up to the limits. */
  const capture = (
    frame: PropFrame,
    kind: "buf" | "html",
    value: string,
  ): void => {
    const part = value.slice(0, MAX_CAPTURED - frame[kind].length);
    frame[kind] += part;
    captured += part.length;
    if (captured > MAX_CAPTURED_TOTAL) stopped = true;
  };

  /** Close the open element at `index`, and all that are inside it. */
  const closeFrom = (index: number): void => {
    for (const element of openElements.splice(index).reverse()) {
      element.close();
    }
  };

  /** Close the elements whose end tag this start tag lets the author omit. */
  const closeImplied = (tagName: string): void => {
    const closes = CLOSED_BY.get(tagName) ?? [];
    const index = openElements.findIndex(
      (open) =>
        (open.tagName === "p" && CLOSES_PARAGRAPH.has(tagName)) ||
        (open.depth === depth && closes.includes(open.tagName)),
    );
    if (index !== -1) closeFrom(index);
  };

  const top = <T>(arr: T[]): T | undefined => arr[arr.length - 1];

  const rewriter = new HTMLRewriter().on("*", {
    element(el) {
      if (stopped) return;
      if (openElements.length >= MAX_OPEN_ELEMENTS) {
        stopped = true;
        return;
      }
      const classList = classes(el.getAttribute("class"));
      const tagName = el.tagName;
      const isVoid = VOID_ELEMENTS.has(tagName);
      closeImplied(tagName);
      // Deferred work for this element's end tag, registered once at the end
      // (`HTMLRewriter` supports a single end-tag handler per element, and
      // void elements have no end tag at all).
      const endActions: Array<() => void> = [];

      // Capture this element's markup into any `e-*` property currently being
      // collected. The element that *opens* a frame is not part of its own
      // inner HTML, so this runs before any frame is pushed below.
      const markup = propStack.filter(hasMarkup);
      if (markup.length > 0) {
        const start = serializeStartTag(el, tagName);
        // A tag goes in whole or not at all.
        const capturing = markup.filter(
          (frame) => frame.html.length + start.length <= MAX_CAPTURED,
        );
        for (const frame of capturing) capture(frame, "html", start);
        if (!isVoid && capturing.length > 0) {
          endActions.push(() => {
            // Always: what has a start tag gets its end tag.
            for (const frame of capturing) frame.html += `</${tagName}>`;
          });
        }
      }

      if (TEXTLESS_ELEMENTS.has(tagName)) {
        textless += 1;
        endActions.push(() => {
          textless -= 1;
        });
      }

      const elementDepth = depth;
      if (CONTAINERS.has(tagName)) {
        depth += 1;
        endActions.push(() => {
          depth = elementDepth;
        });
      }

      const props = propertyClasses(classList);
      const parent = top(scopes);

      /**
       * Open a nested root. Its properties are its own; what the parent gets is
       * its URL for a `u-*` property and its name for a `p-*` one, as the
       * parsing rules say. A root that names no URL gives that of its element:
       * `<a class="u-in-reply-to h-cite" href="…">`.
       */
      const openRoot = (scope: Scope, close?: () => void): void => {
        const url = ownUrl(el);
        scopes.push(scope);
        endActions.push(() => {
          scopes.pop();
          close?.();
          if (parent === undefined) return;
          for (const prop of props) {
            const value =
              prop.format === "u"
                ? (scope.target.url ?? url)
                : scope.target.name;
            if (value !== undefined) assignProperty(prop, parent.target, value);
          }
        });
      };

      // Root/property scopes this element opens.
      const openScopes = (): void => {
        if (classList.includes("h-entry") && !isVoid) {
          const entry: MutableEntry = { photo: [], category: [] };
          openRoot({ kind: "entry", target: entry }, () => {
            entries.push(commitEntry(entry, baseUrl));
          });
          return;
        }

        if (isRoot(classList) && !isVoid) {
          const card: MutableCard = {};
          const isCard = classList.includes("h-card");
          if (isCard && parent?.kind === "entry") {
            setAuthor(parent.target as MutableEntry, card);
          }
          openRoot({ kind: isCard ? "card" : "other", target: card });
          return;
        }

        if (parent === undefined) return;
        const seen = new Set<string>();
        for (const prop of props) {
          const key = `${prop.format}-${prop.name}`;
          if (!PROPERTY_NAMES.has(prop.name) || seen.has(key)) continue;
          seen.add(key);
          openProperty(prop, parent.target);
        }
      };

      /**
       * The author of an entry is its first `p-author`. Without one, it is the
       * first bare `h-card`, but not a person that the content mentions, nor
       * one with another property, such as a person tag.
       */
      const setAuthor = (entry: MutableEntry, card: MutableCard): void => {
        if (props.some(({ name }) => name === "author")) {
          if (entry.authorIsExplicit) return;
          entry.author = card;
          entry.authorIsExplicit = true;
        } else if (
          props.length === 0 &&
          !propStack.some(
            (open) => open.target === entry && open.format === "e",
          )
        ) {
          entry.author ??= card;
        }
      };

      const openProperty = (
        prop: Prop,
        target: MutableEntry | MutableCard,
      ): void => {
        // u-* and dt-* take their value from an attribute when present; that
        // value is committed immediately, so no text capture (or end tag) is
        // needed. Attribute values arrive raw, so they are decoded here — a
        // `u-in-reply-to` href of `…?a=1&amp;b=2` must yield `…?a=1&b=2`.
        if (prop.format === "u") {
          const url = ownUrl(el);
          if (url !== undefined) {
            assignProperty(prop, target, url);
            return;
          }
        } else if (prop.format === "dt") {
          const attr = el.getAttribute("datetime") ?? el.getAttribute("value");
          if (attr !== null) {
            assignProperty(prop, target, decodeEntities(attr));
            return;
          }
        }

        // Text-valued property: a void element has no text to capture.
        if (isVoid || propStack.length >= MAX_OPEN_PROPERTIES) return;

        propStack.push({ ...prop, target, buf: "", html: "" });
        endActions.push(() => {
          const finished = propStack.pop();
          if (finished) commitFrame(finished);
        });
      };
      openScopes();

      if (endActions.length > 0) {
        const element: OpenElement = {
          tagName,
          depth: elementDepth,
          close: () => {
            for (const action of endActions) action();
          },
        };
        openElements.push(element);
        atElementEnd(el, () => {
          // Not there when a later start tag closed it already.
          const index = openElements.lastIndexOf(element);
          if (index !== -1) closeFrom(index);
        });
      }
    },
    text(chunk) {
      if (stopped || chunk.text === "") return;
      // Text belongs to every open property: a `p-category` hashtag inside
      // `e-content` is part of both. Chunks arrive as written (entities are NOT
      // decoded), so they are appended to the HTML capture verbatim — already
      // valid HTML text.
      for (const open of propStack) {
        if (textless === 0) capture(open, "buf", chunk.text);
        if (hasMarkup(open)) capture(open, "html", chunk.text);
      }
    },
  });

  await scan(rewriter, html);
  return entries;
}

/** Whether a property also takes its inner HTML: only the content uses that. */
function hasMarkup({ format, name }: Prop): boolean {
  return format === "e" && name === "content";
}

/**
 * Commit a text-collecting frame's value(s) onto its target at its end tag.
 * Text chunks accrue raw; decoding happens once here, on the whole buffer, so
 * an entity split across two chunks still decodes. The HTML capture stays
 * encoded as written — it is HTML, not plain text.
 */
function commitFrame(frame: PropFrame): void {
  const text = decodeEntities(frame.buf).trim();
  // `e-content` commits both the text and the captured inner HTML; the first
  // content value on an entry wins, matching the plain-text properties below.
  if (
    frame.format === "e" &&
    frame.name === "content" &&
    !isCard(frame.target)
  ) {
    const entry = frame.target;
    if (entry.content === undefined && entry.contentHtml === undefined) {
      const html = frame.html.trim();
      if (text !== "") entry.content = text;
      if (html !== "") entry.contentHtml = html;
    }
    return;
  }
  assignProperty(frame, frame.target, text);
}

/** Write a resolved property value onto its target entry or card. */
function assignProperty(
  prop: Prop,
  target: MutableEntry | MutableCard,
  value: string,
): void {
  if (value === "") return;
  if (
    (prop.format === "u" || prop.format === "dt") &&
    value.length > MAX_ATTRIBUTE_VALUE
  ) {
    return;
  }
  // Card target (author).
  if (isCard(target)) {
    if (prop.name === "name" && target.name === undefined) target.name = value;
    else if (prop.name === "url" && target.url === undefined)
      target.url = value;
    else if (prop.name === "photo" && target.photo === undefined)
      target.photo = value;
    return;
  }
  // Entry target.
  switch (prop.name) {
    case "url":
      target.url ??= value;
      break;
    case "name":
      target.name ??= value;
      break;
    case "content":
      target.content ??= value;
      break;
    case "summary":
      target.summary ??= value;
      break;
    case "published":
      target.published ??= value;
      break;
    case "photo":
      if (target.photo.length < MAX_VALUES) target.photo.push(value);
      break;
    case "category":
      if (target.category.length < MAX_VALUES) target.category.push(value);
      break;
    case "in-reply-to":
      target.inReplyTo ??= value;
      break;
    case "like-of":
      target.likeOf ??= value;
      break;
    case "repost-of":
      target.repostOf ??= value;
      break;
    case "bookmark-of":
      target.bookmarkOf ??= value;
      break;
    default:
      break;
  }
}

function isCard(target: MutableEntry | MutableCard): target is MutableCard {
  return !("photo" in target && Array.isArray((target as MutableEntry).photo));
}

/**
 * `@dwk/microsub` — make the entries of a feed safe to show.
 *
 * Each source is untrusted third-party text, and its entries go to storage, to
 * readers and to the `microsub_get_timeline` MCP tool. So every entry that
 * discovery and polling return passes here: HTML is reduced to the allowlist that
 * `@dwk/webmention` uses too (`sanitizeHtml`), and only `http(s)` links stay. The
 * `name`, the `summary` and `content.text` are plain text, in which a `<` is a `<`.
 *
 * @packageDocumentation
 */

import { decodeEntities, sanitizeHtml } from "@dwk/mf2";

import { defined, type FeedEntry, type Jf2Entry } from "./jf2.js";

/** The entry fields that hold one link. */
const LINKS = [
  "url",
  "in-reply-to",
  "like-of",
  "repost-of",
  "bookmark-of",
] as const;

/** Clean the entries of a source; a relative link in their HTML gets `baseUrl`. */
export function cleanEntries(
  entries: readonly FeedEntry[],
  baseUrl: string,
): Promise<Jf2Entry[]> {
  return Promise.all(entries.map((entry) => cleanEntry(entry, baseUrl)));
}

async function cleanEntry(
  entry: FeedEntry,
  baseUrl: string,
): Promise<Jf2Entry> {
  const { content, summary, summaryIsHtml, author, photo, ...rest } = entry;
  const clean: Record<string, unknown> = { ...rest };
  for (const key of LINKS) {
    clean[key] = webLink(rest[key], baseUrl);
  }
  const html = content?.html && (await cleanHtml(content.html, baseUrl));
  if (html || content?.text) {
    clean.content = {
      ...(html ? { html } : {}),
      ...(content?.text ? { text: content.text } : {}),
    };
  }
  const short =
    summary && summaryIsHtml
      ? plainText(await cleanHtml(summary, baseUrl))
      : summary;
  if (short) clean.summary = short;
  if (author) {
    clean.author = defined({
      ...author,
      url: webLink(author.url, baseUrl),
      photo: webLink(author.photo, baseUrl),
    });
  }
  const photos = photo?.flatMap((value) => webLink(value, baseUrl) ?? []);
  if (photos?.length) clean.photo = photos;
  return defined(clean) as unknown as Jf2Entry;
}

/** The safe part of `html`; nothing when it cannot be read. */
async function cleanHtml(html: string, baseUrl: string): Promise<string> {
  try {
    return await sanitizeHtml(html, { baseUrl });
  } catch {
    return "";
  }
}

/** The text of HTML from {@link cleanHtml}, in which each `<` begins a tag. */
function plainText(html: string): string {
  const lines = html.replace(/<br>|<\/(?:p|li|blockquote|pre)>/g, "\n");
  const [first = "", ...parts] = lines.split("<");
  const rest = parts.map((part) => part.slice(part.indexOf(">") + 1));
  return decodeEntities(first + rest.join("")).trim();
}

/** `value` when it is an `http(s)` link; a relative one is resolved. */
function webLink(
  value: string | undefined,
  baseUrl: string,
): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value, baseUrl);
    if (!/^https?:$/.test(url.protocol)) return undefined;
    return URL.canParse(value) ? value : url.href;
  } catch {
    return undefined;
  }
}

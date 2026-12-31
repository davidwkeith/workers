/**
 * `@dwk/microsub` — make the entries of a feed safe to show.
 *
 * Each source is untrusted third-party text, and its entries go to storage, to
 * readers and to the `microsub_get_timeline` MCP tool. So every entry that
 * discovery and polling return passes here: HTML is reduced to the allowlist that
 * `@dwk/webmention` uses too (`sanitizeHtml`), and only `http(s)` links stay.
 *
 * @packageDocumentation
 */

import { sanitizeHtml } from "@dwk/mf2";

import { defined, type Jf2Entry } from "./jf2.js";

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
  entries: readonly Jf2Entry[],
  baseUrl: string,
): Promise<Jf2Entry[]> {
  return Promise.all(entries.map((entry) => cleanEntry(entry, baseUrl)));
}

async function cleanEntry(entry: Jf2Entry, baseUrl: string): Promise<Jf2Entry> {
  const { content, summary, author, photo, ...rest } = entry;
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
  // RSS puts HTML here, and the other formats plain text.
  const short = summary?.includes("<")
    ? await cleanHtml(summary, baseUrl)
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

/**
 * Which posts have a link to an address, for the link timeline. Over plain data,
 * like the hashtags in `hashtag.ts`; there is no index of the links.
 *
 * @see spec/packages/activitypub.md § Public and hashtag timelines
 */

import { objectType, type JsonValue } from "./as2.js";

/** One form for an address, without its fragment; `null` for no web address. */
function linkKey(address: string): string | null {
  if (!/^https?:/i.test(address) || !URL.canParse(address)) return null;
  const url = new URL(address);
  url.hash = "";
  return url.href;
}

/**
 * A text that the stored JSON of each post with this link has: the address up to
 * its first `&`, which is `&amp;` in HTML, without the parts that can differ.
 */
export const linkText = (link: string): string =>
  link.replace(/^https?:\/\//i, "").replace(/\/?([#&].*)?$/s, "");

/** Whether the text of a post, or a `Link` attached to it, goes to this address. */
export function hasLink(
  { content, attachment }: Readonly<Record<string, JsonValue>>,
  link: string,
): boolean {
  const wanted = linkKey(link);
  if (wanted === null) return false;
  const anchors =
    typeof content === "string"
      ? [...content.matchAll(/<a\s[^<>]*?href=(?:"([^"]*)"|'([^']*)')/gi)].map(
          ([, double, single]) =>
            (double ?? single ?? "").replaceAll("&amp;", "&"),
        )
      : [];
  const attached = (
    Array.isArray(attachment) ? attachment : [attachment]
  ).flatMap((item) => {
    if (objectType(item) !== "Link") return [];
    const { href } = item as Record<string, JsonValue>;
    return typeof href === "string" ? [href] : [];
  });
  return [...anchors, ...attached].some((each) => linkKey(each) === wanted);
}

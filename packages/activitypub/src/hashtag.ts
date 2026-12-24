/**
 * How the actor's Durable Object finds the posts of a hashtag, over plain data:
 * the form in which its index (`post_tag`) keeps the tags of a post.
 *
 * @see spec/packages/activitypub.md § Public and hashtag timelines
 */

import type { JsonValue } from "./as2.js";

/** Most hashtags of one post in the index. A peer chooses how many it sends. */
const MAX_INDEXED_TAGS = 100;
/** The longest name in the index, in UTF-16 units. */
const MAX_TAG_LENGTH = 200;

/**
 * One form for all spellings of a hashtag, as in Mastodon: without `#`, in lower
 * case, and `Café` is `cafe`. Accents on other scripts stay, because there they
 * can make another letter (`が`, `й`).
 */
export function hashtagKey(name: string): string {
  return name
    .trim()
    .replace(/^#/, "")
    .normalize("NFKD")
    .replace(/(?<=\p{Script=Latin})[\u0300-\u036f]+/gu, "")
    .normalize("NFKC")
    .toLowerCase();
}

/** The {@link hashtagKey} of each `Hashtag` in the `tag` of an AS2 object. */
export function postHashtags(object: JsonValue | undefined): string[] {
  if (!object || typeof object !== "object" || Array.isArray(object)) return [];
  const { tag } = object as Record<string, JsonValue>;
  const keys = (Array.isArray(tag) ? tag : [tag]).flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const { type, name } = item as Record<string, JsonValue>;
    if (type !== "Hashtag" || typeof name !== "string") return [];
    const key = hashtagKey(name);
    return key !== "" && key.length <= MAX_TAG_LENGTH ? [key] : [];
  });
  return [...new Set(keys)].slice(0, MAX_INDEXED_TAGS);
}

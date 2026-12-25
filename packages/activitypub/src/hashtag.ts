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

/** The letters that Mastodon also folds, and that Unicode does not decompose. */
const PLAIN_LETTERS: Readonly<Record<string, string>> = {
  ð: "d",
  đ: "d",
  ħ: "h",
  ı: "i",
  ĸ: "k",
  ł: "l",
  ŋ: "n",
  ø: "o",
  ŧ: "t",
};

/**
 * One form for all spellings of a hashtag, without `#`: in lower case, and
 * `Café` is `cafe`. These are the rules of Mastodon's `HashtagNormalizer`, which
 * folds the letters up to U+017F and no others (not `ế` or `й`). To change them
 * is to make `post_tag` and `followed_tag` again.
 */
export function hashtagKey(name: string): string {
  return name
    .trim()
    .replace(/^#/, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(
      /[\u00e0-\u017f]/g,
      (letter) => PLAIN_LETTERS[letter] ?? letter.normalize("NFD").charAt(0),
    );
}

/** The {@link hashtagKey} of each `Hashtag` in the `tag` of an AS2 object. */
export function postHashtags(object: JsonValue | undefined): string[] {
  return [...hashtagNames(object).keys()];
}

/** The same, with the name as the post has it, without `#`. */
export function hashtagNames(
  object: JsonValue | undefined,
): ReadonlyMap<string, string> {
  if (!object || typeof object !== "object" || Array.isArray(object)) {
    return new Map();
  }
  const { tag } = object as Record<string, JsonValue>;
  const names = (Array.isArray(tag) ? tag : [tag]).flatMap(
    (item): [string, string][] => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const { type, name } = item as Record<string, JsonValue>;
      if (type !== "Hashtag" || typeof name !== "string") return [];
      const key = hashtagKey(name);
      return key !== "" && key.length <= MAX_TAG_LENGTH
        ? [[key, name.trim().replace(/^#/, "")]]
        : [];
    },
  );
  return new Map([...new Map(names)].slice(0, MAX_INDEXED_TAGS));
}

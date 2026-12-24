/**
 * The matching rules of the Mastodon client API's search, over plain data: the
 * accounts and posts come from the actor's Durable Object (`__client/search`).
 *
 * @see spec/packages/activitypub.md § Client search
 */

import { sameOrigin } from "./as2.js";

/** One known account, from its cached actor document when there is one. */
export interface SearchableAccount {
  readonly actor: string;
  readonly username: string | null;
  readonly name: string | null;
  readonly url: string | null;
}

/** How well an account matches: `0` names exactly this one. */
export type AccountRank = 0 | 1 | 2 | 3;

/** Compare without case, accents or compatibility forms: `é` finds `e`. */
function fold(value: string): string {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

/** `user@host` of an account, as clients show it. */
function accountHandle({ actor, username }: SearchableAccount): string {
  try {
    const { hostname, pathname } = new URL(actor);
    const last = pathname.split("/").filter(Boolean).pop() ?? hostname;
    return `${username ?? last.replace(/^@/, "")}@${hostname}`;
  } catch {
    return actor;
  }
}

/** The rank of `account` for the query, or `null` when it does not match. */
export function rankAccount(
  query: string,
  account: SearchableAccount,
): AccountRank | null {
  const q = query.trim();
  if (q === account.actor) return 0;
  // An actor document can claim any web address. Only one on the actor's own
  // origin counts, or an impostor would hide the account that is really there.
  if (q === account.url && sameOrigin(q, account.actor)) return 0;
  const needle = fold(q).replace(/^(?:acct:)?[@!]?/, "");
  if (!needle) return null;
  const handle = fold(accountHandle(account));
  if (needle === handle) return 0;
  const username = handle.slice(0, handle.lastIndexOf("@"));
  const name = fold(account.name ?? "").trim();
  if (needle === username || needle === name) return 1;
  if (handle.startsWith(needle) || name.startsWith(needle)) return 2;
  const all = `${name} ${handle}`;
  return needle.split(/\s+/).every((word) => all.includes(word)) ? 3 : null;
}

/** The words of a post query, in lower case. */
export function queryWords(query: string): readonly string[] {
  return query.normalize("NFC").toLowerCase().split(/\s+/).filter(Boolean);
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** Tags whose end is also the end of a word. */
const BREAKING_TAG = /^(?:br|\/p|\/li|\/div|\/h\d)\b/i;

/**
 * The words a reader sees in a post's HTML. Only for matching: the result is
 * never sent anywhere, so this takes tags out and does not make HTML safe.
 */
function visibleText(html: string): string {
  const parts: string[] = [];
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    const close = open < 0 ? -1 : html.indexOf(">", open);
    if (close < 0) break;
    parts.push(html.slice(at, open));
    if (BREAKING_TAG.test(html.slice(open + 1, close))) parts.push(" ");
    at = close + 1;
  }
  parts.push(html.slice(at));
  return parts
    .join("")
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/gi, (all, d, h, n) => {
      if (n) return ENTITIES[String(n).toLowerCase()] ?? all;
      const code = d ? Number(d) : Number.parseInt(String(h), 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : all;
    });
}

/** Whether every word is in the title, the content warning or the text. */
export function postMatches(
  words: readonly string[],
  object: Readonly<Record<string, unknown>>,
): boolean {
  const text = [object["name"], object["summary"], object["content"]]
    .filter((part): part is string => typeof part === "string")
    .map(visibleText)
    .join(" ")
    .normalize("NFC")
    .toLowerCase();
  return words.length > 0 && words.every((word) => text.includes(word));
}

/** SQLite in a Durable Object binds at most 100 values to one statement. */
const MAX_FILTER_PARAMS = 24;

/**
 * A cheap SQL test that a stored activity can hold every word, so that only
 * likely rows are parsed. {@link postMatches} decides. It misses a word that
 * markup cuts in two; for a long link that Mastodon cuts, the `href` still holds
 * the whole address. A word with a character
 * that JSON or HTML can write in another way gets no test. SQLite's `lower()`
 * knows only ASCII, so another word is tried in its usual casings.
 */
export function wordFilter(words: readonly string[]): {
  readonly sql: string;
  readonly params: readonly string[];
} {
  const tests: string[] = [];
  const params: string[] = [];
  for (const word of words) {
    if (params.length >= MAX_FILTER_PARAMS) break;
    // A tag or a mention often has its sign outside the element around its name.
    const core = word.replace(/^[#@]+/, "");
    if (!core || /["'&<>\\\p{C}]/u.test(core)) continue;
    if (/^[\x21-\x7e]+$/.test(core)) {
      tests.push("instr(lower(json), ?) > 0");
      params.push(core);
      continue;
    }
    const [first = ""] = core;
    const casings = new Set([
      core,
      core.toUpperCase(),
      first.toUpperCase() + core.slice(first.length),
    ]);
    tests.push(
      `(${[...casings].map(() => "instr(json, ?) > 0").join(" OR ")})`,
    );
    params.push(...casings);
  }
  return { sql: tests.map((test) => ` AND ${test}`).join(""), params };
}

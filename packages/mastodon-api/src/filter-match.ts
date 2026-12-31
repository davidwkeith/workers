/**
 * Whether a post matches the owner's filters. Pure: the stored filters are in
 * `filter-store.ts`, and the routes in `filters.ts`.
 *
 * The post is only marked, in `Status.filtered`. The app hides it, or shows the
 * title of the filter in its place, in the views that the filter names. So a
 * match is given for each filter, whatever its contexts are, as Mastodon does.
 *
 * @see https://docs.joinmastodon.org/entities/FilterResult/
 * @see spec/packages/mastodon-api.md § Filters
 */

import type { FilterRecord } from "./filter-store.js";

/** A filter that is ready to compare with posts. */
export interface StatusFilter {
  /** Its `Filter` entity, without the keywords and the posts. */
  readonly entity: Readonly<Record<string, unknown>>;
  readonly keywords: readonly {
    /** The keyword in the form of {@link folded}. */
    readonly folded: string;
    /** It as a regular expression, made at the first text that contains it. */
    readonly pattern: () => RegExp;
  }[];
  readonly statusIds: ReadonlySet<string>;
}

/** The `Filter` entity. In a `FilterResult` it has no `keywords` or `statuses`. */
export function filterEntity(filter: FilterRecord): Record<string, unknown> {
  return {
    id: String(filter.id),
    title: filter.title,
    context: filter.context,
    expires_at:
      filter.expiresAt === null
        ? null
        : new Date(filter.expiresAt).toISOString(),
    filter_action: filter.action,
  };
}

/** What Ruby's `[[:word:]]` and `\b` take as part of a word, in any script. */
const WORD = "[\\p{L}\\p{M}\\p{Nd}\\p{Pc}]";
const STARTS_WITH_WORD = new RegExp(`^${WORD}`, "u");
const ENDS_WITH_WORD = new RegExp(`${WORD}$`, "u");

/**
 * One keyword as a regular expression. A whole word has no letter beside it. As
 * in Mastodon, that is asked only at an end that is a letter itself, so `#web`
 * and `:-)` work as whole words too.
 */
function keywordPattern(keyword: string, wholeWord: boolean): RegExp {
  const text = keyword.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
  const isWordAt = (end: RegExp) => wholeWord && end.test(keyword);
  const before = isWordAt(STARTS_WITH_WORD) ? `(?<!${WORD})` : "";
  const after = isWordAt(ENDS_WITH_WORD) ? `(?!${WORD})` : "";
  return new RegExp(`${before}${text}${after}`, "iu");
}

/**
 * A text in which upper and lower case are the same. Both steps are necessary:
 * some letters have two lower case forms, and others two upper case ones. It
 * finds at least what a regular expression with the flag `i` finds.
 */
const folded = (text: string): string => text.toLowerCase().toUpperCase();

/** The filters that apply at `now` (milliseconds since the epoch). */
export function activeFilters(
  filters: readonly FilterRecord[],
  now: number,
): StatusFilter[] {
  return filters
    .filter(({ expiresAt }) => expiresAt === null || expiresAt > now)
    .map((filter) => ({
      entity: filterEntity(filter),
      keywords: filter.keywords.map(({ keyword, wholeWord }) => {
        let pattern: RegExp | undefined;
        return {
          folded: folded(keyword),
          pattern: () => (pattern ??= keywordPattern(keyword, wholeWord)),
        };
      }),
      statusIds: new Set(filter.statuses.map(({ statusId }) => statusId)),
    }));
}

/**
 * What of the text one of the keywords matches first; of two at the same place,
 * the first keyword. Few keywords are in a text, and a regular expression costs
 * much more than a search for plain text, so only those that the text contains
 * use theirs.
 */
function firstMatch(
  keywords: StatusFilter["keywords"],
  text: { readonly original: string; readonly folded: string },
): string | undefined {
  let first: RegExpExecArray | undefined;
  for (const keyword of keywords) {
    if (!text.folded.includes(keyword.folded)) continue;
    const match = keyword.pattern().exec(text.original);
    if (match && (!first || match.index < first.index)) first = match;
  }
  return first?.[0];
}

/**
 * The `FilterResult` of each filter that a post matches.
 *
 * @param text The text of the post, which is asked for only when it is needed.
 * @param ids The id of the post and, for a boost, that of the boosted one.
 */
export function filterResults(
  filters: readonly StatusFilter[],
  text: () => string,
  ids: readonly string[],
): Record<string, unknown>[] {
  let searched: { original: string; folded: string } | undefined;
  const search = () => {
    const original = text();
    return { original, folded: folded(original) };
  };
  return filters.flatMap(({ entity, keywords, statusIds }) => {
    const keyword =
      keywords.length > 0
        ? firstMatch(keywords, (searched ??= search()))
        : undefined;
    const statuses = ids.filter((id) => statusIds.has(id));
    if (keyword === undefined && statuses.length === 0) return [];
    return [
      {
        filter: entity,
        keyword_matches: keyword === undefined ? null : [keyword],
        status_matches: statuses.length > 0 ? statuses : null,
      },
    ];
  });
}

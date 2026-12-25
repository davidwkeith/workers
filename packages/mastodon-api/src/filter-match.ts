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
  /** Finds any of its keywords, or `null` when it has none. */
  readonly pattern: RegExp | null;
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
function keywordSource(keyword: string, wholeWord: boolean): string {
  const text = keyword.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
  if (!wholeWord) return text;
  const before = STARTS_WITH_WORD.test(keyword) ? `(?<!${WORD})` : "";
  const after = ENDS_WITH_WORD.test(keyword) ? `(?!${WORD})` : "";
  return `${before}${text}${after}`;
}

/** The filters that apply at `now` (milliseconds since the epoch). */
export function activeFilters(
  filters: readonly FilterRecord[],
  now: number,
): StatusFilter[] {
  return filters
    .filter(({ expiresAt }) => expiresAt === null || expiresAt > now)
    .map((filter) => ({
      entity: filterEntity(filter),
      pattern:
        filter.keywords.length > 0
          ? new RegExp(
              filter.keywords
                .map(({ keyword, wholeWord }) =>
                  keywordSource(keyword, wholeWord),
                )
                .join("|"),
              "iu",
            )
          : null,
      statusIds: new Set(filter.statuses.map(({ statusId }) => statusId)),
    }));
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
  let searched: string | undefined;
  return filters.flatMap(({ entity, pattern, statusIds }) => {
    const keyword = pattern?.exec((searched ??= text()))?.[0];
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

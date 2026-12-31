/**
 * `/api/v1/filters` — the calls for apps from before Mastodon 4. They show the
 * same stored filters as `filters.ts` in the older form, in which each keyword is
 * a filter of its own. So the id here is the id of the keyword.
 *
 * @see https://docs.joinmastodon.org/methods/filters/#get-v1
 * @see spec/packages/mastodon-api.md § Filters
 */

import { filterEntity } from "./filter-match.js";
import type {
  FilterRecord,
  FilterSettings,
  KeywordRecord,
} from "./filter-store.js";
import {
  checkRoom,
  filterHandler,
  findKeyword,
  invalid,
  newKeyword,
  newSettings,
  readKeyword,
  readSettings,
  type FilterRoute,
} from "./filters.js";
import { asBoolean, readParams, type Params } from "./params.js";

/** The `V1::Filter` entity. */
function v1Entity(
  filter: FilterSettings,
  { id, keyword, wholeWord }: KeywordRecord,
): Record<string, unknown> {
  const { context, expires_at } = filterEntity({
    ...filter,
    id,
    keywords: [],
    statuses: [],
  });
  return {
    id: String(id),
    phrase: keyword,
    context,
    whole_word: wholeWord,
    expires_at,
    irreversible: filter.action === "hide",
  };
}

/**
 * The settings in the older form.
 *
 * @param title The phrase, when it is the title too. A title has a lower limit
 *   than a keyword, so the phrase is not checked as one otherwise.
 */
function readV1Settings(
  { context, expires_in, irreversible }: Params,
  title: unknown,
): Partial<FilterSettings> {
  const hide = asBoolean(irreversible);
  return readSettings(
    {
      title,
      context,
      expires_in,
      filter_action: hide === undefined ? undefined : hide ? "hide" : "warn",
    },
    Date.now(),
  );
}

const readV1Keyword = ({ phrase, whole_word }: Params) =>
  readKeyword({ keyword: phrase, whole_word });

const list: FilterRoute = async ({ filters }) =>
  filters.flatMap((filter) =>
    filter.keywords.map((keyword) => v1Entity(filter, keyword)),
  );

const get: FilterRoute = async ({ filters }, id) => {
  const found = findKeyword(filters, id);
  return found && v1Entity(found.filter, found.keyword);
};

const create: FilterRoute = async ({ ctx, store, filters }) => {
  const params = await readParams(ctx);
  const settings = newSettings(readV1Settings(params, params["phrase"]));
  const newWord = newKeyword(readV1Keyword(params));
  checkRoom(filters, { filters: 1, keywords: 1 });
  const filterId = await store.create(settings, [newWord]);
  const filter = (await store.list()).find(({ id }) => id === filterId);
  const [keyword] = filter?.keywords ?? [];
  return filter && keyword && v1Entity(filter, keyword);
};

/** Whether `settings` would change the filter. */
const changes = (
  filter: FilterRecord,
  { context, action, expiresAt }: Partial<FilterSettings>,
): boolean =>
  (context !== undefined &&
    (context.length !== filter.context.length ||
      context.some((name) => !filter.context.includes(name)))) ||
  (action !== undefined && action !== filter.action) ||
  (expiresAt !== undefined && expiresAt !== filter.expiresAt);

const update: FilterRoute = async ({ ctx, store, filters }, id) => {
  const found = findKeyword(filters, id);
  if (!found) return null;
  const { filter, keyword } = found;
  const params = await readParams(ctx);
  const isOnly = filter.keywords.length === 1;
  // A title that the owner gave in a newer app stays.
  const followsPhrase = isOnly && filter.title === keyword.keyword;
  const settings = readV1Settings(
    params,
    followsPhrase ? params["phrase"] : undefined,
  );
  if (!isOnly && changes(filter, settings)) {
    // The app does not show the other keywords, which would change too.
    return invalid(
      "These parameters cannot be changed from this application because they apply to more than one filter keyword. Use a more recent application",
    );
  }
  const newWords = readV1Keyword(params);
  await store.update(filter.id, settings, {
    add: [],
    change: [{ ...newWords, id: keyword.id }],
    remove: [],
  });
  return v1Entity({ ...filter, ...settings }, { ...keyword, ...newWords });
};

const remove: FilterRoute = async ({ store, filters }, id) => {
  const found = findKeyword(filters, id);
  if (!found) return null;
  const { filter, keyword } = found;
  if (filter.keywords.length === 1 && filter.statuses.length === 0) {
    // Nothing is left in it, and this app cannot show an empty one.
    await store.remove(filter.id);
  } else {
    const removal = { add: [], change: [], remove: [keyword.id] };
    await store.update(filter.id, {}, removal);
  }
  return {};
};

/** The routes with a fixed path. */
export const FILTER_V1_ROUTES = [
  ["GET /api/v1/filters", filterHandler("read", list)],
  ["POST /api/v1/filters", filterHandler("write", create)],
] as const;

const WITH_ID = /^\/api\/v1\/filters\/(\d+)$/;

/** Each method for the path with an id. */
export const FILTER_V1_ID_ROUTES: [
  string,
  RegExp,
  ReturnType<typeof filterHandler>,
][] = [
  ["GET", WITH_ID, filterHandler("read", get)],
  ["PUT", WITH_ID, filterHandler("write", update)],
  ["DELETE", WITH_ID, filterHandler("write", remove)],
];

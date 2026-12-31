/**
 * `/api/v2/filters` — the owner says which posts an app hides, by keyword or one
 * by one. What a filter does to a post is in `filter-match.ts`, and the calls for
 * older apps are in `filters-v1.ts`.
 *
 * The writes are part of the opt-in write surface (`config.allowWrites`).
 *
 * @see https://docs.joinmastodon.org/methods/filters/
 * @see spec/packages/mastodon-api.md § Filters
 */

import { refuseUnlessOwner } from "./authorize.js";
import { recordNotFound, unprocessable } from "./errors.js";
import {
  activeFilters,
  filterEntity,
  type StatusFilter,
} from "./filter-match.js";
import {
  createFilterStore,
  FILTER_ACTIONS,
  FILTER_CONTEXTS,
  type FilterRecord,
  type FilterSettings,
  type FilterStatusRecord,
  type FilterStore,
  type KeywordChanges,
  type KeywordRecord,
  type NewKeyword,
} from "./filter-store.js";
import type { RouteContext } from "./handler.js";
import {
  asBoolean,
  asList,
  asText,
  readParams,
  type Params,
} from "./params.js";

/** Mastodon's own limits. */
const MAX_TITLE_CHARS = 256;
const MAX_KEYWORD_CHARS = 512;
/** More than an owner needs. Each post is compared with all of them. */
const MAX_FILTERS = 100;
const MAX_KEYWORDS = 500;
/** Far more than an app offers, and always a date that can be written. */
const MAX_EXPIRES_IN_SECONDS = 100 * 366 * 24 * 60 * 60;

/** The filters that a page of posts is compared with. */
export async function statusFilters({
  env,
}: Pick<RouteContext, "env">): Promise<readonly StatusFilter[]> {
  return activeFilters(await createFilterStore(env).list(), Date.now());
}

const keywordEntity = ({ id, keyword, wholeWord }: KeywordRecord) => ({
  id: String(id),
  keyword,
  whole_word: wholeWord,
});

const statusEntryEntity = ({ id, statusId }: FilterStatusRecord) => ({
  id: String(id),
  status_id: statusId,
});

/** The `Filter` entity with all that is in it. */
const fullEntity = (filter: FilterRecord): Record<string, unknown> => ({
  ...filterEntity(filter),
  keywords: filter.keywords.map(keywordEntity),
  statuses: filter.statuses.map(statusEntryEntity),
});

/** The answer that refuses this request, or `null` when it may go on. */
async function refuseFilters(
  ctx: RouteContext,
  access: "read" | "write",
): Promise<Response | null> {
  // Without the opt-in, the routes that change a filter do not exist.
  if (access === "write" && !ctx.config.allowWrites) return recordNotFound();
  return refuseUnlessOwner(ctx, `${access}:filters`);
}

class InvalidFilter extends Error {}

/** Refuses a request with a wrong value; {@link filterHandler} answers `422`. */
export const invalid = (message: string): never => {
  throw new InvalidFilter(`Validation failed: ${message}`);
};

/**
 * A text that must be there and not be blank. The text of a post has no double
 * spaces, and a phone adds a space after a word that it suggests. A keyword with
 * such spaces would match nothing.
 */
function requiredText(value: unknown, name: string, max: number): string {
  const text = (asText(value) ?? "").trim().replace(/\s+/g, " ");
  if (text === "") return invalid(`${name} can't be blank`);
  if ([...text].length > max) {
    return invalid(`${name} is too long (maximum is ${max} characters)`);
  }
  return text;
}

/** What the request sets on a filter; what it does not name is left out. */
export function readSettings(
  params: Params,
  now: number,
): Partial<FilterSettings> {
  const { title, context, filter_action: action, expires_in: end } = params;
  const contexts = [
    ...new Set(asList(context).map((item) => asText(item)?.trim() ?? "")),
  ].filter(Boolean);
  const known = FILTER_CONTEXTS.filter((name) => contexts.includes(name));
  if (
    context !== undefined &&
    (known.length === 0 || known.length < contexts.length)
  ) {
    invalid("Context None or invalid context supplied");
  }
  const knownAction = FILTER_ACTIONS.find((name) => name === action);
  if (action !== undefined && !knownAction) {
    invalid("Filter action is not included in the list");
  }
  // Ice Cubes and Tusky send an empty text for "never".
  const never = end === null || asText(end)?.trim() === "";
  const seconds = never ? 0 : Math.trunc(Number(asText(end) ?? Number.NaN));
  if (
    end !== undefined &&
    !(Math.abs(seconds) <= MAX_EXPIRES_IN_SECONDS) // Also for NaN.
  ) {
    invalid("Expires in is not a number of seconds");
  }
  return {
    ...(title === undefined
      ? {}
      : { title: requiredText(title, "Title", MAX_TITLE_CHARS) }),
    ...(context === undefined ? {} : { context: known }),
    ...(knownAction ? { action: knownAction } : {}),
    ...(end === undefined
      ? {}
      : { expiresAt: never ? null : now + seconds * 1000 }),
  };
}

/** The settings of a new filter. */
export function newSettings(settings: Partial<FilterSettings>): FilterSettings {
  const { title, context, action = "warn", expiresAt = null } = settings;
  if (title === undefined) return invalid("Title can't be blank");
  if (!context) return invalid("Context None or invalid context supplied");
  return { title, context, action, expiresAt };
}

/** What the request sets on a keyword; what it does not name is left out. */
export function readKeyword({
  keyword,
  whole_word: wholeWord,
}: Params): Partial<NewKeyword> {
  const whole = asBoolean(wholeWord);
  return {
    ...(keyword === undefined
      ? {}
      : { keyword: requiredText(keyword, "Keyword", MAX_KEYWORD_CHARS) }),
    ...(whole === undefined ? {} : { wholeWord: whole }),
  };
}

/** A new keyword. It is a whole word when the request does not say, as in Mastodon. */
export function newKeyword({
  keyword,
  wholeWord = true,
}: Partial<NewKeyword>): NewKeyword {
  return keyword === undefined
    ? invalid("Keyword can't be blank")
    : { keyword, wholeWord };
}

/**
 * `keywords_attributes`: each item adds a keyword, changes the one with its `id`,
 * or removes it with `_destroy`. `null` when an id is not in the filter.
 */
function readKeywordChanges(
  attributes: unknown,
  known: readonly KeywordRecord[],
): KeywordChanges | null {
  const add: NewKeyword[] = [];
  const change: (Partial<NewKeyword> & { id: number })[] = [];
  const remove: number[] = [];
  for (const item of asList(attributes)) {
    if (!item || typeof item !== "object") continue;
    const params = item as Params;
    const destroy = asBoolean(params["_destroy"]) ?? false;
    const id = asText(params["id"]) ?? "";
    if (id !== "") {
      const found = known.find((keyword) => String(keyword.id) === id);
      if (!found) return null;
      if (destroy) remove.push(found.id);
      else change.push({ ...readKeyword(params), id: found.id });
      continue;
    }
    // An empty row of the form in an app.
    const isBlank =
      (asText(params["keyword"]) ?? "").trim() === "" &&
      ["", false, null, undefined].some(
        (none) => none === params["whole_word"],
      );
    if (!destroy && !isBlank) add.push(newKeyword(readKeyword(params)));
  }
  return { add, change, remove };
}

/** What one route does, after the check of the token. */
export type FilterRoute = (
  request: {
    readonly ctx: RouteContext;
    readonly store: FilterStore;
    /** What is stored now. */
    readonly filters: readonly FilterRecord[];
  },
  id: string,
) => Promise<unknown>;

type FilterHandler = (ctx: RouteContext, id?: string) => Promise<Response>;

/**
 * The handler of a route. `null` from `route` is a `404`, and anything else is
 * the JSON of the answer.
 */
export function filterHandler(
  access: "read" | "write",
  route: FilterRoute,
): FilterHandler {
  return async (ctx, id = "") => {
    const refusal = await refuseFilters(ctx, access);
    if (refusal) return refusal;
    const store = createFilterStore(ctx.env);
    try {
      const filters = await store.list();
      const body = await route({ ctx, store, filters }, id);
      return body === null || body === undefined
        ? recordNotFound()
        : Response.json(body);
    } catch (error) {
      if (error instanceof InvalidFilter) return unprocessable(error.message);
      throw error;
    }
  };
}

const byId = <T extends { readonly id: number }>(
  rows: readonly T[],
  id: string,
): T | undefined => rows.find((row) => String(row.id) === id);

/** The stored filter after a change. */
const reread = async (
  store: FilterStore,
  id: number,
): Promise<Record<string, unknown> | null> => {
  const filter = (await store.list()).find((row) => row.id === id);
  return filter ? fullEntity(filter) : null;
};

/** Refuses a request that adds more than an owner can have. */
export function checkRoom(
  filters: readonly FilterRecord[],
  added: { readonly filters?: number; readonly keywords: number },
): void {
  if (added.filters && filters.length + added.filters > MAX_FILTERS) {
    invalid(`There can be ${MAX_FILTERS} filters at most`);
  }
  const keywords = filters.reduce((sum, row) => sum + row.keywords.length, 0);
  if (added.keywords > 0 && keywords + added.keywords > MAX_KEYWORDS) {
    invalid(`There can be ${MAX_KEYWORDS} keywords at most, in all filters`);
  }
}

const listFilters: FilterRoute = async ({ filters }) => filters.map(fullEntity);

const getFilter: FilterRoute = async ({ filters }, id) => {
  const filter = byId(filters, id);
  return filter ? fullEntity(filter) : null;
};

const createFilter: FilterRoute = async ({ ctx, store, filters }) => {
  const params = await readParams(ctx);
  const settings = newSettings(readSettings(params, Date.now()));
  const keywords = readKeywordChanges(params["keywords_attributes"], []);
  if (!keywords) return null;
  checkRoom(filters, { filters: 1, keywords: keywords.add.length });
  return reread(store, await store.create(settings, keywords.add));
};

const updateFilter: FilterRoute = async ({ ctx, store, filters }, id) => {
  const filter = byId(filters, id);
  if (!filter) return null;
  const params = await readParams(ctx);
  const keywords = readKeywordChanges(
    params["keywords_attributes"],
    filter.keywords,
  );
  if (!keywords) return null;
  checkRoom(filters, {
    keywords: keywords.add.length - keywords.remove.length,
  });
  await store.update(filter.id, readSettings(params, Date.now()), keywords);
  return reread(store, filter.id);
};

const deleteFilter: FilterRoute = async ({ store, filters }, id) => {
  const filter = byId(filters, id);
  if (!filter) return null;
  await store.remove(filter.id);
  return {};
};

const listKeywords: FilterRoute = async ({ filters }, id) =>
  byId(filters, id)?.keywords.map(keywordEntity);

const addKeyword: FilterRoute = async ({ ctx, store, filters }, filterId) => {
  const filter = byId(filters, filterId);
  if (!filter) return null;
  const keyword = newKeyword(readKeyword(await readParams(ctx)));
  checkRoom(filters, { keywords: 1 });
  const id = await store.addKeyword(filter.id, keyword);
  return id === null ? null : keywordEntity({ id, ...keyword });
};

/** The keyword with this id, and the filter that has it. */
export function findKeyword(
  filters: readonly FilterRecord[],
  id: string,
): { filter: FilterRecord; keyword: KeywordRecord } | null {
  for (const filter of filters) {
    const keyword = byId(filter.keywords, id);
    if (keyword) return { filter, keyword };
  }
  return null;
}

const getKeyword: FilterRoute = async ({ filters }, id) => {
  const found = findKeyword(filters, id);
  return found && keywordEntity(found.keyword);
};

const updateKeyword: FilterRoute = async ({ ctx, store, filters }, id) => {
  const found = findKeyword(filters, id);
  if (!found) return null;
  const { filter, keyword } = found;
  const changes = readKeyword(await readParams(ctx));
  await store.update(
    filter.id,
    {},
    { add: [], change: [{ ...changes, id: keyword.id }], remove: [] },
  );
  return keywordEntity({ ...keyword, ...changes });
};

const deleteKeyword: FilterRoute = async ({ store, filters }, id) => {
  const found = findKeyword(filters, id);
  if (!found) return null;
  await store.update(
    found.filter.id,
    {},
    { add: [], change: [], remove: [found.keyword.id] },
  );
  return {};
};

const listStatuses: FilterRoute = async ({ filters }, id) =>
  byId(filters, id)?.statuses.map(statusEntryEntity);

const addStatus: FilterRoute = async ({ ctx, store, filters }, filterId) => {
  const filter = byId(filters, filterId);
  if (!filter) return null;
  const statusId = asText((await readParams(ctx))["status_id"]) ?? "";
  const { backend } = ctx.config;
  if (statusId === "" || !(await backend?.entry(statusId))) {
    return invalid("Status must exist");
  }
  const id = await store.addStatus(filter.id, statusId);
  return id === null
    ? invalid("Status has already been taken")
    : statusEntryEntity({ id, statusId });
};

const findStatus = (
  filters: readonly FilterRecord[],
  id: string,
): FilterStatusRecord | undefined =>
  byId(
    filters.flatMap(({ statuses }) => statuses),
    id,
  );

const getStatus: FilterRoute = async ({ filters }, id) => {
  const status = findStatus(filters, id);
  return status && statusEntryEntity(status);
};

const deleteStatus: FilterRoute = async ({ store, filters }, id) => {
  const status = findStatus(filters, id);
  if (!status) return null;
  await store.removeStatus(status.id);
  return {};
};

/** The routes with a fixed path. */
export const FILTER_ROUTES = [
  ["GET /api/v2/filters", filterHandler("read", listFilters)],
  ["POST /api/v2/filters", filterHandler("write", createFilter)],
] as const;

/** Each method and path with an id. */
export const FILTER_ID_ROUTES = (
  [
    ["GET", ":id", getFilter],
    ["PUT", ":id", updateFilter],
    ["DELETE", ":id", deleteFilter],
    ["GET", ":id/keywords", listKeywords],
    ["POST", ":id/keywords", addKeyword],
    ["GET", "keywords/:id", getKeyword],
    ["PUT", "keywords/:id", updateKeyword],
    ["DELETE", "keywords/:id", deleteKeyword],
    ["GET", ":id/statuses", listStatuses],
    ["POST", ":id/statuses", addStatus],
    ["GET", "statuses/:id", getStatus],
    ["DELETE", "statuses/:id", deleteStatus],
  ] as const
).map(([method, path, route]): [string, RegExp, FilterHandler] => [
  method,
  new RegExp(`^/api/v2/filters/${path.replace(":id", "(\\d+)")}$`),
  filterHandler(method === "GET" ? "read" : "write", route),
]);

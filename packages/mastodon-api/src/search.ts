/**
 * `GET /api/v2/search` and `GET /api/v1/accounts/search` — the accounts and
 * posts that this deployment knows, plus one account looked up on its own
 * server when the query is a full handle or a web address.
 *
 * Both routes are for the owner alone. The posts can be followers-only or
 * direct, and a lookup makes the deployment send a request to a server that the
 * query names, so an app-level token, which any app can get, reaches neither.
 */

import { refuseUnlessOwner } from "./authorize.js";
import type { BackendSearchQuery } from "./backend.js";
import { OWNER_ACCOUNT_ID, type MastodonApiConfig } from "./config.js";
import {
  credentialAccountEntity,
  decodeRemoteAccountId,
  entryNeedsOwnerAccount,
  remoteAccountEntity,
  statusEntity,
} from "./entities.js";
import { recordNotFound } from "./errors.js";
import { statusFilters } from "./filters.js";
import type { RouteContext } from "./handler.js";

/** Longer than any handle or address; the rest is not a search. */
const MAX_QUERY_LENGTH = 1000;

interface SearchResults {
  readonly accounts: readonly Record<string, unknown>[];
  readonly statuses: readonly Record<string, unknown>[];
}

/** A non-negative integer query param, or `fallback`. */
function integer(url: URL, name: string, fallback: number): number {
  const value = Number(url.searchParams.get(name) ?? Number.NaN);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function flag(url: URL, name: string): boolean {
  return ["true", "1"].includes(url.searchParams.get(name) ?? "");
}

/** Whether the query is for the owner: part of a name, or the whole address. */
function matchesOwner(
  q: string,
  config: MastodonApiConfig,
  displayName = config.account.displayName,
): boolean {
  const { username, url } = config.account;
  const { baseUrl } = config;
  const address = (value: string) => value.replace(/\/+$/, "").toLowerCase();
  if (/^https?:\/\//i.test(q)) {
    return [url, baseUrl, `${baseUrl}/users/${username}`].some(
      (own) => own !== undefined && address(own) === address(q),
    );
  }
  const needle = q.toLowerCase().replace(/^(?:acct:)?[@!]?/, "");
  return (
    needle !== "" &&
    [`${username}@${new URL(baseUrl).host}`, displayName ?? ""].some((name) =>
      name.toLowerCase().includes(needle),
    )
  );
}

/**
 * Run one search for the owner. `kinds` says which lists the client wants.
 * Answers a `Response` when the request may not search.
 */
async function search(
  ctx: RouteContext,
  scope: "read:search" | "read:accounts",
  kinds: { readonly accounts: boolean; readonly statuses: boolean },
  page: { readonly limit: number; readonly offset: number },
): Promise<SearchResults | Response> {
  const refusal = await refuseUnlessOwner(ctx, scope);
  if (refusal) return refusal;
  const { backend } = ctx.config;
  // No empty answer here: that would say that nothing was found.
  if (!backend?.search) return recordNotFound();

  const q = (ctx.url.searchParams.get("q") ?? "").trim();
  if (q === "" || q.length > MAX_QUERY_LENGTH || page.limit === 0) {
    return { accounts: [], statuses: [] };
  }

  const following = flag(ctx.url, "following");
  // The owner is not a row in the backend, so they are the first result here,
  // and the backend's results start after them.
  const owner =
    kinds.accounts &&
    !following &&
    matchesOwner(q, ctx.config, (await backend.account()).profile?.displayName);
  const showOwner = owner && page.offset === 0;
  const authorId = ctx.url.searchParams.get("account_id");
  const author =
    authorId === OWNER_ACCOUNT_ID
      ? "owner"
      : authorId && decodeRemoteAccountId(authorId);
  const query: BackendSearchQuery = {
    q,
    ...(kinds.accounts
      ? {
          accounts: {
            limit: page.limit - (showOwner ? 1 : 0),
            offset: Math.max(0, page.offset - (owner ? 1 : 0)),
            following,
            // Later pages hold what is already known.
            resolve: flag(ctx.url, "resolve") && page.offset === 0,
          },
        }
      : {}),
    // An id that names no account has no posts.
    ...(kinds.statuses && !(authorId && !author)
      ? { statuses: { ...page, ...(author ? { author } : {}) } }
      : {}),
  };
  const found = await backend.search(query);

  const ownerAccount =
    showOwner || found.statuses.some(entryNeedsOwnerAccount)
      ? credentialAccountEntity(ctx.config, await backend.account())
      : undefined;
  const filters = found.statuses.length > 0 ? await statusFilters(ctx) : [];
  return {
    accounts: [
      ...(showOwner && ownerAccount ? [ownerAccount] : []),
      ...found.accounts.map((profile) =>
        remoteAccountEntity(profile.actor, profile),
      ),
    ],
    statuses: found.statuses.map((entry) =>
      statusEntity(entry, {
        baseUrl: ctx.config.baseUrl,
        ownerAccount,
        filters,
      }),
    ),
  };
}

/**
 * `GET /api/v2/search`. `hashtags` is always empty: this does not look for
 * hashtags. A `#tag` query finds the held posts that contain it.
 */
export async function handleSearch(ctx: RouteContext): Promise<Response> {
  const type = ctx.url.searchParams.get("type");
  const results = await search(
    ctx,
    "read:search",
    {
      accounts: type === null || type === "accounts",
      statuses: type === null || type === "statuses",
    },
    {
      limit: Math.min(integer(ctx.url, "limit", 20), 40),
      // Mastodon ignores `offset` without `type`.
      offset: type === null ? 0 : integer(ctx.url, "offset", 0),
    },
  );
  if (results instanceof Response) return results;
  return Response.json({ ...results, hashtags: [] });
}

/** `GET /api/v1/accounts/search` — the accounts alone, as a bare array. */
export async function handleAccountSearch(
  ctx: RouteContext,
): Promise<Response> {
  const results = await search(
    ctx,
    "read:accounts",
    { accounts: true, statuses: false },
    {
      limit: Math.min(integer(ctx.url, "limit", 40), 80),
      offset: integer(ctx.url, "offset", 0),
    },
  );
  return results instanceof Response
    ? results
    : Response.json(results.accounts);
}

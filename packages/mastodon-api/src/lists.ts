/**
 * The owner's lists of accounts: `/api/v1/lists`, `/api/v1/lists/:id`,
 * `/api/v1/lists/:id/accounts` and `GET /api/v1/accounts/:id/lists`. The posts of
 * a list are in `timelines.ts`.
 *
 * The writes are part of the opt-in write surface (`config.allowWrites`).
 *
 * @see https://docs.joinmastodon.org/methods/lists/
 * @see spec/packages/mastodon-api.md § Lists
 */

import { refuseUnlessOwner } from "./authorize.js";
import {
  REPLIES_POLICIES,
  type BackendList,
  type BackendLists,
  type BackendListSettings,
} from "./backend-lists.js";
import { OWNER_ACCOUNT_ID } from "./config.js";
import { decodeRemoteAccountId, remoteAccountEntity } from "./entities.js";
import { mastodonError, recordNotFound, unprocessable } from "./errors.js";
import type { RouteContext } from "./handler.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";
import { readFields, refuseWrite } from "./statuses-write.js";

/** Mastodon's own limit. */
const MAX_TITLE_LENGTH = 256;

/** Whether an account id named a remote account. */
const isActor = (actor: string | null): actor is string => !!actor;

/** What Rails reads as `false` in a form. */
const FALSE = new Set(["", "0", "f", "false", "off"]);

/** The Mastodon `List`. */
function listEntity({
  id,
  title,
  repliesPolicy,
  exclusive,
}: BackendList): Record<string, unknown> {
  return { id, title, replies_policy: repliesPolicy, exclusive };
}

/**
 * The parameters of a write, from the body or the query. Ice Cubes puts them in
 * the query, also for `POST`, `PUT` and `DELETE`.
 */
async function readParams({ request, url }: RouteContext): Promise<{
  readonly get: (name: string) => unknown;
  readonly accountIds: readonly string[];
}> {
  const fields = await readFields(request);
  const { searchParams: query } = url;
  return {
    get: (name) => fields[name] ?? query.get(name) ?? undefined,
    accountIds: [
      ...new Set(
        [
          ...[fields["account_ids"] ?? []].flat(),
          ...query.getAll("account_ids[]"),
          ...query.getAll("account_ids"),
        ].map(String),
      ),
    ],
  };
}

/** The settings that a request names, or the answer that refuses them. */
async function readSettings(
  ctx: RouteContext,
): Promise<Partial<BackendListSettings> | Response> {
  const { get } = await readParams(ctx);
  const [title, policy, exclusive] = [
    get("title"),
    get("replies_policy"),
    get("exclusive"),
  ];
  const name = title === undefined ? undefined : String(title).trim();
  if (name === "") {
    return unprocessable("Validation failed: Title can't be blank");
  }
  // Characters as a person counts them, not UTF-16 units.
  if (name && [...name].length > MAX_TITLE_LENGTH) {
    return unprocessable(
      `Validation failed: Title is too long (maximum is ${MAX_TITLE_LENGTH} characters)`,
    );
  }
  const repliesPolicy = REPLIES_POLICIES.find((known) => known === policy);
  if (policy !== undefined && !repliesPolicy) {
    return unprocessable(`'${String(policy)}' is not a valid replies_policy`);
  }
  return {
    ...(name ? { title: name } : {}),
    ...(repliesPolicy ? { repliesPolicy } : {}),
    ...(exclusive === undefined
      ? {}
      : { exclusive: !FALSE.has(String(exclusive).toLowerCase()) }),
  };
}

/** The backend for a write, or the answer that refuses the request. */
async function writableLists(
  ctx: RouteContext,
): Promise<BackendLists | Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.lists) return recordNotFound();
  return (await refuseWrite(ctx, "write:lists")) ?? backend.lists;
}

/** `GET /api/v1/lists`. */
export async function handleLists(ctx: RouteContext): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:lists");
  if (refusal) return refusal;
  const lists = (await ctx.config.backend?.lists?.all()) ?? [];
  return Response.json(lists.map(listEntity));
}

/** `GET /api/v1/accounts/:id/lists` — the lists that have this account. */
export async function handleAccountLists(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:lists");
  if (refusal) return refusal;
  if (id === OWNER_ACCOUNT_ID) return Response.json([]);
  const actorIri = decodeRemoteAccountId(id);
  if (!actorIri) return recordNotFound();
  const lists = (await ctx.config.backend?.lists?.all(actorIri)) ?? [];
  return Response.json(lists.map(listEntity));
}

/** `GET /api/v1/lists/:id`. */
export async function handleGetList(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:lists");
  if (refusal) return refusal;
  const list = await ctx.config.backend?.lists?.get(id);
  return list ? Response.json(listEntity(list)) : recordNotFound();
}

/** `POST /api/v1/lists`. */
export async function handleCreateList(ctx: RouteContext): Promise<Response> {
  const lists = await writableLists(ctx);
  if (lists instanceof Response) return lists;
  const settings = await readSettings(ctx);
  if (settings instanceof Response) return settings;
  if (!settings.title) {
    return unprocessable("Validation failed: Title can't be blank");
  }
  const list = await lists.create({
    repliesPolicy: "list",
    exclusive: false,
    ...settings,
    title: settings.title,
  });
  return "refused" in list
    ? mastodonError(list.refused, list.message)
    : Response.json(listEntity(list));
}

/** `PUT /api/v1/lists/:id`. A setting that is absent stays as it is. */
export async function handleUpdateList(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const lists = await writableLists(ctx);
  if (lists instanceof Response) return lists;
  if (!(await lists.get(id))) return recordNotFound();
  const settings = await readSettings(ctx);
  if (settings instanceof Response) return settings;
  const list = await lists.update(id, settings);
  return list ? Response.json(listEntity(list)) : recordNotFound();
}

/** `DELETE /api/v1/lists/:id`. */
export async function handleDeleteList(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const lists = await writableLists(ctx);
  if (lists instanceof Response) return lists;
  if (!(await lists.get(id))) return recordNotFound();
  await lists.delete(id);
  return Response.json({});
}

/**
 * `GET /api/v1/lists/:id/accounts`. As in Mastodon, `limit=0` gives all of them
 * with no `Link`; Ice Cubes and Tusky send it.
 */
export async function handleListAccounts(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:lists");
  if (refusal) return refusal;
  const { backend, pageSize } = ctx.config;
  if (!(await backend?.lists?.get(id))) return recordNotFound();

  const isAll = ctx.url.searchParams.get("limit") === "0";
  const { entries, firstCursor, lastCursor } = await backend!.lists!.members(
    id,
    isAll
      ? { limit: Infinity }
      : pageQuery(ctx.url, { limit: 40, max: 80 }, pageSize?.max),
  );
  const response = Response.json(
    entries.map(({ profile }) => remoteAccountEntity(profile.actor, profile)),
  );
  const link = isAll
    ? null
    : buildLinkHeader(ctx.url, { firstId: firstCursor, lastId: lastCursor });
  if (link) response.headers.set("link", link);
  return response;
}

/** `POST /api/v1/lists/:id/accounts`: all of the accounts, or none. */
export async function handleAddToList(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const lists = await writableLists(ctx);
  if (lists instanceof Response) return lists;
  if (!(await lists.get(id))) return recordNotFound();
  const { accountIds } = await readParams(ctx);
  // Not the owner either, who does not follow their own account.
  const actors = accountIds.map(decodeRemoteAccountId);
  if (!actors.every(isActor)) return recordNotFound();
  const refusal = await lists.add(id, actors);
  return refusal
    ? mastodonError(refusal.refused, refusal.message)
    : Response.json({});
}

/** `DELETE /api/v1/lists/:id/accounts`. */
export async function handleRemoveFromList(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const lists = await writableLists(ctx);
  if (lists instanceof Response) return lists;
  if (!(await lists.get(id))) return recordNotFound();
  const { accountIds } = await readParams(ctx);
  await lists.remove(id, accountIds.map(decodeRemoteAccountId).filter(isActor));
  return Response.json({});
}

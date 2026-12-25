/**
 * The notifications of the owner in groups: the list
 * (`GET /api/v2/notifications`), one group, its accounts, the number of unread
 * groups, and the call that dismisses one.
 *
 * @see https://docs.joinmastodon.org/methods/grouped_notifications/
 */

import { refuseUnlessOwner } from "./authorize.js";
import {
  GROUPED_TYPES,
  type BackendGroupQuery,
  type BackendNotificationGroup,
  type MastodonBackend,
} from "./backend.js";
import { decodeRemoteAccountId, remoteAccountEntity } from "./entities.js";
import { recordNotFound } from "./errors.js";
import { statusFilters } from "./filters.js";
import type { RouteContext } from "./handler.js";
import {
  idValue,
  newerThan,
  notificationPage,
  renderNotifications,
  unreadQuery,
  wantedTypes,
  wantsFiltered,
} from "./notifications.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";

/** Mastodon's own bounds, for the groups and for the accounts in one. */
const LIMITS = { limit: 40, max: 80 } as const;

type Entity = Record<string, unknown>;

/** One `NotificationGroup`, with the entities that it names. */
interface RenderedGroup {
  readonly key: string;
  readonly count: number;
  readonly pageMinId: string;
  /** The newest notification. */
  readonly notification: Entity;
  /** The accounts, the latest first. */
  readonly accounts: readonly Entity[];
}

/**
 * Mastodon sends `most_recent_notification_id` as a JSON number, and Ice Cubes
 * decodes nothing else. A snowflake id is larger than a JavaScript number can
 * hold exactly, so its digits are written as they are.
 */
function groupJson(group: RenderedGroup): string {
  const { notification } = group;
  const id = notification["id"] as string;
  const status = notification["status"] as Entity | null;
  const rest = JSON.stringify({
    group_key: group.key,
    notifications_count: group.count,
    type: notification["type"],
    page_min_id: group.pageMinId,
    page_max_id: id,
    latest_page_notification_at: notification["created_at"],
    sample_account_ids: group.accounts.map((account) => account["id"]),
    ...(status ? { status_id: status["id"] } : {}),
  });
  const number = idValue(id)?.toString() ?? JSON.stringify(id);
  return `{"most_recent_notification_id":${number},${rest.slice(1)}`;
}

/** A `GroupedNotificationsResults`: each account and each status is in it once. */
function groupsResponse(groups: readonly RenderedGroup[]): Response {
  const accounts = new Map<unknown, Entity>();
  const statuses = new Map<unknown, Entity>();
  for (const { accounts: members, notification } of groups) {
    for (const account of members) accounts.set(account["id"], account);
    const status = notification["status"] as Entity | null;
    if (status) statuses.set(status["id"], status);
  }
  return new Response(
    `{"accounts":${JSON.stringify([...accounts.values()])},` +
      `"statuses":${JSON.stringify([...statuses.values()])},` +
      `"notification_groups":[${groups.map(groupJson).join(",")}]}`,
    { headers: { "content-type": "application/json" } },
  );
}

async function renderGroups(
  ctx: RouteContext,
  backend: MastodonBackend,
  groups: readonly BackendNotificationGroup[],
): Promise<RenderedGroup[]> {
  const notifications = await renderNotifications(
    ctx,
    backend,
    groups.map(({ latest }) => latest),
    await statusFilters(ctx),
  );
  return groups.flatMap(({ latest, accounts, ...group }) => {
    const notification = notifications.get(latest.id);
    return notification
      ? {
          ...group,
          notification,
          accounts: accounts.map((profile) =>
            remoteAccountEntity(profile.actor, profile),
          ),
        }
      : [];
  });
}

/** The `grouped_types[]` that have groups here; absent for all of them. */
function groupedTypes(
  params: URLSearchParams,
): BackendGroupQuery["groupedTypes"] {
  const types = params.getAll("grouped_types[]");
  return types.length === 0
    ? undefined
    : GROUPED_TYPES.filter((type) => types.includes(type));
}

/** `GET /api/v2/notifications`. */
export async function handleGroupedNotifications(
  ctx: RouteContext,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:notifications");
  if (refusal) return refusal;
  const { backend } = ctx.config;

  if (!backend?.notificationGroups) {
    const { notifications, link } = await notificationPage(ctx, LIMITS);
    const response = groupsResponse(
      notifications.map((notification) => ({
        key: `ungrouped-${notification["id"] as string}`,
        count: 1,
        pageMinId: notification["id"] as string,
        notification,
        accounts: [notification["account"] as Entity],
      })),
    );
    if (link) response.headers.set("link", link);
    return response;
  }

  const params = ctx.url.searchParams;
  const types = wantedTypes(params);
  const accountId = params.get("account_id");
  const actor =
    accountId === null ? undefined : decodeRemoteAccountId(accountId);
  // Nothing can match: no type is left, or the id names no remote account.
  if (types?.length === 0 || actor === null) return groupsResponse([]);
  const query = pageQuery(ctx.url, LIMITS, ctx.config.pageSize?.max);
  const { entries, firstCursor, lastCursor } = await backend.notificationGroups(
    {
      ...query,
      sinceId: newerThan(query.sinceId),
      types,
      actor,
      ...(wantsFiltered(params) ? { includeFiltered: true } : {}),
      groupedTypes: groupedTypes(params),
    },
  );
  const response = groupsResponse(await renderGroups(ctx, backend, entries));
  const link = buildLinkHeader(ctx.url, {
    firstId: firstCursor,
    lastId: lastCursor,
  });
  if (link) response.headers.set("link", link);
  return response;
}

/** `GET /api/v2/notifications/unread_count`. */
export async function handleUnreadGroupCount(
  ctx: RouteContext,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:notifications");
  if (refusal) return refusal;
  const { backend } = ctx.config;
  if (!backend?.unreadNotificationGroups) return recordNotFound();
  const query = await unreadQuery(ctx);
  const count = query
    ? await backend.unreadNotificationGroups({
        ...query,
        groupedTypes: groupedTypes(ctx.url.searchParams),
      })
    : 0;
  return Response.json({ count });
}

/** `GET /api/v2/notifications/:group_key`. */
export async function handleGetGroup(
  ctx: RouteContext,
  key: string,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:notifications");
  if (refusal) return refusal;
  const { backend } = ctx.config;
  const group = await backend?.notificationGroup?.(key);
  if (!backend || !group) return recordNotFound();
  const rendered = await renderGroups(ctx, backend, [group]);
  return rendered.length > 0 ? groupsResponse(rendered) : recordNotFound();
}

/**
 * `GET /api/v2/notifications/:group_key/accounts`. The documentation asks for
 * `write:notifications`, and Mastodon itself for `read:notifications`, so an app
 * can have either.
 */
export async function handleGroupAccounts(
  ctx: RouteContext,
  key: string,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(
    ctx,
    "read:notifications",
    "write:notifications",
  );
  if (refusal) return refusal;
  const page = await ctx.config.backend?.notificationGroupAccounts?.(
    key,
    pageQuery(ctx.url, LIMITS, ctx.config.pageSize?.max),
  );
  if (!page) return recordNotFound();
  const response = Response.json(
    page.entries.map((profile) => remoteAccountEntity(profile.actor, profile)),
  );
  const link = buildLinkHeader(ctx.url, {
    firstId: page.firstCursor,
    lastId: page.lastCursor,
  });
  if (link) response.headers.set("link", link);
  return response;
}

/**
 * `POST /api/v2/notifications/:group_key/dismiss`. As in Mastodon, a key that
 * names no group is no error: a second press finds it empty.
 */
export async function handleDismissGroup(
  ctx: RouteContext,
  key: string,
): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.dismissNotificationGroup) {
    return recordNotFound();
  }
  const refusal = await refuseUnlessOwner(ctx, "write:notifications");
  if (refusal) return refusal;
  await backend.dismissNotificationGroup(key);
  return Response.json({});
}

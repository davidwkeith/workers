/**
 * The notifications of the owner: the list (`GET /api/v1/notifications`), its
 * grouped sibling (`GET /api/v2/notifications`), one of them, the number of
 * unread ones, and the two calls that dismiss them.
 *
 * @see https://docs.joinmastodon.org/methods/notifications/
 */

import { refuseUnlessOwner } from "./authorize.js";
import {
  NOTIFICATION_TYPES,
  type BackendEntry,
  type BackendNotificationQuery,
  type MastodonBackend,
} from "./backend.js";
import {
  credentialAccountEntity,
  decodeRemoteAccountId,
  entryNeedsOwnerAccount,
  notificationEntity,
} from "./entities.js";
import { recordNotFound } from "./errors.js";
import type { StatusFilter } from "./filter-match.js";
import { statusFilters } from "./filters.js";
import type { RouteContext } from "./handler.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";
import { createMastodonStore } from "./store.js";

const DEFAULT_LIMIT = 15;
const MAX_LIMIT = 30;
/** Mastodon's own bounds for the grouped endpoint. */
const GROUPED_DEFAULT_LIMIT = 40;
const GROUPED_MAX_LIMIT = 80;
/** Mastodon's own bounds for the number of unread notifications. */
const UNREAD_DEFAULT_LIMIT = 100;
const UNREAD_MAX_LIMIT = 1000;
/** Most backend pages one request reads to fill a filtered page. */
const MAX_BACKEND_PAGES = 5;

/** Render one page of entries, leaving out the rows that fit no type. */
async function renderNotifications(
  ctx: RouteContext,
  backend: MastodonBackend,
  entries: readonly BackendEntry[],
  filters: readonly StatusFilter[],
): Promise<Map<string, Record<string, unknown>>> {
  // The status of a like or a boost is the owner's own post, and that of a
  // `mention` is often a reply to one. Both need the real owner account, not a
  // synthesized `r_...` id. Fetch it once when any entry on the page calls for
  // it.
  const ownerAccount = entries.some(entryNeedsOwnerAccount)
    ? credentialAccountEntity(ctx.config, await backend.account())
    : undefined;
  const rendered = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    const notification = notificationEntity(entry, {
      baseUrl: ctx.config.baseUrl,
      ownerAccount,
      filters,
    });
    if (notification) rendered.set(entry.id, notification);
  }
  return rendered;
}

/** The numeric value of a snowflake id, or null for anything else. */
function idValue(id: string | undefined): bigint | null {
  return id !== undefined && /^\d+$/.test(id) ? BigInt(id) : null;
}

/** The part of `NOTIFICATION_TYPES` a request asks for; absent for all. */
function wantedTypes(
  params: URLSearchParams,
): BackendNotificationQuery["types"] {
  const types = new Set(params.getAll("types[]"));
  const excluded = new Set(params.getAll("exclude_types[]"));
  if (types.size === 0 && excluded.size === 0) return undefined;
  return NOTIFICATION_TYPES.filter(
    (type) => (types.size === 0 || types.has(type)) && !excluded.has(type),
  );
}

/**
 * The notifications that a list request asks for, newest first, and the `Link`
 * header for the pages around them.
 *
 * `types[]`, `exclude_types[]` and `account_id` are applied here, so this reads
 * on through the backend's pages until the page is full. Those that wait in a
 * request are in the list for `include_filtered`, and for `account_id`, because an
 * app reads the notifications of a request that way.
 */
async function notificationPage(
  ctx: RouteContext,
  defaults: { readonly limit: number; readonly max: number },
): Promise<{
  readonly notifications: Record<string, unknown>[];
  readonly link: string | null;
}> {
  const params = ctx.url.searchParams;
  const types = wantedTypes(params);
  const accountId = params.get("account_id");
  const actor = accountId ? decodeRemoteAccountId(accountId) : null;
  const includeFiltered =
    accountId !== null ||
    ["true", "1"].includes(params.get("include_filtered") ?? "");
  const wanted = (notification: Record<string, unknown>): boolean => {
    const account = notification["account"] as Record<string, unknown>;
    return (
      (!types || types.some((type) => type === notification["type"])) &&
      (accountId === null || account["id"] === accountId)
    );
  };

  const { limit, maxId, sinceId, minId } = pageQuery(
    ctx.url,
    defaults,
    ctx.config.pageSize?.max,
  );
  // `min_id` walks up from the bound, everything else walks down from the
  // newest. The bound at the other end is applied here and not by the backend,
  // whose same-millisecond tiebreak is for one bound at a time.
  const ascending = idValue(minId) !== null;
  const end = idValue(ascending ? maxId : sinceId);
  const kept: Record<string, unknown>[] = [];
  const seen: string[] = [];
  let cursor = ascending ? minId : maxId;
  let done = types?.length === 0;
  const { backend } = ctx.config;
  const filters = await statusFilters(ctx);
  for (let read = 0; backend && !done && read < MAX_BACKEND_PAGES; read += 1) {
    const { entries } = await backend.notifications({
      limit,
      ...(ascending ? { minId: cursor } : { maxId: cursor }),
      types,
      ...(actor === null ? {} : { actor }),
      ...(includeFiltered ? { includeFiltered } : {}),
    });
    const rendered = await renderNotifications(ctx, backend, entries, filters);
    // A backend page is newest first, whichever way it was selected.
    for (const { id } of ascending ? [...entries].reverse() : entries) {
      const value = idValue(id);
      if (
        end !== null &&
        value !== null &&
        (ascending ? value >= end : value <= end)
      ) {
        done = true;
        break;
      }
      seen.push(id);
      const notification = rendered.get(id);
      if (notification && wanted(notification)) kept.push(notification);
      if (kept.length >= limit) {
        done = true;
        break;
      }
    }
    if (entries.length < limit) done = true;
    cursor = seen[seen.length - 1];
  }
  if (ascending) {
    kept.reverse();
    seen.reverse();
  }

  return {
    notifications: kept,
    link: buildLinkHeader(ctx.url, {
      firstId: seen[0],
      lastId: seen[seen.length - 1],
    }),
  };
}

export async function handleNotifications(
  ctx: RouteContext,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:notifications");
  if (refusal) return refusal;

  const { notifications, link } = await notificationPage(ctx, {
    limit: DEFAULT_LIMIT,
    max: MAX_LIMIT,
  });
  const response = Response.json(notifications);
  if (link) response.headers.set("link", link);
  return response;
}

/**
 * One notification as a `NotificationGroup` of one, already serialized.
 * Mastodon sends `most_recent_notification_id` as a JSON number, and Ice Cubes
 * decodes nothing else. A snowflake id is larger than a JavaScript number can
 * hold exactly, so its digits are written as they are.
 */
function groupJson(notification: Record<string, unknown>): string {
  const id = notification["id"] as string;
  const status = notification["status"] as Record<string, unknown> | null;
  const account = notification["account"] as Record<string, unknown>;
  const rest = JSON.stringify({
    group_key: `ungrouped-${id}`,
    notifications_count: 1,
    type: notification["type"],
    page_min_id: id,
    page_max_id: id,
    latest_page_notification_at: notification["created_at"],
    sample_account_ids: [account["id"]],
    ...(status ? { status_id: status["id"] } : {}),
  });
  const number = idValue(id)?.toString() ?? JSON.stringify(id);
  return `{"most_recent_notification_id":${number},${rest.slice(1)}`;
}

/**
 * `GET /api/v2/notifications` — `GroupedNotificationsResults`. Each
 * notification is its own group, with the `ungrouped-{id}` key that Mastodon
 * uses for one it does not group. A true group must count its members on every
 * page, which the backend seam cannot do. A group of one never needs that, and
 * a client that adds the counts up (the Metrics view of Ice Cubes) gets the
 * right total for each day.
 */
export async function handleGroupedNotifications(
  ctx: RouteContext,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:notifications");
  if (refusal) return refusal;

  const { notifications, link } = await notificationPage(ctx, {
    limit: GROUPED_DEFAULT_LIMIT,
    max: GROUPED_MAX_LIMIT,
  });
  const accounts = new Map<unknown, unknown>();
  const statuses = new Map<unknown, unknown>();
  for (const notification of notifications) {
    const account = notification["account"] as Record<string, unknown>;
    accounts.set(account["id"], account);
    const status = notification["status"] as Record<string, unknown> | null;
    if (status) statuses.set(status["id"], status);
  }
  const response = new Response(
    `{"accounts":${JSON.stringify([...accounts.values()])},` +
      `"statuses":${JSON.stringify([...statuses.values()])},` +
      `"notification_groups":[${notifications.map(groupJson).join(",")}]}`,
    { headers: { "content-type": "application/json" } },
  );
  if (link) response.headers.set("link", link);
  return response;
}

/**
 * `GET /api/v1/notifications/:id` — one notification of the list. Ice Cubes asks
 * for it when the owner taps a push alert, and opens the `status` in it.
 */
export async function handleGetNotification(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:notifications");
  if (refusal) return refusal;
  const { backend } = ctx.config;
  const entry = await backend?.notification?.(id);
  if (!backend || !entry) return recordNotFound();

  const filters = await statusFilters(ctx);
  const rendered = await renderNotifications(ctx, backend, [entry], filters);
  const notification = rendered.get(entry.id);
  return notification ? Response.json(notification) : recordNotFound();
}

/**
 * `GET /api/v1/notifications/unread_count` — how many notifications are newer
 * than the saved `notifications` marker, all of them without one.
 */
export async function handleUnreadCount(ctx: RouteContext): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:notifications");
  if (refusal) return refusal;
  const { backend } = ctx.config;
  if (!backend?.unreadNotifications) return recordNotFound();

  const params = ctx.url.searchParams;
  const types = wantedTypes(params);
  const accountId = params.get("account_id");
  const actor =
    accountId === null ? undefined : decodeRemoteAccountId(accountId);
  // An id that names no remote account caused no notification.
  if (types?.length === 0 || actor === null) return Response.json({ count: 0 });

  const { limit } = pageQuery(ctx.url, {
    limit: UNREAD_DEFAULT_LIMIT,
    max: UNREAD_MAX_LIMIT,
  });
  const [marker] = await createMastodonStore(ctx.env).getMarkers([
    "notifications",
  ]);
  const count = await backend.unreadNotifications({
    limit,
    sinceId: marker?.lastReadId,
    types,
    actor,
  });
  return Response.json({ count });
}

/** `POST /api/v1/notifications/:id/dismiss`. */
export async function handleDismissNotification(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.dismissNotification) return recordNotFound();
  const refusal = await refuseUnlessOwner(ctx, "write:notifications");
  if (refusal) return refusal;
  return (await backend.dismissNotification(id))
    ? Response.json({})
    : recordNotFound();
}

/** `POST /api/v1/notifications/clear` — dismiss all of them. */
export async function handleClearNotifications(
  ctx: RouteContext,
): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.clearNotifications) return recordNotFound();
  const refusal = await refuseUnlessOwner(ctx, "write:notifications");
  if (refusal) return refusal;
  await backend.clearNotifications();
  return Response.json({});
}

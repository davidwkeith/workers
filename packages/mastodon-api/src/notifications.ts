/**
 * The notifications of the owner: the list (`GET /api/v1/notifications`), one of
 * them, the number of unread ones, and the two calls that dismiss them. The
 * groups (`/api/v2/notifications`) are in `notification-groups.ts`.
 *
 * @see https://docs.joinmastodon.org/methods/notifications/
 */

import { refuseUnlessOwner } from "./authorize.js";
import {
  NOTIFICATION_TYPES,
  type BackendEntry,
  type BackendNotificationQuery,
  type BackendUnreadQuery,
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
/** Mastodon's own bounds for the number of unread notifications. */
const UNREAD_DEFAULT_LIMIT = 100;
const UNREAD_MAX_LIMIT = 1000;
/** Most backend pages one request reads to fill a filtered page. */
const MAX_BACKEND_PAGES = 5;

/** Render one page of entries, leaving out the rows that fit no type. */
export async function renderNotifications(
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
export function idValue(id: string | undefined): bigint | null {
  return id !== undefined && /^\d+$/.test(id) ? BigInt(id) : null;
}

/**
 * A lower bound from an app, for the notifications that are newer.
 *
 * `most_recent_notification_id` is a JSON number, and an app in JavaScript rounds
 * one that is this large. Phanpy saves the result as the read position and sends
 * it as `since_id`. When it is less than the id of the notification that the owner
 * just read, that one stays unread. So a bound that has the digits of a rounded
 * number means every id that rounds to it. Those are at most some numbers apart,
 * and all in one millisecond.
 */
export function newerThan(id: string | undefined): string | undefined {
  if (id === undefined || !/^\d{16,19}$/.test(id)) return id;
  const rounded = Number(id);
  if (Number.isSafeInteger(rounded) || String(rounded) !== id) return id;
  let last = BigInt(id);
  while (Number(last + 1n) === rounded) last += 1n;
  return last.toString();
}

/** The part of `NOTIFICATION_TYPES` a request asks for; absent for all. */
export function wantedTypes(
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
 * Whether a list has those that wait in a request too. An app reads the
 * notifications of a request with `account_id` alone.
 */
export const wantsFiltered = (params: URLSearchParams): boolean =>
  params.has("account_id") ||
  ["true", "1"].includes(params.get("include_filtered") ?? "");

/**
 * The notifications that a list request asks for, newest first, and the `Link`
 * header for the pages around them.
 *
 * `types[]`, `exclude_types[]` and `account_id` are applied here, so this reads
 * on through the backend's pages until the page is full. Those that wait in a
 * request are left out, but for `wantsFiltered`.
 */
export async function notificationPage(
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
  const includeFiltered = wantsFiltered(params);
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
  const end = idValue(ascending ? maxId : newerThan(sinceId));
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
 * What an `unread_count` request asks for: what is newer than the saved
 * `notifications` marker, or all of it without one. `null` when no notification
 * can match.
 */
export async function unreadQuery(
  ctx: RouteContext,
): Promise<BackendUnreadQuery | null> {
  const params = ctx.url.searchParams;
  const types = wantedTypes(params);
  const accountId = params.get("account_id");
  const actor =
    accountId === null ? undefined : decodeRemoteAccountId(accountId);
  // An id that names no remote account caused no notification.
  if (types?.length === 0 || actor === null) return null;

  const { limit } = pageQuery(ctx.url, {
    limit: UNREAD_DEFAULT_LIMIT,
    max: UNREAD_MAX_LIMIT,
  });
  const [marker] = await createMastodonStore(ctx.env).getMarkers([
    "notifications",
  ]);
  return { limit, sinceId: newerThan(marker?.lastReadId), types, actor };
}

/** `GET /api/v1/notifications/unread_count`. */
export async function handleUnreadCount(ctx: RouteContext): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:notifications");
  if (refusal) return refusal;
  const { backend } = ctx.config;
  if (!backend?.unreadNotifications) return recordNotFound();
  const query = await unreadQuery(ctx);
  const count = query ? await backend.unreadNotifications(query) : 0;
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

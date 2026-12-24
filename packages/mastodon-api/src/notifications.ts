/**
 * `GET /api/v1/notifications` and its grouped sibling
 * `GET /api/v2/notifications` — favourite/reblog/mention, plus follow once the
 * backend stores inbound Follows.
 */

import { authenticateBearer } from "./auth.js";
import {
  NOTIFICATION_TYPES,
  type BackendEntry,
  type BackendNotificationQuery,
  type MastodonBackend,
} from "./backend.js";
import {
  credentialAccountEntity,
  entryNeedsOwnerAccount,
  notificationEntity,
} from "./entities.js";
import { accountRequired, invalidToken } from "./errors.js";
import type { RouteContext } from "./handler.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";
import { createMastodonStore } from "./store.js";

const DEFAULT_LIMIT = 15;
const MAX_LIMIT = 30;
/** Mastodon's own bounds for the grouped endpoint. */
const GROUPED_DEFAULT_LIMIT = 40;
const GROUPED_MAX_LIMIT = 80;
/** Most backend pages one request reads to fill a filtered page. */
const MAX_BACKEND_PAGES = 5;

/** Render one page of entries, leaving out the rows that fit no type. */
async function renderNotifications(
  ctx: RouteContext,
  backend: MastodonBackend,
  entries: readonly BackendEntry[],
): Promise<Map<string, Record<string, unknown>>> {
  // A `mention` notification for a reply to the owner's own post — the most
  // common reply-threading path — needs the real owner account so the
  // embedded status's `in_reply_to_account_id` resolves to it rather than a
  // synthesized `r_...` id. Fetch it once when any entry on the page calls
  // for it.
  const ownerAccount = entries.some(entryNeedsOwnerAccount)
    ? credentialAccountEntity(ctx.config, await backend.account())
    : undefined;
  const rendered = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    const notification = notificationEntity(entry, {
      baseUrl: ctx.config.baseUrl,
      ownerAccount,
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
 * on through the backend's pages until the page is full.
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
  for (let read = 0; backend && !done && read < MAX_BACKEND_PAGES; read += 1) {
    const { entries } = await backend.notifications(
      ascending
        ? { limit, minId: cursor, types }
        : { limit, maxId: cursor, types },
    );
    const rendered = await renderNotifications(ctx, backend, entries);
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
  const token = await authenticateBearer(
    ctx.request,
    createMastodonStore(ctx.env),
  );
  if (!token) return invalidToken();
  if (token.accountId === null) return accountRequired();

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
  const token = await authenticateBearer(
    ctx.request,
    createMastodonStore(ctx.env),
  );
  if (!token) return invalidToken();
  if (token.accountId === null) return accountRequired();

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

/**
 * The notification policy of the owner, and the requests: the notifications that
 * the policy keeps out of the list, one request for each account.
 *
 * @see https://docs.joinmastodon.org/methods/notifications/#get-policy
 * @see https://docs.joinmastodon.org/methods/notifications/#get-requests
 */

import { refuseUnlessOwner } from "./authorize.js";
import type {
  BackendNotificationPolicy,
  BackendNotificationRequest,
  BackendPolicyState,
} from "./backend.js";
import {
  credentialAccountEntity,
  entryNeedsOwnerAccount,
  remoteAccountEntity,
  statusEntity,
} from "./entities.js";
import { recordNotFound, unprocessable } from "./errors.js";
import type { RouteContext } from "./handler.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";
import { readFields } from "./statuses-write.js";

/** Mastodon's own bounds for the list of requests. */
const DEFAULT_LIMIT = 40;
const MAX_LIMIT = 80;
/** Most requests that one call answers. */
const MAX_ANSWERED = 100;

/** Mastodon's name for each part of the policy. */
const POLICY_FIELDS = {
  for_not_following: "notFollowing",
  for_not_followers: "notFollowers",
  for_new_accounts: "newAccounts",
  for_private_mentions: "privateMentions",
  for_limited_accounts: "limitedAccounts",
} as const satisfies Record<string, keyof BackendNotificationPolicy>;
const POLICY_VALUES = ["accept", "filter", "drop"] as const;

/** The `NotificationPolicy` entity. Without a backend member, all is shown. */
function policyEntity(state?: BackendPolicyState): Record<string, unknown> {
  return {
    ...Object.fromEntries(
      Object.entries(POLICY_FIELDS).map(([field, key]) => [
        field,
        state?.policy[key] ?? "accept",
      ]),
    ),
    summary: {
      pending_requests_count: state?.pendingRequests ?? 0,
      pending_notifications_count: state?.pendingNotifications ?? 0,
    },
  };
}

/** `GET /api/v2/notifications/policy`. */
export async function handleGetPolicy(ctx: RouteContext): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:notifications");
  if (refusal) return refusal;
  const { backend } = ctx.config;
  return Response.json(
    policyEntity(await backend?.notificationFilter?.policy()),
  );
}

/**
 * `PATCH /api/v2/notifications/policy`, also as a `PUT`, which Ice Cubes sends.
 * It changes what the body names. Ice Cubes sends the whole entity back, so an
 * unknown field is no error.
 */
export async function handleUpdatePolicy(ctx: RouteContext): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  const filter = backend?.notificationFilter;
  if (!allowWrites || !filter) return recordNotFound();
  const refusal = await refuseUnlessOwner(ctx, "write:notifications");
  if (refusal) return refusal;

  const fields = {
    ...Object.fromEntries(ctx.url.searchParams),
    ...(await readFields(ctx.request)),
  };
  const change: Partial<
    Record<keyof BackendNotificationPolicy, (typeof POLICY_VALUES)[number]>
  > = {};
  for (const [field, key] of Object.entries(POLICY_FIELDS)) {
    if (fields[field] === undefined) continue;
    const value = POLICY_VALUES.find((each) => each === fields[field]);
    if (!value) {
      return unprocessable(
        `'${String(fields[field])}' is not a valid ${field}`,
      );
    }
    change[key] = value;
  }
  return Response.json(policyEntity(await filter.setPolicy(change)));
}

/** The `NotificationRequest` entities, whose count is a text in Mastodon. */
async function requestEntities(
  { config }: RouteContext,
  requests: readonly BackendNotificationRequest[],
): Promise<Record<string, unknown>[]> {
  const { backend, baseUrl } = config;
  const ownerAccount =
    backend && requests.some(({ post }) => post && entryNeedsOwnerAccount(post))
      ? credentialAccountEntity(config, await backend.account())
      : undefined;
  return requests.map(({ id, profile, count, firstAt, lastAt, post }) => ({
    id,
    created_at: new Date(firstAt).toISOString(),
    updated_at: new Date(lastAt).toISOString(),
    notifications_count: String(count),
    account: remoteAccountEntity(profile.actor, profile),
    last_status: post ? statusEntity(post, { baseUrl, ownerAccount }) : null,
  }));
}

/** `GET /api/v1/notifications/requests`. */
export async function handleRequests(ctx: RouteContext): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:notifications");
  if (refusal) return refusal;
  const { backend, pageSize } = ctx.config;
  const page = await backend?.notificationFilter?.requests(
    pageQuery(ctx.url, { limit: DEFAULT_LIMIT, max: MAX_LIMIT }, pageSize?.max),
  );
  const response = Response.json(
    await requestEntities(ctx, page?.entries ?? []),
  );
  const link = buildLinkHeader(ctx.url, {
    firstId: page?.firstCursor,
    lastId: page?.lastCursor,
  });
  if (link) response.headers.set("link", link);
  return response;
}

/** `GET /api/v1/notifications/requests/:id`. */
export async function handleRequest(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:notifications");
  if (refusal) return refusal;
  const request = await ctx.config.backend?.notificationFilter?.request(id);
  if (!request) return recordNotFound();
  const [entity] = await requestEntities(ctx, [request]);
  return Response.json(entity);
}

/**
 * `GET /api/v1/notifications/requests/merged` — whether the notifications of the
 * accepted requests are in the list. The accept call puts them there at once.
 */
export async function handleRequestsMerged(
  ctx: RouteContext,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:notifications");
  return refusal ?? Response.json({ merged: true });
}

/**
 * `POST /api/v1/notifications/requests/:id/accept` and `/dismiss`, and without
 * an id both for all in `id[]`. There an id that names no request is no error,
 * as in Mastodon. Ice Cubes sends the ids in the query.
 */
export async function handleAnswerRequests(
  ctx: RouteContext,
  answer: "accept" | "dismiss",
  id?: string,
): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  const filter = backend?.notificationFilter;
  if (!allowWrites || !filter) return recordNotFound();
  const refusal = await refuseUnlessOwner(ctx, "write:notifications");
  if (refusal) return refusal;

  if (id !== undefined) {
    return (await filter.answer([id], answer)) > 0
      ? Response.json({})
      : recordNotFound();
  }
  const { searchParams } = ctx.url;
  const { id: sent } = await readFields(ctx.request);
  const ids = [
    ...searchParams.getAll("id[]"),
    ...searchParams.getAll("id"),
    ...[sent ?? []].flat().map(String),
  ];
  const wanted = [...new Set(ids)].slice(0, MAX_ANSWERED);
  if (wanted.length > 0) await filter.answer(wanted, answer);
  return Response.json({});
}

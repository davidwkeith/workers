/**
 * More of `/api/v1/statuses`: several statuses by id, who liked or boosted one,
 * the pins on the owner's profile, and the mute of a thread.
 *
 * @see https://docs.joinmastodon.org/methods/statuses/
 * @see spec/packages/mastodon-api.md § Likes, boosts, pins and muted threads
 */

import { ownerCredentialAccount } from "./accounts.js";
import { refuseUnlessOwner } from "./authorize.js";
import type { BackendInteraction } from "./backend.js";
import { entryNeedsOwnerAccount, statusEntity } from "./entities.js";
import { mastodonError, recordNotFound, unprocessable } from "./errors.js";
import { statusFilters } from "./filters.js";
import { accountPage } from "./follows.js";
import type { RouteContext } from "./handler.js";
import { pageQuery } from "./pagination.js";
import { ownStatus, refuseWrite } from "./statuses-write.js";

/** Mastodon's own limit. */
const MAX_STATUSES = 20;

/**
 * `GET /api/v1/statuses?id[]=…` — the held statuses with these ids, in the same
 * order, without those that are not held.
 */
export async function handleStatuses(ctx: RouteContext): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:statuses");
  if (refusal) return refusal;
  const { backend, baseUrl } = ctx.config;
  if (!backend) return Response.json([]);
  const ids = new Set([
    ...ctx.url.searchParams.getAll("id[]"),
    ...ctx.url.searchParams.getAll("id"),
  ]);
  if (ids.size > MAX_STATUSES) {
    return unprocessable(`Cannot ask for more than ${MAX_STATUSES} statuses`);
  }
  const entries = (
    await Promise.all([...ids].map((id) => backend.entry(id)))
  ).filter((entry) => entry !== null);
  const ownerAccount = entries.some(entryNeedsOwnerAccount)
    ? await ownerCredentialAccount(ctx)
    : undefined;
  const filters = await statusFilters(ctx);
  return Response.json(
    entries.map((entry) =>
      statusEntity(entry, { baseUrl, ownerAccount, filters }),
    ),
  );
}

/**
 * `GET /api/v1/statuses/:id/favourited_by` and `/reblogged_by` — the accounts
 * that the backend knows of. Mastodon shows them to everyone for a public post;
 * here they are for the owner alone, as the status is.
 */
export async function handleInteractedBy(
  ctx: RouteContext,
  id: string,
  kind: Exclude<BackendInteraction, "bookmark">,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:statuses");
  if (refusal) return refusal;
  const { backend, pageSize } = ctx.config;
  if (!(await backend?.entry(id))) return recordNotFound();
  if (!backend?.interactedBy) return Response.json([]);
  const query = pageQuery(ctx.url, { limit: 40, max: 80 }, pageSize?.max);
  return accountPage(ctx, await backend.interactedBy(id, kind, query));
}

/** `POST /api/v1/statuses/:id/pin` and `/unpin`. */
export async function handleSetPinned(
  ctx: RouteContext,
  id: string,
  pinned: boolean,
): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.setPinned) return recordNotFound();
  const refusal = await refuseWrite(ctx, "write:accounts");
  if (refusal) return refusal;
  const entry = await backend.setPinned(id, pinned);
  if ("refused" in entry) return mastodonError(entry.refused, entry.message);
  return ownStatus(ctx, backend, entry);
}

/** `POST /api/v1/statuses/:id/mute` and `/unmute`: the thread of the status. */
export async function handleSetThreadMuted(
  ctx: RouteContext,
  id: string,
  muted: boolean,
): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.setThreadMuted) return recordNotFound();
  const refusal = await refuseWrite(ctx, "write:mutes");
  if (refusal) return refusal;
  const entry = await backend.setThreadMuted(id, muted);
  return entry ? ownStatus(ctx, backend, entry) : recordNotFound();
}

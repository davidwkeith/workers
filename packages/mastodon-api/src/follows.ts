/**
 * Who follows whom: `GET /api/v1/accounts/:id/followers` and `/following`,
 * `GET /api/v1/accounts/familiar_followers`, and
 * `POST /api/v1/accounts/:id/remove_from_followers`.
 *
 * @see spec/packages/mastodon-api.md § Followers and following
 */

import { ownerCredentialAccount } from "./accounts.js";
import { refuseUnlessOwner } from "./authorize.js";
import type { BackendCursorPage, BackendListedAccount } from "./backend.js";
import { OWNER_ACCOUNT_ID } from "./config.js";
import {
  decodeRemoteAccountId,
  relationshipEntity,
  remoteAccountEntity,
} from "./entities.js";
import { mastodonError, recordNotFound } from "./errors.js";
import type { RouteContext } from "./handler.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";
import { refuseWrite } from "./statuses-write.js";

/** Most ids that one `familiar_followers` request may ask for. */
const MAX_FAMILIAR = 80;

/** One page of a list of accounts, with the cursors of the list in `Link`. */
export async function accountPage(
  ctx: RouteContext,
  { entries, firstCursor, lastCursor }: BackendCursorPage<BackendListedAccount>,
): Promise<Response> {
  const owner = entries.some(({ isOwner }) => isOwner)
    ? await ownerCredentialAccount(ctx)
    : undefined;
  const response = Response.json(
    entries.map(({ profile, isOwner }) =>
      isOwner ? owner : remoteAccountEntity(profile.actor, profile),
    ),
  );
  const link = buildLinkHeader(ctx.url, {
    firstId: firstCursor,
    lastId: lastCursor,
  });
  if (link) response.headers.set("link", link);
  return response;
}

/**
 * `GET /api/v1/accounts/:id/followers` and `/following`. The list is for the
 * owner alone: any app can get an app-level token with no approval, and must not
 * learn from it whom the owner knows, or make this deployment send requests to
 * another server. Such a token gets an empty list, as from an account that hides
 * its followers.
 */
export async function handleAccountFollows(
  ctx: RouteContext,
  id: string,
  kind: "followers" | "following",
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:accounts");
  const isAppToken = refusal?.status === 422;
  if (refusal && !isAppToken) return refusal;
  const actorIri =
    id === OWNER_ACCOUNT_ID ? undefined : decodeRemoteAccountId(id);
  if (actorIri === null) return recordNotFound();
  const { backend } = ctx.config;
  if (isAppToken || !backend?.accountFollows) return Response.json([]);

  return accountPage(
    ctx,
    await backend.accountFollows(
      kind,
      pageQuery(ctx.url, { limit: 40, max: 80 }, ctx.config.pageSize?.max),
      actorIri,
    ),
  );
}

/**
 * `GET /api/v1/accounts/familiar_followers?id[]=…` — an empty list for each
 * account: this deployment does not know which of the accounts that the owner
 * follows also follow another one.
 */
export async function handleFamiliarFollowers(
  ctx: RouteContext,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:follows");
  if (refusal) return refusal;
  const ids = new Set([
    ...ctx.url.searchParams.getAll("id[]"),
    ...ctx.url.searchParams.getAll("id"),
  ]);
  return Response.json(
    [...ids]
      .filter((id) => id === OWNER_ACCOUNT_ID || decodeRemoteAccountId(id))
      .slice(0, MAX_FAMILIAR)
      .map((id) => ({ id, accounts: [] })),
  );
}

/**
 * `POST /api/v1/accounts/:id/remove_from_followers` — part of the opt-in write
 * surface. As in Mastodon, an account that is not a follower is no error.
 */
export async function handleRemoveFollower(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.removeFollower) return recordNotFound();
  const refusal = await refuseWrite(ctx, "write:follows");
  if (refusal) return refusal;
  if (id === OWNER_ACCOUNT_ID) {
    return mastodonError(403, "This action is not allowed");
  }
  const actorIri = decodeRemoteAccountId(id);
  if (!actorIri) return recordNotFound();
  return Response.json(
    relationshipEntity(actorIri, await backend.removeFollower(actorIri)),
  );
}

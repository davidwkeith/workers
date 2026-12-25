/**
 * More of `/api/v1/accounts`: several accounts by id, one account by its
 * handle, and the owner's private note about an account. Also the two other
 * places that show the owner: the directory and `/oauth/userinfo`.
 *
 * @see https://docs.joinmastodon.org/methods/accounts/
 */

import { ownerCredentialAccount } from "./accounts.js";
import { refuseUnlessOwner } from "./authorize.js";
import { OWNER_ACCOUNT_ID } from "./config.js";
import {
  decodeRemoteAccountId,
  relationshipEntity,
  remoteAccountEntity,
  remoteAccountName,
  TRANSPARENT_PIXEL,
} from "./entities.js";
import { mastodonError, recordNotFound, unprocessable } from "./errors.js";
import type { RouteContext } from "./handler.js";
import { readFields, refuseWrite } from "./statuses-write.js";

/** Mastodon's own limits. */
const MAX_ACCOUNTS = 40;
const MAX_NOTE_LENGTH = 2000;

/** The owner's `Account`, without what only `verify_credentials` has. */
async function ownerAccount(
  ctx: RouteContext,
): Promise<Record<string, unknown>> {
  const { source: _source, ...account } = await ownerCredentialAccount(ctx);
  return account;
}

/**
 * `GET /api/v1/accounts?id[]=…` — the accounts with these ids, without those
 * that are not there. The route is public in Mastodon. Here a request without a
 * token gets the owner's account alone: the profile of another one shows that
 * this deployment knows it, and so whom the owner follows. The same goes for an
 * app-level token, which any app gets with no approval.
 */
export async function handleAccounts(ctx: RouteContext): Promise<Response> {
  let isOwner = false;
  if (ctx.request.headers.has("authorization")) {
    const refusal = await refuseUnlessOwner(ctx, "read:accounts");
    if (refusal && refusal.status !== 422) return refusal;
    isOwner = !refusal;
  }
  const ids = new Set([
    ...ctx.url.searchParams.getAll("id[]"),
    ...ctx.url.searchParams.getAll("id"),
  ]);
  if (ids.size > MAX_ACCOUNTS) {
    return unprocessable(`Cannot ask for more than ${MAX_ACCOUNTS} accounts`);
  }
  const { backend } = ctx.config;
  const accounts = await Promise.all(
    [...ids].map(async (id) => {
      if (id === OWNER_ACCOUNT_ID) return ownerAccount(ctx);
      const actorIri = isOwner ? decodeRemoteAccountId(id) : null;
      return actorIri
        ? remoteAccountEntity(actorIri, await backend?.actorProfile?.(actorIri))
        : null;
    }),
  );
  return Response.json(accounts.filter((account) => account !== null));
}

/**
 * `GET /api/v1/directory` — the accounts to discover here: the owner. Mastodon
 * also lists accounts of other servers, which would show whom the owner knows.
 *
 * @see https://docs.joinmastodon.org/methods/directory/
 */
export async function handleDirectory(ctx: RouteContext): Promise<Response> {
  const isPastOwner = Number(ctx.url.searchParams.get("offset")) > 0;
  return Response.json(isPastOwner ? [] : [await ownerAccount(ctx)]);
}

/**
 * `GET` and `POST /oauth/userinfo` — who the owner is, as OpenID Connect claims.
 * An app that only signs people in needs no more than the `profile` scope.
 *
 * @see https://docs.joinmastodon.org/methods/oauth/#userinfo
 */
export async function handleUserinfo(ctx: RouteContext): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "profile");
  if (refusal) return refusal;
  const account = await ownerAccount(ctx);
  return Response.json({
    iss: new URL("/", ctx.config.baseUrl).href,
    sub: account["uri"],
    name: account["display_name"],
    preferred_username: account["username"],
    profile: account["url"],
    // Not the pixel that stands in for a missing avatar: it is no picture.
    ...(account["avatar"] === TRANSPARENT_PIXEL
      ? {}
      : { picture: account["avatar"] }),
  });
}

/**
 * `GET /api/v1/accounts/lookup?acct=…` — the known account with this handle.
 * As in Mastodon, no other server is asked. For the owner alone, like the
 * search: the answer shows whom this deployment knows.
 */
export async function handleLookup(ctx: RouteContext): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:accounts");
  if (refusal) return refusal;
  const { account, backend, baseUrl } = ctx.config;
  const acct = (ctx.url.searchParams.get("acct") ?? "")
    .trim()
    .replace(/^(?:acct:)?@?/i, "")
    .toLowerCase();
  const username = account.username.toLowerCase();
  if (acct === username || acct === `${username}@${new URL(baseUrl).host}`) {
    return Response.json(await ownerAccount(ctx));
  }
  // A name without a server is an account of this server: only the owner.
  if (!acct.includes("@") || !backend?.search) return recordNotFound();
  const { accounts } = await backend.search({
    q: acct,
    accounts: { limit: 5, offset: 0, following: false, resolve: false },
  });
  const profile = accounts.find(
    (found) =>
      remoteAccountName(found.actor, found).acct.toLowerCase() === acct,
  );
  return profile
    ? Response.json(remoteAccountEntity(profile.actor, profile))
    : recordNotFound();
}

/**
 * `POST /api/v1/accounts/:id/note` — part of the opt-in write surface. Without
 * a `comment`, or with a blank one, the note is deleted.
 */
export async function handleSetNote(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.setNote) return recordNotFound();
  const refusal = await refuseWrite(ctx, "write:accounts");
  if (refusal) return refusal;
  if (id === OWNER_ACCOUNT_ID) {
    return mastodonError(403, "This action is not allowed");
  }
  const actorIri = decodeRemoteAccountId(id);
  if (!actorIri) return recordNotFound();
  const { comment } = await readFields(ctx.request);
  const note = typeof comment === "string" ? comment : "";
  // Characters as a person counts them, not UTF-16 units.
  if ([...note].length > MAX_NOTE_LENGTH) {
    return unprocessable(
      `Validation failed: Comment is too long (maximum is ${MAX_NOTE_LENGTH} characters)`,
    );
  }
  const state = await backend.setNote(actorIri, note.trim() ? note : "");
  return state
    ? Response.json(relationshipEntity(actorIri, state))
    : recordNotFound();
}

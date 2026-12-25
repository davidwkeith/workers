/**
 * What a bearer token may do: the check in front of each read route, and of the
 * writes that only the owner sees (markers, dismissed notifications). The scope
 * of a route is the one in Mastodon's documentation, and the answers come in
 * Mastodon's order: `401` without a valid token, `403` without the scope, `422`
 * for an app-level token on a route that needs the owner.
 *
 * @see https://docs.joinmastodon.org/api/oauth-scopes/
 * @see spec/packages/mastodon-api.md § Scopes
 */

import { authenticateBearer, tokenHasScope, type Scope } from "./auth.js";
import { accountRequired, insufficientScope, invalidToken } from "./errors.js";
import type { RouteContext } from "./handler.js";
import { createMastodonStore } from "./store.js";

async function refusal(
  ctx: RouteContext,
  scopes: readonly Scope[],
  ownerOnly: boolean,
): Promise<Response | null> {
  const token = await authenticateBearer(
    ctx.request,
    createMastodonStore(ctx.env),
  );
  if (!token) return invalidToken();
  if (
    scopes.length > 0 &&
    !scopes.some((scope) => tokenHasScope(token.scope, scope))
  ) {
    return insufficientScope();
  }
  return ownerOnly && token.accountId === null ? accountRequired() : null;
}

/**
 * The answer to a request without a valid token that has one of `scopes`, or
 * `null` when it may go on. Without `scopes`, any valid token will do. An
 * app-level token passes too: use {@link refuseUnlessOwner} for what only the
 * owner may see.
 */
export function refuseUnlessToken(
  ctx: RouteContext,
  ...scopes: readonly Scope[]
): Promise<Response | null> {
  return refusal(ctx, scopes, false);
}

/** As {@link refuseUnlessToken}, for a route that needs the owner's token. */
export function refuseUnlessOwner(
  ctx: RouteContext,
  ...scopes: readonly [Scope, ...Scope[]]
): Promise<Response | null> {
  return refusal(ctx, scopes, true);
}

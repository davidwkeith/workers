/**
 * `GET /api/v1/accounts/verify_credentials` — the owner's CredentialAccount.
 * Requires an account-bound token: an app-level (`client_credentials`) token
 * is enough to identify the app, not the user, and Mastodon answers it with
 * `422` here. Live counts come from the phase-2 backend when configured;
 * zeros otherwise (clients render zeros fine).
 */

import { authenticateBearer, tokenHasScope } from "./auth.js";
import { refuseUnlessOwner, refuseUnlessToken } from "./authorize.js";
import type {
  BackendAccount,
  BackendEntry,
  BackendPage,
  BackendStatusFilter,
} from "./backend.js";
import { OWNER_ACCOUNT_ID } from "./config.js";
import {
  credentialAccountEntity,
  decodeRemoteAccountId,
  entryNeedsOwnerAccount,
  profileEntity,
  relationshipEntity,
  remoteAccountEntity,
  statusEntity,
} from "./entities.js";
import {
  accountRequired,
  insufficientScope,
  invalidToken,
  mastodonError,
  recordNotFound,
} from "./errors.js";
import { statusFilters } from "./filters.js";
import type { RouteContext } from "./handler.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";
import { createMastodonStore } from "./store.js";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 40;
/** Most ids one `accounts/relationships` request may ask for. */
const MAX_RELATIONSHIPS = 80;

/** What the backend knows about the owner's account. */
async function ownerAccount({ config }: RouteContext): Promise<BackendAccount> {
  return (
    (await config.backend?.account()) ?? {
      counts: { followers: 0, following: 0, statuses: 0 },
    }
  );
}

/** The owner's `CredentialAccount`, with what the backend knows about it. */
export async function ownerCredentialAccount(
  ctx: RouteContext,
): Promise<Record<string, unknown>> {
  return credentialAccountEntity(ctx.config, await ownerAccount(ctx));
}

/** The owner's `Profile`, from the same data. */
export async function ownerProfile(
  ctx: RouteContext,
): Promise<Record<string, unknown>> {
  return profileEntity(ctx.config, await ownerAccount(ctx));
}

/** `GET /api/v1/accounts/verify_credentials`. */
export async function handleVerifyAccountCredentials(
  ctx: RouteContext,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "profile", "read:accounts");
  if (refusal) return refusal;

  return Response.json(await ownerCredentialAccount(ctx));
}

/** `GET /api/v1/profile`: the same account, as its edit screen needs it. */
export async function handleGetProfile(ctx: RouteContext): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "profile", "read:accounts");
  return refusal ?? Response.json(await ownerProfile(ctx));
}

/**
 * `GET /api/v1/accounts/:id` — the owner (config-derived) or a remote
 * account re-synthesized from its reversibly-encoded id and the backend's
 * cached profile, with no outbound fetch in the request
 * (spec/mastodon-client-api.md: "No enumeration"). An app-level token, which any
 * app gets with no approval, gets the account without the profile: that there is
 * one shows whom the owner knows.
 */
export async function handleGetAccount(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:accounts");
  const isAppToken = refusal?.status === 422;
  if (refusal && !isAppToken) return refusal;

  if (id === OWNER_ACCOUNT_ID) {
    // /accounts/:id returns a plain Account, not the verify_credentials
    // CredentialAccount — credentialAccountEntity's extra `source` field is
    // harmless extra data here (Mastodon clients ignore unknown fields), so
    // it's reused rather than duplicating the whole builder for one field.
    return Response.json(await ownerCredentialAccount(ctx));
  }

  const actorIri = decodeRemoteAccountId(id);
  if (!actorIri) return recordNotFound();
  const profile = isAppToken
    ? null
    : await ctx.config.backend?.actorProfile?.(actorIri);
  return Response.json(remoteAccountEntity(actorIri, profile));
}

/**
 * `GET /api/v1/accounts/relationships?id[]=…` — whether the owner follows each
 * account, and the reverse. Ice Cubes shows an endless spinner in place of the
 * follow button when an account it asked for is not in the answer. An id that
 * does not decode is left out, as Mastodon does. The owner's own id gets a row
 * of `false`, also as in Mastodon: Ice Cubes shows no search result without one.
 */
export async function handleRelationships(
  ctx: RouteContext,
): Promise<Response> {
  // An app-level token has no user, so no relationships to show it.
  const refusal = await refuseUnlessOwner(ctx, "read:follows");
  if (refusal) return refusal;
  const relationships = ctx.config.backend?.relationships;
  if (!relationships) return Response.json([]);

  const ids = new Set([
    ...ctx.url.searchParams.getAll("id[]"),
    ...ctx.url.searchParams.getAll("id"),
  ]);
  const actors = [...ids]
    .map(decodeRemoteAccountId)
    .filter((actor): actor is string => !!actor)
    .slice(0, MAX_RELATIONSHIPS);
  const rows =
    actors.length > 0
      ? await relationships.call(ctx.config.backend, actors)
      : [];
  return Response.json([
    ...(ids.has(OWNER_ACCOUNT_ID)
      ? [{ ...relationshipEntity("", {}), id: OWNER_ACCOUNT_ID }]
      : []),
    ...rows.map(({ actor, ...state }) => relationshipEntity(actor, state)),
  ]);
}

/**
 * `POST /api/v1/accounts/:id/follow` and `/unfollow` — part of the opt-in write
 * surface, with the same gate as `POST /api/v1/statuses`. The `reblogs` and
 * `notify` options are not supported, and are ignored.
 *
 * @see https://docs.joinmastodon.org/methods/accounts/#follow
 */
export async function handleSetFollowing(
  ctx: RouteContext,
  id: string,
  following: boolean,
): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.setFollowing) return recordNotFound();
  const token = await authenticateBearer(
    ctx.request,
    createMastodonStore(ctx.env),
  );
  if (!token) return invalidToken();
  if (token.accountId === null) return accountRequired();
  if (!tokenHasScope(token.scope, "write:follows")) return insufficientScope();
  if (id === OWNER_ACCOUNT_ID) {
    return mastodonError(403, "Following your own account is not allowed");
  }
  const actorIri = decodeRemoteAccountId(id);
  if (!actorIri) return recordNotFound();

  let state = await backend.setFollowing(actorIri, following);
  if (following) {
    if (state.blocking || state.blockingServer) {
      return mastodonError(403, "This action is not allowed");
    }
    // The id does not name an account that can be followed.
    if (!state.following && !state.requested) return recordNotFound();
    // As Mastodon does: the `Accept` of an account that approves everyone is a
    // matter of seconds, so the button need not say "requested" until then.
    if (state.requested) {
      const profile = await backend.actorProfile?.(actorIri);
      if (profile?.locked === false) {
        state = { ...state, following: true, requested: false };
      }
    }
  }
  return Response.json(relationshipEntity(actorIri, state));
}

/** Whether a boolean query param is set (`true` or `1`). */
function flag(url: URL, name: string): boolean {
  return ["true", "1"].includes(url.searchParams.get(name) ?? "");
}

/**
 * `GET /api/v1/accounts/:id/statuses` — the owner's own posts (the outbox
 * rows the home timeline already merges), or the posts by a remote account
 * that the backend already holds, newest-first with the standard `Link`
 * pagination. A remote account's older posts stay on its own server: nothing
 * is fetched here (spec/mastodon-client-api.md: "No enumeration").
 * `pinned=true` gives all of the owner's pinned posts at once, and none for a
 * remote account, whose pins are not known.
 */
export async function handleAccountStatuses(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  // The owner's own posts and the held posts of a remote account can both be
  // followers-only or direct, and any app can get an app-level token with no
  // approval. So only the owner's token may read them, as for the home
  // timeline.
  const refusal = await refuseUnlessOwner(ctx, "read:statuses");
  if (refusal) return refusal;

  const isOwner = id === OWNER_ACCOUNT_ID;
  const actorIri = isOwner ? null : decodeRemoteAccountId(id);
  if (!isOwner && !actorIri) return recordNotFound();
  const backend = ctx.config.backend;
  if (!backend) return Response.json([]);

  const query = pageQuery(
    ctx.url,
    { limit: DEFAULT_LIMIT, max: MAX_LIMIT },
    ctx.config.pageSize?.max,
  );
  const filter: BackendStatusFilter = {
    excludeReplies: flag(ctx.url, "exclude_replies"),
    excludeReblogs: flag(ctx.url, "exclude_reblogs"),
    onlyMedia: flag(ctx.url, "only_media"),
  };
  const isFirstPage = !query.maxId && !query.sinceId && !query.minId;
  const page: BackendPage<BackendEntry> = (flag(ctx.url, "pinned")
    ? isOwner && isFirstPage
      ? { entries: (await backend.pinnedStatuses?.()) ?? [] }
      : undefined
    : actorIri
      ? await backend.accountStatuses?.(actorIri, query, filter)
      : await backend.ownStatuses?.(query, filter)) ?? { entries: [] };
  const ownerAccount =
    isOwner || page.entries.some(entryNeedsOwnerAccount)
      ? credentialAccountEntity(ctx.config, await backend.account())
      : undefined;
  const filters = await statusFilters(ctx);
  const statuses = page.entries.map((entry) =>
    statusEntity(entry, {
      baseUrl: ctx.config.baseUrl,
      ownerAccount,
      filters,
    }),
  );
  const link = buildLinkHeader(ctx.url, {
    firstId: page.entries[0]?.id,
    lastId: page.entries[page.entries.length - 1]?.id,
  });
  const response = Response.json(statuses);
  if (link) response.headers.set("link", link);
  return response;
}

/**
 * `GET /api/v1/accounts/:id/featured_tags` — the valid-but-empty answer
 * (Decision 3). Mastodon asks for no scope here.
 */
export async function handleFeaturedTags(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const refusal = await refuseUnlessToken(ctx);
  if (refusal) return refusal;
  if (id !== OWNER_ACCOUNT_ID && !decodeRemoteAccountId(id)) {
    return recordNotFound();
  }
  return Response.json([]);
}

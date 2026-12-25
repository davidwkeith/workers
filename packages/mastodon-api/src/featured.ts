/**
 * What the owner shows on the profile: accounts (`/api/v1/endorsements`,
 * `/api/v1/accounts/:id/endorse` and its older name `/pin`) and hashtags
 * (`/api/v1/featured_tags`, `/api/v1/tags/:name/feature`). The pinned posts are in
 * `statuses-more.ts`.
 *
 * The writes are part of the opt-in write surface (`config.allowWrites`).
 *
 * @see https://docs.joinmastodon.org/methods/endorsements/
 * @see https://docs.joinmastodon.org/methods/featured_tags/
 * @see spec/packages/mastodon-api.md § Featured accounts and hashtags
 */

import { refuseUnlessOwner, refuseUnlessToken } from "./authorize.js";
import type {
  BackendFeatured,
  BackendFeaturedHashtag,
} from "./backend-featured.js";
import type { BackendPageQuery } from "./backend.js";
import { OWNER_ACCOUNT_ID } from "./config.js";
import {
  decodeRemoteAccountId,
  relationshipEntity,
  remoteAccountEntity,
} from "./entities.js";
import { mastodonError, recordNotFound, unprocessable } from "./errors.js";
import type { RouteContext } from "./handler.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";
import { asText, readParams } from "./params.js";
import { refuseWrite } from "./statuses-write.js";
import { hashtagName, hashtagUrl, tagEntity } from "./tags.js";

/** The Mastodon `FeaturedTag`. */
function featuredTagEntity(
  { id, name, posts, lastPostAt }: BackendFeaturedHashtag,
  baseUrl: string,
): Record<string, unknown> {
  return {
    id,
    name,
    url: hashtagUrl(name, baseUrl),
    statuses_count: String(posts),
    last_status_at:
      lastPostAt === undefined
        ? null
        : new Date(lastPostAt).toISOString().slice(0, 10),
  };
}

/** The backend for a write, or the answer that refuses the request. */
async function writable(
  ctx: RouteContext,
): Promise<BackendFeatured | Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.featured) return recordNotFound();
  return (await refuseWrite(ctx, "write:accounts")) ?? backend.featured;
}

async function accountPage(
  { config, url }: RouteContext,
  query: BackendPageQuery,
): Promise<Response> {
  const page = await config.backend?.featured?.accounts(query);
  const response = Response.json(
    (page?.entries ?? []).map((profile) =>
      remoteAccountEntity(profile.actor, profile),
    ),
  );
  const link =
    query.limit === Infinity
      ? null
      : buildLinkHeader(url, {
          firstId: page?.firstCursor,
          lastId: page?.lastCursor,
        });
  if (link) response.headers.set("link", link);
  return response;
}

const accountQuery = ({ config, url }: RouteContext): BackendPageQuery =>
  pageQuery(url, { limit: 40, max: 80 }, config.pageSize?.max);

/** `GET /api/v1/endorsements`. As in Mastodon, `limit=0` gives all of them. */
export async function handleEndorsements(ctx: RouteContext): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:accounts");
  if (refusal) return refusal;
  return accountPage(
    ctx,
    ctx.url.searchParams.get("limit") === "0"
      ? { limit: Infinity }
      : accountQuery(ctx),
  );
}

/**
 * `GET /api/v1/accounts/:id/endorsements` — public, as in Mastodon, where a token
 * is not necessary but must be good. What another account features is known only
 * to its own server.
 */
export async function handleAccountEndorsements(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  if (ctx.request.headers.has("authorization")) {
    const refusal = await refuseUnlessToken(ctx, "read:accounts");
    if (refusal) return refusal;
  }
  if (id === OWNER_ACCOUNT_ID) return accountPage(ctx, accountQuery(ctx));
  return decodeRemoteAccountId(id) ? Response.json([]) : recordNotFound();
}

/** `POST /api/v1/accounts/:id/{endorse,unendorse}` and `/{pin,unpin}`. */
export async function handleSetEndorsed(
  ctx: RouteContext,
  id: string,
  endorsed: boolean,
): Promise<Response> {
  const featured = await writable(ctx);
  if (featured instanceof Response) return featured;
  const actorIri = decodeRemoteAccountId(id);
  if (id !== OWNER_ACCOUNT_ID && !actorIri) return recordNotFound();
  // Nobody follows their own account.
  const state = actorIri && (await featured.setAccount(actorIri, endorsed));
  return state
    ? Response.json(relationshipEntity(actorIri, state))
    : unprocessable(
        "Validation failed: You must be already following the person you want to endorse",
      );
}

/** `GET /api/v1/featured_tags`. */
export async function handleOwnFeaturedTags(
  ctx: RouteContext,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:accounts");
  return refusal ?? featuredTags(ctx);
}

/**
 * `GET /api/v1/accounts/:id/featured_tags`. Mastodon asks for no scope here. What
 * another account features is known only to its own server.
 */
export async function handleFeaturedTags(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const refusal = await refuseUnlessToken(ctx);
  if (refusal) return refusal;
  if (id === OWNER_ACCOUNT_ID) return featuredTags(ctx);
  return decodeRemoteAccountId(id) ? Response.json([]) : recordNotFound();
}

async function featuredTags({
  config: { backend, baseUrl },
}: RouteContext): Promise<Response> {
  const hashtags = (await backend?.featured?.hashtags()) ?? [];
  return Response.json(
    hashtags.map((hashtag) => featuredTagEntity(hashtag, baseUrl)),
  );
}

/** `POST /api/v1/featured_tags`. */
export async function handleCreateFeaturedTag(
  ctx: RouteContext,
): Promise<Response> {
  const featured = await writable(ctx);
  if (featured instanceof Response) return featured;
  const name = hashtagName(asText((await readParams(ctx))["name"]) ?? "");
  if (!name) return unprocessable("Validation failed: Name is invalid");
  const hashtag = await featured.addHashtag(name);
  return "refused" in hashtag
    ? mastodonError(hashtag.refused, hashtag.message)
    : Response.json(featuredTagEntity(hashtag, ctx.config.baseUrl));
}

/** `DELETE /api/v1/featured_tags/:id`. */
export async function handleDeleteFeaturedTag(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const featured = await writable(ctx);
  if (featured instanceof Response) return featured;
  return (await featured.removeHashtag({ id }))
    ? Response.json({})
    : recordNotFound();
}

/** `GET /api/v1/featured_tags/suggestions`. */
export async function handleFeaturedTagSuggestions(
  ctx: RouteContext,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:accounts");
  if (refusal) return refusal;
  const { backend, baseUrl } = ctx.config;
  const hashtags = (await backend?.featured?.suggestedHashtags()) ?? [];
  return Response.json(hashtags.map((hashtag) => tagEntity(hashtag, baseUrl)));
}

/**
 * `POST /api/v1/tags/:name/feature` and `/unfeature`: `featured_tags` by the name
 * of the hashtag. A repeat changes nothing.
 */
export async function handleSetTagFeatured(
  ctx: RouteContext,
  id: string,
  featuring: boolean,
): Promise<Response> {
  const featured = await writable(ctx);
  if (featured instanceof Response) return featured;
  const name = hashtagName(id);
  if (!name) return recordNotFound();
  if (featuring) {
    const hashtag = await featured.addHashtag(name);
    if ("refused" in hashtag) {
      return mastodonError(hashtag.refused, hashtag.message);
    }
  } else {
    await featured.removeHashtag({ name });
  }
  const { backend, baseUrl } = ctx.config;
  const tag = await backend?.hashtag?.(name);
  return Response.json(
    tagEntity(
      { name, history: [], following: false, ...tag, featuring },
      baseUrl,
    ),
  );
}

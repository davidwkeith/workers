/**
 * Hashtags: `GET /api/v1/tags/:name`, `POST .../follow` and `/unfollow`, and
 * `GET /api/v1/followed_tags`. The posts of a hashtag are in `timelines.ts`.
 *
 * To follow a hashtag brings no more posts: the site gets only what the followed
 * accounts send. The writes are part of the opt-in write surface
 * (`config.allowWrites`).
 *
 * @see spec/packages/mastodon-api.md § Public and hashtag timelines
 */

import { refuseUnlessOwner } from "./authorize.js";
import type { BackendHashtag } from "./backend.js";
import { recordNotFound } from "./errors.js";
import type { RouteContext } from "./handler.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";
import { refuseWrite } from "./statuses-write.js";

/** The longest name of a hashtag that a request can have. */
const MAX_NAME_LENGTH = 200;

/**
 * The hashtag that a client names, without `#`, or `null` when it names none.
 * Not only dots, which are steps in a path.
 */
export function hashtagName(value: string): string | null {
  const name = /^#?(?!\.+$)([^\s#\p{Cs}]+)$/u.exec(value.trim())?.[1];
  return name && name.length <= MAX_NAME_LENGTH ? name : null;
}

/** The address of a hashtag. This site has no page there, but apps need one. */
export function hashtagUrl(name: string, baseUrl: string): string {
  return new URL(`/tags/${encodeURIComponent(name)}`, baseUrl).href;
}

/** The Mastodon `Tag`. */
export function tagEntity(
  {
    name,
    history,
    following,
    featuring = false,
  }: Omit<BackendHashtag, "following"> & {
    /** Absent for a client that may not know it, as in Mastodon. */
    readonly following?: boolean;
  },
  baseUrl: string,
): Record<string, unknown> {
  return {
    // Mastodon has a number here. A client can use the name in the same calls.
    id: name.toLowerCase(),
    name,
    url: hashtagUrl(name, baseUrl),
    history: history.map(({ day, uses, accounts }) => ({
      day: String(day),
      uses: String(uses),
      accounts: String(accounts),
    })),
    ...(following === undefined ? {} : { following, featuring }),
  };
}

/**
 * `GET /api/v1/tags/:name` — public, as in Mastodon. Only the owner's token with
 * `read:follows` gets `following` and the usage: both say what the owner reads.
 * `featuring` comes with them, as in Mastodon.
 */
export async function handleGetTag(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const { backend, baseUrl } = ctx.config;
  const name = hashtagName(id);
  if (!name) return recordNotFound();
  if ((await refuseUnlessOwner(ctx, "read:follows")) !== null) {
    return Response.json(tagEntity({ name, history: [] }, baseUrl));
  }
  const tag = (await backend?.hashtag?.(name)) ?? {
    name,
    history: [],
    following: false,
  };
  return Response.json(tagEntity(tag, baseUrl));
}

/** `POST /api/v1/tags/:name/follow` and `/unfollow`. A repeat changes nothing. */
export async function handleSetTagFollowing(
  ctx: RouteContext,
  id: string,
  following: boolean,
): Promise<Response> {
  const { allowWrites, backend, baseUrl } = ctx.config;
  if (!allowWrites || !backend?.setHashtagFollowing) return recordNotFound();
  const refusal = await refuseWrite(ctx, "write:follows");
  if (refusal) return refusal;
  const name = hashtagName(id);
  if (!name) return recordNotFound();
  return Response.json(
    tagEntity(await backend.setHashtagFollowing(name, following), baseUrl),
  );
}

/** `GET /api/v1/followed_tags`. */
export async function handleFollowedTags(ctx: RouteContext): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:follows");
  if (refusal) return refusal;
  const { backend, baseUrl, pageSize } = ctx.config;
  if (!backend?.followedHashtags) return Response.json([]);

  const { entries, firstCursor, lastCursor } = await backend.followedHashtags(
    pageQuery(ctx.url, { limit: 100, max: 200 }, pageSize?.max),
  );
  const response = Response.json(entries.map((tag) => tagEntity(tag, baseUrl)));
  const link = buildLinkHeader(ctx.url, {
    firstId: firstCursor,
    lastId: lastCursor,
  });
  if (link) response.headers.set("link", link);
  return response;
}

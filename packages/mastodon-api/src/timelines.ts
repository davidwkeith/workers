/**
 * `GET /api/v1/timelines/home`, `/public`, `/tag/:hashtag`, `/list/:id` and
 * `/direct` — what the actor holds. Nothing is fetched here.
 */

import type { Scope } from "./auth.js";
import { refuseUnlessOwner } from "./authorize.js";
import type {
  BackendEntry,
  BackendPage,
  BackendPageQuery,
  BackendPublicFilter,
} from "./backend.js";
import { statusEntity, entryNeedsOwnerAccount } from "./entities.js";
import { credentialAccountEntity } from "./entities.js";
import { recordNotFound } from "./errors.js";
import { statusFilters } from "./filters.js";
import type { RouteContext } from "./handler.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";
import { hashtagName } from "./tags.js";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 40;
/** Most hashtags in each of `any[]`, `all[]` and `none[]`, as in Mastodon. */
const MAX_TAGS_PER_PARAM = 4;

type Backend = NonNullable<RouteContext["config"]["backend"]>;

/**
 * One timeline page for the owner, from what `read` gets for the page query:
 * `null` when there is no such timeline.
 */
async function timeline(
  ctx: RouteContext,
  read: (
    backend: Backend,
    query: BackendPageQuery,
  ) => Promise<BackendPage<BackendEntry> | null> | undefined,
  scope: Scope = "read:statuses",
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, scope);
  if (refusal) return refusal;
  const { backend, baseUrl, pageSize } = ctx.config;
  const page =
    backend &&
    (await read(
      backend,
      pageQuery(
        ctx.url,
        { limit: DEFAULT_LIMIT, max: MAX_LIMIT },
        pageSize?.max,
      ),
    ));
  if (page === null) return recordNotFound();
  if (!page) return Response.json([]);

  // Fetch the owner account when any entry on the page is, replies to, or
  // boosts the owner's post — not merely when the entry itself is source 1.
  const needsOwnerAccount = page.entries.some(entryNeedsOwnerAccount);
  const ownerAccount = needsOwnerAccount
    ? credentialAccountEntity(ctx.config, await backend.account())
    : undefined;
  const filters = await statusFilters(ctx);
  const statuses = page.entries.map((entry) =>
    statusEntity(entry, { baseUrl, ownerAccount, filters }),
  );
  const link = buildLinkHeader(ctx.url, {
    firstId: page.entries[0]?.id,
    lastId: page.entries[page.entries.length - 1]?.id,
  });
  const response = Response.json(statuses);
  if (link) response.headers.set("link", link);
  return response;
}

/** `GET /api/v1/timelines/home` — the inbox-derived home timeline. */
export function handleHomeTimeline(ctx: RouteContext): Promise<Response> {
  return timeline(ctx, (backend, query) => backend.timeline(query));
}

/** The query params that the public and hashtag timelines share. */
function publicFilter(url: URL): BackendPublicFilter {
  const flag = (name: string) =>
    ["true", "1"].includes(url.searchParams.get(name) ?? "");
  const [local, remote] = [flag("local"), flag("remote")];
  return {
    // Both together are no filter, as in Mastodon.
    ...(local === remote ? {} : { origin: local ? "local" : "remote" }),
    onlyMedia: flag("only_media"),
  };
}

/**
 * `GET /api/v1/timelines/public` — the public posts that this site holds.
 * Mastodon opens it to everyone. Here it is for the owner alone, because it
 * shows which accounts the owner reads, and what they liked and bookmarked.
 */
export function handlePublicTimeline(ctx: RouteContext): Promise<Response> {
  return timeline(ctx, (backend, query) =>
    backend.publicTimeline?.(query, {
      ...publicFilter(ctx.url),
      excludeReplies: true,
    }),
  );
}

/**
 * `GET /api/v1/timelines/link?url=…` — those of them with a link to an address.
 * Mastodon answers `404` for one that is not in its trends, which are not here.
 */
export async function handleLinkTimeline(ctx: RouteContext): Promise<Response> {
  const link = ctx.url.searchParams.get("url") ?? "";
  if (!/^https?:/i.test(link) || !URL.canParse(link)) return recordNotFound();
  return timeline(ctx, (backend, query) =>
    backend.publicTimeline?.(query, { link }),
  );
}

/** `GET /api/v1/timelines/tag/:hashtag` — those of them with a hashtag. */
export async function handleTagTimeline(
  ctx: RouteContext,
  hashtag: string,
): Promise<Response> {
  const name = hashtagName(hashtag);
  if (!name) return recordNotFound();
  const names = (param: string) =>
    [`${param}[]`, param]
      .flatMap((key) => ctx.url.searchParams.getAll(key))
      .flatMap((value) => hashtagName(value) ?? [])
      .slice(0, MAX_TAGS_PER_PARAM);
  return timeline(ctx, (backend, query) =>
    backend.publicTimeline?.(query, {
      ...publicFilter(ctx.url),
      hashtags: {
        any: [name, ...names("any")],
        all: names("all"),
        none: names("none"),
      },
    }),
  );
}

/** `GET /api/v1/timelines/list/:id` — the posts of the members of a list. */
export function handleListTimeline(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  return timeline(
    ctx,
    async ({ lists }, query) =>
      lists && (await lists.get(id)) ? lists.timeline(id, query) : null,
    "read:lists",
  );
}

/**
 * `GET /api/v1/timelines/direct` — the direct posts one by one. Mastodon removed
 * it in 3.0 for the conversations, and some older apps still ask for it.
 */
export function handleDirectTimeline(ctx: RouteContext): Promise<Response> {
  return timeline(ctx, ({ conversations }, query) =>
    conversations?.posts(query),
  );
}

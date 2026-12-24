/** `GET /api/v1/timelines/home` — the inbox-derived home timeline. */

import { refuseUnlessOwner } from "./authorize.js";
import { statusEntity, entryNeedsOwnerAccount } from "./entities.js";
import { credentialAccountEntity } from "./entities.js";
import type { RouteContext } from "./handler.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 40;

export async function handleHomeTimeline(ctx: RouteContext): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:statuses");
  if (refusal) return refusal;
  if (!ctx.config.backend) return Response.json([]);

  const page = await ctx.config.backend.timeline(
    pageQuery(
      ctx.url,
      { limit: DEFAULT_LIMIT, max: MAX_LIMIT },
      ctx.config.pageSize?.max,
    ),
  );
  // Fetch the owner account when any entry on the page is, replies to, or
  // boosts the owner's post — not merely when the entry itself is source 1.
  const needsOwnerAccount = page.entries.some(entryNeedsOwnerAccount);
  const ownerAccount = needsOwnerAccount
    ? credentialAccountEntity(ctx.config, await ctx.config.backend.account())
    : undefined;
  const statuses = page.entries.map((entry) =>
    statusEntity(entry, { baseUrl: ctx.config.baseUrl, ownerAccount }),
  );
  const link = buildLinkHeader(ctx.url, {
    firstId: page.entries[0]?.id,
    lastId: page.entries[page.entries.length - 1]?.id,
  });
  const response = Response.json(statuses);
  if (link) response.headers.set("link", link);
  return response;
}

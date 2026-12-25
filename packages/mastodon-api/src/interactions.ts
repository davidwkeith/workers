/**
 * What the owner does with a post: `POST /api/v1/statuses/:id/favourite`,
 * `/reblog`, `/bookmark` and their undos, and the lists `GET
 * /api/v1/favourites` and `/bookmarks`.
 *
 * The writes are part of the opt-in write surface (`config.allowWrites`).
 *
 * @see spec/packages/mastodon-api.md § Write surface
 */

import { refuseUnlessOwner } from "./authorize.js";
import type { BackendInteraction } from "./backend.js";
import {
  credentialAccountEntity,
  entryNeedsOwnerAccount,
  statusEntity,
} from "./entities.js";
import { recordNotFound, unprocessable } from "./errors.js";
import { statusFilters } from "./filters.js";
import type { RouteContext } from "./handler.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";
import {
  ownStatus,
  readFields,
  refuseWrite,
  VISIBILITIES,
} from "./statuses-write.js";

const SCOPES = {
  favourite: "write:favourites",
  reblog: "write:statuses",
  bookmark: "write:bookmarks",
} as const satisfies Record<BackendInteraction, string>;

/** `POST /api/v1/statuses/:id/{favourite,reblog,bookmark}` and their undos. */
export async function handleSetInteraction(
  ctx: RouteContext,
  id: string,
  kind: BackendInteraction,
  active: boolean,
): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.setInteraction) return recordNotFound();
  const refusal = await refuseWrite(ctx, SCOPES[kind]);
  if (refusal) return refusal;

  // Only a boost has a visibility. An unknown one could show it to more people.
  const asked =
    kind === "reblog" && active
      ? (await readFields(ctx.request))["visibility"]
      : undefined;
  const visibility = VISIBILITIES.find((v) => v === asked && v !== "direct");
  if (asked && !visibility) {
    return unprocessable(
      "Validation failed: Visibility is not included in the list",
    );
  }
  const entry = await backend.setInteraction(
    id,
    kind,
    active,
    visibility ? { visibility } : {},
  );
  return entry ? ownStatus(ctx, backend, entry) : recordNotFound();
}

/** `GET /api/v1/favourites` and `/bookmarks`. */
export async function handleInteractedWith(
  ctx: RouteContext,
  kind: Exclude<BackendInteraction, "reblog">,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, `read:${kind}s`);
  if (refusal) return refusal;
  const { backend } = ctx.config;
  if (!backend?.interactedWith) return Response.json([]);

  const { entries, firstCursor, lastCursor } = await backend.interactedWith(
    kind,
    pageQuery(ctx.url, { limit: 20, max: 40 }, ctx.config.pageSize?.max),
  );
  const ownerAccount = entries.some(entryNeedsOwnerAccount)
    ? credentialAccountEntity(ctx.config, await backend.account())
    : undefined;
  const filters = await statusFilters(ctx);
  const response = Response.json(
    entries.map((entry) =>
      statusEntity(entry, {
        baseUrl: ctx.config.baseUrl,
        ownerAccount,
        filters,
      }),
    ),
  );
  const link = buildLinkHeader(ctx.url, {
    firstId: firstCursor,
    lastId: lastCursor,
  });
  if (link) response.headers.set("link", link);
  return response;
}

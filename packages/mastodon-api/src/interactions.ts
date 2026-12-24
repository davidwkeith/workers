/**
 * What the owner does with a post: `POST /api/v1/statuses/:id/favourite`,
 * `/reblog`, `/bookmark` and their undos, and the lists `GET
 * /api/v1/favourites` and `/bookmarks`.
 *
 * The writes are part of the opt-in write surface (`config.allowWrites`).
 *
 * @see spec/packages/mastodon-api.md § Write surface
 */

import { authenticateBearer } from "./auth.js";
import type { BackendInteraction } from "./backend.js";
import {
  credentialAccountEntity,
  entryNeedsOwnerAccount,
  statusEntity,
} from "./entities.js";
import {
  accountRequired,
  invalidToken,
  recordNotFound,
  unprocessable,
} from "./errors.js";
import type { RouteContext } from "./handler.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";
import {
  ownStatus,
  readFields,
  refuseWrite,
  VISIBILITIES,
} from "./statuses-write.js";
import { createMastodonStore } from "./store.js";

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
  kind: BackendInteraction,
): Promise<Response> {
  const token = await authenticateBearer(
    ctx.request,
    createMastodonStore(ctx.env),
  );
  if (!token) return invalidToken();
  if (token.accountId === null) return accountRequired();
  const { backend } = ctx.config;
  if (!backend?.interactedWith) return Response.json([]);

  const { entries, firstCursor, lastCursor } = await backend.interactedWith(
    kind,
    pageQuery(ctx.url, { limit: 20, max: 40 }, ctx.config.pageSize?.max),
  );
  const ownerAccount = entries.some(entryNeedsOwnerAccount)
    ? credentialAccountEntity(ctx.config, (await backend.account()).counts)
    : undefined;
  const response = Response.json(
    entries.map((entry) =>
      statusEntity(entry, { baseUrl: ctx.config.baseUrl, ownerAccount }),
    ),
  );
  const link = buildLinkHeader(ctx.url, {
    firstId: firstCursor,
    lastId: lastCursor,
  });
  if (link) response.headers.set("link", link);
  return response;
}

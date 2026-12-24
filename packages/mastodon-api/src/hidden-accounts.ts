/**
 * Block and mute: `POST /api/v1/accounts/:id/{block,unblock,mute,unmute}`, and
 * the lists `GET /api/v1/blocks` and `/mutes`.
 *
 * The writes are part of the opt-in write surface (`config.allowWrites`).
 *
 * @see spec/packages/mastodon-api.md § Write surface
 */

import { authenticateBearer } from "./auth.js";
import { OWNER_ACCOUNT_ID } from "./config.js";
import {
  decodeRemoteAccountId,
  relationshipEntity,
  remoteAccountEntity,
} from "./entities.js";
import {
  accountRequired,
  invalidToken,
  mastodonError,
  recordNotFound,
  unprocessable,
} from "./errors.js";
import type { RouteContext } from "./handler.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";
import { readFields, refuseWrite } from "./statuses-write.js";
import { createMastodonStore } from "./store.js";

/** Longest mute with an end, in seconds: a hundred years. */
const MAX_MUTE_SECONDS = 100 * 365 * 24 * 60 * 60;

/** `POST /api/v1/accounts/:id/{block,unblock,mute,unmute}`. */
export async function handleSetHidden(
  ctx: RouteContext,
  id: string,
  action: "block" | "mute",
  active: boolean,
): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  const supported =
    action === "block" ? backend?.setBlocking : backend?.setMuting;
  if (!allowWrites || !backend || !supported) return recordNotFound();
  const refusal = await refuseWrite(ctx, `write:${action}s`);
  if (refusal) return refusal;
  if (id === OWNER_ACCOUNT_ID) {
    return mastodonError(403, "This action is not allowed");
  }
  const actorIri = decodeRemoteAccountId(id);
  if (!actorIri) return recordNotFound();

  if (action === "block") {
    const state = await backend.setBlocking!(actorIri, active);
    // The id does not name an account that can be blocked.
    if (active && !state.blocking) return recordNotFound();
    return Response.json(relationshipEntity(actorIri, state));
  }
  const fields = active ? await readFields(ctx.request) : {};
  const duration = Number(fields["duration"] ?? 0);
  // A mute that ends at another time than the owner chose, or never.
  if (
    !Number.isInteger(duration) ||
    duration < 0 ||
    duration > MAX_MUTE_SECONDS
  ) {
    return unprocessable("Validation failed: Duration is invalid");
  }
  const state = await backend.setMuting!(actorIri, active, {
    notifications: !["false", "0"].includes(String(fields["notifications"])),
    duration,
  });
  return state
    ? Response.json(relationshipEntity(actorIri, state))
    : recordNotFound();
}

/** `GET /api/v1/blocks` and `/mutes`. */
export async function handleHiddenAccounts(
  ctx: RouteContext,
  kind: "blocked" | "muted",
): Promise<Response> {
  const token = await authenticateBearer(
    ctx.request,
    createMastodonStore(ctx.env),
  );
  if (!token) return invalidToken();
  if (token.accountId === null) return accountRequired();
  const { backend } = ctx.config;
  if (!backend?.hiddenAccounts) return Response.json([]);

  const { entries, firstCursor, lastCursor } = await backend.hiddenAccounts(
    kind,
    pageQuery(ctx.url, { limit: 40, max: 80 }, ctx.config.pageSize?.max),
  );
  const response = Response.json(
    entries.map(({ profile, until }) => ({
      ...remoteAccountEntity(profile.actor, profile),
      ...(kind === "muted"
        ? {
            mute_expires_at:
              until === undefined ? null : new Date(until).toISOString(),
          }
        : {}),
    })),
  );
  const link = buildLinkHeader(ctx.url, {
    firstId: firstCursor,
    lastId: lastCursor,
  });
  if (link) response.headers.set("link", link);
  return response;
}

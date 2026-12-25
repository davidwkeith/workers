/**
 * The owner's direct messages: `/api/v1/conversations`,
 * `POST /api/v1/conversations/:id/read` and `DELETE /api/v1/conversations/:id`.
 * The same posts one by one are in `timelines.ts`.
 *
 * The two writes are part of the opt-in write surface (`config.allowWrites`).
 *
 * @see https://docs.joinmastodon.org/methods/conversations/
 * @see spec/packages/mastodon-api.md § Conversations
 */

import { refuseUnlessOwner } from "./authorize.js";
import type {
  BackendConversation,
  BackendConversations,
} from "./backend-conversations.js";
import type { BackendAccount } from "./backend.js";
import {
  credentialAccountEntity,
  entryNeedsOwnerAccount,
  remoteAccountEntity,
  statusEntity,
} from "./entities.js";
import { recordNotFound } from "./errors.js";
import { statusFilters } from "./filters.js";
import type { RouteContext } from "./handler.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";

/** Whether the entity shows the owner, as Mastodon does for a note to oneself. */
const needsOwner = ({ participants, lastPost }: BackendConversation): boolean =>
  participants.length === 0 || entryNeedsOwnerAccount(lastPost);

/** The Mastodon `Conversation`s. */
async function conversationEntities(
  ctx: RouteContext,
  account: () => Promise<BackendAccount>,
  conversations: readonly BackendConversation[],
): Promise<Record<string, unknown>[]> {
  const ownerAccount = conversations.some(needsOwner)
    ? credentialAccountEntity(ctx.config, await account())
    : undefined;
  const { baseUrl } = ctx.config;
  const filters = await statusFilters(ctx);
  return conversations.map(({ id, unread, participants, lastPost }) => ({
    id,
    unread,
    accounts:
      participants.length > 0
        ? participants.map((profile) =>
            remoteAccountEntity(profile.actor, profile),
          )
        : [ownerAccount],
    last_status: statusEntity(lastPost, { baseUrl, ownerAccount, filters }),
  }));
}

/** `GET /api/v1/conversations`. */
export async function handleConversations(
  ctx: RouteContext,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:statuses");
  if (refusal) return refusal;
  const { backend, pageSize } = ctx.config;
  if (!backend?.conversations) return Response.json([]);

  const { entries, firstCursor, lastCursor } = await backend.conversations.all(
    pageQuery(ctx.url, { limit: 20, max: 40 }, pageSize?.max),
  );
  const response = Response.json(
    await conversationEntities(ctx, () => backend.account(), entries),
  );
  const link = buildLinkHeader(ctx.url, {
    firstId: firstCursor,
    lastId: lastCursor,
  });
  if (link) response.headers.set("link", link);
  return response;
}

/** The backend for a write, or the answer that refuses the request. */
async function writableConversations(
  ctx: RouteContext,
): Promise<BackendConversations | Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.conversations) return recordNotFound();
  return (
    (await refuseUnlessOwner(ctx, "write:conversations")) ??
    backend.conversations
  );
}

/** `POST /api/v1/conversations/:id/read`. */
export async function handleReadConversation(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const conversations = await writableConversations(ctx);
  if (conversations instanceof Response) return conversations;
  const conversation = await conversations.markRead(id);
  if (!conversation) return recordNotFound();
  const [entity] = await conversationEntities(
    ctx,
    () => ctx.config.backend!.account(),
    [conversation],
  );
  return Response.json(entity);
}

/** `DELETE /api/v1/conversations/:id`. The posts stay. */
export async function handleRemoveConversation(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const conversations = await writableConversations(ctx);
  if (conversations instanceof Response) return conversations;
  return (await conversations.remove(id))
    ? Response.json({})
    : recordNotFound();
}

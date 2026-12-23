/** `GET /api/v1/statuses/:id` and `GET /api/v1/statuses/:id/context`. */

import { authenticateBearer } from "./auth.js";
import {
  credentialAccountEntity,
  statusEntity,
  entryNeedsOwnerAccount,
} from "./entities.js";
import { accountRequired, invalidToken, recordNotFound } from "./errors.js";
import type { RouteContext } from "./handler.js";
import { createMastodonStore } from "./store.js";

export async function handleGetStatus(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const token = await authenticateBearer(
    ctx.request,
    createMastodonStore(ctx.env),
  );
  if (!token) return invalidToken();
  if (token.accountId === null) return accountRequired();
  if (!ctx.config.backend) return recordNotFound();

  const entry = await ctx.config.backend.entry(id);
  if (!entry) return recordNotFound();
  // Fetch the owner account when the fetched status is, replies to, or boosts
  // the owner's post — a source-0 reply to the owner's post needs it too.
  const ownerAccount = entryNeedsOwnerAccount(entry)
    ? credentialAccountEntity(
        ctx.config,
        (await ctx.config.backend.account()).counts,
      )
    : undefined;
  return Response.json(
    statusEntity(entry, { baseUrl: ctx.config.baseUrl, ownerAccount }),
  );
}

/**
 * `GET /api/v1/statuses/:id/context` — the posts around a status that the
 * backend holds. Ice Cubes asks for this with each post it opens, and closes
 * the post again when the answer is `404`.
 */
export async function handleGetStatusContext(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const token = await authenticateBearer(
    ctx.request,
    createMastodonStore(ctx.env),
  );
  if (!token) return invalidToken();
  if (token.accountId === null) return accountRequired();
  const { backend } = ctx.config;
  if (!backend) return recordNotFound();

  const context = backend.context
    ? await backend.context(id)
    : (await backend.entry(id)) && { ancestors: [], descendants: [] };
  if (!context) return recordNotFound();
  const { ancestors, descendants } = context;
  const ownerAccount = [...ancestors, ...descendants].some(
    entryNeedsOwnerAccount,
  )
    ? credentialAccountEntity(ctx.config, (await backend.account()).counts)
    : undefined;
  const opts = { baseUrl: ctx.config.baseUrl, ownerAccount };
  return Response.json({
    ancestors: ancestors.map((entry) => statusEntity(entry, opts)),
    descendants: descendants.map((entry) => statusEntity(entry, opts)),
  });
}

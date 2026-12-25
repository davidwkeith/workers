/**
 * Block a whole server: `GET`, `POST` and `DELETE /api/v1/domain_blocks`.
 *
 * The writes are part of the opt-in write surface (`config.allowWrites`).
 *
 * @see spec/packages/mastodon-api.md § Blocked servers
 */

import { refuseUnlessOwner } from "./authorize.js";
import type { BackendServerBlocks } from "./backend-server-blocks.js";
import { mastodonError, recordNotFound, unprocessable } from "./errors.js";
import type { RouteContext } from "./handler.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";
import { asText, readParams } from "./params.js";
import { refuseWrite } from "./statuses-write.js";

const MAX_NAME_LENGTH = 255;
/** One part of a name between two dots, as Mastodon checks it. */
const LABEL = /^[a-z0-9-]{1,63}$/;

/** The name as a URL has it, or `null` when it is not the name of a server. */
function serverName(text: string): string | null {
  // A URL drops what is not part of the name, such as a path: refuse that.
  if (/[\s/:?#@\\%]/.test(text) || !URL.canParse(`https://${text}`)) {
    return null;
  }
  const name = new URL(`https://${text}`).hostname.replace(/\.$/, "");
  return name.length <= MAX_NAME_LENGTH &&
    name.split(".").every((label) => LABEL.test(label))
    ? name
    : null;
}

/** The backend and the server that a write names, or the answer that refuses it. */
async function readWrite(
  ctx: RouteContext,
): Promise<{ blocks: BackendServerBlocks; host: string } | Response> {
  const { allowWrites, backend } = ctx.config;
  const blocks = backend?.serverBlocks;
  if (!allowWrites || !blocks) return recordNotFound();
  const refusal = await refuseWrite(ctx, "write:blocks");
  if (refusal) return refusal;
  // Mastodon takes one `/` off the end.
  const { domain } = await readParams(ctx);
  const text = (asText(domain) ?? "").trim().replace(/\/$/, "");
  if (!text) return unprocessable("Validation failed: Domain can't be blank");
  const host = serverName(text);
  return host
    ? { blocks, host }
    : unprocessable("Validation failed: Domain is not a valid domain name");
}

/** `GET /api/v1/domain_blocks`. */
export async function handleServerBlocks(ctx: RouteContext): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:blocks");
  if (refusal) return refusal;
  const { backend, pageSize } = ctx.config;
  if (!backend?.serverBlocks) return Response.json([]);
  const { entries, firstCursor, lastCursor } = await backend.serverBlocks.list(
    pageQuery(ctx.url, { limit: 100, max: 200 }, pageSize?.max),
  );
  const response = Response.json(entries);
  const link = buildLinkHeader(ctx.url, {
    firstId: firstCursor,
    lastId: lastCursor,
  });
  if (link) response.headers.set("link", link);
  return response;
}

/** `POST /api/v1/domain_blocks`. */
export async function handleBlockServer(ctx: RouteContext): Promise<Response> {
  const write = await readWrite(ctx);
  if (write instanceof Response) return write;
  const refused = await write.blocks.block(write.host);
  return refused
    ? mastodonError(refused.refused, refused.message)
    : Response.json({});
}

/** `DELETE /api/v1/domain_blocks`. */
export async function handleUnblockServer(
  ctx: RouteContext,
): Promise<Response> {
  const write = await readWrite(ctx);
  if (write instanceof Response) return write;
  await write.blocks.unblock(write.host);
  return Response.json({});
}

/**
 * Quotes: who can quote a post of the owner, who did, and the call that takes a
 * quote back. A post that quotes another one comes from `POST /api/v1/statuses`
 * with `quoted_status_id` (`statuses-write.ts`).
 *
 * @see https://docs.joinmastodon.org/methods/statuses/#quotes
 * @see spec/packages/mastodon-api.md § Quotes
 */

import { ownerCredentialAccount } from "./accounts.js";
import { refuseUnlessOwner } from "./authorize.js";
import { entryNeedsOwnerAccount, statusEntity } from "./entities.js";
import { mastodonError, recordNotFound, unprocessable } from "./errors.js";
import { statusFilters } from "./filters.js";
import type { RouteContext } from "./handler.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";
import { readParams } from "./params.js";
import {
  BAD_QUOTE_POLICY,
  ownStatus,
  readQuotePolicy,
  refuseWrite,
} from "./statuses-write.js";

/** `GET /api/v1/statuses/:id/quotes`. */
export async function handleQuotes(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:statuses");
  if (refusal) return refusal;
  const { backend, baseUrl, pageSize } = ctx.config;
  const page = await backend?.quotes?.(
    id,
    pageQuery(ctx.url, { limit: 20, max: 40 }, pageSize?.max),
  );
  if (!page) return recordNotFound();
  const ownerAccount = page.entries.some(entryNeedsOwnerAccount)
    ? await ownerCredentialAccount(ctx)
    : undefined;
  const filters = await statusFilters(ctx);
  const response = Response.json(
    page.entries.map((entry) =>
      statusEntity(entry, { baseUrl, ownerAccount, filters }),
    ),
  );
  const link = buildLinkHeader(ctx.url, {
    firstId: page.firstCursor,
    lastId: page.lastCursor,
  });
  if (link) response.headers.set("link", link);
  return response;
}

/** `PUT /api/v1/statuses/:id/interaction_policy`. */
export async function handleSetQuotePolicy(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.setQuotePolicy) return recordNotFound();
  const refusal = await refuseWrite(ctx);
  if (refusal) return refusal;
  const { quote_approval_policy: raw } = await readParams(ctx);
  const policy = readQuotePolicy(raw);
  if (policy === null) {
    return unprocessable(`Validation failed: ${BAD_QUOTE_POLICY}`);
  }
  // Without a value, Mastodon takes the default of the account.
  const entry = await backend.setQuotePolicy(id, policy ?? "public");
  return entry ? ownStatus(ctx, backend, entry) : recordNotFound();
}

/** `POST /api/v1/statuses/:id/quotes/:quoting_status_id/revoke`. */
export async function handleRevokeQuote(
  ctx: RouteContext,
  id: string,
  quotingId: string,
): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.revokeQuote) return recordNotFound();
  const refusal = await refuseWrite(ctx);
  if (refusal) return refusal;
  const entry = await backend.revokeQuote(id, quotingId);
  if (!entry) return recordNotFound();
  if ("refused" in entry) return mastodonError(entry.refused, entry.message);
  return ownStatus(ctx, backend, entry);
}

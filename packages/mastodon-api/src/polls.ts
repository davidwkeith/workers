/**
 * `GET /api/v1/polls/:id` and `POST /api/v1/polls/:id/votes`. A poll has the id
 * of its post.
 *
 * @see https://docs.joinmastodon.org/methods/polls/
 * @see spec/packages/mastodon-api.md § Polls
 */

import { refuseUnlessOwner } from "./authorize.js";
import { mastodonError, recordNotFound, unprocessable } from "./errors.js";
import type { RouteContext } from "./handler.js";
import { asList, asText, readParams } from "./params.js";
import { pollEntity } from "./poll.js";
import { refuseWrite } from "./statuses-write.js";

export async function handleGetPoll(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:statuses");
  if (refusal) return refusal;
  const entry = await ctx.config.backend?.entry(id);
  const poll = entry && pollEntity(entry);
  return poll ? Response.json(poll) : recordNotFound();
}

export async function handleVote(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.vote) return recordNotFound();
  const refusal = await refuseWrite(ctx);
  if (refusal) return refusal;
  // Ice Cubes sends the choices in the query.
  const { choices } = await readParams(ctx);
  const chosen = asList(choices).map((choice) => {
    const text = asText(choice) ?? "";
    return /^\d+$/.test(text) ? Number(text) : -1;
  });
  if (chosen.length === 0) {
    return unprocessable("Validation failed: Choose an option of the poll");
  }
  const entry = await backend.vote(id, [...new Set(chosen)]);
  if (!entry) return recordNotFound();
  if ("refused" in entry) return mastodonError(entry.refused, entry.message);
  const poll = pollEntity(entry);
  return poll ? Response.json(poll) : recordNotFound();
}

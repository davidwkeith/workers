/**
 * The owner's posts that go out later: `/api/v1/scheduled_statuses`. A new one
 * comes from `POST /api/v1/statuses` with `scheduled_at` (`statuses-write.ts`).
 *
 * The writes are part of the opt-in write surface (`config.allowWrites`).
 *
 * @see https://docs.joinmastodon.org/methods/scheduled_statuses/
 * @see spec/packages/mastodon-api.md § Scheduled posts
 */

import { refuseUnlessOwner } from "./authorize.js";
import type {
  BackendScheduled,
  BackendScheduledStatus,
} from "./backend-scheduled.js";
import type { MastodonApiConfig } from "./config.js";
import { mastodonError, recordNotFound, unprocessable } from "./errors.js";
import type { RouteContext } from "./handler.js";
import { inputPictures, pictureEntity } from "./media.js";
import { buildLinkHeader, pageQuery } from "./pagination.js";
import { asText, readParams } from "./params.js";
import { refuseWrite, releasePictures } from "./statuses-write.js";

const BAD_TIME = "Validation failed: Scheduled at is invalid";

/**
 * The time in a `scheduled_at`, in milliseconds, or the answer that refuses it.
 * As in Mastodon, a time without a zone is in UTC.
 */
export function readTime(value: string): number | Response {
  const [, day = "", clock = "00:00", zone = "Z"] =
    /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d(?:\.\d+)?)?)(Z|[+-]\d\d:?\d\d)?)?$/i.exec(
      value.trim(),
    ) ?? [];
  const time = Date.parse(
    `${day}T${clock}${zone.toUpperCase().replace(/(\d\d)(\d\d)$/, "$1:$2")}`,
  );
  // JavaScript reads February 30 as March 2, and the post would go out then.
  const isDay =
    !Number.isNaN(time) && new Date(day).toISOString().startsWith(day);
  return isDay ? time : unprocessable(BAD_TIME);
}

/** The Mastodon `ScheduledStatus`. */
export function scheduledStatusEntity(
  config: MastodonApiConfig,
  { id, scheduledAt, input }: BackendScheduledStatus,
): Record<string, unknown> {
  const pictures = inputPictures(config, input);
  const { poll } = input;
  return {
    id,
    scheduled_at: new Date(scheduledAt).toISOString(),
    params: {
      text: input.status,
      media_ids: pictures.length > 0 ? pictures.map(({ id }) => id) : null,
      sensitive: input.sensitive ?? null,
      spoiler_text: input.spoilerText ?? null,
      // Tusky needs a value here, although Mastodon's example has `null`.
      visibility: input.visibility ?? "public",
      // Mastodon sends a number. JavaScript would round one of this size, and
      // the app would show another post, or none.
      in_reply_to_id: input.inReplyToId ?? null,
      language: null,
      poll: poll
        ? {
            options: poll.options,
            expires_in: poll.expiresIn,
            multiple: poll.multiple,
            hide_totals: poll.hideTotals,
          }
        : null,
      quoted_status_id: input.quotedStatusId ?? null,
      quote_approval_policy: input.quotePolicy ?? "public",
      scheduled_at: null,
      idempotency: null,
      // Both only have to be there, for old apps.
      application_id: 0,
      with_rate_limit: false,
    },
    media_attachments: pictures.map(({ id, picture }) =>
      pictureEntity(id, picture),
    ),
  };
}

/** `GET /api/v1/scheduled_statuses`. */
export async function handleScheduledStatuses(
  ctx: RouteContext,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:statuses");
  if (refusal) return refusal;
  const { backend, pageSize } = ctx.config;
  if (!backend?.scheduled) return Response.json([]);
  const { entries, firstCursor, lastCursor } = await backend.scheduled.page(
    pageQuery(ctx.url, { limit: 20, max: 40 }, pageSize?.max),
  );
  const response = Response.json(
    entries.map((status) => scheduledStatusEntity(ctx.config, status)),
  );
  const link = buildLinkHeader(ctx.url, {
    firstId: firstCursor,
    lastId: lastCursor,
  });
  if (link) response.headers.set("link", link);
  return response;
}

/** `GET /api/v1/scheduled_statuses/:id`. */
export async function handleGetScheduledStatus(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:statuses");
  if (refusal) return refusal;
  const status = await ctx.config.backend?.scheduled?.get(id);
  return status
    ? Response.json(scheduledStatusEntity(ctx.config, status))
    : recordNotFound();
}

/** The backend for a write, or the answer that refuses the request. */
async function writable(
  ctx: RouteContext,
): Promise<BackendScheduled | Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.scheduled) return recordNotFound();
  return (await refuseWrite(ctx)) ?? backend.scheduled;
}

/** `PUT /api/v1/scheduled_statuses/:id`: only the time can change. */
export async function handleReschedule(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const scheduled = await writable(ctx);
  if (scheduled instanceof Response) return scheduled;
  if (!(await scheduled.get(id))) return recordNotFound();
  const { scheduled_at: value } = await readParams(ctx);
  const at = readTime(asText(value) ?? "");
  if (at instanceof Response) return at;
  const status = await scheduled.reschedule(id, at);
  // The post can go out while this request is here.
  if (!status) return recordNotFound();
  return "refused" in status
    ? mastodonError(status.refused, status.message)
    : Response.json(scheduledStatusEntity(ctx.config, status));
}

/**
 * `DELETE /api/v1/scheduled_statuses/:id`. The pictures can go into another post:
 * Tusky deletes a scheduled post and makes a new one when the owner changes it.
 */
export async function handleCancelScheduled(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const scheduled = await writable(ctx);
  if (scheduled instanceof Response) return scheduled;
  const status = await scheduled.cancel(id);
  if (!status) return recordNotFound();
  await releasePictures(
    ctx,
    inputPictures(ctx.config, status.input).map((picture) => picture.id),
  );
  return Response.json({});
}

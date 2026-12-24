/**
 * `POST /api/v1/statuses` and `DELETE /api/v1/statuses/:id` — create and delete
 * the owner's statuses.
 *
 * This is the opt-in write surface (`config.allowWrites`). It extends the
 * documented plain-bearer DPoP-everywhere exception from read-only to
 * owner-scoped write: the route requires a `write`-scoped bearer for the
 * single owner account, and every other mitigation is unchanged (tokens are
 * opaque, hashed at rest, isolated to this package, RFC 7009 revocable). When
 * writes are not enabled — the default — the routes answer `404`, so the
 * exception stays strictly read-only exactly as before.
 *
 * @see spec/packages/mastodon-api.md § Write surface
 */

import { authenticateBearer, tokenHasScope } from "./auth.js";
import { credentialAccountEntity, statusEntity } from "./entities.js";
import {
  accountRequired,
  insufficientScope,
  invalidToken,
  mastodonError,
  recordNotFound,
  unprocessable,
} from "./errors.js";
import type { RouteContext } from "./handler.js";
import { createMastodonStore } from "./store.js";
import type {
  BackendEntry,
  BackendPublishInput,
  MastodonBackend,
  Visibility,
} from "./backend.js";

/** Default Mastodon status character ceiling; clients read it from `Instance`. */
const MAX_STATUS_CHARS = 500;

/** What `Instance` calls `characters_reserved_per_url`. */
const URL_CHARS = 23;

export const VISIBILITIES: readonly Visibility[] = [
  "public",
  "unlisted",
  "private",
  "direct",
];

interface StatusForm extends BackendPublishInput {
  /** Something in the request that would be lost, so it is refused. */
  readonly error?: string;
}

/**
 * The length as Mastodon and its apps count it: each web address counts as 23
 * characters, and a mention counts without its server.
 *
 * @see https://docs.joinmastodon.org/user/posting/#text
 */
function statusLength(text: string): number {
  return [
    ...text
      .replace(/https?:\/\/\S+/gi, "x".repeat(URL_CHARS))
      .replace(/(@[a-z0-9_.-]+)@[\p{L}\p{N}.-]*[\p{L}\p{N}]/giu, "$1"),
  ].length;
}

/** The fields of a JSON or form body; none when it is empty or malformed. */
export async function readFields(
  request: Request,
): Promise<Record<string, unknown>> {
  let raw: Record<string, unknown> = {};
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      const parsed = (await request.json()) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        raw = parsed as Record<string, unknown>;
      }
    } catch {
      // Malformed JSON → empty fields; validation reports the 422 below.
    }
  } else {
    try {
      const form = await request.formData();
      for (const [key, value] of form) {
        if (typeof value !== "string") continue;
        // `media_ids[]` and `poll[options][]`: only whether they are there
        // matters, because both are refused.
        const [name = key] = key.split("[");
        raw[name] = name === key ? value : [value];
      }
    } catch {
      // Malformed body → empty fields, as above.
    }
  }
  return raw;
}

async function readStatusForm(request: Request): Promise<StatusForm> {
  const raw = await readFields(request);
  const truthy = (value: unknown): boolean =>
    value === true || value === "true" || value === "1";
  const string = (key: string): string | undefined => {
    const value = raw[key];
    // An id can come as a JSON number.
    if (typeof value === "number") return String(value);
    return typeof value === "string" && value !== "" ? value : undefined;
  };
  const inReplyToId = string("in_reply_to_id");
  const visibility = VISIBILITIES.find((v) => v === string("visibility"));
  const idempotencyKey = request.headers.get("idempotency-key");
  const media = raw["media_ids"];
  // Leaving one of these out without a word would publish something else than
  // the owner wrote, and an unknown visibility could show it to more people.
  const error = (Array.isArray(media) ? media.length > 0 : media)
    ? "Media attachments are not supported"
    : raw["poll"]
      ? "Polls are not supported"
      : string("quoted_status_id")
        ? "Quote posts are not supported"
        : string("scheduled_at")
          ? "Scheduled posts are not supported"
          : raw["visibility"] && !visibility
            ? "Visibility is not included in the list"
            : undefined;
  return {
    ...(error ? { error } : {}),
    ...(visibility ? { visibility } : {}),
    ...(inReplyToId ? { inReplyToId } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    status: string("status") ?? "",
    ...(typeof raw["spoiler_text"] === "string" && raw["spoiler_text"] !== ""
      ? { spoilerText: raw["spoiler_text"] }
      : {}),
    ...(raw["sensitive"] !== undefined
      ? { sensitive: truthy(raw["sensitive"]) }
      : {}),
  };
}

/** The response that refuses this request, or `null` when it may write. */
export async function refuseWrite(
  ctx: RouteContext,
  scope: `write:${string}` = "write:statuses",
): Promise<Response | null> {
  const token = await authenticateBearer(
    ctx.request,
    createMastodonStore(ctx.env),
  );
  if (!token) return invalidToken();
  if (token.accountId === null) return accountRequired();
  return tokenHasScope(token.scope, scope) ? null : insufficientScope();
}

/** `POST /api/v1/statuses`. */
export async function handleCreateStatus(ctx: RouteContext): Promise<Response> {
  // Writes are opt-in and require a backend that can publish. When either is
  // absent the route does not exist — `404`, keeping the read-only default.
  if (!ctx.config.allowWrites || !ctx.config.backend?.publishStatus) {
    return recordNotFound();
  }
  const refusal = await refuseWrite(ctx);
  if (refusal) return refusal;

  const { error, ...form } = await readStatusForm(ctx.request);
  if (error) return unprocessable(`Validation failed: ${error}`);
  const status = form.status.trim();
  if (status.length === 0) {
    return unprocessable("Validation failed: Text can't be blank");
  }
  if (
    statusLength(status) + [...(form.spoilerText ?? "")].length >
    MAX_STATUS_CHARS
  ) {
    return unprocessable(
      `Validation failed: Text is too long (maximum is ${MAX_STATUS_CHARS} characters)`,
    );
  }

  const entry = await ctx.config.backend.publishStatus({ ...form, status });
  if ("refused" in entry) return mastodonError(entry.refused, entry.message);
  return ownStatus(ctx, ctx.config.backend, entry);
}

/** `DELETE /api/v1/statuses/:id`. */
export async function handleDeleteStatus(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.deleteStatus) return recordNotFound();
  const refusal = await refuseWrite(ctx);
  if (refusal) return refusal;
  const entry = await backend.deleteStatus(id);
  return entry ? ownStatus(ctx, backend, entry) : recordNotFound();
}

export async function ownStatus(
  { config }: RouteContext,
  backend: MastodonBackend,
  entry: BackendEntry,
): Promise<Response> {
  const { counts } = await backend.account();
  return Response.json(
    statusEntity(entry, {
      baseUrl: config.baseUrl,
      ownerAccount: credentialAccountEntity(config, counts),
    }),
  );
}

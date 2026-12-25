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
import {
  repeatSeconds,
  type BackendEntry,
  type BackendPicture,
  type BackendPublishInput,
  type BackendRefusal,
  type MastodonBackend,
  type QuotePolicy,
  type Visibility,
} from "./backend.js";
import type { BackendScheduledStatus } from "./backend-scheduled.js";
import { sha256Hex } from "./encoding.js";
import { credentialAccountEntity, statusEntity } from "./entities.js";
import {
  accountRequired,
  insufficientScope,
  invalidToken,
  mastodonError,
  recordNotFound,
  unprocessable,
} from "./errors.js";
import { statusFilters } from "./filters.js";
import type { RouteContext } from "./handler.js";
import {
  backendPicture,
  inputPictures,
  nowSeconds,
  ownPictureIds,
  sweep,
  uploadStore,
} from "./media.js";
import { MAX_ATTACHMENTS } from "./media-limits.js";
import { hasPoll, pollInput } from "./poll.js";
import { createMediaStore } from "./media-store.js";
import { readTime, scheduledStatusEntity } from "./scheduled-statuses.js";
import { createMastodonStore } from "./store.js";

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

const QUOTE_POLICIES: readonly QuotePolicy[] = [
  "public",
  "followers",
  "nobody",
];

export const BAD_QUOTE_POLICY =
  "Quote approval policy is not included in the list";

/**
 * The policy in a `quote_approval_policy`; `undefined` when the request has none,
 * and `null` for a value that is no policy.
 */
export function readQuotePolicy(raw: unknown): QuotePolicy | null | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  return QUOTE_POLICIES.find((policy) => policy === raw) ?? null;
}

interface StatusForm extends Omit<BackendPublishInput, "pictures"> {
  /** The ids of uploaded pictures. */
  readonly mediaIds: readonly string[];
  /** When the post goes out, as the app sent it. Absent: now. */
  readonly scheduledAt?: string;
  /** Something in the request that is wrong or would be lost. */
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

/** An object for names from a request: `__proto__` is a name like any other. */
const noFields = (): Record<string, unknown> =>
  Object.create(null) as Record<string, unknown>;

const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

/** The fields of a JSON or form body; none when it is empty or malformed. */
export async function readFields(
  request: Request,
): Promise<Record<string, unknown>> {
  let raw = noFields();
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
        // `media_ids[]` is a list, and so is `media_ids[0]`.
        const [name = key] = key.split("[");
        const before = raw[name];
        // `poll[expires_in]` and `poll[options][]` are fields of one object.
        const [, part, isList] =
          /^\w+\[(?!\d+\])(\w+)\](\[\d*\])?$/.exec(key) ?? [];
        if (part) {
          const fields =
            before && !Array.isArray(before) && typeof before === "object"
              ? (before as Record<string, unknown>)
              : noFields();
          fields[part] = isList ? [...listOf(fields[part]), value] : value;
          raw[name] = fields;
          continue;
        }
        // `media_attributes[][id]` is a list of objects. As in Rails, a field
        // that the last object has already begins the next one.
        const [, field] = /^\w+\[\]\[(\w+)\]$/.exec(key) ?? [];
        if (field) {
          const items = listOf(before) as Record<string, unknown>[];
          const last = items.at(-1);
          if (last && !(field in last)) last[field] = value;
          else items.push({ [field]: value });
          raw[name] = items;
          continue;
        }
        raw[name] = name === key ? value : [...listOf(before), value];
      }
    } catch {
      // Malformed body → empty fields, as above.
    }
  }
  return raw;
}

/** What an app sends for a new status or an edit, from {@link readFields}. */
export function statusForm(
  raw: Readonly<Record<string, unknown>>,
  idempotencyKey?: string | null,
): StatusForm {
  const truthy = (value: unknown): boolean =>
    value === true || value === "true" || value === "1";
  const string = (key: string): string | undefined => {
    const value = raw[key];
    // An id can come as a JSON number.
    if (typeof value === "number") return String(value);
    return typeof value === "string" && value !== "" ? value : undefined;
  };
  const inReplyToId = string("in_reply_to_id");
  const scheduledAt = string("scheduled_at");
  const visibility = VISIBILITIES.find((v) => v === string("visibility"));
  const media = raw["media_ids"] || [];
  const mediaIds = [
    ...new Set((Array.isArray(media) ? media : [media]).map(String)),
  ];
  const poll = hasPoll(raw["poll"]) ? pollInput(raw["poll"]) : undefined;
  const quotedStatusId = string("quoted_status_id");
  const quotePolicy = readQuotePolicy(raw["quote_approval_policy"]);
  // Leaving one of these out without a word would publish something else than
  // the owner wrote, and an unknown visibility could show it to more people.
  const error =
    mediaIds.length > MAX_ATTACHMENTS
      ? `Cannot attach more than ${MAX_ATTACHMENTS} files`
      : typeof poll === "string"
        ? poll
        : poll && mediaIds.length > 0
          ? "A post cannot have both a poll and media attachments"
          : quotePolicy === null
            ? BAD_QUOTE_POLICY
            : raw["visibility"] && !visibility
              ? "Visibility is not included in the list"
              : undefined;
  return {
    ...(error ? { error } : {}),
    ...(visibility ? { visibility } : {}),
    ...(typeof poll === "object" ? { poll } : {}),
    ...(quotedStatusId ? { quotedStatusId } : {}),
    ...(quotePolicy ? { quotePolicy } : {}),
    ...(inReplyToId ? { inReplyToId } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(scheduledAt ? { scheduledAt } : {}),
    mediaIds,
    status: (string("status") ?? "").trim(),
    ...(typeof raw["spoiler_text"] === "string" && raw["spoiler_text"] !== ""
      ? { spoilerText: raw["spoiler_text"] }
      : {}),
    ...(raw["sensitive"] !== undefined
      ? { sensitive: truthy(raw["sensitive"]) }
      : {}),
  };
}

/** Why this text cannot be a status, or `undefined` when it can. */
export function textError({
  status,
  spoilerText = "",
  mediaIds,
  poll,
  quotedStatusId,
}: StatusForm): string | undefined {
  const isQuote = quotedStatusId !== undefined && !poll;
  if (status.length === 0 && mediaIds.length === 0 && !isQuote) {
    return "Text can't be blank";
  }
  return statusLength(status) + [...spoilerText].length > MAX_STATUS_CHARS
    ? `Text is too long (maximum is ${MAX_STATUS_CHARS} characters)`
    : undefined;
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

/** What a new post becomes: one that is out, or one that waits. */
type Posted = BackendEntry | BackendScheduledStatus;

/** `POST /api/v1/statuses`, now or at `scheduled_at`. */
export async function handleCreateStatus(ctx: RouteContext): Promise<Response> {
  // Writes are opt-in and require a backend that can publish. When either is
  // absent the route does not exist — `404`, keeping the read-only default.
  if (!ctx.config.allowWrites || !ctx.config.backend?.publishStatus) {
    return recordNotFound();
  }
  const refusal = await refuseWrite(ctx);
  if (refusal) return refusal;

  const form = statusForm(
    await readFields(ctx.request),
    ctx.request.headers.get("idempotency-key"),
  );
  const { backend } = ctx.config;
  const { mediaIds, scheduledAt, ...input } = form;
  const error =
    form.error ??
    (scheduledAt && !backend.scheduled
      ? "Scheduled posts are not supported"
      : textError(form));
  if (error) return unprocessable(`Validation failed: ${error}`);
  const at = scheduledAt === undefined ? undefined : readTime(scheduledAt);
  if (at instanceof Response) return at;

  const publish = (
    pictures?: readonly BackendPicture[],
  ): Promise<Posted | BackendRefusal> => {
    const post = { ...input, ...(pictures ? { pictures } : {}) };
    return at === undefined
      ? backend.publishStatus!(post)
      : backend.scheduled!.create(post, at);
  };
  const posted =
    mediaIds.length > 0
      ? await publishWithPictures(ctx, input, mediaIds, publish, at)
      : await publish();
  if ("refused" in posted) return mastodonError(posted.refused, posted.message);
  return "scheduledAt" in posted
    ? Response.json(scheduledStatusEntity(ctx.config, posted))
    : ownStatus(ctx, backend, posted);
}

/**
 * Publish a post with uploaded pictures. They belong to it from before it goes
 * out, so no other post can have them and nothing deletes them.
 */
async function publishWithPictures(
  ctx: RouteContext,
  input: BackendPublishInput,
  ids: readonly string[],
  publish: (
    pictures: readonly BackendPicture[],
  ) => Promise<Posted | BackendRefusal>,
  at?: number,
): Promise<Posted | BackendRefusal> {
  const store = uploadStore(ctx);
  if (!store) {
    return {
      refused: 422,
      message: "Validation failed: Media attachments are not supported",
    };
  }
  // The same request again gets its pictures again, for as long as the backend
  // answers it with the first post.
  const claim = `post:${await sha256Hex(JSON.stringify([input, ids, ...(at === undefined ? [] : [at])]))}`;
  const claimed = await store.claim(
    ids,
    claim,
    nowSeconds(),
    repeatSeconds(input),
  );
  if (!claimed) {
    return {
      refused: 422,
      message:
        "Validation failed: A picture was not found, or another post has it. Add it again",
    };
  }
  // When this throws, the post can be out all the same, so the pictures stay.
  const posted = await publish(
    claimed.pictures.map((picture) => backendPicture(ctx.config, picture)),
  );
  // An earlier request has them, and its post can be out: a repeat can still be
  // refused, when the server of a mentioned account does not answer this time.
  if (claimed.isRepeat) return posted;
  // Also when the answer is an earlier post, which has other pictures.
  const used =
    "refused" in posted
      ? []
      : "scheduledAt" in posted
        ? inputPictures(ctx.config, posted.input).map(({ id }) => id)
        : ownPictureIds(ctx.config, posted);
  if (ids.some((id) => !used.includes(id))) {
    await store.releaseClaim(claim, nowSeconds(), used);
  }
  return posted;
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
  if (!entry) return recordNotFound();
  if ("refused" in entry) return mastodonError(entry.refused, entry.message);
  await releasePictures(ctx, ownPictureIds(ctx.config, entry));
  return ownStatus(ctx, backend, entry);
}

/**
 * After the post with these pictures was deleted, or cancelled before it went
 * out. As in Mastodon, they stay for one more day, because "delete and redraft" in
 * an app uses them in a new post; with `delete_media=true` they go now. The post is
 * deleted already, so a fault here must not tell the app that it is not.
 */
export async function releasePictures(
  ctx: RouteContext,
  ids: readonly string[],
): Promise<void> {
  const store = createMediaStore(ctx.env);
  if (!store || ids.length === 0) return;
  try {
    await store.release(ids, nowSeconds());
    if (
      ["true", "1"].includes(ctx.url.searchParams.get("delete_media") ?? "")
    ) {
      for (const id of ids) await store.discard(id);
    }
  } catch (error) {
    console.error("@dwk/mastodon-api: pictures were not released", error);
  }
  await sweep(store);
}

export async function ownStatus(
  ctx: RouteContext,
  backend: MastodonBackend,
  entry: BackendEntry,
): Promise<Response> {
  const { config } = ctx;
  const account = await backend.account();
  return Response.json(
    statusEntity(entry, {
      baseUrl: config.baseUrl,
      ownerAccount: credentialAccountEntity(config, account),
      // The write is done. An error here would tell the app that it is not, and
      // the owner could post again.
      filters: await statusFilters(ctx).catch((error: unknown) => {
        console.error("@dwk/mastodon-api: filters were not read", error);
        return [];
      }),
    }),
  );
}

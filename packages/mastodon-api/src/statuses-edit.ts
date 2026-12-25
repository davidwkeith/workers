/**
 * Edit a status of the owner:
 *
 * - `PUT /api/v1/statuses/:id`: part of the opt-in write surface, like the
 *   routes of `statuses-write.ts`
 * - `GET /api/v1/statuses/:id/source`: the text to edit
 * - `GET /api/v1/statuses/:id/history`: the versions of any held status
 *
 * @see spec/packages/mastodon-api.md § Write surface
 */

import { refuseUnlessOwner } from "./authorize.js";
import type { BackendEntry, BackendPicture } from "./backend.js";
import { sha256Hex } from "./encoding.js";
import {
  attachmentList,
  credentialAccountEntity,
  entryNeedsOwnerAccount,
  statusEditEntity,
  visibility,
} from "./entities.js";
import { mastodonError, recordNotFound, unprocessable } from "./errors.js";
import type { RouteContext } from "./handler.js";
import {
  backendPicture,
  nowSeconds,
  ownPictureIds,
  readText,
  sweep,
  uploadStore,
} from "./media.js";
import { pictureId } from "./media-limits.js";
import { isPollOf, readPoll } from "./poll.js";
import { createMediaStore, type PictureText } from "./media-store.js";
import {
  ownStatus,
  readFields,
  refuseWrite,
  statusForm,
  textError,
} from "./statuses-write.js";

/** For how long the same edit gets its new pictures again. */
const REPEAT_SECONDS = 10;

const invalid = (reason: string): Response =>
  unprocessable(`Validation failed: ${reason}`);

const postObject = (entry: BackendEntry): Record<string, unknown> =>
  (entry.activity.object ?? {}) as Record<string, unknown>;

/** The uploaded pictures that a post has, by their id. */
function attachedPictures(
  { config }: RouteContext,
  entry: BackendEntry,
): Map<string, BackendPicture> {
  const pictures = new Map<string, BackendPicture>();
  for (const item of attachmentList(postObject(entry).attachment)) {
    const id = pictureId(item.url, config.baseUrl);
    if (!id) continue;
    // The backend has these from `backendPicture`, so the types are right.
    const { url, mediaType, width, height, name, focalPoint } =
      item as unknown as BackendPicture & {
        readonly name?: string;
        readonly focalPoint?: BackendPicture["focus"];
      };
    pictures.set(id, {
      url,
      mediaType,
      width,
      height,
      ...(name ? { description: name } : {}),
      ...(focalPoint ? { focus: focalPoint } : {}),
    });
  }
  return pictures;
}

/** `media_attributes`: the new texts of pictures, by id; or what is wrong. */
function readAttributes(
  raw: unknown,
): Map<string, Partial<PictureText>> | string {
  const texts = new Map<string, Partial<PictureText>>();
  for (const item of attachmentList(raw)) {
    const text = readText(item.description, item.focus);
    if (typeof text === "string") return text;
    texts.set(String(item.id), text);
  }
  return texts;
}

/** The picture with what the owner changed about it. */
function withText(
  { description, focus, ...picture }: BackendPicture,
  text: Partial<PictureText> = {},
): BackendPicture {
  const now = { description, focus, ...text };
  return {
    ...picture,
    ...(now.description ? { description: now.description } : {}),
    ...(now.focus ? { focus: now.focus } : {}),
  };
}

/**
 * `PUT /api/v1/statuses/:id`. As in Mastodon, the request has the whole status:
 * a picture, a content warning or a mark that it leaves out goes away.
 */
export async function handleEditStatus(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.editStatus) return recordNotFound();
  const refusal = await refuseWrite(ctx);
  if (refusal) return refusal;

  const raw = await readFields(ctx.request);
  const { poll, ...fields } = raw;
  const form = statusForm(fields);
  const { mediaIds, status, spoilerText, sensitive } = form;
  if (form.error) return invalid(form.error);
  if (form.scheduledAt) return invalid("A published post cannot be scheduled");
  const texts = readAttributes(raw["media_attributes"]);
  if (typeof texts === "string") return invalid(texts);

  const current = await backend.entry(id);
  if (current?.source !== 1) return recordNotFound();
  const { quote, quoteState } = current;
  const isQuote = Boolean(quote ?? quoteState);
  // Mastodon ignores a quote in an edit.
  if (
    form.quotedStatusId &&
    (!isQuote || (quote && quote.id !== form.quotedStatusId))
  ) {
    return invalid("The quote of a published post cannot change");
  }
  const error = textError({
    ...form,
    quotedStatusId: isQuote ? id : undefined,
  });
  if (error) return invalid(error);
  // Mastodon ignores it. The owner would think that other people see the post.
  if (
    form.visibility &&
    form.visibility !== visibility(current.activity, postObject(current))
  ) {
    return invalid("Visibility of a published post cannot change");
  }
  // Mastodon deletes the votes when the options change. An app that sends the poll
  // back gives a new end too, so that is no sign that the owner wants to change it.
  const before = readPoll(postObject(current));
  if (!isPollOf(poll, before)) {
    return invalid(
      "The poll of a published post cannot change. Delete the post and write it again",
    );
  }
  if (before && mediaIds.length > 0) {
    return invalid("A post cannot have both a poll and media attachments");
  }

  const pictures = attachedPictures(ctx, current);
  const added = mediaIds.filter((mediaId) => !pictures.has(mediaId));
  const store = uploadStore(ctx);
  let isRepeat = false;
  if (added.length > 0) {
    if (!store) return invalid("Media attachments are not supported");
    // The new pictures belong to the post from before the edit goes out.
    const claimed = await store.claim(
      added,
      `edit:${await sha256Hex(JSON.stringify([id, raw]))}`,
      nowSeconds(),
      REPEAT_SECONDS,
    );
    if (!claimed) {
      return invalid(
        "A picture was not found, or another post has it. Add it again",
      );
    }
    isRepeat = claimed.isRepeat;
    for (const picture of claimed.pictures) {
      pictures.set(picture.id, backendPicture(ctx.config, picture));
    }
  }

  // When this throws, the edit can be out all the same, so the pictures stay.
  const edited = await backend.editStatus(id, {
    status,
    ...(spoilerText === undefined ? {} : { spoilerText }),
    ...(sensitive === undefined ? {} : { sensitive }),
    ...(mediaIds.length > 0
      ? {
          pictures: mediaIds.map((mediaId) =>
            withText(pictures.get(mediaId)!, texts.get(mediaId)),
          ),
        }
      : {}),
  });
  const changed =
    edited && !("refused" in edited) && form.quotePolicy
      ? await backend.setQuotePolicy?.(id, form.quotePolicy)
      : null;
  const entry = changed ?? edited;
  const isEdited = entry !== null && !("refused" in entry);
  if (store && (isEdited || !isRepeat)) {
    const used = isEdited ? ownPictureIds(ctx.config, entry) : [];
    try {
      // As after a delete, a picture that the post had stays for one more day.
      await store.release(
        isEdited
          ? [...pictures.keys()].filter((mediaId) => !used.includes(mediaId))
          : added,
        nowSeconds(),
      );
      // "Delete and redraft" in an app takes the text from there.
      for (const mediaId of used) {
        const text = texts.get(mediaId);
        if (text) {
          await store.describe(mediaId, text, nowSeconds(), { used: true });
        }
      }
    } catch (cause) {
      // The answer below is right without this.
      console.error("@dwk/mastodon-api: pictures were not updated", cause);
    }
    await sweep(store);
  }
  if (!entry) return recordNotFound();
  if ("refused" in entry) return mastodonError(entry.refused, entry.message);
  return ownStatus(ctx, backend, entry);
}

/** `GET /api/v1/statuses/:id/source`. */
export async function handleStatusSource(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:statuses");
  if (refusal) return refusal;
  const source = await ctx.config.backend?.statusSource?.(id);
  if (!source) return recordNotFound();
  if ("refused" in source) return mastodonError(source.refused, source.message);
  const { text, spoilerText } = source;
  return Response.json({ id, text, spoiler_text: spoilerText });
}

/** `GET /api/v1/statuses/:id/history`, oldest version first. */
export async function handleStatusHistory(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:statuses");
  if (refusal) return refusal;
  const { config, env } = ctx;
  const versions = await config.backend?.statusHistory?.(id);
  if (!config.backend || !versions) return recordNotFound();

  // A picture that an edit took away is there for one more day. After that, its
  // address would show as a broken picture.
  const store = createMediaStore(env);
  const gone = new Set<unknown>();
  for (const mediaId of new Set(
    versions.flatMap((version) => ownPictureIds(config, version)),
  )) {
    if (!(await store?.lookup(mediaId, nowSeconds()))) gone.add(mediaId);
  }

  const ownerAccount = versions.some(entryNeedsOwnerAccount)
    ? credentialAccountEntity(config, await config.backend.account())
    : undefined;
  return Response.json(
    versions.map((version) => {
      const edit = statusEditEntity(version, {
        baseUrl: config.baseUrl,
        ownerAccount,
      });
      const media = edit.media_attachments as { readonly id: unknown }[];
      return {
        ...edit,
        media_attachments: media.filter((item) => !gone.has(item.id)),
      };
    }),
  );
}

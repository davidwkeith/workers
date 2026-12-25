/**
 * The pictures of the owner's posts: upload, alternative text, and the public
 * address of each file.
 *
 * - `POST /api/v2/media` and `POST /api/v1/media`
 * - `GET`, `PUT` and `DELETE /api/v1/media/:id`, until a post uses the picture
 * - `GET /api/v1/media/files/<id>.<extension>`: the file, with no token,
 *   because other servers and image views send none
 *
 * They are part of the opt-in write surface: `config.allowWrites`, a backend
 * that can publish, and the `MEDIA` bucket. Without one of them they answer
 * `404`. A file that a post uses stays there when writes are turned off again.
 *
 * @see spec/packages/mastodon-api.md § Pictures
 */

import type {
  BackendEntry,
  BackendPicture,
  BackendPublishInput,
} from "./backend.js";
import type { MastodonApiConfig } from "./config.js";
import { attachmentList, mediaAttachmentEntity } from "./entities.js";
import { recordNotFound, unprocessable } from "./errors.js";
import type { RouteContext } from "./handler.js";
import { cleanImage, IMAGE_TYPES } from "./images.js";
import {
  createMediaStore,
  type MediaStore,
  type PictureText,
  type StoredPicture,
} from "./media-store.js";
import {
  FILES_PATH,
  MAX_DESCRIPTION_CHARS,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_PIXELS,
  pictureId,
} from "./media-limits.js";
import { readFields, refuseWrite } from "./statuses-write.js";

/** What a form can hold besides the picture. */
const FORM_EXTRA_BYTES = 256 * 1024;

export const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/** The store, when this deployment lets the owner post pictures. */
export function uploadStore({ config, env }: RouteContext): MediaStore | null {
  return config.allowWrites && config.backend?.publishStatus
    ? createMediaStore(env)
    : null;
}

/** The public address of a stored picture. */
export function pictureUrl(
  { baseUrl }: MastodonApiConfig,
  { id, mediaType }: StoredPicture,
): string {
  return `${baseUrl}${FILES_PATH}${id}.${IMAGE_TYPES[mediaType]}`;
}

/** A stored picture as the backend publishes it. */
export function backendPicture(
  config: MastodonApiConfig,
  picture: StoredPicture,
): BackendPicture {
  const { mediaType, width, height, description, focus } = picture;
  return {
    url: pictureUrl(config, picture),
    mediaType,
    width,
    height,
    ...(description ? { description } : {}),
    ...(focus ? { focus } : {}),
  };
}

/** The ids of the pictures from here that a post has. */
export function ownPictureIds(
  { baseUrl }: MastodonApiConfig,
  entry: BackendEntry,
): string[] {
  const object = entry.activity.object as
    { readonly attachment?: unknown } | undefined;
  return attachmentList(object?.attachment).flatMap(
    ({ url }) => pictureId(url, baseUrl) ?? [],
  );
}

/** The pictures from here in a post that is not out yet, with their ids. */
export function inputPictures(
  { baseUrl }: MastodonApiConfig,
  { pictures = [] }: BackendPublishInput,
): { readonly id: string; readonly picture: BackendPicture }[] {
  return pictures.flatMap((picture) => {
    const id = pictureId(picture.url, baseUrl);
    return id ? [{ id, picture }] : [];
  });
}

/** The `MediaAttachment` of a picture from here. */
export function pictureEntity(
  id: string,
  { url, mediaType, width, height, description, focus }: BackendPicture,
): Record<string, unknown> {
  return mediaAttachmentEntity(id, url, {
    type: "Image",
    mediaType,
    width,
    height,
    name: description,
    focalPoint: focus,
  });
}

/** The form in `request`, or why it is refused. */
async function readForm(
  request: Request,
  maxBytes: number,
): Promise<FormData | string> {
  const tooLarge = `File size must be at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB`;
  // Before anything is read. A request without the header is counted below.
  if (Number(request.headers.get("content-length")) > maxBytes) return tooLarge;
  if (!request.body) return "File can't be blank";
  let bytes = 0;
  const counted = request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > maxBytes) controller.error(new Error(tooLarge));
        else controller.enqueue(chunk);
      },
    }),
  );
  try {
    return await new Response(counted, {
      headers: { "content-type": request.headers.get("content-type") ?? "" },
    }).formData();
  } catch {
    return bytes > maxBytes ? tooLarge : "The form is invalid";
  }
}

/**
 * A form with at most `pictures` files of the permitted size, or why it is
 * refused.
 */
export const readPictureForm = (
  request: Request,
  pictures = 1,
): Promise<FormData | string> =>
  readForm(request, pictures * MAX_IMAGE_BYTES + FORM_EXTRA_BYTES);

/** Store the picture in `file`, or answer why it is refused. */
export async function savePicture(
  store: MediaStore,
  file: File,
  text: PictureText,
): Promise<StoredPicture | string> {
  if (file.size > MAX_IMAGE_BYTES) {
    return `File size must be at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB`;
  }
  const image = cleanImage(new Uint8Array(await file.arrayBuffer()));
  // Mastodon's text for this.
  if (!image) return "File content type is invalid, File is invalid";
  if (image.width * image.height > MAX_IMAGE_PIXELS) {
    return `${image.width}x${image.height} images are not supported`;
  }
  return store.save(image, text, nowSeconds());
}

/** `description` and `focus`, each only when it is given; or what is wrong. */
export function readText(
  description: unknown,
  focus: unknown,
): Partial<PictureText> | string {
  const text: { -readonly [K in keyof PictureText]?: PictureText[K] } = {};
  if (typeof description === "string") {
    const trimmed = description.trim();
    // Cut off, it could say something else than the owner wrote.
    if ([...trimmed].length > MAX_DESCRIPTION_CHARS) {
      return `Description is too long (maximum is ${MAX_DESCRIPTION_CHARS} characters)`;
    }
    text.description = trimmed || null;
  }
  if (typeof focus === "string" && focus.trim() !== "") {
    const [x = NaN, y = NaN, ...rest] = focus.split(",").map(parseFloat);
    if (!(Math.abs(x) <= 1 && Math.abs(y) <= 1) || rest.length > 0) {
      return "Focus is invalid";
    }
    text.focus = [x, y];
  }
  return text;
}

const invalid = (reason: string): Response =>
  unprocessable(`Validation failed: ${reason}`);

/**
 * `POST /api/v2/media` and `POST /api/v1/media`. Both answer the finished
 * picture: there is no work that continues later, so never a `202`.
 */
export async function handleUploadMedia(ctx: RouteContext): Promise<Response> {
  const store = uploadStore(ctx);
  if (!store) return recordNotFound();
  const refusal = await refuseWrite(ctx, "write:media");
  if (refusal) return refusal;

  const form = await readPictureForm(ctx.request);
  if (typeof form === "string") return invalid(form);
  const file = form.get("file");
  if (file === null || typeof file === "string") {
    return invalid("File can't be blank");
  }
  const text = readText(form.get("description"), form.get("focus"));
  if (typeof text === "string") return invalid(text);
  const picture = await savePicture(store, file, {
    description: null,
    focus: null,
    ...text,
  });
  if (typeof picture === "string") return invalid(picture);
  await sweep(store);
  return Response.json(
    pictureEntity(picture.id, backendPicture(ctx.config, picture)),
  );
}

/** Delete old files on the side. The request that does it must not fail. */
export async function sweep(store: MediaStore): Promise<void> {
  try {
    await store.sweep(nowSeconds());
  } catch (error) {
    console.error("@dwk/mastodon-api: old pictures were not deleted", error);
  }
}

/** `GET`, `PUT` and `DELETE /api/v1/media/:id`. */
export async function handleMedia(
  ctx: RouteContext,
  id: string,
  action: "read" | "describe" | "delete",
): Promise<Response> {
  const store = uploadStore(ctx);
  if (!store) return recordNotFound();
  const refusal = await refuseWrite(ctx, "write:media");
  if (refusal) return refusal;

  if (action === "delete") {
    return (await store.discard(id)) ? Response.json({}) : recordNotFound();
  }
  let picture: StoredPicture | null;
  if (action === "describe") {
    const { description, focus } = await readFields(ctx.request);
    const text = readText(description, focus);
    if (typeof text === "string") return invalid(text);
    picture = await store.describe(id, text, nowSeconds());
  } else {
    picture = await store.get(id, nowSeconds());
  }
  return picture
    ? Response.json(
        pictureEntity(picture.id, backendPicture(ctx.config, picture)),
      )
    : recordNotFound();
}

/**
 * `GET /api/v1/media/files/<name>`. Anyone with the address gets the file, as
 * in Mastodon, also for a private post: the servers of its readers ask without
 * saying for whom. The address is only in the post, and cannot be guessed.
 */
export async function handleMediaFile(
  { env, request }: RouteContext,
  name: string,
): Promise<Response> {
  const notFound = new Response("Not Found", { status: 404 });
  const store = createMediaStore(env);
  const [, id, extension] = /^([0-9a-f]{32})\.([a-z]+)$/.exec(name) ?? [];
  if (!store || !id) return notFound;
  const found = await store.lookup(id, nowSeconds());
  if (!found || IMAGE_TYPES[found.mediaType] !== extension) return notFound;

  const headers = new Headers({
    "content-type": found.mediaType,
    // The type above is the type that was found in the file. Even so, a browser
    // must never run something from this address.
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cross-origin-resource-policy": "cross-origin",
    // Not for ever: the owner can delete the post.
    "cache-control": found.used ? "public, max-age=86400" : "private, no-store",
    etag: `"${id}"`,
  });
  if (request.headers.get("if-none-match")?.includes(id)) {
    return new Response(null, { status: 304, headers });
  }
  const object = await store.open(id, found.mediaType);
  if (!object) return notFound;
  headers.set("content-length", String(object.size));
  if (request.method.toUpperCase() === "HEAD") {
    await object.body.cancel();
    return new Response(null, { headers });
  }
  return new Response(object.body, { headers });
}

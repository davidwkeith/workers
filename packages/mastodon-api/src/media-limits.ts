/**
 * The limits for pictures, as the instance documents give them, and the address
 * of a stored file.
 */

export const MAX_ATTACHMENTS = 4;

/**
 * Mastodon takes 16 MB. An upload is in memory for a moment, and an app sends
 * up to four at the same time to a Worker that has 128 MB.
 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** Mastodon's limit. Its servers do not show a larger picture. */
export const MAX_IMAGE_PIXELS = 33_177_600;

/** Mastodon's limit. */
export const MAX_DESCRIPTION_CHARS = 1500;

/** Under `/api/v1/`, which every deployment already sends to this package. */
export const FILES_PATH = "/api/v1/media/files/";

/** The id of the stored picture at `url`, or `null` for another address. */
export function pictureId(url: unknown, baseUrl: string): string | null {
  const prefix = `${baseUrl}${FILES_PATH}`;
  return typeof url === "string" && url.startsWith(prefix)
    ? (/^([0-9a-f]{32})\.[a-z]+$/.exec(url.slice(prefix.length))?.[1] ?? null)
    : null;
}

/**
 * The uploaded pictures: the files in R2 and one D1 row for each.
 *
 * The row decides whether the file exists for anyone. A picture that no post
 * uses is there for one day ({@link UNUSED_SECONDS}), also when nothing deleted
 * its file yet. A post takes its pictures with a *claim*, in one statement, so
 * that a picture cannot be deleted while a post with it goes out.
 *
 * @see spec/packages/mastodon-api.md § Pictures
 */

import type { MastodonHandlerEnv } from "./config.js";
import { IMAGE_TYPES, type CleanImage, type ImageType } from "./images.js";

/** How long a picture that no post uses stays. Mastodon has the same time. */
export const UNUSED_SECONDS = 24 * 60 * 60;

/** Most files that one request deletes on the side. */
const SWEEP_LIMIT = 50;

/** The claim of a row whose file is about to be deleted. */
const DELETING = "deleting";

/** What the owner says about a picture. */
export interface PictureText {
  /** Alternative text, or `null` for none. */
  readonly description: string | null;
  /** The point that stays in view in a cropped picture, or `null`. */
  readonly focus: readonly [x: number, y: number] | null;
}

export interface StoredPicture extends PictureText {
  /** 122 random bits as hex: who does not get the address cannot guess it. */
  readonly id: string;
  readonly mediaType: ImageType;
  readonly width: number;
  readonly height: number;
}

export interface MediaStore {
  save(
    image: CleanImage,
    text: PictureText,
    now: number,
  ): Promise<StoredPicture>;
  /** A picture that no post uses, or `null`. */
  get(id: string, now: number): Promise<StoredPicture | null>;
  /**
   * Change a picture that no post uses, or with `used` one that a post has. The
   * post itself does not change. `null` when there is none.
   */
  describe(
    id: string,
    text: Partial<PictureText>,
    now: number,
    options?: { readonly used?: boolean },
  ): Promise<StoredPicture | null>;
  /** Delete a picture that no post uses. `false` when there is none. */
  discard(id: string): Promise<boolean>;
  /**
   * Take all these pictures for one use, in the order of `ids`, or none of them
   * and answer `null`. The same `claim` gets them again within `repeatSeconds`,
   * with `isRepeat`: then an earlier request took them.
   */
  claim(
    ids: readonly string[],
    claim: string,
    now: number,
    repeatSeconds?: number,
  ): Promise<{
    readonly pictures: readonly StoredPicture[];
    readonly isRepeat: boolean;
  } | null>;
  /** The ids of the pictures that a claim has. */
  claimed(claim: string): Promise<readonly string[]>;
  /** Give pictures back, as if they were uploaded at `now`. */
  release(ids: readonly string[], now: number): Promise<void>;
  /** Give back the pictures of a claim, except those in `keep`. */
  releaseClaim(
    claim: string,
    now: number,
    keep?: readonly string[],
  ): Promise<void>;
  /**
   * What there is at a public address, or `null`. `used` is whether a post or
   * the profile has the picture.
   */
  lookup(
    id: string,
    now: number,
  ): Promise<{ readonly mediaType: ImageType; readonly used: boolean } | null>;
  open(id: string, mediaType: ImageType): Promise<R2ObjectBody | null>;
  /** Delete files that no post used in time. */
  sweep(now: number): Promise<void>;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mastodon_media (
     id TEXT PRIMARY KEY,
     media_type TEXT NOT NULL,
     width INTEGER NOT NULL,
     height INTEGER NOT NULL,
     description TEXT,
     focus TEXT,
     created_at INTEGER NOT NULL,
     claim TEXT,
     claimed_at INTEGER
   )`,
  `CREATE INDEX IF NOT EXISTS idx_mastodon_media_claim
     ON mastodon_media(claim, created_at)`,
] as const;

interface MediaRow {
  readonly id: string;
  readonly media_type: ImageType;
  readonly width: number;
  readonly height: number;
  readonly description: string | null;
  readonly focus: string | null;
}

const COLUMNS = "id, media_type, width, height, description, focus";

function fromRow(row: MediaRow): StoredPicture {
  return {
    id: row.id,
    mediaType: row.media_type,
    width: row.width,
    height: row.height,
    description: row.description,
    focus: row.focus ? (JSON.parse(row.focus) as [number, number]) : null,
  };
}

/** The bucket is shared with other packages, so the keys have a prefix. */
const objectKey = (id: string, type: ImageType): string =>
  `mastodon/${id}.${IMAGE_TYPES[type]}`;

const focusText = (focus: PictureText["focus"]): string | null =>
  focus && JSON.stringify(focus);

const marks = (values: readonly unknown[]): string =>
  values.map(() => "?").join(", ");

/** The store, or `null` when the deployment has no bucket for pictures. */
export function createMediaStore(env: MastodonHandlerEnv): MediaStore | null {
  const { AUTH_DB: db, MEDIA: bucket } = env;
  if (!bucket) return null;

  let ready: Promise<unknown> | undefined;
  const run = async <T>(
    sql: string,
    ...values: (string | number | null)[]
  ): Promise<T[]> => {
    await (ready ??= db.batch(SCHEMA.map((ddl) => db.prepare(ddl))));
    const { results } = await db
      .prepare(sql)
      .bind(...values)
      .all<T>();
    return results;
  };

  /** Delete files whose rows are marked, then the rows. */
  const remove = async (rows: readonly MediaRow[]): Promise<void> => {
    if (rows.length === 0) return;
    await bucket.delete(rows.map((row) => objectKey(row.id, row.media_type)));
    const ids = rows.map((row) => row.id);
    await run(`DELETE FROM mastodon_media WHERE id IN (${marks(ids)})`, ...ids);
  };

  const store: MediaStore = {
    async save(image, { description, focus }, now) {
      const { mediaType, width, height, bytes } = image;
      const id = crypto.randomUUID().replaceAll("-", "");
      const key = objectKey(id, mediaType);
      await bucket.put(key, bytes, {
        httpMetadata: { contentType: mediaType },
      });
      try {
        await run(
          `INSERT INTO mastodon_media (${COLUMNS}, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ...[id, mediaType, width, height],
          ...[description, focusText(focus), now],
        );
      } catch (error) {
        await bucket.delete(key).catch(() => undefined);
        throw error;
      }
      return { id, mediaType, width, height, description, focus };
    },

    async get(id, now) {
      const [row] = await run<MediaRow>(
        `SELECT ${COLUMNS} FROM mastodon_media
           WHERE id = ? AND claim IS NULL AND created_at > ?`,
        ...[id, now - UNUSED_SECONDS],
      );
      return row ? fromRow(row) : null;
    },

    async describe(id, { description, focus }, now, { used = false } = {}) {
      const [row] = await run<MediaRow>(
        `UPDATE mastodon_media
            SET description = CASE WHEN ? THEN ? ELSE description END,
                focus = CASE WHEN ? THEN ? ELSE focus END
          WHERE id = ? AND ${
            used
              ? "claim IS NOT NULL AND claim <> ?"
              : "claim IS NULL AND created_at > ?"
          }
          RETURNING ${COLUMNS}`,
        ...[description === undefined ? 0 : 1, description ?? null],
        ...[focus === undefined ? 0 : 1, focusText(focus ?? null)],
        ...[id, used ? DELETING : now - UNUSED_SECONDS],
      );
      return row ? fromRow(row) : null;
    },

    async discard(id) {
      const rows = await run<MediaRow>(
        `UPDATE mastodon_media SET claim = ?
          WHERE id = ? AND claim IS NULL RETURNING ${COLUMNS}`,
        ...[DELETING, id],
      );
      await remove(rows);
      return rows.length > 0;
    },

    async claim(ids, claim, now, repeatSeconds = 0) {
      const taken = await run<MediaRow>(
        `UPDATE mastodon_media SET claim = ?, claimed_at = ?
          WHERE id IN (${marks(ids)}) AND claim IS NULL AND created_at > ?
          RETURNING ${COLUMNS}`,
        ...[claim, now, ...ids, now - UNUSED_SECONDS],
      );
      const isRepeat = taken.length === 0;
      const rows = isRepeat
        ? await run<MediaRow>(
            `SELECT ${COLUMNS} FROM mastodon_media
              WHERE id IN (${marks(ids)}) AND claim = ? AND claimed_at > ?`,
            ...[...ids, claim, now - repeatSeconds],
          )
        : taken;
      const found = new Map(rows.map((row) => [row.id, fromRow(row)]));
      const pictures = ids.flatMap((id) => found.get(id) ?? []);
      if (pictures.length === ids.length) return { pictures, isRepeat };
      await store.release(
        taken.map(({ id }) => id),
        now,
      );
      return null;
    },

    async claimed(claim) {
      const rows = await run<{ id: string }>(
        `SELECT id FROM mastodon_media WHERE claim = ?`,
        claim,
      );
      return rows.map(({ id }) => id);
    },

    async release(ids, now) {
      if (ids.length === 0) return;
      await run(
        `UPDATE mastodon_media
            SET claim = NULL, claimed_at = NULL, created_at = ?
          WHERE id IN (${marks(ids)}) AND claim <> ?`,
        ...[now, ...ids, DELETING],
      );
    },

    async releaseClaim(claim, now, keep = []) {
      await run(
        `UPDATE mastodon_media
            SET claim = NULL, claimed_at = NULL, created_at = ?
          WHERE claim = ? AND id NOT IN (${marks(keep)})`,
        ...[now, claim, ...keep],
      );
    },

    async lookup(id, now) {
      const [row] = await run<{ media_type: ImageType; used: number }>(
        `SELECT media_type, claim IS NOT NULL AS used FROM mastodon_media
           WHERE id = ? AND COALESCE(claim, '') <> ?
             AND (claim IS NOT NULL OR created_at > ?)`,
        ...[id, DELETING, now - UNUSED_SECONDS],
      );
      return row ? { mediaType: row.media_type, used: row.used === 1 } : null;
    },

    open: (id, mediaType) => bucket.get(objectKey(id, mediaType)),

    async sweep(now) {
      await run(
        `UPDATE mastodon_media SET claim = ?
          WHERE claim IS NULL AND created_at <= ?`,
        ...[DELETING, now - UNUSED_SECONDS],
      );
      // Also what an earlier request marked and did not finish.
      await remove(
        await run<MediaRow>(
          `SELECT ${COLUMNS} FROM mastodon_media WHERE claim = ? LIMIT ?`,
          ...[DELETING, SWEEP_LIMIT],
        ),
      );
    },
  };
  return store;
}

/**
 * The owner edits the profile: `PATCH /api/v1/accounts/update_credentials`, and
 * the newer `PATCH /api/v1/profile` and `DELETE /api/v1/profile/avatar` and
 * `/header`. All of them change the one profile that the backend stores.
 *
 * Opt-in: the routes exist only when the backend has `updateProfile`. They need
 * the owner's own token with the `write:accounts` scope, like the other writes.
 *
 * An edit changes the display name, the bio (Markdown) and the profile fields. A
 * client sends every setting of its edit screen in one request (Ice Cubes does),
 * so the settings that an app cannot change here (`locked`, `bot`,
 * `discoverable`, `avatar_description`, `source[…]`) are left out and not
 * refused: the answer shows what they really are.
 *
 * A new avatar or header needs the `MEDIA` bucket. Without it a picture is
 * refused, because a client sends one alone, and a `200` would say that it was
 * changed.
 *
 * @see spec/packages/mastodon-api.md § Write surface
 */

import { ownerCredentialAccount, ownerProfile } from "./accounts.js";
import { authenticateBearer, tokenHasScope } from "./auth.js";
import type {
  BackendPicture,
  BackendProfileField,
  BackendProfileUpdate,
} from "./backend.js";
import {
  accountRequired,
  insufficientScope,
  invalidToken,
  mastodonError,
  recordNotFound,
  RetryLaterError,
  unprocessable,
} from "./errors.js";
import type { RouteContext } from "./handler.js";
import {
  backendPicture,
  nowSeconds,
  readPictureForm,
  savePicture,
  sweep,
} from "./media.js";
import {
  createMediaStore,
  type MediaStore,
  type StoredPicture,
} from "./media-store.js";
import { createMastodonStore } from "./store.js";

// Mastodon's own limits are lower (30, 500, 4 fields). These leave room for a
// configured profile that is longer, which a client sends back as it is, and
// for Markdown links, where Mastodon counts each address as 23 characters.
const MAX_NAME_CHARS = 100;
const MAX_NOTE_CHARS = 2_000;
const MAX_FIELDS = 10;
const MAX_FIELD_CHARS = 255;

/** `fields_attributes[0][name]`, as a form names it. */
const FIELD_KEY = /^fields_attributes\[(\d{1,4})\]\[(name|value)\]$/;

/** The pictures of a profile, by the name of their parameter. */
const PICTURES = ["avatar", "header"] as const;
type PictureName = (typeof PICTURES)[number];

/**
 * The body as JSON would have it: a form's field keys become an object. Else
 * why it is refused.
 */
async function readBody(
  request: Request,
): Promise<Record<string, unknown> | string> {
  try {
    const type = request.headers.get("content-type") ?? "";
    if (type.includes("application/json")) {
      const parsed = (await request.json()) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : "The body is invalid";
    }
    const form = await readPictureForm(request, PICTURES.length);
    if (typeof form === "string") return form;
    const body: Record<string, unknown> = {};
    const fields: Record<string, Record<string, unknown>> = {};
    for (const [key, value] of form) {
      const [, index, part] = FIELD_KEY.exec(key) ?? [];
      if (index !== undefined && part !== undefined) {
        (fields[index] ??= {})[part] = value;
        body["fields_attributes"] = fields;
      } else body[key] = value;
    }
    return body;
  } catch {
    return "The body is invalid";
  }
}

/** `fields_attributes` (an object keyed by position, or a list) in order. */
function readFields(raw: unknown): readonly BackendProfileField[] | null {
  if (!raw || typeof raw !== "object") return null;
  const rows = Array.isArray(raw)
    ? (raw as unknown[])
    : Object.entries(raw)
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([, row]) => row as unknown);
  const fields: BackendProfileField[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") return null;
    const { name = "", value = "" } = row as Record<string, unknown>;
    if (typeof name !== "string" || typeof value !== "string") return null;
    // An empty row is one the owner added and did not fill in.
    if (name.trim() === "" && value.trim() === "") continue;
    fields.push({ name: name.trim(), value: value.trim() });
  }
  return fields;
}

function hasCredentials(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { username, password } = new URL(value);
  return username !== "" || password !== "";
}

/** What to change, or the reason why the request is refused. */
function readUpdate(
  body: Record<string, unknown>,
): BackendProfileUpdate | string {
  const { display_name: name, note, fields_attributes: rawFields } = body;
  if (name !== undefined && name !== null && typeof name !== "string") {
    return "Display name is invalid";
  }
  if (note !== undefined && note !== null && typeof note !== "string") {
    return "Note is invalid";
  }
  const displayName = name?.replace(/\s+/g, " ").trim();
  if (displayName !== undefined && displayName.length > MAX_NAME_CHARS) {
    return `Display name is too long (maximum is ${MAX_NAME_CHARS} characters)`;
  }
  const bio = note?.replace(/\r\n?/g, "\n").trim();
  if (bio !== undefined && bio.length > MAX_NOTE_CHARS) {
    return `Note is too long (maximum is ${MAX_NOTE_CHARS} characters)`;
  }
  let fields: readonly BackendProfileField[] | null | undefined;
  if (rawFields !== undefined && rawFields !== null) {
    fields = readFields(rawFields);
    if (!fields) return "Fields are invalid";
    if (fields.length > MAX_FIELDS) {
      return `Too many fields (maximum is ${MAX_FIELDS})`;
    }
    for (const field of fields) {
      if (field.name === "" || field.value === "") {
        return "Each field needs a label and a content";
      }
      if (
        field.name.length > MAX_FIELD_CHARS ||
        field.value.length > MAX_FIELD_CHARS
      ) {
        return `Fields are too long (maximum is ${MAX_FIELD_CHARS} characters)`;
      }
      if (hasCredentials(field.value)) {
        return "Fields must not contain an address with a password";
      }
    }
  }
  return {
    ...(displayName !== undefined ? { displayName } : {}),
    ...(bio !== undefined ? { note: bio } : {}),
    ...(fields ? { fields } : {}),
  };
}

/** What to store, and the pictures that were saved for it. */
interface ProfileChange {
  readonly update: BackendProfileUpdate;
  readonly pictureIds: readonly string[];
}

/** Store the new avatar and header, or answer why they are refused. */
async function savePictures(
  { config }: RouteContext,
  store: MediaStore | null,
  body: Record<string, unknown>,
): Promise<ProfileChange | string> {
  const saved: [PictureName, StoredPicture][] = [];
  for (const name of PICTURES) {
    const file = body[name];
    if (!file) continue;
    if (!store) {
      return "The profile pictures cannot be changed from an app on this site";
    }
    if (!(file instanceof File)) return `The ${name} must be a file`;
    const picture = await savePicture(store, file, {
      description: null,
      focus: null,
    });
    if (typeof picture === "string") return picture;
    saved.push([name, picture]);
  }
  // Only now: when the second one is refused, the first one stays unused and is
  // deleted like any other.
  const update: Partial<Record<PictureName, BackendPicture>> = {};
  for (const [name, picture] of saved) {
    await store?.claim([picture.id], name, nowSeconds());
    update[name] = backendPicture(config, picture);
  }
  return { update, pictureIds: saved.map(([, { id }]) => id) };
}

/** The change that the body asks for, or why it is refused. */
async function readChange(
  ctx: RouteContext,
  store: MediaStore | null,
): Promise<ProfileChange | string> {
  const body = await readBody(ctx.request);
  if (typeof body === "string") return body;
  const text = readUpdate(body);
  if (typeof text === "string") return text;
  const pictures = await savePictures(ctx, store, body);
  if (typeof pictures === "string") return pictures;
  return { ...pictures, update: { ...text, ...pictures.update } };
}

/**
 * What all these calls do: check the token, let `read` say what to change, store
 * it, and answer with what `entity` then shows.
 */
async function changeProfile(
  ctx: RouteContext,
  read: typeof readChange,
  entity: (ctx: RouteContext) => Promise<Record<string, unknown>>,
): Promise<Response> {
  const { backend } = ctx.config;
  if (!backend?.updateProfile) return recordNotFound();
  const token = await authenticateBearer(
    ctx.request,
    createMastodonStore(ctx.env),
  );
  if (!token) return invalidToken();
  if (token.accountId === null) return accountRequired();
  if (!tokenHasScope(token.scope, "write:accounts")) {
    return insufficientScope();
  }

  const store = createMediaStore(ctx.env);
  const change = await read(ctx, store);
  if (typeof change === "string") {
    return unprocessable(`Validation failed: ${change}`);
  }
  const { update, pictureIds } = change;
  if (Object.keys(update).length > 0) {
    // Read before the save: a picture that another request stores after this one
    // must stay.
    const replaced: string[] = [];
    for (const name of PICTURES) {
      if (update[name] === undefined) continue;
      replaced.push(...((await store?.claimed(name)) ?? []));
    }
    try {
      await backend.updateProfile(update);
    } catch (error) {
      if (error instanceof RetryLaterError) {
        // Nothing was stored, and the client sends the pictures again.
        await store?.release(pictureIds, nowSeconds());
        return mastodonError(503, error.message);
      }
      throw error;
    }
    // The profile has the new pictures or none, so nothing needs the ones before.
    if (store && (update.avatar !== undefined || update.header !== undefined)) {
      await store.release(
        replaced.filter((id) => !pictureIds.includes(id)),
        nowSeconds(),
      );
      await sweep(store);
    }
  }
  return Response.json(await entity(ctx));
}

/** `PATCH /api/v1/accounts/update_credentials`. */
export function handleUpdateCredentials(ctx: RouteContext): Promise<Response> {
  return changeProfile(ctx, readChange, ownerCredentialAccount);
}

/** `PATCH /api/v1/profile`: the same change with a different answer. */
export function handleUpdateProfile(ctx: RouteContext): Promise<Response> {
  return changeProfile(ctx, readChange, ownerProfile);
}

/**
 * `DELETE /api/v1/profile/avatar` and `/header`: the configured picture shows
 * again, or none. Also fine when the owner uploaded none, as in Mastodon.
 */
export function handleRemovePicture(
  ctx: RouteContext,
  name: PictureName,
): Promise<Response> {
  return changeProfile(
    ctx,
    async () => ({ update: { [name]: null }, pictureIds: [] }),
    ownerCredentialAccount,
  );
}

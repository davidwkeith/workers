/**
 * `PATCH /api/v1/accounts/update_credentials` — the owner edits the profile.
 *
 * Opt-in: the route exists only when the backend has `updateProfile`. It needs
 * the owner's own token with the `write:accounts` scope, like the other writes.
 *
 * It changes the display name, the bio (Markdown) and the profile fields. A
 * client sends every setting of its edit screen in one request (Ice Cubes does),
 * so the settings this deployment does not have (`locked`, `bot`,
 * `discoverable`, `source[…]`) are left out and not refused: the answer shows
 * what they really are.
 *
 * A new avatar or header needs the `MEDIA` bucket. Without it a picture is
 * refused, because a client sends one alone, and a `200` would say that it was
 * changed.
 *
 * @see spec/packages/mastodon-api.md § Write surface
 */

import { ownerCredentialAccount } from "./accounts.js";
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

/** Store the new avatar and header, or answer why they are refused. */
async function savePictures(
  { config }: RouteContext,
  store: MediaStore | null,
  body: Record<string, unknown>,
): Promise<
  | {
      readonly update: Pick<BackendProfileUpdate, "avatar" | "header">;
      readonly ids: readonly string[];
    }
  | string
> {
  const saved: [(typeof PICTURES)[number], StoredPicture][] = [];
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
  const update: Partial<Record<(typeof PICTURES)[number], BackendPicture>> = {};
  for (const [name, picture] of saved) {
    await store?.claim([picture.id], name, nowSeconds());
    update[name] = backendPicture(config, picture);
  }
  return { update, ids: saved.map(([, { id }]) => id) };
}

/** `PATCH /api/v1/accounts/update_credentials`. */
export async function handleUpdateCredentials(
  ctx: RouteContext,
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

  const body = await readBody(ctx.request);
  if (typeof body === "string") {
    return unprocessable(`Validation failed: ${body}`);
  }
  const text = readUpdate(body);
  if (typeof text === "string") {
    return unprocessable(`Validation failed: ${text}`);
  }
  const store = createMediaStore(ctx.env);
  const pictures = await savePictures(ctx, store, body);
  if (typeof pictures === "string") {
    return unprocessable(`Validation failed: ${pictures}`);
  }
  const update = { ...text, ...pictures.update };
  if (Object.keys(update).length > 0) {
    try {
      await backend.updateProfile(update);
    } catch (error) {
      if (error instanceof RetryLaterError) {
        // Nothing was stored, and the client sends the pictures again.
        await store?.release(pictures.ids, nowSeconds());
        return mastodonError(503, error.message);
      }
      throw error;
    }
    // The profile has the new pictures, so nothing needs the ones before them.
    for (const name of PICTURES) {
      if (update[name]) {
        await store?.releaseClaim(name, nowSeconds(), pictures.ids);
      }
    }
    if (store && pictures.ids.length > 0) await sweep(store);
  }
  return Response.json(await ownerCredentialAccount(ctx));
}

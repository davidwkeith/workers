/**
 * Telling followers' servers that the actor's own profile changed (#644).
 *
 * The profile is configuration, so nothing calls the package when it changes.
 * The front door reports the current profile to the actor's Durable Object
 * (`__profile`), and the DO compares it with the last one its followers were
 * told about. Pure data: this module holds what the two sides share.
 *
 * With `editableProfile`, the owner can also change the profile from a client
 * app. The DO stores that change as a {@link ProfileEdit}, and every reader (the
 * actor document, the client API, the `Update`) puts it over the configured
 * profile with the functions here, so they cannot disagree.
 */

import { htmlToMarkdown, markdownToHtml } from "@dwk/mastodon-api";
import type {
  BackendAccountSettings,
  BackendOwnerProfile,
  BackendProfileUpdate,
} from "@dwk/mastodon-api";

import {
  fieldAttachments,
  fieldValueHtml,
  PUBLIC_AUDIENCE,
  type ActorProfile,
  type JsonValue,
  type ProfileField,
  ownFeatureGroup,
} from "./as2.js";
import type { ActivityPubConfig } from "./config.js";

/**
 * How long a changed profile must stay unchanged before its `Update` is sent,
 * so several quick changes give one `Update`.
 */
export const PROFILE_UPDATE_DELAY_MS = 5 * 60_000;

/**
 * What the DO does with a reported profile:
 * - `compare`: schedule an `Update` if it differs from the last one sent.
 * - `send`: send an `Update` now, changed or not (the owner asked).
 * - `record`: treat it as already sent (the owner asked, `?skipDelivery=1`).
 */
export type ProfileReportAction = "compare" | "send" | "record";

/** The body the front door posts to the DO's internal `__profile` route. */
export interface ProfileReport {
  readonly action: ProfileReportAction;
  /**
   * {@link profileSource} of the current config: what changes are detected on.
   * It never holds the owner's edit, which the DO adds itself.
   */
  readonly source: string;
  /**
   * When the reporting isolate first saw this profile (epoch ms). Isolates of
   * the previous deploy can keep answering for a while, and must not pass for
   * the owner changing the profile back: the DO ignores a different profile
   * that was first seen before the one it holds.
   */
  readonly since: number;
  /**
   * The actor document of the current config. With the owner's edit over it,
   * which the DO adds, it is what an `Update` carries.
   */
  readonly document: Record<string, JsonValue>;
}

/**
 * The owner's side of the actor document, as canonical JSON.
 *
 * Built from the config **as the owner wrote it**, never from the emitted
 * document or the resolved config. A release that only changes how this package
 * renders a profile (a new context term, a different default) must leave this
 * string unchanged, or every deployment would send an `Update` to all of its
 * followers at the same time. A new option that reaches the actor document
 * belongs here, and must be absent when unset.
 */
export function profileSource(config: ActivityPubConfig): string {
  return canonicalJson({
    actor: config.actor,
    acctDomain: config.acctDomain,
    sharedInbox: config.sharedInbox,
    publicKeyPem: config.publicKeyPem,
    // The public half only: this string is stored and compared, never secret.
    integrityKey: config.integrityKey?.x,
  });
}

/** JSON with object keys sorted, so key order in the config is not a change. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : entry,
  );
}

/**
 * The `Update` of the actor itself. Its `id` is a fragment of the actor IRI,
 * like the package's other activities that are never stored in the outbox. The
 * document's `@context` moves to the activity, which embeds the rest whole.
 */
export function buildProfileUpdate(
  document: Record<string, JsonValue>,
): Record<string, JsonValue> {
  const { "@context": context, ...object } = document;
  const actor = object.id as string;
  return {
    "@context": context as JsonValue,
    id: `${actor}#updates/${crypto.randomUUID()}`,
    type: "Update",
    actor,
    to: [PUBLIC_AUDIENCE],
    cc: [object.followers as string],
    object,
  };
}

/**
 * What the owner changed from a client app, as typed: only the parts that
 * differ from the config. An absent part follows the config, so a later change
 * of it there still shows.
 */
export interface ProfileEdit {
  /** Display name, never empty. */
  readonly name?: string;
  /** Bio, as Markdown. */
  readonly note?: string;
  /** All the profile fields; empty for none. */
  readonly fields?: readonly ProfileField[];
  /** The avatar. */
  readonly icon?: ProfileImage;
  /** The header. */
  readonly image?: ProfileImage;
}

/** A picture that the owner uploaded for the profile. */
export interface ProfileImage {
  readonly url: string;
  readonly mediaType: string;
}

/** A change of the stored {@link ProfileEdit}: `null` makes a part follow the config again. */
export type ProfileEditChange = {
  readonly [K in keyof ProfileEdit]: ProfileEdit[K] | null;
};

/** The body of the DO's internal `__client/profile` route. */
export interface ProfileEditRequest {
  readonly change: ProfileEditChange;
  /** The configured profile, so that the DO can tell followers at once. */
  readonly report: Omit<ProfileReport, "action">;
}

/**
 * The text that the owner edits, before any edit, in the form in which a client
 * sends it back: otherwise a part that the owner did not touch looks changed.
 */
function configuredText(
  actor: ActorProfile,
): Required<Pick<ProfileEdit, "name" | "note" | "fields">> {
  return {
    name: (actor.name ?? "").replace(/\s+/g, " ").trim() || actor.username,
    note: htmlToMarkdown(actor.summary ?? ""),
    fields: (actor.fields ?? []).map(({ name, value }) => ({
      name: name.trim(),
      value: value.trim(),
    })),
  };
}

/**
 * The change to store for an update from a client. A client sends the whole
 * screen, also what the owner did not touch, so a part equal to the configured
 * one is not stored. To type the configured text again thus undoes an edit.
 */
export function profileEditChange(
  actor: ActorProfile,
  update: BackendProfileUpdate,
): ProfileEditChange {
  const configured = configuredText(actor);
  const { displayName: name, note, fields, avatar, header } = update;
  const image = ({ url, mediaType }: ProfileImage) => ({ url, mediaType });
  const unlessSame = <T>(value: T, same: T): T | null =>
    canonicalJson(value) === canonicalJson(same) ? null : value;
  return {
    ...(name !== undefined
      ? // Without a name, a profile shows the username.
        { name: unlessSame(name || actor.username, configured.name) }
      : {}),
    ...(note !== undefined ? { note: unlessSame(note, configured.note) } : {}),
    ...(fields !== undefined
      ? { fields: unlessSame(fields, configured.fields) }
      : {}),
    // A client sends a picture only when the owner chose a new one, and `null`
    // when the owner takes it away.
    ...(avatar !== undefined ? { icon: avatar && image(avatar) } : {}),
    ...(header !== undefined ? { image: header && image(header) } : {}),
  };
}

/** Apply a change to the stored edit. Null when nothing differs from the config. */
export function mergeProfileEdit(
  edit: ProfileEdit | null,
  change: ProfileEditChange,
): ProfileEdit | null {
  const merged = Object.entries({ ...edit, ...change }).filter(
    ([, value]) => value !== null && value !== undefined,
  );
  return merged.length > 0 ? (Object.fromEntries(merged) as ProfileEdit) : null;
}

/** The actor document with the owner's edit over the configured profile. */
export function applyProfileEdit(
  document: Record<string, JsonValue>,
  edit: ProfileEdit | null,
): Record<string, JsonValue> {
  if (!edit) return document;
  return {
    ...document,
    ...(edit.name !== undefined ? { name: edit.name } : {}),
    // An emptied part is sent empty, not left out: a peer may keep what an
    // `Update` does not name.
    ...(edit.note !== undefined ? { summary: markdownToHtml(edit.note) } : {}),
    ...(edit.fields !== undefined
      ? { attachment: fieldAttachments(edit.fields) }
      : {}),
    ...(edit.icon ? { icon: { type: "Image", ...edit.icon } } : {}),
    ...(edit.image ? { image: { type: "Image", ...edit.image } } : {}),
  };
}

/** The same profile as {@link applyProfileEdit}, as the client API needs it. */
export function ownerProfile(
  actor: ActorProfile,
  edit: ProfileEdit | null,
): BackendOwnerProfile {
  const configured = configuredText(actor);
  const fields = edit?.fields ?? configured.fields;
  return {
    displayName: edit?.name ?? actor.name ?? actor.username,
    note:
      edit?.note !== undefined
        ? markdownToHtml(edit.note)
        : (actor.summary ?? ""),
    fields: fields.map(({ name, value }) => ({
      name,
      value: fieldValueHtml(value),
    })),
    ...(edit?.icon ? { avatar: edit.icon.url } : {}),
    ...(edit?.image ? { header: edit.image.url } : {}),
    source: { note: edit?.note ?? configured.note, fields },
  };
}

/** What the actor document says about the account, as the client API needs it. */
export function accountSettings(actor: ActorProfile): BackendAccountSettings {
  const { showFeatured, showMedia, showRepliesInMedia } = actor;
  const group = ownFeatureGroup(actor);
  return {
    locked: actor.manuallyApprovesFollowers ?? false,
    discoverable: actor.discoverable ?? true,
    featureApproval: {
      automatic: group === "disabled" ? [] : [group],
      manual: [],
      currentUser: group === "disabled" ? "denied" : "automatic",
    },
    ...(showFeatured !== undefined ? { showFeatured } : {}),
    ...(showMedia !== undefined ? { showMedia } : {}),
    ...(showRepliesInMedia !== undefined
      ? { showMediaReplies: showRepliesInMedia }
      : {}),
  };
}

/**
 * What the DO detects changes on: the config's {@link profileSource}, alone
 * while there is no edit, so that this feature changes nothing for a site that
 * does not use it.
 */
export function editedProfileSource(
  source: string,
  edit: ProfileEdit | null,
): string {
  return edit ? canonicalJson({ config: source, edit }) : source;
}

/** The config's half of an {@link editedProfileSource}. */
export function configuredSource(source: string | null): string | null {
  if (source === null) return null;
  try {
    const { config } = JSON.parse(source) as { config?: unknown };
    if (typeof config === "string") return config;
  } catch {
    // Not written by this package: treat it as a plain source.
  }
  return source;
}

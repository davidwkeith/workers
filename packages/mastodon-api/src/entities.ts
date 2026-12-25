/**
 * Mastodon entity serializers — pure functions from config/records to the
 * JSON shapes real clients require (spec/packages/mastodon-api.md lists the
 * per-field tables). Fields are built by typed extraction, never spread from
 * stored JSON: registration metadata originated with the client and must not
 * round-trip unvetted.
 */

import type { ClientRecord } from "@dwk/oauth";

import type { MastodonApiConfig } from "./config.js";
import { OWNER_ACCOUNT_ID } from "./config.js";
import { filterResults, type StatusFilter } from "./filter-match.js";
import { IMAGE_TYPES } from "./images.js";
import {
  MAX_ATTACHMENTS,
  MAX_DESCRIPTION_CHARS,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_PIXELS,
  pictureId,
} from "./media-limits.js";
import type { MastodonMarkerRecord } from "./store.js";
import { MAX_FEATURED_HASHTAGS } from "./backend-featured.js";
import { MAX_PINNED_STATUSES } from "./backend.js";
import type {
  BackendAccount,
  BackendActorProfile,
  BackendEntry,
  BackendFeatureApproval,
  BackendHeldPost,
  BackendProfileField,
  BackendRelationship,
  Visibility,
} from "./backend.js";
import { htmlToMarkdown, htmlToText } from "./markdown.js";
import { POLL_LIMITS, pollEntity, readPoll } from "./poll.js";
import { sanitizeStatusHtml } from "./sanitize.js";
import { parseTime } from "./time.js";
import { vapidPublicKey, type WebPushConfig } from "./web-push.js";

/**
 * 1×1 transparent PNG. `avatar`/`header` are required by clients (some crash
 * on their absence), so unset images fall back to this self-contained URI.
 */
export const TRANSPARENT_PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** `client_name` / `client_uri` / `redirect_uris` via typed extraction. */
function metadataString(record: ClientRecord, field: string): string | null {
  const value = record.metadata[field];
  return typeof value === "string" ? value : null;
}

function metadataRedirectUris(record: ClientRecord): readonly string[] {
  const value = record.metadata["redirect_uris"];
  return Array.isArray(value)
    ? value.filter((uri): uri is string => typeof uri === "string")
    : [];
}

/**
 * The Mastodon `Application` entity. Pass `clientSecret` only at registration
 * time — that is the one response that may carry credentials. `vapid_key` is
 * there only when the site can send Web Push.
 */
export function applicationEntity(
  record: ClientRecord,
  opts?: {
    readonly clientSecret?: string;
    readonly webPush?: WebPushConfig;
  },
): Record<string, unknown> {
  const redirectUris = metadataRedirectUris(record);
  const scope = metadataString(record, "scope") ?? "read";
  return {
    // The registration second doubles as the entity id. Two apps registered
    // in the same second collide — accepted for a single-owner instance
    // (clients key on `client_id`, not `id`, for the OAuth flow); phase 3's
    // fidelity pass (#350) is the place to revisit if the client matrix
    // ever cares.
    id: String(record.clientIdIssuedAt),
    name: metadataString(record, "client_name") ?? "",
    website: metadataString(record, "client_uri"),
    redirect_uri: redirectUris.join("\n"),
    redirect_uris: redirectUris,
    scopes: scope.split(" ").filter(Boolean),
    ...(opts?.webPush ? { vapid_key: vapidPublicKey(opts.webPush) } : {}),
    ...(opts?.clientSecret
      ? { client_id: record.clientId, client_secret: opts.clientSecret }
      : {}),
  };
}

/** A profile `Field`. This deployment does not check links, so none is verified. */
function fieldEntity(field: BackendProfileField): Record<string, unknown> {
  return { name: field.name, value: field.value, verified_at: null };
}

/** The Mastodon `FeatureApproval`: who can put this account in a collection. */
function featureApprovalEntity(
  approval: BackendFeatureApproval | undefined,
): Record<string, unknown> {
  return {
    automatic: approval?.automatic ?? [],
    manual: approval?.manual ?? [],
    current_user: approval?.currentUser ?? "missing",
  };
}

/**
 * The owner's `CredentialAccount` (`GET /api/v1/accounts/verify_credentials`).
 * The counts and the published profile come from the backend when present,
 * zeros and the configured account otherwise. `source` is what a client puts in
 * its edit screen, so its bio is Markdown and never HTML.
 */
export function credentialAccountEntity(
  config: Pick<MastodonApiConfig, "account" | "baseUrl">,
  { counts, profile, settings }: BackendAccount,
): Record<string, unknown> {
  const account = config.account;
  const note = profile?.note ?? account.note ?? "";
  const avatar = profile?.avatar ?? account.avatar ?? TRANSPARENT_PIXEL;
  const header = profile?.header ?? account.header ?? TRANSPARENT_PIXEL;
  return {
    id: OWNER_ACCOUNT_ID,
    username: account.username,
    acct: account.username,
    display_name:
      profile?.displayName ?? account.displayName ?? account.username,
    locked: settings?.locked ?? false,
    bot: false,
    discoverable: settings?.discoverable ?? true,
    // The actor document does not ask search engines to index the posts.
    indexable: false,
    group: false,
    created_at: createdAt(account.createdAt, 0),
    note,
    url: account.url ?? `${config.baseUrl}/users/${account.username}`,
    // The actor IRI, which `@dwk/activitypub` builds in the same way.
    uri: `${config.baseUrl}/users/${encodeURIComponent(account.username)}`,
    avatar,
    avatar_static: avatar,
    header,
    header_static: header,
    followers_count: counts.followers,
    following_count: counts.following,
    statuses_count: counts.statuses,
    last_status_at: null,
    // The lists of followers and followed accounts are public.
    hide_collections: false,
    emojis: [],
    fields: (profile?.fields ?? []).map(fieldEntity),
    feature_approval: featureApprovalEntity(settings?.featureApproval),
    source: {
      privacy: "public",
      sensitive: false,
      language: null,
      note: profile?.source.note ?? htmlToMarkdown(note),
      fields: (profile?.source.fields ?? []).map(fieldEntity),
      follow_requests_count: 0,
      // Who can quote a new post when the app does not say.
      quote_policy: "public",
      indexable: false,
    },
  };
}

/**
 * The owner's `Profile` (`/api/v1/profile`): what an edit screen starts from. The
 * bio and the fields are the owner's text and not HTML, and a picture that is not
 * there is `null`. It has the same values as {@link credentialAccountEntity}.
 */
export function profileEntity(
  config: Pick<MastodonApiConfig, "account" | "baseUrl">,
  account: BackendAccount,
): Record<string, unknown> {
  const { id, display_name, locked, bot, discoverable, source } =
    credentialAccountEntity(config, account);
  const { note, fields } = source as Record<string, unknown>;
  const { profile, settings } = account;
  const avatar = profile?.avatar ?? config.account.avatar ?? null;
  const header = profile?.header ?? config.account.header ?? null;
  return {
    id,
    display_name,
    note,
    fields,
    avatar,
    avatar_static: avatar,
    avatar_description: "",
    header,
    header_static: header,
    header_description: "",
    locked,
    bot,
    // The lists of followers and followed accounts are public.
    hide_collections: false,
    discoverable,
    indexable: false,
    show_media: settings?.showMedia ?? true,
    show_media_replies: settings?.showMediaReplies ?? true,
    show_featured: settings?.showFeatured ?? true,
    attribution_domains: [],
    featured_tags: [],
  };
}

/**
 * The Mastodon version that this package reports, and the number that goes with
 * it in `api_versions`. Apps read either one and then send more requests, so
 * change both together, and only after `spec/packages/mastodon-api.md` § Reported
 * version says what the apps do with the new ones.
 */
const MASTODON_VERSION = "4.3.0";
const MASTODON_API_VERSION = 2;

/**
 * The GoToSocial-style compatibility `version` string — clients parse it for
 * feature detection, so it must lead with a Mastodon version.
 */
export function compatibilityVersion(config: MastodonApiConfig): string {
  return `${MASTODON_VERSION} (compatible; dwk-workers/${config.softwareVersion ?? "0"})`;
}

/**
 * What an app may send, the same in both `Instance` documents. `uploads` is
 * whether the deployment takes pictures: without it no type is permitted.
 */
function instanceConfiguration(
  { allowWrites, backend }: MastodonApiConfig,
  uploads: boolean,
): Record<string, unknown> {
  return {
    accounts: {
      max_featured_tags:
        allowWrites && backend?.featured ? MAX_FEATURED_HASHTAGS : 0,
      max_pinned_statuses: MAX_PINNED_STATUSES,
    },
    statuses: {
      max_characters: 500,
      max_media_attachments: MAX_ATTACHMENTS,
      characters_reserved_per_url: 23,
    },
    media_attachments: {
      supported_mime_types: uploads ? Object.keys(IMAGE_TYPES) : [],
      description_limit: MAX_DESCRIPTION_CHARS,
      image_size_limit: MAX_IMAGE_BYTES,
      image_matrix_limit: MAX_IMAGE_PIXELS,
      // No video is accepted.
      video_size_limit: 0,
      video_frame_rate_limit: 0,
      video_matrix_limit: 0,
    },
    polls: POLL_LIMITS,
  };
}

/** The rules of the site as `Rule` entities; without rules, none. */
export function ruleEntities({
  instance,
}: MastodonApiConfig): Record<string, unknown>[] {
  return (instance.rules ?? []).map(({ text, hint }, index) => ({
    id: String(index + 1),
    text,
    hint: hint ?? "",
    translations: {},
  }));
}

/**
 * The v1 `Instance` document. An app with no `urls.streaming_api` asks again at
 * intervals.
 */
export function instanceV1Entity(
  config: MastodonApiConfig,
  host: string,
  uploads: boolean,
  /** Where the live updates are, or `null`. */
  streaming: string | null,
): Record<string, unknown> {
  const description = config.instance.description ?? "";
  return {
    uri: host,
    title: config.instance.title,
    short_description: description,
    description,
    email: config.instance.contactEmail ?? "",
    version: compatibilityVersion(config),
    urls: streaming ? { streaming_api: streaming } : {},
    stats: { user_count: 1, status_count: 0, domain_count: 0 },
    thumbnail: config.instance.thumbnail ?? null,
    languages: config.instance.languages ?? ["en"],
    registrations: false,
    approval_required: true,
    invites_enabled: false,
    configuration: instanceConfiguration(config, uploads),
    contact_account: null,
    rules: ruleEntities(config),
  };
}

/** The v2 `Instance` document (same data, 4.x shape). */
export function instanceV2Entity(
  config: MastodonApiConfig,
  host: string,
  uploads: boolean,
  /** Where the live updates are, or `null`. */
  streaming: string | null,
): Record<string, unknown> {
  return {
    domain: host,
    title: config.instance.title,
    version: compatibilityVersion(config),
    api_versions: { mastodon: MASTODON_API_VERSION },
    source_url: "https://github.com/davidwkeith/workers",
    description: config.instance.description ?? "",
    usage: { users: { active_month: 1 } },
    // Never null here, although it can be in v1.
    thumbnail: { url: config.instance.thumbnail ?? TRANSPARENT_PIXEL },
    // The config has no icon.
    icon: [],
    languages: config.instance.languages ?? ["en"],
    configuration: {
      ...instanceConfiguration(config, uploads),
      ...(streaming ? { urls: { streaming } } : {}),
      translation: { enabled: false },
      ...(config.webPush
        ? { vapid: { public_key: vapidPublicKey(config.webPush) } }
        : {}),
    },
    registrations: { enabled: false, approval_required: true, message: null },
    contact: { email: config.instance.contactEmail ?? "", account: null },
    rules: ruleEntities(config),
  };
}

/** One saved read position (`/api/v1/markers` response member). */
export function markerEntity(
  record: MastodonMarkerRecord,
): Record<string, unknown> {
  return {
    last_read_id: record.lastReadId,
    version: record.version,
    updated_at: new Date(record.updatedAt * 1000).toISOString(),
  };
}

const REMOTE_ACCOUNT_PREFIX = "r_";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Byte-safe base64url of a UTF-8 string. `btoa` throws `InvalidCharacterError`
 * on any code point above `0xFF`, and actor IRIs are attacker-controlled AS2
 * fields that may legitimately carry raw Unicode (RFC 3987 IRIs) — so this
 * goes through `TextEncoder` to bytes first rather than passing the raw
 * UTF-16 string to `btoa` directly. Mirrors the pattern in `encoding.ts`'s
 * `base64Url`, duplicated locally rather than importing (that helper isn't
 * exported and has no decode counterpart).
 */
function base64UrlEncode(value: string): string {
  const bytes = textEncoder.encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function base64UrlDecode(value: string): string | null {
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/");
    const pad =
      padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
    const binary = atob(padded + pad);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return textDecoder.decode(bytes);
  } catch {
    return null;
  }
}

/** Reversible remote-account id — see Task 5's header note on why. */
export function encodeRemoteAccountId(actorIri: string): string {
  return REMOTE_ACCOUNT_PREFIX + base64UrlEncode(actorIri);
}

export function decodeRemoteAccountId(id: string): string | null {
  if (!id.startsWith(REMOTE_ACCOUNT_PREFIX)) return null;
  return base64UrlDecode(id.slice(REMOTE_ACCOUNT_PREFIX.length));
}

/** Best-effort local part from an actor IRI's path (last segment). */
function usernameFromIri(actorIri: string): string {
  try {
    const url = new URL(actorIri);
    const segments = url.pathname.split("/").filter(Boolean);
    return segments[segments.length - 1] ?? url.hostname;
  } catch {
    return actorIri;
  }
}

/** What an app shows for a remote account: `Alice`, and `alice@host`. */
export function remoteAccountName(
  actorIri: string,
  profile?: BackendActorProfile | null,
): { username: string; acct: string; displayName: string } {
  const username = profile?.preferredUsername ?? usernameFromIri(actorIri);
  let host = actorIri;
  try {
    host = new URL(actorIri).hostname;
  } catch {
    /* fall through with the raw IRI as a last resort */
  }
  return {
    username,
    acct: `${username}@${host}`,
    displayName: profile?.name ?? username,
  };
}

/**
 * Best-effort remote `Account`, synthesized purely from the actor IRI — no
 * backend call, no outbound fetch (design doc: "no enumeration"). Embedded
 * actor-document enrichment is phase 3's actor-profile hydration cache.
 */
export function remoteAccountEntity(
  actorIri: string,
  profile?: BackendActorProfile | null,
): Record<string, unknown> {
  const { username, acct, displayName } = remoteAccountName(actorIri, profile);
  return {
    id: encodeRemoteAccountId(actorIri),
    username,
    acct,
    display_name: displayName,
    locked: profile?.locked ?? false,
    bot: profile?.bot ?? false,
    discoverable: false,
    indexable: false,
    group: profile?.group ?? false,
    // Without a date from its server, Mastodon shows when it first saw the
    // account. For one that the backend never saw, that is now.
    created_at: createdAt(
      profile?.published,
      profile?.firstSeenAt ?? Date.now(),
    ),
    note: profile?.summary ? sanitizeStatusHtml(profile.summary) : "",
    url: profile?.url ?? actorIri,
    uri: actorIri,
    avatar: profile?.icon ?? TRANSPARENT_PIXEL,
    avatar_static: profile?.icon ?? TRANSPARENT_PIXEL,
    header: profile?.image ?? TRANSPARENT_PIXEL,
    header_static: profile?.image ?? TRANSPARENT_PIXEL,
    followers_count: profile?.counts?.followers ?? 0,
    following_count: profile?.counts?.following ?? 0,
    statuses_count: profile?.counts?.statuses ?? 0,
    last_status_at: null,
    // Unknown, as in Mastodon for an account of another server.
    hide_collections: null,
    emojis: [],
    fields: (profile?.fields ?? []).map((field) =>
      fieldEntity({ ...field, value: sanitizeStatusHtml(field.value) }),
    ),
    feature_approval: featureApprovalEntity(profile?.featureApproval),
  };
}

/**
 * A Mastodon `Relationship` entity, returned by `accounts/relationships` and
 * by the `follow_requests` authorize/reject write routes (#473). A field that
 * `opts` leaves out is `false`, or an empty `note`.
 */
export function relationshipEntity(
  actorIri: string,
  opts: Partial<Omit<BackendRelationship, "actor">>,
): Record<string, unknown> {
  return {
    id: encodeRemoteAccountId(actorIri),
    following: opts.following ?? false,
    showing_reblogs: true,
    notifying: false,
    followed_by: opts.followedBy ?? false,
    blocking: opts.blocking ?? false,
    blocked_by: false,
    muting: opts.muting ?? false,
    muting_notifications: opts.mutingNotifications ?? false,
    requested: opts.requested ?? false,
    requested_by: opts.requestedBy ?? false,
    domain_blocking: opts.blockingServer ?? false,
    endorsed: opts.endorsed ?? false,
    note: opts.note ?? "",
  };
}

const MEDIA_TYPES: ReadonlyMap<unknown, string> = new Map([
  ["Image", "image"],
  ["Video", "video"],
  ["Audio", "audio"],
]);

/**
 * The Mastodon media kind of an attachment. Mastodon federates all its media as
 * `Document` and gives the kind only in `mediaType`, and clients skip an
 * `"unknown"` attachment, so the MIME type decides when the AS2 type does not.
 */
function mediaKind(attachment: Record<string, unknown>): string {
  const kind = MEDIA_TYPES.get(attachment.type);
  if (kind) return kind;
  const mime = attachment.mediaType;
  const prefix =
    typeof mime === "string"
      ? /^(image|video|audio)\//i.exec(mime.trim())?.[1]
      : undefined;
  return prefix?.toLowerCase() ?? "unknown";
}

/** An absolute http(s) URL in serialized form, or `null` for anything else. */
function mediaUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/** The objects in an AS2 `attachment`. */
export function attachmentList(raw: unknown): Record<string, unknown>[] {
  return (Array.isArray(raw) ? raw : [raw]).filter(
    (item): item is Record<string, unknown> =>
      typeof item === "object" && item !== null,
  );
}

/** `meta`: only what the attachment gives in a usable form. */
function mediaMeta({
  width,
  height,
  focalPoint,
}: Record<string, unknown>): Record<string, unknown> {
  const isLength = (value: unknown): value is number =>
    Number.isInteger(value) && Number(value) > 0;
  const [x, y] = Array.isArray(focalPoint) ? (focalPoint as unknown[]) : [];
  return {
    ...(isLength(width) && isLength(height)
      ? {
          original: {
            width,
            height,
            size: `${width}x${height}`,
            aspect: width / height,
          },
        }
      : {}),
    ...(typeof x === "number" && typeof y === "number"
      ? { focus: { x, y } }
      : {}),
  };
}

/** One AS2 attachment, whose media is at `url`, as a `MediaAttachment`. */
export function mediaAttachmentEntity(
  id: string,
  url: string,
  attachment: Record<string, unknown>,
): Record<string, unknown> {
  const { name, blurhash } = attachment;
  return {
    id,
    type: mediaKind(attachment),
    url,
    preview_url: url,
    description: typeof name === "string" ? name : null,
    blurhash: typeof blurhash === "string" ? blurhash : null,
    meta: mediaMeta(attachment),
  };
}

/**
 * AS2 `attachment` → `media_attachments`. An attachment without a usable media
 * URL is left out, as Mastodon does on ingest: Mastodon also federates a post's
 * link preview as an attachment (`{ type: "Link", href }`, no `url`), which is
 * not media. An empty `url` is worse than a missing attachment: strict clients
 * (Ice Cubes) decode it as a URL, fail, and drop the whole page of statuses.
 */
function mediaAttachments(
  raw: unknown,
  baseUrl: string,
): Record<string, unknown>[] {
  const media: Record<string, unknown>[] = [];
  for (const attachment of attachmentList(raw)) {
    const url = mediaUrl(attachment.url);
    if (url === null) continue;
    // An app that deletes a post to write it again sends the ids of its
    // pictures, so one from here has its real id.
    const id = pictureId(url, baseUrl) ?? String(media.length);
    media.push(mediaAttachmentEntity(id, url, attachment));
  }
  return media;
}

/**
 * Whether rendering this entry may need the real owner account (id) rather
 * than a synthesized remote one. True when the entry *is* the owner's own
 * post (`source === 1`), *replies to* one (`inReplyTo.authorIsOwner`), or
 * *boosts*, likes or *quotes* one (`boost`/`quote.authorIsOwner`) — those cases
 * matter because `in_reply_to_account_id`, `reblog.account.id` and a quoted
 * status's `account.id` must resolve to the owner's real id, not a fallback
 * `r_...`. A caller passes `ownerAccount` into
 * `statusEntity`/`notificationEntity` iff this is true for the entry (or any
 * entry on the page).
 */
export function entryNeedsOwnerAccount(entry: BackendEntry): boolean {
  return (
    entry.source === 1 ||
    entry.inReplyTo?.authorIsOwner === true ||
    entry.boost?.authorIsOwner === true ||
    entry.quote?.authorIsOwner === true
  );
}

/**
 * A held post inside another entry (a boost, a like or a quote) as a full
 * `Status`. It has no quote of its own.
 */
function heldStatusEntity(
  entry: BackendEntry,
  post: BackendHeldPost,
  opts: Parameters<typeof statusEntity>[1],
): Record<string, unknown> {
  return statusEntity(
    {
      id: post.id,
      activity: {
        type: "Create",
        actor: post.authorIri ?? "",
        object: post.object,
      },
      receivedAt: entry.receivedAt,
      objectType: null,
      relayedBy: null,
      source: post.authorIsOwner ? 1 : 0,
      actorProfiles: entry.actorProfiles,
      interactions: post.interactions,
      quoteApproval: post.quoteApproval,
      viewer: post.viewer,
    },
    opts,
  );
}

/**
 * Mastodon's `Quote`. The quoted post is a full `Status` when its author permits
 * the quote (from the hydrated copy, so the nested status carries no quote of its
 * own), and `null` in any other state: an app must not show it.
 */
function quoteEntity(
  entry: BackendEntry,
  opts: Parameters<typeof statusEntity>[1],
): Record<string, unknown> | null {
  const { quote, quoteState: state = "accepted" } = entry;
  if (state !== "accepted") return { state, quoted_status: null };
  return quote
    ? { state, quoted_status: heldStatusEntity(entry, quote, opts) }
    : null;
}

/**
 * AS2 `published` → `created_at` in Mastodon's form, always UTC with
 * milliseconds. Mastodon federates `published` without them, and Ice Cubes
 * shows the current time for a date it cannot parse. A time without an offset
 * is read as UTC. A missing or invalid date falls back to `fallback` (for a
 * post, the time it was received).
 */
function createdAt(published: unknown, fallback: number): string {
  const time = parseTime(published);
  return new Date(Number.isNaN(time) ? fallback : time).toISOString();
}

/**
 * When a post was last edited, or `null`. Some servers give `updated` in each
 * post, with the time of `published`.
 */
function editedAt(published: unknown, updated: unknown): string | null {
  const time = parseTime(updated);
  return Number.isNaN(time) || time <= parseTime(published)
    ? null
    : new Date(time).toISOString();
}

const PUBLIC: ReadonlySet<string> = new Set([
  "https://www.w3.org/ns/activitystreams#Public",
  "as:Public",
  "Public",
]);

/** The IRIs in an AS2 addressing field. */
function iris(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).flatMap((item: unknown) => {
    const iri =
      item && typeof item === "object"
        ? (item as Record<string, unknown>).id
        : item;
    return typeof iri === "string" ? [iri] : [];
  });
}

/**
 * Who can see a post, from its addressing. An app proposes the same audience
 * for a reply, so a post that names no public must never read as `"public"`:
 * the reply to a direct post would then go to everyone.
 */
export function visibility(
  activity: Record<string, unknown>,
  object: Record<string, unknown>,
): Visibility {
  const to = [...iris(activity.to), ...iris(object.to)];
  const cc = [...iris(activity.cc), ...iris(object.cc)];
  if (to.some((iri) => PUBLIC.has(iri))) return "public";
  if (cc.some((iri) => PUBLIC.has(iri))) return "unlisted";
  // The name that most servers give the collection; the author's document is
  // not at hand here.
  return [...to, ...cc].some((iri) => /\/followers\/?$/.test(iri))
    ? "private"
    : "direct";
}

/**
 * The accounts that a post mentions. An app puts them at the start of a reply,
 * so that everyone in the thread gets it.
 */
function mentions(tag: unknown, baseUrl: string): Record<string, unknown>[] {
  const seen = new Set<string>();
  return (Array.isArray(tag) ? tag : [tag]).flatMap((item: unknown) => {
    if (!item || typeof item !== "object") return [];
    const { type, href, name } = item as Record<string, unknown>;
    const url = type === "Mention" ? mediaUrl(href) : null;
    if (typeof href !== "string" || !url || seen.has(href)) return [];
    seen.add(href);
    const { host } = new URL(url);
    // `@user@host`, or only `@user` for an account on the post's own server.
    const [, user = usernameFromIri(href), server = host] =
      typeof name === "string"
        ? (/^@?([^@\s]+)(?:@([^@\s]+))?$/.exec(name.trim()) ?? [])
        : [];
    // This deployment has one account, so an address here is the owner's.
    return host === new URL(baseUrl).host
      ? [{ id: OWNER_ACCOUNT_ID, username: user, acct: user, url }]
      : [
          {
            id: encodeRemoteAccountId(href),
            username: user,
            acct: `${user}@${server}`,
            url,
          },
        ];
  });
}

/**
 * The hashtags of a post, each one once. A tag of the owner's own post has no
 * `href`, because this site has no page for it. It gets the address that
 * Mastodon would use, because an app needs one: Ice Cubes drops the whole page
 * of posts for a tag without a `url`.
 */
function hashtags(tag: unknown, baseUrl: string): Record<string, unknown>[] {
  const seen = new Set<string>();
  return (Array.isArray(tag) ? tag : [tag]).flatMap((item: unknown) => {
    if (!item || typeof item !== "object") return [];
    const { type, href, name: label } = item as Record<string, unknown>;
    if (type !== "Hashtag" || typeof label !== "string") return [];
    // Not only dots, which are steps in a path. `encodeURIComponent` throws for
    // half of a surrogate pair (`Cs`).
    const name = /^#?(?!\.+$)([^\s#\p{Cs}]+)$/u.exec(label.trim())?.[1];
    if (!name || seen.has(name.toLowerCase())) return [];
    const url =
      href === undefined || href === null
        ? new URL(`/tags/${encodeURIComponent(name)}`, baseUrl).href
        : mediaUrl(href);
    if (!url) return [];
    seen.add(name.toLowerCase());
    return [{ name, url }];
  });
}

/**
 * `Create`/`Announce` row → `Status`. A `relayed_by` row is wrapped as a
 * reblog attributed to the relaying group's account (FEP-1b12 provenance —
 * spec/mastodon-client-api.md Decision 3's MCP-spec provenance requirement).
 */
export function statusEntity(
  entry: BackendEntry,
  opts: {
    readonly baseUrl: string;
    /** The configured local account, used for owner outbox statuses. */
    readonly ownerAccount?: Record<string, unknown>;
    /** The owner's filters: those that match are in `filtered`. */
    readonly filters?: readonly StatusFilter[];
    /** The id of the boost that this post is in: a filter can name either. */
    readonly boostId?: string;
  },
): Record<string, unknown> {
  // Every field below is attacker-controlled remote-server JSON (AS2 from
  // the inbox), so each is read through a `typeof` guard with a safe
  // fallback rather than trusted at the cast's declared type — an
  // unguarded non-string/non-boolean value here must degrade to a default,
  // never propagate untyped or crash a downstream consumer (e.g.
  // `sanitizeStatusHtml`, which assumes a string).
  const activity = entry.activity as {
    readonly id?: unknown;
    readonly type?: unknown;
    readonly actor?: unknown;
    readonly object?: {
      readonly id?: unknown;
      readonly content?: unknown;
      readonly summary?: unknown;
      readonly sensitive?: unknown;
      readonly inReplyTo?: unknown;
      readonly attachment?: unknown;
      readonly published?: unknown;
      readonly updated?: unknown;
      readonly tag?: unknown;
    };
  };
  const actorIri = typeof activity.actor === "string" ? activity.actor : "";
  const object = activity.object ?? {};
  const content = sanitizeStatusHtml(
    typeof object.content === "string" ? object.content : "",
  );
  const objectId = typeof object.id === "string" ? object.id : null;
  // A boost names its post only by IRI, so the boost's own id stands in, as in
  // Mastodon.
  const uri =
    objectId ?? (typeof activity.id === "string" ? activity.id : entry.id);
  const summary = typeof object.summary === "string" ? object.summary : "";
  const sensitive =
    typeof object.sensitive === "boolean" ? object.sensitive : false;

  // A reply whose target the backend resolved to a locally-held post carries
  // that post's snowflake id; its author id is the owner account (when the
  // target is the owner's own post) or a synthesized remote account, mirroring
  // how `account` above is chosen. Unresolved targets stay null.
  const inReplyToId = entry.inReplyTo?.id ?? null;
  const inReplyToAccountId = entry.inReplyTo
    ? entry.inReplyTo.authorIsOwner && opts.ownerAccount
      ? (opts.ownerAccount.id ?? null)
      : entry.inReplyTo.authorIri
        ? encodeRemoteAccountId(entry.inReplyTo.authorIri)
        : null
    : null;
  const shownTo = visibility(
    entry.activity,
    object as Readonly<Record<string, unknown>>,
  );

  const media = mediaAttachments(object.attachment, opts.baseUrl);
  const poll = pollEntity(entry);
  const quote = quoteEntity(entry, opts);
  const inner: Record<string, unknown> = {
    id: entry.id,
    created_at: createdAt(object.published, entry.receivedAt),
    edited_at: editedAt(object.published, object.updated),
    in_reply_to_id: inReplyToId,
    in_reply_to_account_id: inReplyToAccountId,
    sensitive,
    spoiler_text: summary,
    visibility: shownTo,
    language: null,
    uri,
    url: mediaUrl(uri),
    replies_count: entry.interactions?.replies ?? 0,
    reblogs_count: entry.interactions?.reblogs ?? 0,
    favourites_count: entry.interactions?.favourites ?? 0,
    quotes_count: entry.interactions?.quotes ?? 0,
    favourited: entry.viewer?.favourited ?? false,
    reblogged: entry.viewer?.reblogged ?? false,
    bookmarked: entry.viewer?.bookmarked ?? false,
    muted: entry.viewer?.muted ?? false,
    // As in Mastodon, only on a post that the owner can pin.
    ...(entry.source === 1 &&
    activity.type !== "Announce" &&
    (shownTo === "public" || shownTo === "unlisted")
      ? { pinned: entry.viewer?.pinned ?? false }
      : {}),
    // An app hides this link and shows the quote. Without one, it has to show it.
    content: quote
      ? content
      : content.replaceAll('<p class="quote-inline">', "<p>"),
    reblog: null,
    account:
      entry.source === 1 && opts.ownerAccount
        ? opts.ownerAccount
        : actorIri
          ? remoteAccountEntity(actorIri, entry.actorProfiles?.[actorIri])
          : remoteAccountEntity(opts.baseUrl),
    media_attachments: media,
    mentions: mentions(object.tag, opts.baseUrl),
    tags: hashtags(object.tag, opts.baseUrl),
    emojis: [],
    card: null,
    poll,
    quote,
    quote_approval: {
      automatic: entry.quoteApproval?.automatic ?? [],
      manual: entry.quoteApproval?.manual ?? [],
      current_user: entry.quoteApproval?.currentUser ?? "denied",
    },
    // The same texts as in Mastodon, which also compares the owner's own posts.
    filtered: filterResults(
      opts.filters ?? [],
      () =>
        [
          summary,
          htmlToText(content),
          ...(readPoll(object)?.options ?? []).map(({ title }) => title),
          ...media.map(({ description }) => description ?? ""),
        ]
          .join("\n\n")
          // As in the keywords.
          .replace(/[^\S\n]+/g, " "),
      [...(opts.boostId ? [opts.boostId] : []), entry.id],
    ),
  };

  if (entry.relayedBy) {
    return {
      ...inner,
      id: entry.id,
      content: "",
      spoiler_text: "",
      media_attachments: [],
      tags: [],
      poll: null,
      // The quote belongs to the relayed post (`reblog`), not the group's
      // content-less wrapper — Mastodon's reblog shell carries `quote: null`.
      quote: null,
      account: remoteAccountEntity(
        entry.relayedBy,
        entry.actorProfiles?.[entry.relayedBy],
      ),
      reblog: inner,
    };
  }

  // A boost the backend hydrated from a locally-held post: render the
  // reblog's inner `Status` from that object (with real content/author), and
  // keep the outer shell content-less — Mastodon's boost shape. `inner` here is
  // the content-less Announce wrapper; its `account` is already the booster.
  if (
    typeof activity.type === "string" &&
    activity.type === "Announce" &&
    entry.boost
  ) {
    const reblog = heldStatusEntity(entry, entry.boost, {
      ...opts,
      boostId: entry.id,
    });
    return {
      ...inner,
      content: "",
      spoiler_text: "",
      media_attachments: [],
      tags: [],
      quote: null,
      filtered: reblog["filtered"],
      reblog,
    };
  }
  return inner;
}

/**
 * One version of a post (`statuses/:id/history`) → `StatusEdit`. `created_at` is
 * when this version was made.
 */
export function statusEditEntity(
  entry: BackendEntry,
  opts: Parameters<typeof statusEntity>[1],
): Record<string, unknown> {
  const status = statusEntity(entry, opts);
  const poll = readPoll(entry.activity.object);
  return {
    content: status.content,
    spoiler_text: status.spoiler_text,
    sensitive: status.sensitive,
    created_at:
      status.edited_at ??
      (entry.activity.type === "Update"
        ? new Date(entry.receivedAt).toISOString()
        : status.created_at),
    account: status.account,
    media_attachments: status.media_attachments,
    emojis: status.emojis,
    ...(poll
      ? { poll: { options: poll.options.map(({ title }) => ({ title })) } }
      : {}),
  };
}

/**
 * `Like`/`Announce`/`Follow` row, or a `Create` that replies to the owner, has a
 * `Mention` tag for the owner or quotes a post of the owner → `Notification`, or `null`
 * if the row fits none of the notification types (design doc: "Rows that
 * fit no type are omitted from this endpoint"). A `Join` is the FEP-1b12
 * membership synonym for `Follow` on a `Group` actor and renders the same
 * `follow` notification.
 */
export function notificationEntity(
  entry: BackendEntry,
  opts: {
    readonly baseUrl: string;
    /** Passed through to the status: the owner's own post that was liked or
     * boosted, or a reply to one, names the real owner account. */
    readonly ownerAccount?: Record<string, unknown>;
    /** Passed through to the status. */
    readonly filters?: readonly StatusFilter[];
  },
): Record<string, unknown> | null {
  // Same discipline as statusEntity: every field read off entry.activity is
  // attacker-controlled remote AS2 JSON (from the inbox of a remote
  // server), so nothing is trusted at the cast's declared type — each is
  // read through a `typeof`/`Array.isArray` guard with a safe fallback
  // before use, never propagated untyped or allowed to crash a downstream
  // consumer.
  const activity = entry.activity as {
    readonly type?: unknown;
    readonly actor?: unknown;
    readonly object?: unknown;
  };
  const type = typeof activity.type === "string" ? activity.type : "";
  const actorIri = typeof activity.actor === "string" ? activity.actor : "";
  const account = actorIri
    ? remoteAccountEntity(actorIri, entry.actorProfiles?.[actorIri])
    : remoteAccountEntity(opts.baseUrl);

  // The post that was liked or boosted. Ice Cubes opens it from the alert.
  const post = (): Record<string, unknown> | null =>
    entry.boost ? heldStatusEntity(entry, entry.boost, opts) : null;

  const common = {
    id: entry.id,
    created_at: new Date(entry.receivedAt).toISOString(),
    // As in Mastodon, one that is in no group has a key of its own.
    group_key: entry.groupKey ?? `ungrouped-${entry.id}`,
    account,
  };

  // An `EmojiReact` (Pleroma/Akkoma) renders as a favourite: Mastodon's
  // notification types have no reaction, and Misskey downgrades its own
  // reactions to `Like` for Mastodon peers the same way.
  if (type === "Like" || type === "EmojiReact") {
    return {
      ...common,
      type: "favourite",
      status: post(),
    };
  }
  if (type === "Announce") {
    return {
      ...common,
      type: "reblog",
      status: post(),
    };
  }
  if (type === "Follow" || type === "Join") {
    return {
      ...common,
      type: "follow",
      status: null,
    };
  }
  if (type === "Create") {
    const object = activity.object;
    const post: Record<string, unknown> =
      object && typeof object === "object" && !Array.isArray(object)
        ? (object as Record<string, unknown>)
        : {};
    const { inReplyTo, tag } = post;
    const isMention =
      (typeof inReplyTo === "string" && inReplyTo.startsWith(opts.baseUrl)) ||
      mentions(tag, opts.baseUrl).some(({ id }) => id === OWNER_ACCOUNT_ID);
    if (isMention || entry.quote?.authorIsOwner) {
      return {
        ...common,
        type: isMention ? "mention" : "quote",
        status: statusEntity(entry, opts),
      };
    }
  }
  return null;
}

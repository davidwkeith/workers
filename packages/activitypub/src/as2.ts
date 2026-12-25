/**
 * ActivityStreams 2.0 vocabulary helpers for `@dwk/activitypub`.
 *
 * ActivityStreams 2.0 documents are JSON-LD, but the entire fediverse interops
 * over the **compact** form with a fixed `@context`, so this module emits and
 * parses that compact JSON shape directly rather than running a full JSON-LD
 * processor. (Whether `@dwk/rdf`'s v1 JSON-LD subset covers the AS2 context is
 * an open question — see `spec/open-questions.md` §4 — so v1 stays on the
 * compact form Mastodon and friends actually speak.)
 *
 * Pure data: every function takes plain values and returns plain JSON objects,
 * so the vocabulary is unit-testable without a Workers runtime or any binding.
 */

import type { BackendFeatureGroup } from "@dwk/mastodon-api";

/** The ActivityStreams 2.0 namespace IRI. */
export const AS2_NS = "https://www.w3.org/ns/activitystreams";
/** JSON-LD context defining `proof` / `DataIntegrityProof` terms (FEP-8b32). */
export const DATA_INTEGRITY_CONTEXT =
  "https://w3id.org/security/data-integrity/v2";
/** JSON-LD context defining `Multikey` / `assertionMethod` terms (FEP-521a). */
export const MULTIKEY_CONTEXT = "https://w3id.org/security/multikey/v1";

/** The W3C security vocabulary namespace (carries `publicKey`). */
export const SECURITY_NS = "https://w3id.org/security/v1";

/** The special "public" collection that marks an activity world-readable. */
export const PUBLIC_AUDIENCE = "https://www.w3.org/ns/activitystreams#Public";

/**
 * The `@context` an actor document advertises: the AS2 base plus the security
 * vocabulary (so `publicKey` resolves) and the handful of property aliases the
 * fediverse expects — `manuallyApprovesFollowers`, `discoverable`, the FEP-2c59
 * `webfinger` back-link, the Mastodon 4.6 profile-preference flags
 * (`showFeatured`, `showMedia`, `showRepliesInMedia`), and `alsoKnownAs` for
 * account-migration aliases.
 */
export const ACTOR_CONTEXT: readonly unknown[] = [
  AS2_NS,
  SECURITY_NS,
  {
    manuallyApprovesFollowers: "as:manuallyApprovesFollowers",
    toot: "http://joinmastodon.org/ns#",
    discoverable: "toot:discoverable",
    // FEP-2c59: the actor's back-link to its WebFinger `acct:` handle, so a
    // peer can validate the handle ↔ actor mapping without a reverse lookup.
    webfinger: "https://purl.archive.org/socialweb/webfinger#webfinger",
    // Mastodon 4.6 profile-preference federation (the toot namespace): which
    // profile tabs the owner exposes to followers.
    showFeatured: "toot:showFeatured",
    showMedia: "toot:showMedia",
    showRepliesInMedia: "toot:showRepliesInMedia",
    // Account-migration aliases (Mastodon `Move` target validation): the IRIs
    // of other actors this one is also known as.
    alsoKnownAs: { "@id": "as:alsoKnownAs", "@type": "@id" },
    // The collection of the posts that the owner pinned to the profile.
    featured: { "@id": "toot:featured", "@type": "@id" },
    // The owner's collections of accounts, and who can put the owner in one.
    featuredCollections: {
      "@id": "https://w3id.org/fep/7aa9#featuredCollections",
      "@type": "@id",
    },
    canFeature: {
      "@id": "https://w3id.org/fep/7aa9#canFeature",
      "@type": "@id",
    },
    gts: "https://gotosocial.org/ns#",
    interactionPolicy: { "@id": "gts:interactionPolicy", "@type": "@id" },
    automaticApproval: { "@id": "gts:automaticApproval", "@type": "@id" },
    // Profile metadata (Mastodon's "fields"): `attachment` entries typed
    // `schema:PropertyValue`, each a label and an HTML value.
    // `http:` and the trailing `#` are deliberate: the IRI Mastodon uses.
    schema: "http://schema.org#",
    PropertyValue: "schema:PropertyValue",
    value: "schema:value",
  },
];

/** Media type for an ActivityStreams 2.0 / ActivityPub document. */
export const AS2_CONTENT_TYPE = "application/activity+json; charset=utf-8";

/**
 * The JSON-LD profile variant of AS2. A strict client may content-negotiate for
 * `application/ld+json` carrying the ActivityStreams profile rather than the
 * `application/activity+json` alias the fediverse speaks; both name the same
 * document (§3.2).
 */
export const AS2_LD_CONTENT_TYPE =
  'application/ld+json; profile="https://www.w3.org/ns/activitystreams"; charset=utf-8';

/**
 * The media types a federation peer uses to request AS2. A `GET` whose `Accept`
 * names any of these (or the matching `profile`) wants the activity JSON rather
 * than an HTML profile page.
 */
const AS2_ACCEPT_TOKENS = [
  "application/activity+json",
  "application/ld+json",
  'profile="https://www.w3.org/ns/activitystreams"',
];

/** Whether an `Accept` header is asking for the ActivityStreams representation. */
export function wantsActivityJson(accept: string | null): boolean {
  if (!accept) return false;
  const lower = accept.toLowerCase();
  return AS2_ACCEPT_TOKENS.some((token) => lower.includes(token));
}

/**
 * Pick the AS2 media type to serve for a given `Accept` (§3.2 content
 * negotiation). A peer that asks specifically for the JSON-LD profile variant
 * (`application/ld+json`, without also naming `application/activity+json`) gets
 * {@link AS2_LD_CONTENT_TYPE}; everyone else — plain browsers, and the
 * `application/activity+json` alias the fediverse speaks — gets
 * {@link AS2_CONTENT_TYPE}.
 */
export function as2ContentType(accept: string | null): string {
  if (accept && wantsActivityJson(accept)) {
    const lower = accept.toLowerCase();
    if (
      lower.includes("application/ld+json") &&
      !lower.includes("application/activity+json")
    ) {
      return AS2_LD_CONTENT_TYPE;
    }
  }
  return AS2_CONTENT_TYPE;
}

/** A minimal JSON value type for AS2 documents. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** A parsed ActivityStreams object/activity (compact JSON). */
export interface ActivityObject {
  readonly id?: string;
  readonly type?: string;
  readonly actor?: JsonValue;
  readonly object?: JsonValue;
  readonly target?: JsonValue;
  readonly to?: JsonValue;
  readonly cc?: JsonValue;
  readonly [key: string]: JsonValue | undefined;
}

/** The derived IRI set that identifies one actor and its collections. */
export interface ActorIris {
  readonly id: string;
  readonly inbox: string;
  readonly outbox: string;
  readonly followers: string;
  readonly following: string;
  readonly keyId: string;
}

/** The address of the collection of the posts that the owner pinned. */
export function featuredIri({ id }: Pick<ActorIris, "id">): string {
  return `${id}/collections/featured`;
}

/** Where the permissions to quote the actor's posts are: one address for each. */
export function quoteAuthorizationsIri({ id }: Pick<ActorIris, "id">): string {
  return `${id}/quote_authorizations`;
}

/** The address of the list of the owner's collections of accounts. */
export function featuredCollectionsIri({ id }: Pick<ActorIris, "id">): string {
  return `${id}/featured_collections`;
}

/** The human-facing profile fields of an actor. */
export interface ActorProfile {
  /**
   * The actor's AS2 type. Defaults to `"Person"`. `"Group"` hosts a FEP-1b12
   * community: members are recorded as `followers` exactly like a `Person`
   * (an optional approval gate via {@link manuallyApprovesFollowers}), but
   * inbound member posts are additionally wrapped in `Announce` and fanned
   * out to the membership, and moderation activities from
   * `ActivityPubConfig.moderators` are honored (see `object.ts`).
   */
  readonly type?: "Person" | "Group";
  /** `preferredUsername` — the local part of the `acct:` handle. */
  readonly username: string;
  /** Display name; defaults to {@link username}. */
  readonly name?: string;
  /** Short bio rendered as `summary` (may contain HTML). */
  readonly summary?: string;
  /** Avatar image URL, surfaced as the actor `icon`. */
  readonly icon?: string;
  /**
   * Header (banner) image URL, surfaced as the actor `image`, which Mastodon
   * shows across the top of the profile. Validated as an absolute `http(s)`
   * URL without credentials in `resolveConfig`. Emitted only when set.
   */
  readonly image?: string;
  /**
   * The actor's human-facing profile page, surfaced as the actor `url` — the
   * link a peer's "open original profile" action follows instead of the actor
   * `id` (which is this JSON document). Defaults to the `baseUrl` root: v1
   * serves one actor per `baseUrl`, so the site's home page *is* the profile.
   * Set it when the profile lives elsewhere, e.g. `https://example.com/about`.
   * A bare origin (`https://example.com`) is emitted with its `/`.
   */
  readonly url?: string;
  /** Whether follows require manual approval. Defaults to `false` (auto-accept). */
  readonly manuallyApprovesFollowers?: boolean;
  /**
   * Whether the actor opts into discovery/search (Mastodon `toot:discoverable`).
   * Defaults to `true`. With `false`, nobody can put the actor in a collection of
   * accounts either.
   */
  readonly discoverable?: boolean;
  /**
   * Whether the "featured" tab is shown on the profile (Mastodon 4.6
   * `toot:showFeatured`). Emitted only when set, so an actor that does not
   * federate the preference simply omits it.
   */
  readonly showFeatured?: boolean;
  /** Whether the "media" tab is shown on the profile (`toot:showMedia`). Emitted only when set. */
  readonly showMedia?: boolean;
  /** Whether replies appear in the "media" tab (`toot:showRepliesInMedia`). Emitted only when set. */
  readonly showRepliesInMedia?: boolean;
  /**
   * Account-migration aliases: absolute actor IRIs this actor is also known
   * as, e.g. an origin Mastodon account moving its followers to this actor.
   * Mastodon's *Move* flow resolves the target via WebFinger and requires
   * `alsoKnownAs` to contain the origin actor's IRI before it allows the move,
   * and followers' servers repeat the same check when they process the
   * `Move` activity. Validated as absolute `http(s)` IRIs in `resolveConfig`,
   * like {@link url}. Emitted only when set and non-empty, so an actor that
   * declares no aliases stays byte-for-byte unchanged.
   */
  readonly alsoKnownAs?: readonly string[];
  /**
   * Profile metadata: labelled values shown on the profile (Mastodon's
   * "fields", federated as `attachment` `PropertyValue`s). A value that is
   * an absolute http(s) URL is rendered as a `rel="me"` link, so a peer that
   * finds a `rel="me"` link back to this actor's {@link url} on that page
   * marks it verified; any other value is escaped text. Emitted only when
   * set and non-empty. Names and values are trimmed. Every entry is
   * federated; Mastodon shows the first four by default.
   */
  readonly fields?: readonly ProfileField[];
  /**
   * When the account was created, as an ISO 8601 date (`2026-07-05`) or a
   * date-time with an offset (`2026-07-05T18:30:44Z`). Peers show it as the
   * join date; Mastodon uses the day it first saw the actor when it is absent.
   * A date alone is midnight UTC, which an app in the Americas shows as the day
   * before. Emitted as `published`, in UTC, only when set.
   */
  readonly published?: string;
}

/** One profile metadata entry: see {@link ActorProfile.fields}. */
export interface ProfileField {
  readonly name: string;
  readonly value: string;
}

/**
 * Who can put the owner in a collection. As in Mastodon, this follows the settings
 * of the profile: everyone, only followers when the owner approves them, or nobody
 * when the account does not want to be found.
 */
export function ownFeatureGroup({
  discoverable,
  manuallyApprovesFollowers,
}: Pick<
  ActorProfile,
  "discoverable" | "manuallyApprovesFollowers"
>): BackendFeatureGroup {
  if (discoverable === false) return "disabled";
  return manuallyApprovesFollowers ? "followers" : "public";
}

/** The same as an `interactionPolicy`. */
export function ownInteractionPolicy(
  iris: Pick<ActorIris, "id" | "followers">,
  profile: Pick<ActorProfile, "discoverable" | "manuallyApprovesFollowers">,
): JsonValue {
  const group = ownFeatureGroup(profile);
  return {
    canFeature: {
      // Only the account itself is how this says "nobody".
      automaticApproval: [
        group === "public"
          ? PUBLIC_AUDIENCE
          : group === "followers"
            ? iris.followers
            : iris.id,
      ],
    },
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** A field value as the HTML Mastodon expects: a `rel="me"` link for a URL, else text. */
export function fieldValueHtml(raw: string): string {
  const value = raw.trim();
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (url && (url.protocol === "https:" || url.protocol === "http:")) {
    // Mastodon verifies a remote account's field only when the link's text
    // content equals its href, so the text is the whole href, with all but the
    // host and path in the `invisible` spans Mastodon itself uses to shorten it.
    const { href } = url;
    const scheme = `${url.protocol}//`;
    const shown = `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
    const rest = href.slice(scheme.length);
    const label = rest.startsWith(shown) ? shown : rest;
    const tail = rest.slice(label.length);
    const invisible = (text: string) =>
      `<span class="invisible">${escapeHtml(text)}</span>`;
    return `<a href="${escapeHtml(href)}" rel="me nofollow noopener" target="_blank">${invisible(scheme)}${escapeHtml(label)}${tail === "" ? "" : invisible(tail)}</a>`;
  }
  return escapeHtml(value);
}

/** Profile fields as the actor document's `attachment`. */
export function fieldAttachments(fields: readonly ProfileField[]): JsonValue {
  return fields.map((field) => ({
    type: "PropertyValue",
    name: field.name.trim(),
    value: fieldValueHtml(field.value),
  }));
}

/** Optional extras woven into the actor document. */
export interface ActorDocumentOptions {
  /**
   * The instance-level shared inbox IRI, advertised under `endpoints` (§4.1 /
   * §7.1.3) so large peers can batch-deliver to this actor. Omitted entirely
   * when the deployment does not serve one.
   */
  readonly sharedInbox?: string;
  /**
   * The actor's canonical WebFinger handle (FEP-2c59), emitted as the
   * `webfinger` property — e.g. `acct:user@example.com` (an `acct:` prefix is
   * permitted, as is the bare `user@example.com` form). Lets a peer confirm the
   * `acct:` ↔ actor mapping without a reverse WebFinger lookup. Omitted when not
   * supplied.
   */
  readonly webfinger?: string;
  /**
   * The resolved profile-page IRI, emitted as the actor `url` (AS2 §4.1: the
   * human-readable representation of the object, distinct from its `id`).
   * Omitted when not supplied.
   */
  readonly url?: string;
  /**
   * A FEP-521a `Multikey` verification method for FEP-8b32 integrity proofs,
   * published under `assertionMethod` (with the Multikey and Data Integrity
   * contexts). Omitted when the actor has no integrity key.
   */
  readonly assertionMethod?: Record<string, JsonValue>;
}

/**
 * Build the `Person` actor document served at the actor IRI. The public key is
 * embedded inline (PEM) under the security vocabulary so verifiers can resolve
 * `keyId` without a second fetch, exactly as Mastodon publishes it.
 */
export function buildActorDocument(
  iris: ActorIris,
  profile: ActorProfile,
  publicKeyPem: string,
  options: ActorDocumentOptions = {},
): Record<string, JsonValue> {
  const doc: Record<string, JsonValue> = {
    "@context": ACTOR_CONTEXT as JsonValue,
    id: iris.id,
    type: profile.type ?? "Person",
    preferredUsername: profile.username,
    name: profile.name ?? profile.username,
    inbox: iris.inbox,
    outbox: iris.outbox,
    followers: iris.followers,
    following: iris.following,
    featured: featuredIri(iris),
    featuredCollections: featuredCollectionsIri(iris),
    interactionPolicy: ownInteractionPolicy(iris, profile),
    manuallyApprovesFollowers: profile.manuallyApprovesFollowers ?? false,
    discoverable: profile.discoverable ?? true,
    publicKey: {
      id: iris.keyId,
      owner: iris.id,
      publicKeyPem,
    },
  };
  if (profile.summary !== undefined) doc.summary = profile.summary;
  if (profile.icon !== undefined) {
    doc.icon = { type: "Image", url: profile.icon };
  }
  if (profile.image !== undefined) {
    doc.image = { type: "Image", url: profile.image };
  }
  // Mastodon 4.6 profile-preference federation: only the flags the owner set.
  if (profile.showFeatured !== undefined) {
    doc.showFeatured = profile.showFeatured;
  }
  if (profile.showMedia !== undefined) doc.showMedia = profile.showMedia;
  if (profile.showRepliesInMedia !== undefined) {
    doc.showRepliesInMedia = profile.showRepliesInMedia;
  }
  if (profile.alsoKnownAs !== undefined && profile.alsoKnownAs.length > 0) {
    doc.alsoKnownAs = profile.alsoKnownAs as JsonValue;
  }
  if (profile.fields !== undefined && profile.fields.length > 0) {
    doc.attachment = fieldAttachments(profile.fields);
  }
  if (profile.published !== undefined) {
    doc.published = new Date(profile.published).toISOString();
  }
  // FEP-2c59 back-link to the actor's WebFinger handle.
  if (options.webfinger !== undefined) doc.webfinger = options.webfinger;
  // Profile page for a peer's "open original profile" link.
  if (options.url !== undefined) doc.url = options.url;
  if (options.sharedInbox !== undefined) {
    doc.endpoints = { sharedInbox: options.sharedInbox };
  }
  if (options.assertionMethod !== undefined) {
    doc["@context"] = [
      ...ACTOR_CONTEXT,
      MULTIKEY_CONTEXT,
      DATA_INTEGRITY_CONTEXT,
    ] as JsonValue;
    doc.assertionMethod = [options.assertionMethod];
  }
  return doc;
}

/**
 * Build a paged `OrderedCollection` head document — the response to a bare
 * collection `GET` (no `page` parameter). It advertises the total count and the
 * `first`/`last` page links; the members live on the pages.
 */
export function buildCollection(
  id: string,
  totalItems: number,
  pageSize: number,
): Record<string, JsonValue> {
  const doc: Record<string, JsonValue> = {
    "@context": AS2_NS,
    id,
    type: "OrderedCollection",
    totalItems,
  };
  if (totalItems > 0) {
    doc.first = `${id}?page=1`;
    doc.last = `${id}?page=${Math.max(1, Math.ceil(totalItems / pageSize))}`;
  }
  return doc;
}

/**
 * Build one `OrderedCollectionPage` of members. `next` is present only when a
 * further page exists, so a crawler walks `first → next → …` until it stops.
 */
export function buildCollectionPage(
  collectionId: string,
  page: number,
  pageSize: number,
  totalItems: number,
  items: readonly JsonValue[],
): Record<string, JsonValue> {
  const doc: Record<string, JsonValue> = {
    "@context": AS2_NS,
    id: `${collectionId}?page=${page}`,
    type: "OrderedCollectionPage",
    partOf: collectionId,
    totalItems,
    orderedItems: items as JsonValue,
  };
  if (page * pageSize < totalItems) {
    doc.next = `${collectionId}?page=${page + 1}`;
  }
  if (page > 1) doc.prev = `${collectionId}?page=${page - 1}`;
  return doc;
}

/** Read the `id` of an activity's `object`, whether it is an IRI or nested object. */
export function objectId(value: JsonValue | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const id = (value as Record<string, JsonValue>).id;
    if (typeof id === "string") return id;
  }
  return undefined;
}

/** Whether two addresses are on one origin, so that one can vouch for the other. */
export function sameOrigin(a: string, b: string): boolean {
  return (
    URL.canParse(a) &&
    URL.canParse(b) &&
    new URL(a).origin === new URL(b).origin
  );
}

/** The Misskey quote relation FEP-e232 object links use to mark a quote. */
export const MISSKEY_QUOTE_REL = "https://misskey-hub.net/ns#_misskey_quote";

/**
 * The IRI of the post a `Note` quotes, or `undefined` when it quotes none.
 * Reads, in order: Mastodon's FEP-044f `quote`, Pleroma/Akkoma `quoteUrl`,
 * Fedibird `quoteUri`, Misskey `_misskey_quote`, then a FEP-e232 object link
 * (`tag` of type `Link` whose `rel` includes {@link MISSKEY_QUOTE_REL}). Each
 * may be a bare IRI; `quote`/`quoteUrl` may also be an embedded `{ id }`.
 * Only `http(s)` IRIs are returned: the value is attacker-controlled.
 */
export function quotedObjectIri(
  object: JsonValue | undefined,
): string | undefined {
  if (!object || typeof object !== "object" || Array.isArray(object)) {
    return undefined;
  }
  const record = object as Record<string, JsonValue>;
  const httpIri = (value: JsonValue | undefined): string | undefined => {
    const iri = objectId(value);
    if (!iri || !URL.canParse(iri)) return undefined;
    const { protocol } = new URL(iri);
    return protocol === "https:" || protocol === "http:" ? iri : undefined;
  };
  for (const key of ["quote", "quoteUrl", "quoteUri", "_misskey_quote"]) {
    const iri = httpIri(record[key]);
    if (iri) return iri;
  }
  const tags = Array.isArray(record.tag) ? record.tag : [record.tag];
  for (const tag of tags) {
    if (!tag || typeof tag !== "object" || Array.isArray(tag)) continue;
    const link = tag as Record<string, JsonValue>;
    if (link.type !== "Link") continue;
    const rels = Array.isArray(link.rel) ? link.rel : [link.rel];
    if (!rels.includes(MISSKEY_QUOTE_REL)) continue;
    const iri = httpIri(link.href);
    if (iri) return iri;
  }
  return undefined;
}

/** Whether an object carries a `Mention` tag for this actor. */
export function mentionsActor(
  object: JsonValue | undefined,
  actor: string,
): boolean {
  if (!object || typeof object !== "object" || Array.isArray(object)) {
    return false;
  }
  const { tag } = object as Record<string, JsonValue>;
  return (Array.isArray(tag) ? tag : [tag]).some((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const { type, href } = item as Record<string, JsonValue>;
    return type === "Mention" && href === actor;
  });
}

/** Read the `type` of an activity's `object` when it is a nested object. */
export function objectType(value: JsonValue | undefined): string | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const type = (value as Record<string, JsonValue>).type;
    if (typeof type === "string") return type;
  }
  return undefined;
}

/** Coerce an actor reference (IRI string or embedded object) to its IRI. */
export function actorIri(value: JsonValue | undefined): string | undefined {
  return objectId(value);
}

/**
 * Whether a response with this `Content-Type` is an ActivityPub document: the two
 * types of ActivityPub § 3.2. Not `application/json`: a file that someone
 * uploaded to a server must not pass for a document of the server's own.
 */
export function isActivityMediaType(type: string | null): boolean {
  const [essence, ...parameters] = (type ?? "").toLowerCase().split(";");
  return (
    essence!.trim() === "application/activity+json" ||
    (essence!.trim() === "application/ld+json" &&
      parameters.some((parameter) => {
        // A profile is a list of addresses with spaces between them.
        const [, profiles] =
          /^\s*profile="?([^"]*)"?\s*$/.exec(parameter) ?? [];
        return profiles?.split(/\s+/).some((profile) => profile === AS2_NS);
      }))
  );
}

/** More levels than any real document has. */
const MAX_DEPTH = 100;

/**
 * Whether a parsed document nests too deep to keep. SQLite reads no JSON with
 * more than 1000 levels, and one such row makes each query over the table fail.
 */
export function isTooDeep(value: unknown, levels: number = MAX_DEPTH): boolean {
  if (value === null || typeof value !== "object") return false;
  if (levels === 0) return true;
  return Object.values(value).some((child) => isTooDeep(child, levels - 1));
}

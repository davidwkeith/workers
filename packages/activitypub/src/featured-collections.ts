/**
 * Collections of accounts between servers (FEP-7aa9, as Mastodon 4.6 sends it):
 * their addresses, their documents, and what another server says about its own.
 * Pure data, with no storage and no requests.
 *
 * Everything that is read here is a stranger's text, so each field is checked and
 * has a limit.
 *
 * @see spec/packages/activitypub.md § Collections of accounts
 */

import type {
  BackendCollectionSettings,
  BackendFeatureApproval,
  BackendFeatureGroup,
} from "@dwk/mastodon-api";

import {
  AS2_NS,
  featuredCollectionsIri,
  objectId,
  PUBLIC_AUDIENCE,
  sameOrigin,
  type ActorIris,
  type JsonValue,
} from "./as2.js";

const FEP = "https://w3id.org/fep/7aa9#";
const iri = (id: string): JsonValue => ({ "@id": id, "@type": "@id" });

const COLLECTION_CONTEXT: JsonValue = [
  AS2_NS,
  {
    toot: "http://joinmastodon.org/ns#",
    discoverable: "toot:discoverable",
    sensitive: "as:sensitive",
    Hashtag: "as:Hashtag",
    FeaturedCollection: `${FEP}FeaturedCollection`,
    FeaturedItem: `${FEP}FeaturedItem`,
    FeatureRequest: `${FEP}FeatureRequest`,
    FeatureAuthorization: `${FEP}FeatureAuthorization`,
    topic: iri(`${FEP}topic`),
    featuredObject: iri(`${FEP}featuredObject`),
    featureAuthorization: iri(`${FEP}featureAuthorization`),
    gts: "https://gotosocial.org/ns#",
    interactingObject: iri("gts:interactingObject"),
    interactionTarget: iri("gts:interactionTarget"),
  },
];

/** The most items that are read of another collection, as in Mastodon. */
const MAX_ITEMS = 150;
const MAX_IRI_LENGTH = 512;
const MAX_NAME_LENGTH = 256;
const MAX_DESCRIPTION_LENGTH = 2048;

// -- addresses ---------------------------------------------------------------

export const collectionIri = (
  iris: Pick<ActorIris, "id">,
  id: number | string,
): string => `${featuredCollectionsIri(iris)}/${id}`;

/** Where the start of an address says that it is one of the next kind. */
export const authorizationsIri = ({ id }: Pick<ActorIris, "id">): string =>
  `${id}/feature_authorizations`;

export const authorizationIri = (
  iris: Pick<ActorIris, "id">,
  token: string,
): string => `${authorizationsIri(iris)}/${token}`;

/** The start of the id of each request that the owner sends. */
export const requestPrefix = ({ id }: Pick<ActorIris, "id">): string =>
  `${id}#feature_requests/`;

/** An `https:` address of a length that another server can have. */
export function isAddress(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_IRI_LENGTH &&
    URL.canParse(value) &&
    new URL(value).protocol === "https:"
  );
}

// -- what we send ------------------------------------------------------------

/** One of the owner's collections, as its table has it. */
export interface OwnCollection extends BackendCollectionSettings {
  readonly id: number;
  /** Epoch ms. */
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** An account that agreed, with the address where it says so. */
export interface AgreedItem {
  readonly id: number;
  readonly actor: string;
  readonly proof: string;
  readonly createdAt: number;
}

/** The document of one account in one of the owner's collections. */
export function buildItem(
  iris: Pick<ActorIris, "id">,
  collection: number,
  { id, actor, proof, createdAt }: AgreedItem,
): Record<string, JsonValue> {
  return {
    id: `${collectionIri(iris, collection)}/items/${id}`,
    type: "FeaturedItem",
    featuredObject: actor,
    featureAuthorization: proof,
    published: new Date(createdAt).toISOString(),
  };
}

/** The document of one of the owner's collections, with those who agreed. */
export function buildCollectionObject(
  iris: Pick<ActorIris, "id">,
  collection: OwnCollection,
  items: readonly AgreedItem[],
  baseUrl: string,
): Record<string, JsonValue> {
  const { description, language, tag } = collection;
  const address = collectionIri(iris, collection.id);
  return {
    id: address,
    type: "FeaturedCollection",
    totalItems: items.length,
    name: collection.name,
    attributedTo: iris.id,
    url: address,
    sensitive: collection.sensitive,
    discoverable: collection.discoverable,
    published: new Date(collection.createdAt).toISOString(),
    updated: new Date(collection.updatedAt).toISOString(),
    // The text is HTML there, and plain text here.
    ...(language
      ? { summaryMap: { [language]: escapeText(description) } }
      : { summary: escapeText(description) }),
    ...(tag
      ? {
          topic: {
            type: "Hashtag",
            href: new URL(
              `/tags/${encodeURIComponent(tag.toLowerCase())}`,
              baseUrl,
            ).href,
            name: `#${tag}`,
          },
        }
      : {}),
    orderedItems: items.map((item) => buildItem(iris, collection.id, item)),
  };
}

const escapeText = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** What the owner agreed to: `collection` can have the owner in it. */
export function buildAuthorization(
  iris: Pick<ActorIris, "id">,
  token: string,
  collection: string,
): Record<string, JsonValue> {
  return {
    id: authorizationIri(iris, token),
    type: "FeatureAuthorization",
    interactingObject: collection,
    interactionTarget: iris.id,
  };
}

/** An activity or a document with these terms, on its own. */
export const standalone = (
  doc: Record<string, JsonValue>,
): Record<string, JsonValue> => ({ "@context": COLLECTION_CONTEXT, ...doc });

// -- who can feature the account ---------------------------------------------

/** What a remote account says about who can feature it, for the owner. */
export function readFeatureApproval(
  actor: Readonly<Record<string, unknown>>,
  /** Asked only when the answer needs it. */
  relationship: () => {
    readonly followsActor: boolean;
    readonly followedByActor: boolean;
    readonly isBlocked: boolean;
  },
): BackendFeatureApproval | undefined {
  const policy = asRecord(asRecord(actor.interactionPolicy)?.canFeature);
  if (!policy) return undefined;
  const automatic = readGroups(policy.automaticApproval, actor);
  const manual = readGroups(policy.manualApproval, actor);
  return {
    automatic,
    manual,
    currentUser: approvalFor(automatic, manual, relationship),
  };
}

function readGroups(
  value: unknown,
  actor: Readonly<Record<string, unknown>>,
): BackendFeatureGroup[] {
  const names = new Set<unknown>([value ?? []].flat());
  const groups: BackendFeatureGroup[] = [];
  const take = (group: BackendFeatureGroup, ...spellings: unknown[]): void => {
    const found = spellings.filter(
      (name) => name !== undefined && names.delete(name),
    );
    if (found.length > 0) groups.push(group);
  };
  take("public", PUBLIC_AUDIENCE, "as:Public", "Public");
  take("followers", actor.followers);
  take("following", actor.following);
  const isSelf = names.delete(actor.id);
  if (names.size > 0) groups.push("unsupported_policy");
  return groups.length === 0 && isSelf ? ["disabled"] : groups;
}

function approvalFor(
  automatic: readonly BackendFeatureGroup[],
  manual: readonly BackendFeatureGroup[],
  relationship: Parameters<typeof readFeatureApproval>[1],
): BackendFeatureApproval["currentUser"] {
  if (automatic.length === 0 && manual.length === 0) return "missing";
  const { followsActor, followedByActor, isBlocked } = relationship();
  if (isBlocked) return "denied";
  const permits = (groups: readonly BackendFeatureGroup[]): boolean =>
    groups.includes("public") ||
    (groups.includes("followers") && followsActor) ||
    (groups.includes("following") && followedByActor);
  if (permits(automatic)) return "automatic";
  if (permits(manual)) return "manual";
  return [...automatic, ...manual].includes("unsupported_policy")
    ? "unknown"
    : "denied";
}

// -- what another server says ------------------------------------------------

/** A collection of another account, as its server describes it. */
export interface RemoteCollection extends BackendCollectionSettings {
  readonly uri: string;
  readonly curator: string;
  readonly url?: string;
  /** How many items its server says that there are. */
  readonly total: number;
  readonly items: readonly RemoteItem[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface RemoteItem {
  /** The address of the item, which a `Remove` names. */
  readonly id?: string;
  readonly actor: string;
  /** Where the account says that it agrees. */
  readonly proof: string;
  readonly createdAt: number;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const asString = (value: unknown, max: number): string =>
  typeof value === "string" ? value.slice(0, max) : "";

function asTime(value: unknown, fallback: number): number {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  // A date that JavaScript can write again.
  return Number.isFinite(time) && time > 0 && time < 32_503_680_000_000
    ? time
    : fallback;
}

/** Whether a document, or the object of an activity, is a collection. */
export function isCollectionObject(value: unknown): boolean {
  const type = asRecord(value)?.type;
  return [type].flat().includes("FeaturedCollection");
}

/**
 * Read a collection from its document, or `null` when it is none. A server can
 * describe only the collections of its own accounts. The caller has made sure that
 * the document came from the server of `id`.
 */
export function readCollection(doc: unknown): RemoteCollection | null {
  const object = asRecord(doc);
  if (!object || !isCollectionObject(object)) return null;
  const { id } = object;
  const curator = objectId(object.attributedTo as JsonValue);
  if (!isAddress(id) || !isAddress(curator) || !sameOrigin(id, curator)) {
    return null;
  }
  const texts = asRecord(object.summaryMap);
  const [language, text] = Object.entries(texts ?? {})[0] ?? [];
  const now = Date.now();
  const createdAt = asTime(object.published, now);
  const items = (
    Array.isArray(object.orderedItems) ? (object.orderedItems as unknown[]) : []
  )
    .slice(0, MAX_ITEMS)
    .flatMap((value): RemoteItem[] => {
      const item = asRecord(value);
      const actor = objectId(item?.featuredObject as JsonValue);
      const proof = objectId(item?.featureAuthorization as JsonValue);
      // Only the account itself can say that it agrees.
      return isAddress(actor) && isAddress(proof) && sameOrigin(actor, proof)
        ? [
            {
              ...(isAddress(item?.id) ? { id: item.id } : {}),
              actor,
              proof,
              createdAt: asTime(item?.published, createdAt),
            },
          ]
        : [];
    });
  const { totalItems: total, url } = object;
  const page = isAddress(url) ? url : undefined;
  const topic = asRecord(object.topic)?.name;
  return {
    uri: id,
    curator,
    ...(page ? { url: page } : {}),
    name: asString(object.name, MAX_NAME_LENGTH),
    description: asString(text ?? object.summary, MAX_DESCRIPTION_LENGTH),
    language: language ? language.slice(0, 35) : null,
    tag: asString(topic, 200).replace(/^#/, "") || null,
    sensitive: object.sensitive === true,
    discoverable: object.discoverable !== false,
    total:
      Number.isSafeInteger(total) && (total as number) >= 0
        ? (total as number)
        : items.length,
    // An account is only once in a collection.
    items: [...new Map(items.map((item) => [item.actor, item])).values()],
    createdAt,
    updatedAt: asTime(object.updated, createdAt),
  };
}

/** Whether a document at `proof` says that `actor` agrees to `collection`. */
export function isAuthorization(
  doc: Readonly<Record<string, unknown>>,
  { actor, proof }: Pick<RemoteItem, "actor" | "proof">,
  collection: string,
): boolean {
  return (
    [doc.type].flat().includes("FeatureAuthorization") &&
    doc.id === proof &&
    objectId(doc.interactingObject as JsonValue) === collection &&
    objectId(doc.interactionTarget as JsonValue) === actor
  );
}

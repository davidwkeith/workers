/**
 * Collections of accounts: `/api/v1/collections`, their items, and
 * `/api/v1/accounts/:id/collections` and `/in_collections`.
 *
 * The writes are part of the opt-in write surface (`config.allowWrites`).
 *
 * @see https://docs.joinmastodon.org/methods/collections/
 * @see spec/packages/mastodon-api.md § Collections
 */

import { ownerCredentialAccount } from "./accounts.js";
import { refuseUnlessOwner } from "./authorize.js";
import {
  COLLECTION_LIMITS,
  type BackendCollection,
  type BackendCollectionItem,
  type BackendCollectionPage,
  type BackendCollections,
  type BackendCollectionSettings,
  type BackendOffsetQuery,
} from "./backend-collections.js";
import type { BackendActorProfile, BackendRefusal } from "./backend.js";
import { OWNER_ACCOUNT_ID } from "./config.js";
import {
  decodeRemoteAccountId,
  encodeRemoteAccountId,
  remoteAccountEntity,
} from "./entities.js";
import { mastodonError, recordNotFound, unprocessable } from "./errors.js";
import type { RouteContext } from "./handler.js";
import {
  asBoolean,
  asList,
  asText,
  readParams,
  type Params,
} from "./params.js";
import { sanitizeStatusHtml } from "./sanitize.js";
import { refuseWrite } from "./statuses-write.js";
import { hashtagName } from "./tags.js";

const DEFAULT_LIMIT = 40;
const MAX_LIMIT = 80;

/** The id that an app has for an account: `null` is the owner. */
const accountId = (profile: BackendActorProfile | null): string =>
  profile ? encodeRemoteAccountId(profile.actor) : OWNER_ACCOUNT_ID;

/** The account that an id names: an actor IRI, `null` for the owner. */
const accountOf = (id: string): string | null | undefined =>
  id === OWNER_ACCOUNT_ID ? null : (decodeRemoteAccountId(id) ?? undefined);

/**
 * The Mastodon `CollectionItem`. An account is only once in a collection, so its
 * id is the id of the item too.
 */
function itemEntity({
  profile,
  state,
  createdAt,
}: BackendCollectionItem): Record<string, unknown> {
  const id = accountId(profile);
  return {
    id,
    ...(state === "pending" || state === "accepted" ? { account_id: id } : {}),
    state,
    created_at: new Date(createdAt).toISOString(),
  };
}

/** The Mastodon `Collection`. */
function collectionEntity(
  collection: BackendCollection,
  baseUrl: string,
): Record<string, unknown> {
  const { curator, description, items, tag, uri } = collection;
  return {
    id: collection.id,
    account_id: accountId(curator),
    uri,
    url: collection.url ?? uri,
    name: collection.name,
    // Never null: Ice Cubes cannot read a collection with no text here.
    description: curator ? sanitizeStatusHtml(description) : description,
    language: collection.language,
    local: !curator,
    sensitive: collection.sensitive,
    discoverable: collection.discoverable,
    tag: tag
      ? {
          name: tag,
          url: new URL(`/tags/${encodeURIComponent(tag)}`, baseUrl).href,
        }
      : null,
    item_count: collection.itemCount ?? items.length,
    items: items.map(itemEntity),
    created_at: new Date(collection.createdAt).toISOString(),
    updated_at: new Date(collection.updatedAt).toISOString(),
  };
}

const wrapped = (ctx: RouteContext, collection: BackendCollection): Response =>
  Response.json({
    collection: collectionEntity(collection, ctx.config.baseUrl),
  });

function refused({ refused: status, message }: BackendRefusal): Response {
  return mastodonError(status, message);
}

/**
 * Who reads a public route: the owner or a guest. As in Mastodon, a token is not
 * necessary, but one that is there must be good. An app gets an app-level token
 * with no approval, so that is a guest too.
 */
async function reader(
  ctx: RouteContext,
): Promise<"owner" | "guest" | Response> {
  if (!ctx.request.headers.has("authorization")) return "guest";
  const refusal = await refuseUnlessOwner(ctx, "read:collections");
  if (!refusal) return "owner";
  return refusal.status === 422 ? "guest" : refusal;
}

function offsetQuery({ config, url }: RouteContext): BackendOffsetQuery {
  const read = (name: string, fallback: number): number => {
    const value = url.searchParams.get(name) ?? "";
    return /^\d{1,9}$/.test(value) ? Number(value) : fallback;
  };
  const max = Math.min(MAX_LIMIT, config.pageSize?.max ?? MAX_LIMIT);
  return {
    offset: read("offset", 0),
    limit: Math.min(max, Math.max(1, read("limit", DEFAULT_LIMIT))),
  };
}

/** One page of collections, with `Link` addresses that have an `offset`. */
function collectionPage(
  { config, url }: RouteContext,
  { offset, limit }: BackendOffsetQuery,
  { collections, hasMore }: BackendCollectionPage,
): Response {
  const response = Response.json({
    collections: collections.map((collection) =>
      collectionEntity(collection, config.baseUrl),
    ),
  });
  const link = (rel: "next" | "prev", at: number): string => {
    const page = new URL(url);
    page.searchParams.set("offset", String(at));
    page.searchParams.set("limit", String(limit));
    return `<${page.href}>; rel="${rel}"`;
  };
  const links = [
    ...(hasMore ? [link("next", offset + limit)] : []),
    ...(offset > 0 ? [link("prev", Math.max(0, offset - limit))] : []),
  ];
  if (links.length > 0) response.headers.set("link", links.join(", "));
  return response;
}

const NONE: BackendCollectionPage = { collections: [], hasMore: false };

/**
 * `GET /api/v1/accounts/:id/collections`. A guest gets no collections of another
 * account: only its own server can give them, and a guest must not make this
 * deployment send requests.
 */
async function handleAccountCollections(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const who = await reader(ctx);
  if (who instanceof Response) return who;
  const actor = accountOf(id);
  if (actor === undefined) return recordNotFound();
  const query = offsetQuery(ctx);
  const backend = ctx.config.backend?.collections;
  const page =
    actor === null
      ? await backend?.own(query, who === "owner")
      : who === "owner"
        ? await backend?.of(actor, query)
        : undefined;
  return collectionPage(ctx, query, page ?? NONE);
}

/** `GET /api/v1/accounts/:id/in_collections`, as in Mastodon only for `:id` itself. */
async function handleInCollections(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const refusal = await refuseUnlessOwner(ctx, "read:collections");
  if (refusal) return refusal;
  const actor = accountOf(id);
  if (actor === undefined) return recordNotFound();
  if (actor !== null) return mastodonError(403, "This action is not allowed");
  const query = offsetQuery(ctx);
  const page = await ctx.config.backend?.collections?.withOwner(query);
  return collectionPage(ctx, query, page ?? NONE);
}

/** `GET /api/v1/collections/:id`: the collection, and the accounts to show. */
async function handleGetCollection(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const who = await reader(ctx);
  if (who instanceof Response) return who;
  const collection = await ctx.config.backend?.collections?.get(
    id,
    who === "owner",
  );
  if (!collection) return recordNotFound();
  const { curator, items } = collection;
  // The curator first, and each account only once.
  const accounts = new Map(
    [curator, ...items.map(({ profile }) => profile)].map((profile) => [
      accountId(profile),
      profile,
    ]),
  );
  const owner = accounts.has(OWNER_ACCOUNT_ID)
    ? await ownerCredentialAccount(ctx)
    : undefined;
  return Response.json({
    collection: collectionEntity(collection, ctx.config.baseUrl),
    accounts: [...accounts.values()].map((profile) =>
      profile ? remoteAccountEntity(profile.actor, profile) : owner,
    ),
  });
}

/** Why a value is not accepted, in the shape that Mastodon has for these calls. */
class Problems {
  readonly #details: Record<string, { error: string; description: string }[]> =
    {};
  readonly #texts: string[] = [];

  add(field: string, error: string, description: string): void {
    (this.#details[field] ??= []).push({ error, description });
    const label = field.replace("_", " ");
    this.#texts.push(
      `${label[0]!.toUpperCase()}${label.slice(1)} ${description}`,
    );
  }

  /** The answer, or `null` when there are none. */
  response(): Response | null {
    if (this.#texts.length === 0) return null;
    return Response.json(
      {
        error: {
          error: `Validation failed: ${this.#texts.join(", ")}`,
          details: this.#details,
        },
      },
      { status: 422 },
    );
  }
}

/** The settings that a request names, or the answer that refuses them. */
function readSettings(
  params: Params,
): Partial<BackendCollectionSettings> | Response {
  const problems = new Problems();
  const text = (field: string, max: number): string | undefined => {
    if (params[field] === undefined) return undefined;
    const value = (asText(params[field]) ?? "").trim();
    // Characters as a person counts them, not UTF-16 units.
    if ([...value].length > max) {
      problems.add(
        field,
        "ERR_TOO_LONG",
        `is too long (maximum is ${max} characters)`,
      );
    }
    return value;
  };
  const name = text("name", COLLECTION_LIMITS.nameCharacters);
  if (name === "") problems.add("name", "ERR_BLANK", "can't be blank");
  const description = text(
    "description",
    COLLECTION_LIMITS.descriptionCharacters,
  );

  // `null` or an empty text takes the value away.
  const language =
    params["language"] === undefined
      ? undefined
      : asText(params["language"]) || null;
  if (language && !/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(language)) {
    problems.add("language", "ERR_INVALID", "is invalid");
  }
  const wantedTag = asText(params["tag_name"])?.trim();
  const tag = wantedTag ? hashtagName(wantedTag) : null;
  if (wantedTag && !tag) {
    problems.add("tag_name", "ERR_UNUSABLE", "cannot be used");
  }
  const sensitive = asBoolean(params["sensitive"]);
  const discoverable = asBoolean(params["discoverable"]);
  return (
    problems.response() ?? {
      ...(name === undefined ? {} : { name }),
      ...(description === undefined ? {} : { description }),
      ...(language === undefined ? {} : { language }),
      ...(params["tag_name"] === undefined ? {} : { tag }),
      ...(sensitive === undefined ? {} : { sensitive }),
      ...(discoverable === undefined ? {} : { discoverable }),
    }
  );
}

/** The backend for a write, or the answer that refuses the request. */
async function writable(
  ctx: RouteContext,
): Promise<BackendCollections | Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.collections) return recordNotFound();
  return (await refuseWrite(ctx, "write:collections")) ?? backend.collections;
}

/** `POST /api/v1/collections`: with all of the accounts, or not at all. */
async function handleCreateCollection(ctx: RouteContext): Promise<Response> {
  const collections = await writable(ctx);
  if (collections instanceof Response) return collections;
  const params = await readParams(ctx);
  const settings = readSettings({ ...params, name: params["name"] ?? "" });
  if (settings instanceof Response) return settings;
  const actors = new Set<string | null>();
  for (const id of asList(params["account_ids"])) {
    const actor = accountOf(asText(id) ?? "");
    if (actor === undefined) return recordNotFound();
    actors.add(actor);
  }
  const collection = await collections.create(
    {
      name: "",
      description: "",
      language: null,
      tag: null,
      sensitive: false,
      discoverable: true,
      ...settings,
    },
    [...actors],
  );
  return "refused" in collection
    ? refused(collection)
    : wrapped(ctx, collection);
}

/**
 * `PATCH /api/v1/collections/:id`, and `PUT`, which Mastodon's own web app sends.
 * A setting that is absent stays as it is.
 */
async function handleUpdateCollection(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const collections = await writable(ctx);
  if (collections instanceof Response) return collections;
  const settings = readSettings(await readParams(ctx));
  if (settings instanceof Response) return settings;
  const collection = await collections.update(id, settings);
  return collection ? wrapped(ctx, collection) : recordNotFound();
}

/** `DELETE /api/v1/collections/:id`. */
async function handleDeleteCollection(
  ctx: RouteContext,
  id: string,
): Promise<Response> {
  const collections = await writable(ctx);
  if (collections instanceof Response) return collections;
  return (await collections.delete(id)) ? Response.json({}) : recordNotFound();
}

/** `POST /api/v1/collections/:id/items`. */
async function handleAddItem(ctx: RouteContext, id: string): Promise<Response> {
  const collections = await writable(ctx);
  if (collections instanceof Response) return collections;
  const wanted = asText((await readParams(ctx))["account_id"]);
  if (!wanted) return unprocessable("`account_id` parameter is missing");
  const actor = accountOf(wanted);
  if (actor === undefined) return recordNotFound();
  const item = await collections.add(id, actor);
  if (!item) return recordNotFound();
  return "refused" in item
    ? refused(item)
    : Response.json({ collection_item: itemEntity(item) });
}

/**
 * `DELETE /api/v1/collections/:id/items/:item_id` takes an account out of a
 * collection of the owner. `POST .../revoke` takes the owner out of any.
 */
async function handleRemoveItem(
  ctx: RouteContext,
  ids: string,
  action: "remove" | "leave",
): Promise<Response> {
  const collections = await writable(ctx);
  if (collections instanceof Response) return collections;
  const [id = "", itemId = ""] = ids.split("/items/");
  const actor = accountOf(itemId);
  if (actor === undefined) return recordNotFound();
  if (action === "leave" && actor !== null) {
    return mastodonError(403, "This action is not allowed");
  }
  const isDone =
    action === "leave"
      ? await collections.leave(id)
      : await collections.remove(id, actor);
  return isDone ? Response.json({}) : recordNotFound();
}

/** Each exact path, for `handler.ts`. */
export const COLLECTION_ROUTES = [
  ["POST /api/v1/collections", handleCreateCollection],
] as const;

/** Each method and path with an id. An item needs two: `:id/items/:item_id`. */
export const COLLECTION_ID_ROUTES: readonly [
  string,
  RegExp,
  (ctx: RouteContext, id: string) => Promise<Response>,
][] = [
  [
    "GET",
    /^\/api\/v1\/accounts\/([^/]+)\/collections$/,
    handleAccountCollections,
  ],
  [
    "GET",
    /^\/api\/v1\/accounts\/([^/]+)\/in_collections$/,
    handleInCollections,
  ],
  ["GET", /^\/api\/v1\/collections\/([^/]+)$/, handleGetCollection],
  ["PATCH", /^\/api\/v1\/collections\/([^/]+)$/, handleUpdateCollection],
  ["PUT", /^\/api\/v1\/collections\/([^/]+)$/, handleUpdateCollection],
  ["DELETE", /^\/api\/v1\/collections\/([^/]+)$/, handleDeleteCollection],
  ["POST", /^\/api\/v1\/collections\/([^/]+)\/items$/, handleAddItem],
  [
    "DELETE",
    /^\/api\/v1\/collections\/([^/]+\/items\/[^/]+)$/,
    (ctx, ids) => handleRemoveItem(ctx, ids, "remove"),
  ],
  [
    "POST",
    /^\/api\/v1\/collections\/([^/]+\/items\/[^/]+)\/revoke$/,
    (ctx, ids) => handleRemoveItem(ctx, ids, "leave"),
  ],
];

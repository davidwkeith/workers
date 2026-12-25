/**
 * The collections of accounts in the {@link MastodonBackend} that
 * `mastodon-api.ts` builds: those of the owner from `__client/collections`, and
 * those of others from their own servers, which are kept for a while.
 *
 * @see spec/packages/activitypub.md § Collections of accounts
 */

import {
  COLLECTION_LIMITS,
  type BackendActorProfile,
  type BackendCollection,
  type BackendCollectionItem,
  type BackendCollections,
  type BackendRefusal,
  type BackendRelationship,
} from "@dwk/mastodon-api";

import { TOO_MANY_ITEMS } from "./collection-exchange.js";
import type { ResolvedConfig } from "./config.js";
import {
  isAddress,
  type OwnCollection,
  type RemoteCollection,
} from "./featured-collections.js";
import type { CollectionWrite } from "./object.js";
import {
  checkItems,
  fetchCollection,
  readCollections,
  type CheckedCollection,
} from "./remote-collections.js";
import { readActors } from "./remote-list.js";

/**
 * Most profiles that one opened collection asks for. With one request for each
 * account that must agree, this stays below the limit of a Worker.
 */
const MAX_PROFILES = 15;

/** What `mastodon-api.ts` has for its own routes. */
export interface CollectionTransport {
  readonly config: ResolvedConfig;
  readonly call: (
    route: string,
    params: Readonly<Record<string, string>>,
    write?: { readonly method: "POST"; readonly body?: unknown },
  ) => Promise<Response>;
  /** What was kept with {@link keep} under a kind and an address. */
  readonly kept: <T>(
    actor: string,
    kind: "collections" | "collection",
  ) => Promise<{
    readonly list: T | null;
    readonly isFresh: boolean;
    /** The list in the cached document of the actor. */
    readonly address: string | null;
  }>;
  readonly keep: (
    actor: string,
    kind: "collections" | "collection",
    value: unknown,
  ) => Promise<void>;
  readonly keepActor: (
    doc: Readonly<Record<string, unknown>>,
    options?: { readonly listed?: boolean },
  ) => Promise<boolean>;
  readonly profiles: (
    actors: readonly string[],
  ) => Promise<readonly (BackendActorProfile | null)[]>;
  readonly relationships: (
    actors: readonly string[],
  ) => Promise<readonly BackendRelationship[]>;
  /** The configured profile, which goes out with the first collection. */
  readonly report: () => Extract<
    CollectionWrite,
    { action: "create" }
  >["report"];
  /** Whether the settings of the profile permit the owner in a collection. */
  readonly ownerAgrees: boolean;
}

/** One of the owner's collections, as `#ownCollection` sends it. */
interface OwnView extends Omit<OwnCollection, "id"> {
  readonly id: number;
  readonly uri: string;
  readonly items: readonly (Omit<BackendCollectionItem, "profile"> & {
    readonly actor: string;
    readonly profile: BackendActorProfile | null;
  })[];
}

/** A collection that has the owner, as `__client/collections` sends it. */
interface FeaturedInView {
  readonly createdAt: number;
  readonly collection: RemoteCollection | null;
  readonly curator: BackendActorProfile | null;
  readonly own: OwnView | null;
}

/** The id that an app gets for a collection of another account: its address. */
const PREFIX = "c_";

const toId = (uri: string): string =>
  PREFIX +
  btoa(String.fromCharCode(...new TextEncoder().encode(uri)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

function fromId(id: string): string | null {
  if (!id.startsWith(PREFIX)) return null;
  try {
    const text = atob(
      id.slice(PREFIX.length).replace(/-/g, "+").replace(/_/g, "/"),
    );
    const uri = new TextDecoder().decode(
      Uint8Array.from(text, (each) => each.charCodeAt(0)),
    );
    return isAddress(uri) ? uri : null;
  } catch {
    return null;
  }
}

const isOwnId = (id: string): boolean => /^\d{1,15}$/.test(id);

const NOT_ALLOWED: BackendRefusal = {
  refused: 403,
  message: "This account cannot be added to collections",
};

export function createCollections({
  config,
  call,
  kept,
  keep,
  keepActor,
  profiles,
  relationships,
  report,
  ownerAgrees,
}: CollectionTransport): BackendCollections {
  const me = config.iris.id;

  /** One of the owner's. A guest does not see who still has to agree. */
  const toOwn = (
    { id, items, ...collection }: OwnView,
    forOwner = true,
  ): BackendCollection => ({
    ...collection,
    id: String(id),
    curator: null,
    items: items
      .filter(({ state }) => forOwner || state === "accepted")
      .map(({ actor, profile, state, createdAt }) => ({
        profile: actor === me ? null : (profile ?? { actor }),
        state,
        createdAt,
      })),
  });

  const toRemote = (
    { uri, total, ...collection }: RemoteCollection,
    curator: BackendActorProfile,
    items: readonly BackendCollectionItem[],
    itemCount = total,
  ): BackendCollection => ({
    ...collection,
    id: toId(uri),
    uri,
    curator,
    items,
    itemCount,
  });

  const read = async <T>(
    params: Readonly<Record<string, string>>,
  ): Promise<T | null> => {
    const response = await call("collections", params);
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      throw new Error(`__client/collections failed (${response.status})`);
    }
    return (await response.json()) as T;
  };

  const write = async (
    body: CollectionWrite,
  ): Promise<Response | BackendRefusal | null> => {
    const response = await call("collections", {}, { method: "POST", body });
    if (response.ok) return response;
    const message = await response.text();
    if (response.status === 404) return null;
    if (response.status === 422) return { refused: 422, message };
    throw new Error(`__client/collections failed (${response.status})`);
  };

  /** A write that has no answer of its own. `false` for what is not there. */
  const isDone = async (body: CollectionWrite): Promise<boolean> => {
    const answer = await write(body);
    if (answer && !("refused" in answer)) await answer.body?.cancel();
    return answer !== null;
  };

  /** `false` when one of these accounts cannot be in a collection. */
  const permits = async (actors: readonly string[]): Promise<boolean> => {
    if (actors.includes(me) && !ownerAgrees) return false;
    const others = actors.filter((actor) => actor !== me);
    const refusing = async (asked: readonly string[]): Promise<string[]> => {
      const found = await profiles(asked);
      return asked.filter((_actor, i) => {
        const approval = found[i]?.featureApproval?.currentUser;
        return approval !== "automatic" && approval !== "manual";
      });
    };
    const unsure = await refusing(others);
    if (unsure.length === 0) return true;
    // The policy is newer than many of the kept profiles.
    const docs = await readActors(unsure, config);
    await Promise.all(docs.map((doc) => keepActor(doc)));
    return (await refusing(unsure)).length === 0;
  };

  /** The collections of an account, as its server gives them or gave them. */
  const listOf = async (
    actor: string,
  ): Promise<readonly RemoteCollection[]> => {
    const { list, isFresh, address } = await kept<RemoteCollection[]>(
      actor,
      "collections",
    );
    if (list && isFresh) return list;
    let from = address;
    if (from === null) {
      const [doc] = await readActors([actor], config);
      if (doc) await keepActor(doc);
      const named = doc?.featuredCollections;
      from = typeof named === "string" ? named : null;
      // It has none, or its server does not know them.
      if (doc && from === null) {
        await keep(actor, "collections", []);
        return [];
      }
    }
    const read = from ? await readCollections(actor, from, config) : null;
    // Who is in one is read when the owner opens it.
    const found = read?.map((collection) => ({ ...collection, items: [] }));
    if (found) await keep(actor, "collections", found);
    return found ?? list ?? [];
  };

  /** A collection with the accounts that agreed, as it is now or was last. */
  const openRemote = async (
    uri: string,
    fallback: RemoteCollection | null,
  ): Promise<CheckedCollection | null> => {
    const { list, isFresh } = await kept<CheckedCollection>(uri, "collection");
    if (list && isFresh) return list;
    const collection = await fetchCollection(uri, config);
    if (!collection) {
      return list ?? (fallback && { collection: fallback, agreed: [] });
    }
    const checked: CheckedCollection = {
      collection,
      agreed: await checkItems(collection, config),
    };
    await keep(uri, "collection", checked);
    return checked;
  };

  const getRemote = async (uri: string): Promise<BackendCollection | null> => {
    if (new URL(uri).host === new URL(me).host) return null;
    const mine = await read<{ items: FeaturedInView[] }>({ uri });
    const [featured] = mine?.items ?? [];
    const opened = await openRemote(uri, featured?.collection ?? null);
    if (!opened) return null;
    const { collection } = opened;
    const agreed = new Set(opened.agreed);
    const others = collection.items.filter(({ proof }) => agreed.has(proof));
    const actors = [
      collection.curator,
      ...others.map(({ actor }) => actor).filter((actor) => actor !== me),
    ];
    const hidden = new Set(
      (await relationships(actors)).flatMap(
        ({ actor, blocking, blockingServer }) =>
          blocking || blockingServer ? [actor] : [],
      ),
    );
    if (hidden.has(collection.curator)) return null;

    let found = await profiles(actors);
    const missing = actors.filter((_actor, i) => !found[i]);
    if (missing.length > 0) {
      const docs = await readActors(missing.slice(0, MAX_PROFILES), config);
      await Promise.all(docs.map((doc) => keepActor(doc, { listed: true })));
      if (docs.length > 0) found = await profiles(actors);
    }
    const profileOf = new Map(
      actors.map((actor, i) => [actor, found[i] ?? { actor }]),
    );
    const items = collection.items.flatMap(
      ({ actor, proof, createdAt }): BackendCollectionItem[] => {
        const isIn =
          actor === me ? !!featured : agreed.has(proof) && !hidden.has(actor);
        return isIn
          ? [
              {
                profile: actor === me ? null : profileOf.get(actor)!,
                state: "accepted",
                createdAt,
              },
            ]
          : [];
      },
    );
    return toRemote(
      collection,
      profileOf.get(collection.curator)!,
      items,
      items.length,
    );
  };

  return {
    async own({ offset, limit }, forOwner) {
      const all = (await read<{ items: OwnView[] }>({}))?.items ?? [];
      const shown = all.filter(({ discoverable }) => forOwner || discoverable);
      return {
        collections: shown
          .slice(offset, offset + limit)
          .map((collection) => toOwn(collection, forOwner)),
        hasMore: shown.length > offset + limit,
      };
    },

    async of(actor, { offset, limit }) {
      const shown = (await listOf(actor)).filter(
        ({ discoverable }) => discoverable,
      );
      const page = shown.slice(offset, offset + limit);
      if (page.length === 0) return { collections: [], hasMore: false };
      const [profile] = await profiles([actor]);
      return {
        // Who is in one is checked when the owner opens it.
        collections: page.map((collection) =>
          toRemote(collection, profile ?? { actor }, []),
        ),
        hasMore: shown.length > offset + limit,
      };
    },

    async withOwner({ offset, limit }) {
      const { items } = (await read<{ items: FeaturedInView[] }>({
        in: "1",
        offset: String(offset),
        limit: String(limit + 1),
      })) ?? { items: [] };
      return {
        collections: items
          .slice(0, limit)
          .flatMap(({ collection, curator, own, createdAt }) => {
            if (own) return [toOwn(own)];
            if (!collection) return [];
            const item = {
              profile: null,
              state: "accepted",
              createdAt,
            } as const;
            return [
              toRemote(
                collection,
                curator ?? { actor: collection.curator },
                [item],
                Math.max(collection.total, 1),
              ),
            ];
          }),
        hasMore: items.length > limit,
      };
    },

    async get(id, forOwner) {
      if (isOwnId(id)) {
        const collection = await read<OwnView>({ id });
        return collection && toOwn(collection, forOwner);
      }
      const uri = fromId(id);
      return uri && forOwner ? getRemote(uri) : null;
    },

    async create(settings, wanted) {
      const actors = wanted.map((actor) => actor ?? me);
      // First, because the rest can send a request for each account.
      if (actors.length > COLLECTION_LIMITS.items) return TOO_MANY_ITEMS;
      if (!(await permits(actors))) return NOT_ALLOWED;
      const answer = await write({
        action: "create",
        settings,
        actors,
        report: report(),
      });
      if (!answer) throw new Error("no collection to answer");
      return "refused" in answer
        ? answer
        : toOwn((await answer.json()) as OwnView);
    },

    async update(id, change) {
      const answer = await write({ action: "update", id, change });
      return answer && !("refused" in answer)
        ? toOwn((await answer.json()) as OwnView)
        : null;
    },

    delete: (id) => isDone({ action: "delete", id }),

    async add(id, wanted) {
      // First whether it is there, because the rest can ask another server.
      if (!isOwnId(id) || !(await read({ id }))) return null;
      const actor = wanted ?? me;
      if (!(await permits([actor]))) return NOT_ALLOWED;
      const answer = await write({ action: "add", id, actor });
      if (!answer || "refused" in answer) return answer;
      const item = (await answer.json()) as Omit<
        BackendCollectionItem,
        "profile"
      >;
      return { ...item, profile: wanted === null ? null : { actor } };
    },

    remove: (id, actor) => isDone({ action: "remove", id, actor: actor ?? me }),

    async leave(id) {
      const collection = isOwnId(id)
        ? (await read<OwnView>({ id }))?.uri
        : fromId(id);
      return collection ? isDone({ action: "leave", collection }) : false;
    },
  };
}

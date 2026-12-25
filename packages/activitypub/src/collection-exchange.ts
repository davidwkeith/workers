/**
 * The messages about collections of accounts (FEP-7aa9): what the owner does with
 * a collection and what other servers send about one. An account is in a
 * collection only after its own server agreed.
 *
 * It runs in the Durable Object, and reads another server only from the alarm.
 *
 * @see spec/packages/activitypub.md § Collections of accounts
 */

import {
  COLLECTION_LIMITS,
  type BackendCollectionSettings,
  type BackendRefusal,
} from "@dwk/mastodon-api";

import {
  actorIri,
  AS2_NS,
  featuredCollectionsIri,
  objectId,
  PUBLIC_AUDIENCE,
  sameOrigin,
  type ActivityObject,
  type ActorIris,
  type JsonValue,
} from "./as2.js";
import type {
  ClientCollections,
  FeaturedIn,
  OwnItem,
} from "./client-collections.js";
import {
  authorizationIri,
  authorizationsIri,
  buildAuthorization,
  buildCollectionObject,
  buildItem,
  collectionIri,
  isAddress,
  isCollectionObject,
  readCollection,
  requestPrefix,
  standalone,
  type OwnCollection,
} from "./featured-collections.js";

/** How many collections one alarm pass reads. */
const BATCH = 5;
/** Until then no other pass reads the same collection. */
const LEASE_MS = 60_000;
/** A curator who adds many accounts sends a message for each of them. */
const REFRESH_DELAY_MS = 30_000;

type Json = Record<string, JsonValue>;

/** What the actor's Durable Object does for this module. */
export interface ExchangeHost {
  readonly iris: () => ActorIris;
  /** Send to everyone in `to` and `cc`, and to the followers. */
  readonly announce: (activity: Json) => void;
  /** Send to the own inbox of one account. */
  readonly sendTo: (actor: string, activity: Json) => void;
  /** Take back what waits to be sent; `iri` is in each such activity. */
  readonly dropQueued: (
    iri: string,
    isOver: (activity: ActivityObject) => boolean,
  ) => void;
  /**
   * The document at an address: `null` when there is none or it is no JSON, and
   * `undefined` when its server does not answer now.
   */
  readonly read: (address: string) => Promise<Json | null | undefined>;
  /** The delay before the next try, or `null` after the last one. */
  readonly backoff: (attempts: number) => number | null;
}

/** The account in the item that an activity has as its `object`. */
const featuredObject = ({ object }: ActivityObject): string | undefined =>
  object && typeof object === "object" && !Array.isArray(object)
    ? objectId((object as Json).featuredObject)
    : undefined;

const refuse = (message: string): BackendRefusal => ({
  refused: 422,
  message: `Validation failed: ${message}`,
});

export const TOO_MANY_ITEMS = refuse(
  `A collection can have at most ${COLLECTION_LIMITS.items} accounts`,
);

export class CollectionExchange {
  readonly #store: ClientCollections;
  readonly #host: ExchangeHost;

  constructor(store: ClientCollections, host: ExchangeHost) {
    this.#store = store;
    this.#host = host;
  }

  // -- what anyone can read --------------------------------------------------

  /** The document at one of the public addresses, or `null`. */
  document(address: string): Json | null {
    const iris = this.#host.iris();
    const list = featuredCollectionsIri(iris);
    if (address === list) {
      const items = this.#store.all().map((each) => this.#object(each));
      return standalone({
        id: list,
        type: "Collection",
        totalItems: items.length,
        items,
      });
    }
    if (address.startsWith(`${list}/`)) {
      const [id = "", kind, itemId, ...rest] = address
        .slice(list.length + 1)
        .split("/");
      const collection = this.#store.get(id);
      if (!collection || rest.length > 0) return null;
      if (kind === undefined) return standalone(this.#object(collection));
      const item =
        kind === "items" &&
        this.#store
          .agreed(collection.id)
          .find((each) => String(each.id) === itemId);
      return item ? standalone(buildItem(iris, collection.id, item)) : null;
    }
    const start = `${authorizationsIri(iris)}/`;
    const row = address.startsWith(start)
      ? this.#store.byAuthorization(address.slice(start.length))
      : undefined;
    return row
      ? standalone(buildAuthorization(iris, row.token, row.collection))
      : null;
  }

  #object(collection: OwnCollection): Json {
    const iris = this.#host.iris();
    return buildCollectionObject(
      iris,
      collection,
      this.#store.agreed(collection.id),
      iris.id,
    );
  }

  // -- what the owner does ---------------------------------------------------

  /** Make a collection with these accounts, or say why not. */
  create(
    settings: BackendCollectionSettings,
    actors: readonly string[],
  ): OwnCollection | BackendRefusal {
    if (actors.length > COLLECTION_LIMITS.items) return TOO_MANY_ITEMS;
    const collection = this.#store.create(settings);
    if (!collection) {
      return refuse(
        `You can have at most ${COLLECTION_LIMITS.collections} collections`,
      );
    }
    const me = this.#host.iris().id;
    // First the owner, who is in the first version that goes out.
    if (actors.includes(me)) this.#addOwner(collection);
    this.#announce("Add", collection, {
      object: this.#object(collection),
      target: featuredCollectionsIri(this.#host.iris()),
    });
    for (const actor of actors) {
      if (actor !== me) this.#askAccount(collection, actor);
    }
    return collection;
  }

  update(
    collection: OwnCollection,
    change: Partial<BackendCollectionSettings>,
  ): OwnCollection {
    const changed = this.#store.update(collection, change);
    const address = this.#address(collection);
    this.#host.dropQueued(
      address,
      ({ type, object }) => type === "Update" && objectId(object) === address,
    );
    this.#announce("Update", changed, { object: this.#object(changed) });
    return changed;
  }

  delete(collection: OwnCollection): void {
    const address = this.#address(collection);
    // Not a `Remove`: an account that was taken out before gets nothing else.
    this.#host.dropQueued(address, ({ type }) =>
      ["Add", "Update", "FeatureRequest"].includes(type ?? ""),
    );
    const gone = {
      object: address,
      target: featuredCollectionsIri(this.#host.iris()),
    };
    this.#announce("Remove", collection, gone);
    for (const { actor, state } of this.#store.items(collection.id)) {
      if (state === "pending") this.#tellOne("Remove", actor, gone);
    }
    this.#forgetOwner(collection.id);
    this.#store.delete(collection.id);
  }

  add(collection: OwnCollection, actor: string): OwnItem | BackendRefusal {
    const known = this.#store.item(collection.id, actor);
    if (known) {
      return refuse(
        known.state === "pending" || known.state === "accepted"
          ? "Account is in this collection already"
          : "Account does not want to be in this collection",
      );
    }
    if (this.#store.items(collection.id).length >= COLLECTION_LIMITS.items) {
      return TOO_MANY_ITEMS;
    }
    if (actor !== this.#host.iris().id) {
      return this.#askAccount(collection, actor);
    }
    const item = this.#addOwner(collection);
    this.#announceItem(item);
    return item;
  }

  /**
   * Take an account out. `false` when it is not in the collection. One that
   * `isGone` gets no message.
   */
  remove(collection: number, actor: string, isGone = false): boolean {
    const item = this.#store.item(collection, actor);
    if (!item || (item.state !== "pending" && item.state !== "accepted")) {
      return false;
    }
    this.#store.deleteItem(item.id);
    if (actor === this.#host.iris().id) this.#forgetOwner(collection);
    this.#tellItemGone(item, isGone);
    return true;
  }

  /** The owner does not want to be in this collection, also not later. */
  leave(collection: string): boolean {
    const row = this.#store.inCollection(collection);
    if (row?.state !== "accepted") return false;
    const iris = this.#host.iris();
    if (row.curator === iris.id) {
      const id = Number(
        collection.slice(featuredCollectionsIri(iris).length + 1),
      );
      return this.remove(id, iris.id);
    }
    this.#withdraw(row);
    return true;
  }

  #address({ id }: Pick<OwnCollection, "id">): string {
    return collectionIri(this.#host.iris(), id);
  }

  #askAccount(collection: OwnCollection, actor: string): OwnItem {
    const iris = this.#host.iris();
    const request = requestPrefix(iris) + crypto.randomUUID();
    const item = this.#store.addItem(collection.id, actor, { request });
    this.#host.sendTo(
      actor,
      standalone({
        id: request,
        type: "FeatureRequest",
        actor: iris.id,
        to: [actor],
        object: actor,
        instrument: this.#address(collection),
      }),
    );
    return item;
  }

  /** The owner agrees to be in an own collection at once. */
  #addOwner(collection: OwnCollection): OwnItem {
    const iris = this.#host.iris();
    const token = this.#store.addOwn(this.#address(collection), iris.id);
    return this.#store.addItem(collection.id, iris.id, {
      proof: authorizationIri(iris, token),
    });
  }

  #forgetOwner(collection: number): void {
    const row = this.#store.inCollection(this.#address({ id: collection }));
    if (row) this.#store.forget(row.id);
  }

  #announceItem(item: OwnItem): void {
    const { proof, collection } = item;
    if (!proof) return;
    this.#announce(
      "Add",
      { id: collection },
      {
        object: buildItem(this.#host.iris(), collection, { ...item, proof }),
        target: this.#address({ id: collection }),
      },
    );
  }

  /** An item is not in its collection any more: tell who knows that it was. */
  #tellItemGone(item: OwnItem, isGone = false): void {
    const { actor, collection, request, state } = item;
    const target = this.#address({ id: collection });
    const object = `${target}/items/${item.id}`;
    this.#host.dropQueued(
      target,
      (queued) => queued.id === request || objectId(queued.object) === object,
    );
    if (state === "accepted") {
      const told = isGone ? undefined : actor;
      this.#announce("Remove", { id: collection }, { object, target }, told);
    } else if (!isGone) {
      // Nobody else may learn that this account was asked.
      this.#tellOne("Remove", actor, { object, target });
    }
  }

  /** Tell everyone who can have the collection: followers and its accounts. */
  #announce(
    type: "Add" | "Update" | "Remove",
    collection: Pick<OwnCollection, "id">,
    fields: Json,
    /** An account that was in it until now. */
    alsoTo?: string,
  ): void {
    const { id, followers } = this.#host.iris();
    const actors = this.#store.agreed(collection.id).map(({ actor }) => actor);
    const cc = new Set([...actors, ...(alsoTo ? [alsoTo] : [])]);
    cc.delete(id);
    this.#host.announce(
      standalone({
        id: `${id}#collections/${crypto.randomUUID()}`,
        type,
        actor: id,
        to: [PUBLIC_AUDIENCE],
        cc: [followers, ...cc],
        ...fields,
      }),
    );
  }

  #tellOne(type: string, actor: string, fields: Json): void {
    const { id } = this.#host.iris();
    this.#host.sendTo(actor, {
      "@context": AS2_NS,
      id: `${id}#collections/${crypto.randomUUID()}`,
      type,
      actor: id,
      to: [actor],
      ...fields,
    });
  }

  /** Take the agreement back, and tell the curator. */
  #withdraw({ id, token, collection, curator }: FeaturedIn): void {
    const iris = this.#host.iris();
    this.#store.revoke(id);
    const authorization = buildAuthorization(iris, token, collection);
    // An `Accept` that still waits would come after this.
    this.#host.dropQueued(
      authorizationIri(iris, token),
      ({ type }) => type === "Accept",
    );
    this.#host.sendTo(
      curator,
      standalone({
        id: `${authorizationIri(iris, token)}#delete`,
        type: "Delete",
        actor: iris.id,
        to: [curator],
        object: authorization,
      }),
    );
  }

  // -- what other servers send -----------------------------------------------

  /**
   * A `FeatureRequest`: a curator wants the owner in a collection. Mastodon sends
   * it without an `actor`, so `curator` can be the account that signed it.
   * `isWelcome` is whether the policy of the owner permits this curator.
   */
  onRequest(
    { id, object, instrument }: ActivityObject,
    curator: string,
    isWelcome: boolean,
  ): void {
    const collection = objectId(instrument);
    if (
      objectId(object) !== this.#host.iris().id ||
      !isAddress(id) ||
      !isAddress(collection) ||
      !sameOrigin(id, curator) ||
      !sameOrigin(collection, curator)
    ) {
      return;
    }
    const row = this.#store.inCollection(collection);
    if (row && row.state !== "asked" && row.curator !== curator) return;
    if (row?.state === "accepted") {
      this.#answer("Accept", curator, id, row.token);
    } else if (
      row?.state === "revoked" ||
      !isWelcome ||
      !this.#store.ask(collection, curator, id)
    ) {
      this.#answer("Reject", curator, id);
    }
  }

  #answer(
    type: "Accept" | "Reject",
    curator: string,
    request: string,
    token?: string,
  ): void {
    const iris = this.#host.iris();
    this.#host.sendTo(
      curator,
      standalone({
        id: `${iris.id}#${type.toLowerCase()}s/${crypto.randomUUID()}`,
        type,
        actor: iris.id,
        to: [curator],
        object: request,
        ...(token === undefined
          ? {}
          : { result: authorizationIri(iris, token) }),
      }),
    );
  }

  /**
   * The `Accept` or `Reject` of a request of the owner. `false` when it answers
   * something else, like a follow.
   */
  onAnswer(activity: ActivityObject): boolean {
    const request = objectId(activity.object);
    if (!request?.startsWith(requestPrefix(this.#host.iris()))) return false;
    const item = this.#store.itemByRequest(request);
    if (!item || item.actor !== actorIri(activity.actor)) return true;
    if (activity.type === "Accept") {
      const proof = objectId([activity.result ?? []].flat()[0] as JsonValue);
      if (
        item.state === "pending" &&
        isAddress(proof) &&
        sameOrigin(proof, item.actor)
      ) {
        this.#store.setItem(item.id, "accepted", proof);
        this.#announceItem({ ...item, state: "accepted", proof });
      }
    } else if (item.state === "pending") {
      this.#store.setItem(item.id, "rejected", null);
    } else if (item.state === "accepted") {
      this.#store.setItem(item.id, "revoked", null);
      this.#tellItemGone(item);
    }
    return true;
  }

  /**
   * An `Add`, `Remove` or `Update` of a collection or its items. When it is about
   * one that has the owner, the alarm reads that again. `false` when it is about
   * something else.
   */
  onChange(activity: ActivityObject): boolean {
    const author = actorIri(activity.actor);
    const object = objectId(activity.object);
    const row = [object, objectId(activity.target)]
      .flatMap((iri) => (iri ? (this.#store.inCollection(iri) ?? []) : []))
      .find(({ curator, state }) => curator === author && state !== "revoked");
    if (!row) return isCollectionObject(activity.object);
    if (
      activity.type === "Remove" &&
      object !== undefined &&
      (object === row.collection || object === row.item)
    ) {
      this.#store.forget(row.id);
      return true;
    }
    if (activity.type === "Remove") {
      // It does not say whose item that was, and can come before its `Add`.
      this.#store.doubt(row.id);
    } else if (object && featuredObject(activity) === this.#host.iris().id) {
      this.#store.setFeaturedItem(row.id, object);
    }
    this.#store.refresh(row.collection, Date.now() + REFRESH_DELAY_MS);
    return true;
  }

  /** A `Delete` by `deleter`, of an agreement or of the account itself. */
  onDelete(object: string, deleter: string): void {
    if (object === deleter) {
      this.part((actor) => actor === deleter, true);
      return;
    }
    const item = this.#store.itemByProof(object);
    if (item?.actor !== deleter) return;
    this.#store.setItem(item.id, "revoked", null);
    this.#tellItemGone(item);
  }

  /**
   * The owner blocks these accounts: end it both ways, and keep nothing that
   * takes the room of others. A blocked account cannot ask again. With `isGone`,
   * the accounts are not there any more, so they get no message.
   */
  part(isOne: (actor: string) => boolean, isGone = false): void {
    const me = this.#host.iris().id;
    for (const { collection, actor } of this.#store.itemsOf(isOne)) {
      if (actor !== me) this.remove(collection, actor, isGone);
    }
    for (const row of this.#store.featuredBy(isOne)) {
      if (row.curator === me) continue;
      if (row.state === "accepted" && !isGone) this.#withdraw(row);
      this.#store.forget(row.id);
    }
  }

  /**
   * Read the collections that wait for it. One that asked for the owner must be
   * there, and by the account that asked. Returns how many it looked at.
   */
  async process(): Promise<number> {
    const due = this.#store.due(BATCH);
    for (const row of due) {
      const lease = Date.now() + LEASE_MS;
      this.#store.retry(row.id, row.attempts, lease);
      const doc = await this.#host.read(row.collection);
      const now = this.#store.inCollection(row.collection);
      // Something else happened with it during the request.
      if (
        now?.id !== row.id ||
        now.state !== row.state ||
        now.request !== row.request
      ) {
        continue;
      }
      if (doc === undefined) {
        const delay = this.#host.backoff(row.attempts);
        if (delay !== null) {
          this.#store.retry(row.id, row.attempts + 1, Date.now() + delay);
        } else if (row.state === "asked") {
          this.#store.forget(row.id);
        } else {
          this.#store.retry(row.id, 0, null);
        }
        continue;
      }
      const collection = readCollection(doc);
      const me = this.#host.iris().id;
      const mine = collection?.items.find(({ actor }) => actor === me) ?? null;
      // An owner who was in it, by its server or by an `Add`, and is not now. The
      // `Add` alone is not enough: the document can be older than that.
      const isOver =
        !mine && (now.isListed || (now.item !== null && now.isInDoubt));
      const isTheirs =
        collection?.uri === row.collection &&
        collection.curator === row.curator;
      if (!collection || !isTheirs || isOver) {
        if (row.state === "asked") {
          this.#answer("Reject", row.curator, row.request);
        }
        this.#store.forget(row.id);
        continue;
      }
      this.#store.keep(row.id, collection, mine, lease);
      if (row.state === "asked") {
        this.#answer("Accept", row.curator, row.request, row.token);
      }
    }
    return due.length;
  }
}

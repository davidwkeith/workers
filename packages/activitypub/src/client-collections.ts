/**
 * The collections of accounts in the actor's Durable Object: those of the owner,
 * and those of others that have the owner. This is only their storage; `object.ts`
 * sends and receives the messages.
 *
 * @see spec/packages/activitypub.md § Collections of accounts
 */

import {
  COLLECTION_LIMITS,
  type BackendCollectionItemState,
  type BackendCollectionSettings,
} from "@dwk/mastodon-api";

import type {
  AgreedItem,
  OwnCollection,
  RemoteCollection,
} from "./featured-collections.js";

/**
 * Most collections of others that can have the owner. Each one is kept, so
 * without a limit one peer could fill the storage.
 */
const MAX_FEATURED_IN = 1000;
/** Most of these from one server, so that it cannot lock the others out. */
const MAX_FEATURED_IN_BY_SERVER = 200;
/** Most of these from one account: twice what an account can have on Mastodon. */
const MAX_FEATURED_IN_BY_CURATOR = 20;

/** One account in a collection of the owner. */
export interface OwnItem {
  readonly id: number;
  readonly collection: number;
  readonly actor: string;
  readonly state: BackendCollectionItemState;
  /** The id of our request, which the answer names. */
  readonly request: string | null;
  /** The address where the account says that it agrees. */
  readonly proof: string | null;
  readonly createdAt: number;
}

/**
 * A collection that has the owner, or wants to. `asked` waits until its server
 * shows it; `revoked` stays, so that its curator cannot ask again.
 */
export interface FeaturedIn {
  readonly id: number;
  /**
   * The end of the address of the owner's agreement. It is random, so that nobody
   * can find out which collections have the owner by a count.
   */
  readonly token: string;
  readonly collection: string;
  readonly curator: string;
  /** The id of the request; empty in a collection of the owner. */
  readonly request: string;
  readonly state: "asked" | "accepted" | "revoked";
  /** The collection as it was read last. */
  readonly doc: RemoteCollection | null;
  /** Its server showed the owner in it. */
  readonly isListed: boolean;
  /** The address of the owner's item in it, when that is known. */
  readonly item: string | null;
  /** Its curator took an item out since it was read, and maybe the owner's. */
  readonly isInDoubt: boolean;
  readonly attempts: number;
  readonly createdAt: number;
}

type CollectionRow = {
  id: number;
  name: string;
  description: string;
  language: string | null;
  tag: string | null;
  sensitive: number;
  discoverable: number;
  created_at: number;
  updated_at: number;
};

type ItemRow = {
  id: number;
  collection: number;
  actor: string;
  state: string;
  request: string | null;
  proof: string | null;
  created_at: number;
};

type FeaturedInRow = {
  id: number;
  token: string;
  collection: string;
  curator: string;
  request: string;
  state: string;
  json: string | null;
  listed: number;
  item: string | null;
  in_doubt: number;
  attempts: number;
  created_at: number;
};

const toCollection = (row: CollectionRow): OwnCollection => ({
  id: row.id,
  name: row.name,
  description: row.description,
  language: row.language,
  tag: row.tag,
  sensitive: row.sensitive === 1,
  discoverable: row.discoverable === 1,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toItem = ({ created_at, ...row }: ItemRow): OwnItem => ({
  ...row,
  state: row.state as OwnItem["state"],
  createdAt: created_at,
});

const toFeaturedIn = (row: FeaturedInRow): FeaturedIn => ({
  id: row.id,
  token: row.token,
  collection: row.collection,
  curator: row.curator,
  request: row.request,
  state: row.state as FeaturedIn["state"],
  doc: row.json === null ? null : (JSON.parse(row.json) as RemoteCollection),
  isListed: row.listed === 1,
  item: row.item,
  isInDoubt: row.in_doubt === 1,
  attempts: row.attempts,
  createdAt: row.created_at,
});

export class ClientCollections {
  readonly #sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
    // `AUTOINCREMENT`, because the ids are in addresses: a new row must not get
    // the address of a deleted one.
    sql.exec(
      `CREATE TABLE IF NOT EXISTS client_collection (
         id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
         description TEXT NOT NULL, language TEXT, tag TEXT,
         sensitive INTEGER NOT NULL, discoverable INTEGER NOT NULL,
         created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS client_collection_item (
         id INTEGER PRIMARY KEY AUTOINCREMENT, collection INTEGER NOT NULL,
         actor TEXT NOT NULL, state TEXT NOT NULL, request TEXT, proof TEXT,
         created_at INTEGER NOT NULL, UNIQUE (collection, actor))`,
    );
    // `next_at` is when the alarm reads the collection from its server; NULL
    // when nothing is to do.
    sql.exec(
      `CREATE TABLE IF NOT EXISTS featured_in (
         id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL UNIQUE,
         collection TEXT NOT NULL UNIQUE,
         curator TEXT NOT NULL, request TEXT NOT NULL, state TEXT NOT NULL,
         json TEXT, listed INTEGER NOT NULL DEFAULT 0, item TEXT,
         in_doubt INTEGER NOT NULL DEFAULT 0,
         attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER,
         created_at INTEGER NOT NULL)`,
    );
    sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_featured_in_next
         ON featured_in (next_at)`,
    );
  }

  // -- collections of the owner ----------------------------------------------

  /** The latest first. */
  all(): OwnCollection[] {
    return this.#sql
      .exec<CollectionRow>(`SELECT * FROM client_collection ORDER BY id DESC`)
      .toArray()
      .map(toCollection);
  }

  get(id: string | number): OwnCollection | null {
    if (!/^[1-9]\d{0,14}$/.test(String(id))) return null;
    const [row] = this.#sql
      .exec<CollectionRow>(`SELECT * FROM client_collection WHERE id = ?`, id)
      .toArray();
    return row ? toCollection(row) : null;
  }

  /** `null` when there are as many as the owner can have. */
  create(settings: BackendCollectionSettings): OwnCollection | null {
    if (this.all().length >= COLLECTION_LIMITS.collections) return null;
    const now = Date.now();
    const row = this.#sql
      .exec<CollectionRow>(
        `INSERT INTO client_collection (name, description, language, tag,
           sensitive, discoverable, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        settings.name,
        settings.description,
        settings.language,
        settings.tag,
        settings.sensitive ? 1 : 0,
        settings.discoverable ? 1 : 0,
        now,
        now,
      )
      .one();
    return toCollection(row);
  }

  update(
    collection: OwnCollection,
    change: Partial<BackendCollectionSettings>,
  ): OwnCollection {
    const changed = { ...collection, ...change, updatedAt: Date.now() };
    this.#sql.exec(
      `UPDATE client_collection SET name = ?, description = ?, language = ?,
         tag = ?, sensitive = ?, discoverable = ?, updated_at = ? WHERE id = ?`,
      changed.name,
      changed.description,
      changed.language,
      changed.tag,
      changed.sensitive ? 1 : 0,
      changed.discoverable ? 1 : 0,
      changed.updatedAt,
      collection.id,
    );
    return changed;
  }

  delete(id: number): void {
    this.#sql.exec(
      `DELETE FROM client_collection_item WHERE collection = ?`,
      id,
    );
    this.#sql.exec(`DELETE FROM client_collection WHERE id = ?`, id);
  }

  // -- their accounts --------------------------------------------------------

  #items(where: string, ...bound: (string | number)[]): OwnItem[] {
    return this.#sql
      .exec<ItemRow>(
        `SELECT * FROM client_collection_item WHERE ${where} ORDER BY id`,
        ...bound,
      )
      .toArray()
      .map(toItem);
  }

  /** The accounts that are in it or still have to agree, the first one first. */
  items(collection: number): OwnItem[] {
    return this.#items(
      `collection = ? AND state IN ('pending', 'accepted')`,
      collection,
    );
  }

  /** Those that everyone can see. */
  agreed(collection: number): AgreedItem[] {
    return this.items(collection).flatMap(({ state, proof, ...item }) =>
      state === "accepted" && proof ? [{ ...item, proof }] : [],
    );
  }

  /** Also one that said no. */
  item(collection: number, actor: string): OwnItem | undefined {
    return this.#items(`collection = ? AND actor = ?`, collection, actor)[0];
  }

  itemByRequest(request: string): OwnItem | undefined {
    return this.#items(`request = ?`, request)[0];
  }

  itemByProof(proof: string): OwnItem | undefined {
    return this.#items(`proof = ?`, proof)[0];
  }

  /** The items of these accounts in all collections of the owner. */
  itemsOf(isOne: (actor: string) => boolean): OwnItem[] {
    return this.#items(`1`).filter(({ actor }) => isOne(actor));
  }

  addItem(
    collection: number,
    actor: string,
    /** The id of the request, or the address of the agreement. */
    answer: { readonly request: string } | { readonly proof: string },
  ): OwnItem {
    const row = this.#sql
      .exec<ItemRow>(
        `INSERT INTO client_collection_item (collection, actor, state, request,
           proof, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
        collection,
        actor,
        "proof" in answer ? "accepted" : "pending",
        "request" in answer ? answer.request : null,
        "proof" in answer ? answer.proof : null,
        Date.now(),
      )
      .one();
    return toItem(row);
  }

  setItem(id: number, state: OwnItem["state"], proof: string | null): void {
    this.#sql.exec(
      `UPDATE client_collection_item SET state = ?, proof = ? WHERE id = ?`,
      state,
      proof,
      id,
    );
  }

  deleteItem(id: number): void {
    this.#sql.exec(`DELETE FROM client_collection_item WHERE id = ?`, id);
  }

  // -- collections that have the owner ---------------------------------------

  #featuredIn(where: string, ...bound: (string | number)[]): FeaturedIn[] {
    return this.#sql
      .exec<FeaturedInRow>(
        `SELECT id, token, collection, curator, request, state, json, listed,
                item, in_doubt, attempts, created_at FROM featured_in WHERE ${where}`,
        ...bound,
      )
      .toArray()
      .map(toFeaturedIn);
  }

  /** Those that the owner is in, the latest first. */
  accepted({ offset, limit }: { offset: number; limit: number }): FeaturedIn[] {
    return this.#featuredIn(
      `state = 'accepted' ORDER BY id DESC LIMIT ? OFFSET ?`,
      limit,
      offset,
    );
  }

  inCollection(collection: string): FeaturedIn | undefined {
    return this.#featuredIn(`collection = ?`, collection)[0];
  }

  byAuthorization(token: string): FeaturedIn | undefined {
    return this.#featuredIn(`token = ? AND state = 'accepted'`, token)[0];
  }

  /** Those of these curators, also the revoked ones. */
  featuredBy(isOne: (curator: string) => boolean): FeaturedIn[] {
    return this.#sql
      .exec<{ collection: string; curator: string }>(
        `SELECT collection, curator FROM featured_in`,
      )
      .toArray()
      .flatMap(({ collection, curator }) =>
        isOne(curator) ? (this.inCollection(collection) ?? []) : [],
      );
  }

  /** The owner is in this collection of their own. Returns the token. */
  addOwn(collection: string, me: string): string {
    const token = crypto.randomUUID();
    this.#sql.exec(
      `INSERT INTO featured_in (token, collection, curator, request, state,
         listed, created_at) VALUES (?, ?, ?, '', 'accepted', 1, ?)`,
      token,
      collection,
      me,
      Date.now(),
    );
    return token;
  }

  /**
   * Keep a request until the alarm looked at the collection. `false` when there
   * are too many: of all servers, of this one or of this account. A request that
   * waits gives way to a newer one, because nobody checked yet whose collection it
   * is.
   */
  ask(collection: string, curator: string, request: string): boolean {
    const { n, by_server, by_curator } = this.#sql
      .exec<{ n: number; by_server: number; by_curator: number }>(
        `SELECT COUNT(*) AS n,
                COUNT(CASE WHEN instr(curator, ?) = 1 THEN 1 END) AS by_server,
                COUNT(CASE WHEN curator = ? THEN 1 END) AS by_curator
           FROM featured_in`,
        `${new URL(curator).origin}/`,
        curator,
      )
      .one();
    const isFull =
      n >= MAX_FEATURED_IN ||
      by_server >= MAX_FEATURED_IN_BY_SERVER ||
      by_curator >= MAX_FEATURED_IN_BY_CURATOR;
    if (isFull && !this.inCollection(collection)) return false;
    const now = Date.now();
    this.#sql.exec(
      `INSERT INTO featured_in (token, collection, curator, request, state,
         next_at, created_at) VALUES (?, ?, ?, ?, 'asked', ?, ?)
         ON CONFLICT(collection) DO UPDATE SET curator = excluded.curator,
           request = excluded.request, attempts = 0, next_at = excluded.next_at
           WHERE state = 'asked'`,
      crypto.randomUUID(),
      collection,
      curator,
      request,
      now,
      now,
    );
    return true;
  }

  /** The curator says that this is the owner's item. */
  setFeaturedItem(id: number, item: string): void {
    this.#sql.exec(`UPDATE featured_in SET item = ? WHERE id = ?`, item, id);
  }

  doubt(id: number): void {
    this.#sql.exec(`UPDATE featured_in SET in_doubt = 1 WHERE id = ?`, id);
  }

  /** Read the collection again at `at`, or before when that is due. */
  refresh(collection: string, at: number): void {
    this.#sql.exec(
      `UPDATE featured_in SET next_at = MIN(COALESCE(next_at, ?1), ?1)
         WHERE collection = ?2 AND state != 'revoked'`,
      at,
      collection,
    );
  }

  due(limit: number): FeaturedIn[] {
    return this.#featuredIn(
      `next_at <= ? ORDER BY next_at LIMIT ?`,
      Date.now(),
      limit,
    );
  }

  /**
   * The alarm read the collection, and the owner agrees to be in it. `item` is the
   * owner's item, or `null` when it is not there yet. `leasedTo` is
   * what `retry` set before; a message that came since then asks to read it again.
   */
  keep(
    id: number,
    doc: RemoteCollection,
    item: { readonly id?: string } | null,
    leasedTo: number,
  ): void {
    this.#sql.exec(
      `UPDATE featured_in SET state = 'accepted', json = ?, listed = ?,
         item = COALESCE(?, item), in_doubt = 0, attempts = 0, next_at = NULLIF(next_at, ?) WHERE id = ?`,
      JSON.stringify(doc),
      item ? 1 : 0,
      item?.id ?? null,
      leasedTo,
      id,
    );
  }

  /** Try again at `at`; `null` is not any more. */
  retry(id: number, attempts: number, at: number | null): void {
    this.#sql.exec(
      `UPDATE featured_in SET attempts = ?, next_at = ? WHERE id = ?`,
      attempts,
      at,
      id,
    );
  }

  revoke(id: number): void {
    this.#sql.exec(
      `UPDATE featured_in SET state = 'revoked', json = NULL, next_at = NULL
         WHERE id = ?`,
      id,
    );
  }

  forget(id: number): void {
    this.#sql.exec(`DELETE FROM featured_in WHERE id = ?`, id);
  }
}

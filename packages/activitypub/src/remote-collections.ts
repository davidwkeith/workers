/**
 * The collections of an account on another server, as that server gives them to
 * anyone. For the owner's Mastodon app. Like `remote-list.ts`, it reads what a
 * stranger wrote with a limit on everything, in the front door and never in the
 * Durable Object.
 *
 * That an account is in a collection counts only when the account's own server
 * says that it agreed.
 *
 * @see spec/packages/activitypub.md § Collections of accounts
 */

import { sameOrigin } from "./as2.js";
import type { ResolvedConfig } from "./config.js";
import {
  isAuthorization,
  isCollectionObject,
  readCollection,
  type RemoteCollection,
  type RemoteItem,
} from "./featured-collections.js";
import { isAccountAddress, within } from "./remote-list.js";
import { fetchDocument } from "./remote-object.js";

/** Most documents of one list: the list, its pages and the collections. */
const MAX_DOCUMENTS = 15;
/** Most collections of one account that are read. */
const MAX_COLLECTIONS = 50;
/**
 * Most accounts of one collection that are checked, each with one request. It is
 * the most that Mastodon puts in a collection.
 */
const MAX_CHECKS = 25;
/** Longest time for the list, for one collection, and for its accounts. */
const TIMEOUT_MS = 8_000;

/** A collection as it is kept: with the accounts that were checked. */
export interface CheckedCollection {
  readonly collection: RemoteCollection;
  /** The addresses of the agreements that hold. */
  readonly agreed: readonly string[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/**
 * The collections in the list at `address` that `curator` shows, in the order of
 * the server. `null` when it cannot be read.
 */
export async function readCollections(
  curator: string,
  address: string,
  config: ResolvedConfig,
): Promise<readonly RemoteCollection[] | null> {
  const deadline = Date.now() + TIMEOUT_MS;
  let left = MAX_DOCUMENTS;
  const read = async (url: string) => {
    const timeoutMs = deadline - Date.now();
    if (left <= 0 || timeoutMs <= 0 || !sameOrigin(url, curator)) return null;
    left -= 1;
    const page = await within(
      timeoutMs,
      fetchDocument(url, config, { timeoutMs }),
    );
    return page && sameOrigin(page.url, curator) ? page.doc : null;
  };

  const list = await read(address);
  if (!list) return null;
  const entries: unknown[] = [];
  const seen = new Set([address]);
  let page: Record<string, unknown> | null = list;
  while (page && entries.length < MAX_COLLECTIONS) {
    entries.push(...[page.orderedItems ?? page.items ?? []].flat());
    // Only the list itself leads to a first page, which can be inside it.
    const next: unknown = page.next ?? (page === list ? list.first : undefined);
    if (isObject(next)) {
      page = next;
    } else if (typeof next === "string" && !seen.has(next)) {
      seen.add(next);
      page = await read(next);
    } else {
      page = null;
    }
  }

  const collections = await Promise.all(
    entries.slice(0, MAX_COLLECTIONS).map(async (entry) => {
      const doc = isCollectionObject(entry)
        ? entry
        : typeof entry === "string"
          ? await read(entry)
          : null;
      const collection = readCollection(doc);
      return collection?.curator === curator ? collection : null;
    }),
  );
  return collections.filter((each) => each !== null);
}

/** The collection at `address`, from the server that owns it. */
export async function fetchCollection(
  address: string,
  config: ResolvedConfig,
): Promise<RemoteCollection | null> {
  const page = await within(
    TIMEOUT_MS,
    fetchDocument(address, config, { timeoutMs: TIMEOUT_MS }),
  );
  if (!page || !sameOrigin(page.url, address)) return null;
  const collection = readCollection(page.doc);
  return collection?.uri === address ? collection : null;
}

/**
 * Ask the server of each account whether the account agreed, and return the
 * agreements that hold. Not for the owner: nobody has to ask for that one.
 */
export async function checkItems(
  { uri, items }: RemoteCollection,
  config: ResolvedConfig,
): Promise<readonly string[]> {
  const { host } = new URL(config.baseUrl);
  const agreed = new Set<string>();
  const canAsk = ({ actor }: RemoteItem): boolean =>
    isAccountAddress(actor) &&
    // A Worker cannot fetch its own hostname.
    new URL(actor).host !== host;
  await within(
    TIMEOUT_MS,
    Promise.all(
      items
        .filter(canAsk)
        .slice(0, MAX_CHECKS)
        .map(async (item) => {
          const answer = await fetchDocument(item.proof, config, {
            timeoutMs: TIMEOUT_MS,
          });
          if (
            answer &&
            sameOrigin(answer.url, item.proof) &&
            isAuthorization(answer.doc, item, uri)
          ) {
            agreed.add(item.proof);
          }
        }),
    ),
  );
  return [...agreed];
}

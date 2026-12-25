/**
 * The followers of an account on another server, or the accounts it follows, as
 * that server lists them in public (ActivityPub § 5.3 and 5.4). For the owner's
 * Mastodon app, which shows them page by page.
 *
 * The list is what a stranger wrote: every request goes through `safeFetch`,
 * every page must be on the origin of the account, and one call reads a few
 * pages at most. It is not proof that anyone follows anyone. Runs in the front
 * door, never in the Durable Object.
 *
 * @see spec/packages/activitypub.md § Followers of other accounts
 */

import { objectId, sameOrigin, type JsonValue } from "./as2.js";
import type { ResolvedConfig } from "./config.js";
import { assertPublicHttpsTarget } from "./delivery.js";
import { fetchDocument, hasId, isActorDocument } from "./remote-object.js";

/** Most documents that one call reads: the collection and four pages. */
const MAX_DOCUMENTS = 5;
/** Longest time for one call, and for the profiles of one page of the app. */
const LIST_TIMEOUT_MS = 8_000;
const PROFILES_TIMEOUT_MS = 5_000;
/** Most accounts that are read of one list, and the longest address of one. */
const MAX_MEMBERS = 1_000;
const MAX_ADDRESS_LENGTH = 512;
/** What the Durable Object accepts for an actor document. */
const MAX_ACTOR_BYTES = 128 * 1024;

/** What was read of a list so far. */
export interface RemoteList {
  /** Actor IRIs, in the order of the server. */
  readonly members: readonly string[];
  /** The page to read next; `null` at the end. */
  readonly next: string | null;
  /** For so many members, from the start, the profile was looked up. */
  readonly lookedUp: number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** An address that can be an account, and that is safe to open later. */
export function isAccountAddress(value: string | undefined): value is string {
  if (!value || value.length > MAX_ADDRESS_LENGTH) return false;
  try {
    assertPublicHttpsTarget(value);
    return true;
  } catch {
    return false;
  }
}

/** The members in a collection or in one page of it. */
function membersOf(doc: Record<string, unknown>): string[] {
  const items = doc.orderedItems ?? doc.items ?? [];
  return (Array.isArray(items) ? items : [items])
    .map((item) => objectId(item as JsonValue))
    .filter(isAccountAddress);
}

/**
 * Read on in the list at `address` until it has `wanted` members, or to the end
 * or a limit. `known` is what earlier calls read. `null` when nothing could be
 * read: the server hides the list, or does not answer.
 */
export async function readRemoteList(
  actor: string,
  address: string,
  known: RemoteList | null,
  wanted: number,
  config: ResolvedConfig,
): Promise<RemoteList | null> {
  const deadline = Date.now() + LIST_TIMEOUT_MS;
  const members = new Set(known?.members);
  let next: string | null = known ? known.next : address;
  let read = 0;
  while (next !== null && read < MAX_DOCUMENTS && members.size < wanted) {
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0 || !sameOrigin(next, actor)) break;
    const page = await within(
      timeoutMs,
      fetchDocument(next, config, { timeoutMs }),
    );
    if (!page || !sameOrigin(page.url, actor)) break;
    read += 1;
    // Only the collection itself leads to a first page, which can be inside it.
    // A page names the first one too, and that would start again.
    const { first } = page.doc;
    const isCollection = !known && next === address;
    const parts = [
      page.doc,
      ...(isCollection && isObject(first) ? [first] : []),
    ];
    for (const member of parts.flatMap(membersOf)) {
      if (members.size < MAX_MEMBERS) members.add(member);
    }
    const last = parts.at(-1)!;
    const following =
      typeof last.next === "string"
        ? last.next
        : isCollection && typeof first === "string"
          ? first
          : null;
    next = following === next ? null : following;
  }
  if (read === 0) return null;
  // The server can give pages without end that hold nothing new.
  const isStuck = !!known && members.size === known.members.length;
  return {
    members: [...members],
    next: isStuck || members.size >= MAX_MEMBERS ? null : next,
    lookedUp: known?.lookedUp ?? 0,
  };
}

/**
 * The actor documents at these addresses, each from the server that owns it.
 * One that does not come in time is left out.
 */
export async function readActors(
  actors: readonly string[],
  config: ResolvedConfig,
): Promise<readonly Record<string, unknown>[]> {
  // A Worker cannot fetch its own hostname.
  const { host } = new URL(config.baseUrl);
  const found: Record<string, unknown>[] = [];
  await within(
    PROFILES_TIMEOUT_MS,
    Promise.all(
      actors
        .filter(
          (actor) => isAccountAddress(actor) && new URL(actor).host !== host,
        )
        .map(async (actor) => {
          const answer = await fetchDocument(actor, config, {
            timeoutMs: PROFILES_TIMEOUT_MS,
            maxBytes: MAX_ACTOR_BYTES,
          });
          if (
            answer &&
            hasId(answer.doc) &&
            answer.doc.id === actor &&
            sameOrigin(answer.url, actor) &&
            isActorDocument(answer.doc)
          ) {
            found.push(answer.doc);
          }
        }),
    ),
  );
  return [...found];
}

/** `work`, or `null` when it takes longer. `safeFetch` does not time a body. */
export async function within<T>(
  timeoutMs: number,
  work: Promise<T>,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

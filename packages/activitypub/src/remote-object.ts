/**
 * Read an AS2 object that someone else named: a handle, a web address or an
 * object id. The name is a stranger's choice, so every request goes through
 * `safeFetch`, and a document counts only when the server that owns its id is
 * the one that sent it. Shared by the remote-interaction page and the Mastodon
 * client API's search and lists of followers (`remote-list.ts`); all run in the
 * front door, never in the Durable Object, so a slow peer holds up nothing else.
 *
 * @see spec/packages/activitypub.md § Remote interactions
 */

import { readBodyCapped, safeFetch } from "@dwk/safe-fetch";

import { isTooDeep, sameOrigin } from "./as2.js";
import type { ResolvedConfig } from "./config.js";
import { isHandleShaped, lookupHandle } from "./discovery.js";
import { signGetRequest } from "./signature.js";

const FETCH_TIMEOUT_MS = 10_000;
const MAX_DOCUMENT_BYTES = 1024 * 1024;

const ACTOR_TYPES: ReadonlySet<unknown> = new Set([
  "Person",
  "Group",
  "Service",
  "Organization",
  "Application",
]);

/** Whether a document describes an account that can get a follow. */
export function isActorDocument(
  doc: ObjectDocument,
): doc is ObjectDocument & { readonly inbox: string } {
  const types = Array.isArray(doc.type) ? doc.type : [doc.type];
  return (
    types.some((type) => ACTOR_TYPES.has(type)) && typeof doc.inbox === "string"
  );
}

/**
 * The object that a handle or an `https:` address names, `"self"` for one on
 * this site, or `null` when it cannot be read.
 */
export async function resolveObject(
  uri: string,
  config: ResolvedConfig,
): Promise<ObjectDocument | "self" | null> {
  // A Worker cannot fetch its own hostname, and there is nothing to ask.
  const myHost = new URL(config.baseUrl).host;
  let address: string | null = uri;
  if (isHandleShaped(uri)) {
    if (uri.toLowerCase().endsWith(`@${myHost}`)) return "self";
    address = await lookupHandle(uri, config);
  }
  if (address === null || !URL.canParse(address)) return null;
  if (new URL(address).host === myHost) return "self";
  return fetchObject(address, config);
}

/** An AS2 object, by its own server. */
export type ObjectDocument = Record<string, unknown> & { readonly id: string };

/**
 * Read the AS2 object at `url`. A web address (`https://host/@name`) answers
 * with an object whose `id` is another address, so that one is read too: only
 * the document at the id itself may say what the id is.
 *
 * The answer must also come from the id's own origin. Otherwise a redirect that
 * leads off that server (an open redirect) could make another server's document
 * count as its own.
 */
export async function fetchObject(
  url: string,
  config: ResolvedConfig,
): Promise<ObjectDocument | null> {
  const first = await fetchDocument(url, config);
  if (!first) return null;
  if (!hasId(first.doc)) return null;
  const { id } = first.doc;
  if ((id === url || id === first.url) && sameOrigin(id, first.url)) {
    return first.doc;
  }
  const second = await fetchDocument(id, config);
  return second &&
    hasId(second.doc) &&
    second.doc.id === id &&
    sameOrigin(id, second.url)
    ? second.doc
    : null;
}

/** Whether a document has an id. */
export function hasId(doc: Record<string, unknown>): doc is ObjectDocument {
  return typeof doc.id === "string";
}

/**
 * The AS2 document that answers at `url`, and the address that it came from
 * after redirects, or `null`. The caller decides whose document it can be.
 */
export async function fetchDocument(
  url: string,
  config: ResolvedConfig,
  {
    timeoutMs = FETCH_TIMEOUT_MS,
    maxBytes = MAX_DOCUMENT_BYTES,
  }: { readonly timeoutMs?: number; readonly maxBytes?: number } = {},
): Promise<{ doc: Record<string, unknown>; url: string } | null> {
  try {
    const { response, url: finalUrl } = await safeFetch(
      config.fetch,
      url,
      {
        headers: {
          // Servers in Mastodon's authorized-fetch mode refuse an unsigned GET.
          ...(config.privateKeyPem
            ? await signGetRequest(url, {
                keyId: config.iris.keyId,
                privateKeyPem: config.privateKeyPem,
              })
            : {}),
          accept: "application/activity+json",
          "user-agent": config.userAgent,
        },
      },
      { allowedSchemes: ["https:"], timeoutMs },
    );
    // Not `application/json`: a file that someone uploaded to the server must
    // not pass for a document of the server's own.
    const type = response.headers.get("content-type") ?? "";
    if (
      !response.ok ||
      !/^application\/(?:activity|ld)\+json\s*(?:;|$)/i.test(type)
    ) {
      await response.body?.cancel();
      return null;
    }
    const body = await readBodyCapped(response, maxBytes);
    const doc: unknown = body === null ? null : JSON.parse(body);
    return doc &&
      typeof doc === "object" &&
      !Array.isArray(doc) &&
      !isTooDeep(doc)
      ? { doc: doc as Record<string, unknown>, url: finalUrl }
      : null;
  } catch {
    return null;
  }
}

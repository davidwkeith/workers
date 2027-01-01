/**
 * The check of a `redirect_uri` against the client's own metadata document
 * (IndieAuth § Client Metadata; OAuth Client ID Metadata Document): the JSON
 * document at the `client_id` lists the addresses that may get the code.
 *
 * It started from `client-document.ts` in `@dwk/solid-oidc` (the packages don't
 * share code). This one also takes `http://localhost`, which MCP clients
 * register, and refuses a client whose document it cannot read.
 *
 * @packageDocumentation
 */

import { hostFromUrl, type Logger, type Metrics } from "@dwk/log";
import {
  assertPublicUrl,
  readBodyCapped,
  safeFetch,
  SsrfError,
  type FetchLike,
} from "@dwk/safe-fetch";

import { IndieAuthLogEvent } from "./log.js";

/** The largest client document. */
const MAX_DOCUMENT_BYTES = 64 * 1024;

/** The parts of the resolved config that the fetch needs. */
export interface ClientDocumentDeps {
  readonly fetch: FetchLike;
  readonly fetchAllowedHosts?: readonly string[];
  readonly logger: Logger;
  readonly metrics: Metrics;
}

/** What is at the address of a client. */
type ClientDocument =
  | {
      readonly kind: "document";
      readonly id: unknown;
      readonly redirectUris: unknown;
    }
  /** The answer shows that the client publishes none. */
  | { readonly kind: "none" }
  /** There can be one, but it was not possible to read it. */
  | { readonly kind: "unreadable"; readonly reason: string };

/**
 * Whether the client says that `redirectUri` is one of its own. A client that
 * publishes no list (an IndieAuth app with only a web page) gets the IndieAuth
 * baseline: the origin of its `client_id`. One whose document cannot be read is
 * refused, because that rule is wider than a list it can have.
 */
export async function isClientRedirect(
  clientId: string,
  redirectUri: string,
  deps: ClientDocumentDeps,
): Promise<boolean> {
  const client = new URL(clientId);
  const redirect = new URL(redirectUri);
  const document = await readDocument(client, deps);
  if (document.kind === "unreadable") {
    const fields = {
      reason: document.reason,
      clientHost: hostFromUrl(clientId),
    };
    deps.logger.warn(IndieAuthLogEvent.ClientDocumentUnreadable, fields);
    deps.metrics.count(IndieAuthLogEvent.ClientDocumentUnreadable, fields);
    return false;
  }
  if (document.kind === "document") {
    if (document.id !== clientId) return false;
    const { redirectUris: uris } = document;
    if (uris !== undefined) {
      return (
        Array.isArray(uris) &&
        uris.some(
          (uri) => typeof uri === "string" && matches(uri, client, redirect),
        )
      );
    }
  }
  return redirect.origin === client.origin;
}

/** Read what is at the URL of a client. */
async function readDocument(
  client: URL,
  deps: ClientDocumentDeps,
): Promise<ClientDocument> {
  // A client without TLS is on the loopback address of a developer. Its document
  // is in reach only when the deployer allowed that host.
  if (client.protocol !== "https:" && !isFetchable(client, deps)) {
    return { kind: "none" };
  }
  let response: Response;
  try {
    ({ response } = await safeFetch(
      deps.fetch,
      client.href,
      // A web page is also an answer: it shows that there is no document.
      { headers: { accept: "application/json, */*;q=0.1" } },
      {
        // The document of a client is at its own address, and nowhere else.
        maxRedirects: 0,
        logger: deps.logger,
        metrics: deps.metrics,
        logEvent: IndieAuthLogEvent.ClientDocumentBlocked,
        ...(deps.fetchAllowedHosts
          ? { allowedHosts: deps.fetchAllowedHosts }
          : {}),
      },
    ));
  } catch (error) {
    return {
      kind: "unreadable",
      reason: error instanceof SsrfError ? error.reason : "fetch_failed",
    };
  }
  const isJson = isJsonType(response.headers.get("content-type"));
  if (!response.ok || !isJson) {
    await response.body?.cancel().catch(() => undefined);
    return response.ok || response.status === 404 || response.status === 410
      ? { kind: "none" }
      : { kind: "unreadable", reason: `status_${response.status}` };
  }
  const text = await readBodyCapped(response, MAX_DOCUMENT_BYTES);
  if (text === null) return { kind: "unreadable", reason: "body_unreadable" };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "unreadable", reason: "json_invalid" };
  }
  // JSON without a `client_id` is something else, such as the data of a page.
  if (typeof value !== "object" || value === null || !("client_id" in value)) {
    return { kind: "none" };
  }
  return {
    kind: "document",
    id: value.client_id,
    redirectUris: "redirect_uris" in value ? value.redirect_uris : undefined,
  };
}

/** Whether `@dwk/safe-fetch` lets the server reach `client`. */
function isFetchable(client: URL, deps: ClientDocumentDeps): boolean {
  try {
    assertPublicUrl(client.href, {
      ...(deps.fetchAllowedHosts
        ? { allowedHosts: deps.fetchAllowedHosts }
        : {}),
    });
    return true;
  } catch {
    return false;
  }
}

/** Whether a `Content-Type` is JSON, as a client document must be. */
function isJsonType(contentType: string | null): boolean {
  const essence = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  return essence === "application/json" || essence.endsWith("+json");
}

/** The hosts of a native app's redirect, for which the port can differ. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * Whether a listed URI, which can be relative to the `client_id`, is `redirect`,
 * compared after URL normalization. On a loopback host the port can differ
 * (RFC 8252 §7.3): a native app gets a free one from its system.
 */
function matches(listed: string, client: URL, redirect: URL): boolean {
  if (!URL.canParse(listed, client)) return false;
  const url = new URL(listed, client);
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) {
    url.port = redirect.port;
  }
  return url.href === redirect.href;
}

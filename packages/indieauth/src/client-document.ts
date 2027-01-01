/**
 * The check of a `redirect_uri` against the client's own metadata document
 * (IndieAuth § Client Metadata; OAuth Client ID Metadata Document): the JSON
 * document at the `client_id` lists the addresses that may get the code.
 *
 * Its twin is `client-document.ts` in `@dwk/solid-oidc` (the packages don't share
 * code). This one also takes `http://localhost`, which MCP clients register, and
 * refuses a document that is for another `client_id`.
 *
 * @packageDocumentation
 */

import type { Logger, Metrics } from "@dwk/log";
import { safeFetchJson, type FetchLike } from "@dwk/safe-fetch";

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

/**
 * Whether the client says that `redirectUri` is one of its own. A client that
 * publishes no document (an IndieAuth app with only a web page) gets the
 * IndieAuth baseline: the origin of its `client_id`.
 */
export async function isClientRedirect(
  clientId: string,
  redirectUri: string,
  deps: ClientDocumentDeps,
): Promise<boolean> {
  const client = new URL(clientId);
  const redirect = new URL(redirectUri);
  const document = await readDocument(client, deps);
  if (document === null) return redirect.origin === client.origin;
  const { client_id: id, redirect_uris: uris } = document;
  return (
    id === clientId &&
    Array.isArray(uris) &&
    uris.some((uri) => typeof uri === "string" && matches(uri, redirect))
  );
}

/** The JSON object at the URL of a client, or `null` when there is none. */
async function readDocument(
  client: URL,
  deps: ClientDocumentDeps,
): Promise<{ client_id?: unknown; redirect_uris?: unknown } | null> {
  // A client on the loopback address (local development) has none that we can reach.
  if (client.protocol !== "https:") return null;
  try {
    const document: unknown = await safeFetchJson(
      deps.fetch,
      client.href,
      { headers: { accept: "application/json" } },
      {
        // The document of a client is at its own address, and nowhere else.
        maxRedirects: 0,
        maxBodyBytes: MAX_DOCUMENT_BYTES,
        logger: deps.logger,
        metrics: deps.metrics,
        logEvent: IndieAuthLogEvent.ClientDocumentBlocked,
        ...(deps.fetchAllowedHosts
          ? { allowedHosts: deps.fetchAllowedHosts }
          : {}),
      },
    );
    return typeof document === "object" ? document : null;
  } catch {
    return null;
  }
}

/** The hosts of a native app's redirect, for which the port can differ. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * Whether a listed URI is `redirect`, compared after URL normalization. On a
 * loopback host the port can differ (RFC 8252 §7.3): a native app gets a free
 * one from its system.
 */
function matches(listed: string, redirect: URL): boolean {
  if (!URL.canParse(listed)) return false;
  const url = new URL(listed);
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) {
    url.port = redirect.port;
  }
  return url.href === redirect.href;
}

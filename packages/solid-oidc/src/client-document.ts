/**
 * The default check of a `redirect_uri` (Solid-OIDC § Client ID Document): the
 * document at the `client_id` lists it. For a client that publishes no document,
 * it is on the origin of the `client_id`.
 *
 * @packageDocumentation
 */

import type { Logger, Metrics } from "@dwk/log";
import { safeFetchJson, type FetchLike } from "@dwk/safe-fetch";

import { SolidOidcLogEvent } from "./log.js";

/** The largest client document. */
const MAX_DOCUMENT_BYTES = 64 * 1024;

/** The parts of the resolved config that the fetch needs. */
export interface ClientDocumentDeps {
  readonly fetch: FetchLike;
  readonly fetchAllowedHosts?: readonly string[];
  readonly logger: Logger;
  readonly metrics: Metrics;
}

/** Whether the client says that `redirectUri` is one of its own. */
export async function isClientRedirect(
  clientId: string,
  redirectUri: string,
  deps: ClientDocumentDeps,
): Promise<boolean> {
  const client = new URL(clientId);
  const redirect = new URL(redirectUri);
  const document = await readDocument(client, deps);
  if (document?.client_id !== clientId)
    return redirect.origin === client.origin;
  const { redirect_uris: uris } = document;
  return (
    Array.isArray(uris) &&
    uris.some((uri) => typeof uri === "string" && matches(uri, redirect))
  );
}

/** The JSON object at the URL of a client, or `null` when there is none. */
async function readDocument(
  client: URL,
  deps: ClientDocumentDeps,
): Promise<{ client_id?: unknown; redirect_uris?: unknown } | null> {
  try {
    const document: unknown = await safeFetchJson(
      deps.fetch,
      client.href,
      { headers: { accept: "application/ld+json, application/json" } },
      {
        // The document of a client is at its own address, and nowhere else.
        maxRedirects: 0,
        maxBodyBytes: MAX_DOCUMENT_BYTES,
        logger: deps.logger,
        metrics: deps.metrics,
        logEvent: SolidOidcLogEvent.SsrfBlocked,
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

/**
 * Whether a listed URI is `redirect`, compared after URL normalization. For a
 * loopback address the port can differ (RFC 8252 §7.3): a native app gets a free
 * one from its system.
 */
function matches(listed: string, redirect: URL): boolean {
  if (!URL.canParse(listed)) return false;
  const url = new URL(listed);
  if (
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "[::1]")
  ) {
    url.port = redirect.port;
  }
  return url.href === redirect.href;
}

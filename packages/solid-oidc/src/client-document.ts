/**
 * The default check of a `redirect_uri` (Solid-OIDC § Client ID Document): it is
 * on the origin of the `client_id`, or the document at the `client_id` lists it.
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
  if (redirect.origin === client.origin) return true;

  let document: unknown;
  try {
    document = await safeFetchJson(
      deps.fetch,
      client.href,
      { headers: { accept: "application/ld+json, application/json" } },
      {
        maxBodyBytes: MAX_DOCUMENT_BYTES,
        logger: deps.logger,
        metrics: deps.metrics,
        logEvent: SolidOidcLogEvent.SsrfBlocked,
        ...(deps.fetchAllowedHosts
          ? { allowedHosts: deps.fetchAllowedHosts }
          : {}),
      },
    );
  } catch {
    return false;
  }
  if (typeof document !== "object" || document === null) return false;
  const { client_id: id, redirect_uris: uris } = document as {
    client_id?: unknown;
    redirect_uris?: unknown;
  };
  if (id !== clientId || !Array.isArray(uris)) return false;
  return uris.some((uri) => typeof uri === "string" && matches(uri, redirect));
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

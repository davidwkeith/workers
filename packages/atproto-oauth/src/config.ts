/**
 * Configuration for `createAtprotoOauth`. Per the composition contract the
 * package never reads the global environment: every tunable arrives here.
 */

import { noopLogger, noopMetrics, type Logger, type Metrics } from "@dwk/log";
import type { FetchLike } from "@dwk/safe-fetch";

const DEFAULT_BASE_PATH = "/atproto";
const DEFAULT_CLIENT_METADATA_PATH = "/oauth-client-metadata.json";
export const DEFAULT_PLC_DIRECTORY_URL = "https://plc.directory";
export const DEFAULT_DOH_URL = "https://cloudflare-dns.com/dns-query";
const DEFAULT_SESSION_LIFETIME_SECONDS = 14 * 24 * 60 * 60;

/** The only scope requested: it identifies the account and grants no access. */
export const SCOPE = "atproto";

/** Configuration passed to `createAtprotoOauth`. */
export interface AtprotoOauthConfig {
  /**
   * The site's origin, e.g. `https://example.com`. AT Protocol allows no port
   * in a public client id, so an `https:` origin with one is refused.
   *
   * For local development use `http://127.0.0.1:<port>` or `http://[::1]:<port>`.
   * The profile does not allow `http://localhost` as a redirect target, so that
   * is refused too, with an error that says so.
   */
  readonly baseUrl: string;
  /** Path prefix of the endpoints. Defaults to `/atproto`. */
  readonly basePath?: string;
  /**
   * Path of the client metadata document, whose URL is the OAuth `client_id`.
   * Defaults to `/oauth-client-metadata.json`, the AT Protocol convention.
   * Changing it changes the site's identity at every authorization server.
   */
  readonly clientMetadataPath?: string;
  /**
   * Site name for the client metadata. Most authorization servers show only
   * the hostname, because nobody verifies the name.
   */
  readonly clientName?: string;
  /** How long a visitor stays signed in, in seconds. Defaults to 14 days. */
  readonly sessionLifetimeSeconds?: number;
  /** `did:plc` directory. Defaults to `https://plc.directory`. */
  readonly plcDirectoryUrl?: string;
  /**
   * DNS-over-HTTPS resolver with the JSON API, for the TXT record of a handle.
   * Defaults to Cloudflare's `https://cloudflare-dns.com/dns-query`.
   */
  readonly dohUrl?: string;
  /** Injected transport. Defaults to the global `fetch`. */
  readonly fetch?: FetchLike;
  /** Injectable clock (epoch ms) for tests. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Logger; defaults to a no-op. */
  readonly logger?: Logger;
  /** Metrics sink for the same events; defaults to a no-op. */
  readonly metrics?: Metrics;
}

/**
 * What the protocol steps need to know about the client that runs them. The
 * sign-in here is one client; `@dwk/atproto-oauth/client` lets another package
 * be a second one, with its own id, scope and way to authenticate.
 */
export interface OauthClient {
  readonly clientId: string;
  readonly redirectUri: string;
  /** The scope to request, `atproto` included. */
  readonly scope: string;
  /**
   * Form fields that authenticate a confidential client to the server `issuer`.
   * Absent for a public client.
   */
  readonly authenticate?: (issuer: string) => Promise<Record<string, string>>;
  readonly plcDirectoryUrl: string;
  readonly dohUrl: string;
  readonly fetch: FetchLike;
  readonly now: () => number;
  readonly logger: Logger;
  readonly metrics: Metrics;
}

/** Fully resolved configuration. */
export interface ResolvedConfig extends OauthClient {
  readonly origin: string;
  /** Whether this is a loopback development origin. */
  readonly loopback: boolean;
  readonly clientName?: string;
  readonly paths: {
    readonly clientMetadata: string;
    readonly login: string;
    readonly callback: string;
    readonly logout: string;
    readonly session: string;
  };
  readonly sessionLifetimeSeconds: number;
}

function configError(message: string): Error {
  return new Error(`@dwk/atproto-oauth: ${message}`);
}

/** Validate `baseUrl` and tell a public origin from a loopback one. */
export function resolveOrigin(baseUrl: string): {
  readonly origin: string;
  readonly loopback: boolean;
} {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw configError("`baseUrl` is not a valid URL");
  }
  if (url.href !== `${url.origin}/`) {
    throw configError("`baseUrl` must be an origin, without a path or query");
  }
  if (url.protocol === "https:") {
    if (url.port !== "") {
      throw configError(
        "`baseUrl` must not have a port: AT Protocol allows none in a client id",
      );
    }
    return { origin: url.origin, loopback: false };
  }
  if (
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "[::1]")
  ) {
    return { origin: url.origin, loopback: true };
  }
  throw configError(
    "`baseUrl` must be an https origin, or http://127.0.0.1 or http://[::1] in local development (AT Protocol does not allow http://localhost)",
  );
}

function resolvePath(value: string, name: string): string {
  if (!/^(\/[A-Za-z0-9._~-]+)+$/.test(value) || /\/\.\.?(\/|$)/.test(value)) {
    throw configError(
      `\`${name}\` must be an absolute path without a trailing slash`,
    );
  }
  return value;
}

function resolveServiceUrl(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw configError(`\`${name}\` is not a valid URL`);
  }
  if (url.protocol !== "https:") {
    throw configError(`\`${name}\` must be an https URL`);
  }
  return url.href.replace(/\/$/, "");
}

/** Apply defaults and validate. Throws on a configuration that cannot work. */
export function resolveConfig(config: AtprotoOauthConfig): ResolvedConfig {
  const { origin, loopback } = resolveOrigin(config.baseUrl);
  const basePath = resolvePath(
    config.basePath ?? DEFAULT_BASE_PATH,
    "basePath",
  );
  const clientMetadata = resolvePath(
    config.clientMetadataPath ?? DEFAULT_CLIENT_METADATA_PATH,
    "clientMetadataPath",
  );
  const sessionLifetimeSeconds =
    config.sessionLifetimeSeconds ?? DEFAULT_SESSION_LIFETIME_SECONDS;
  if (
    !Number.isInteger(sessionLifetimeSeconds) ||
    sessionLifetimeSeconds <= 0
  ) {
    throw configError("`sessionLifetimeSeconds` must be a positive integer");
  }

  const redirectUri = `${origin}${basePath}/callback`;
  // The profile's development exception: no server can fetch a document from a
  // loopback address, so the client id itself carries the metadata.
  const clientId = loopback
    ? `http://localhost?${new URLSearchParams({ redirect_uri: redirectUri, scope: SCOPE })}`
    : `${origin}${clientMetadata}`;

  return {
    origin,
    loopback,
    clientId,
    redirectUri,
    scope: SCOPE,
    ...(config.clientName !== undefined
      ? { clientName: config.clientName }
      : {}),
    paths: {
      clientMetadata,
      login: `${basePath}/login`,
      callback: `${basePath}/callback`,
      logout: `${basePath}/logout`,
      session: `${basePath}/session`,
    },
    sessionLifetimeSeconds,
    plcDirectoryUrl: resolveServiceUrl(
      config.plcDirectoryUrl ?? DEFAULT_PLC_DIRECTORY_URL,
      "plcDirectoryUrl",
    ),
    dohUrl: resolveServiceUrl(config.dohUrl ?? DEFAULT_DOH_URL, "dohUrl"),
    fetch: config.fetch ?? ((input, init) => fetch(input, init)),
    now: config.now ?? Date.now,
    logger: config.logger ?? noopLogger,
    metrics: config.metrics ?? noopMetrics,
  };
}

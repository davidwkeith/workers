/**
 * Configuration of `@dwk/standard-site`. Per the composition contract the package
 * never reads the global environment: every tunable arrives here.
 */

import {
  DEFAULT_DOH_URL,
  DEFAULT_PLC_DIRECTORY_URL,
} from "@dwk/atproto-oauth/client";
import { noopLogger, noopMetrics, type Logger, type Metrics } from "@dwk/log";
import type { FetchLike } from "@dwk/safe-fetch";

import {
  checkPublication,
  DOCUMENT_COLLECTION,
  PUBLICATION_COLLECTION,
  verificationPath,
  type Publication,
} from "./records.js";

const DEFAULT_BASE_PATH = "/standard-site";
const DEFAULT_MAX_WRITES = 10;

/** Cloudflare bindings required by `@dwk/standard-site`. */
export interface StandardSiteEnv {
  /** D1 database; can be the one `@dwk/indieauth` uses. */
  readonly AUTH_DB: D1Database;
  /**
   * Encrypts the stored tokens and keys. Domain-separated, so it can be the
   * secret that `@dwk/indieauth` uses. After a change, connect again.
   */
  readonly TOKEN_SIGNING_KEY: string;
}

/** The square picture of a publication, at least 256×256 and under 1 MB. */
export interface PublicationIcon {
  /** Names this version of the picture. Change it when the picture changes. */
  readonly key: string;
  readonly mimeType: string;
  /** Called only when the publication record is written. */
  readonly load: () => Promise<Uint8Array>;
}

/** Configuration for `createStandardSite` and `syncStandardSite`. */
export interface StandardSiteConfig {
  readonly publication: Publication;
  /** Adding one asks the owner for one more permission: to upload images. */
  readonly icon?: PublicationIcon;
  /**
   * Whether `request` comes from the site's owner. Return `true` to go on, or a
   * `Response` (a sign-in page, a redirect to one, a refusal) to send instead.
   * Called for each request to the owner's page, before anything else happens.
   */
  readonly authenticateOwner: (request: Request) => Promise<true | Response>;
  /** Path prefix of the endpoints. Defaults to `/standard-site`. */
  readonly basePath?: string;
  /**
   * Address of the owner's page, on the publication's origin, when the owner's
   * sign-in guards another one. The composer must send its requests here.
   * Defaults to `basePath`.
   */
  readonly ownerUrl?: string;
  /** Site name for the client metadata. */
  readonly clientName?: string;
  /** The most records that one run writes or deletes. Defaults to 10. */
  readonly maxWritesPerRun?: number;
  /** `did:plc` directory. Defaults to `https://plc.directory`. */
  readonly plcDirectoryUrl?: string;
  /** DNS-over-HTTPS resolver with the JSON API. Defaults to Cloudflare's. */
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

/** Fully resolved configuration. */
export interface ResolvedConfig {
  readonly publication: Publication;
  readonly icon?: PublicationIcon;
  readonly authenticateOwner: (request: Request) => Promise<true | Response>;
  readonly origin: string;
  readonly ownerUrl: string;
  readonly paths: {
    readonly base: string;
    readonly verification: string;
    readonly clientMetadata: string;
    readonly callback: string;
  };
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scope: string;
  readonly clientName?: string;
  readonly maxWritesPerRun: number;
  readonly plcDirectoryUrl: string;
  readonly dohUrl: string;
  readonly fetch: FetchLike;
  readonly now: () => number;
  readonly logger: Logger;
  readonly metrics: Metrics;
}

function configError(message: string): Error {
  return new Error(`@dwk/standard-site: ${message}`);
}

/** Apply defaults and validate. Throws on a configuration that cannot work. */
export function resolveConfig(config: StandardSiteConfig): ResolvedConfig {
  const { publication, icon } = config;
  checkPublication(publication);
  const url = new URL(publication.url);
  if (url.port !== "") {
    throw configError(
      "`publication.url` must not have a port: AT Protocol allows none in a client id",
    );
  }
  const { origin } = url;
  const base = config.basePath ?? DEFAULT_BASE_PATH;
  if (!/^(\/[A-Za-z0-9_~-]+)+$/.test(base)) {
    throw configError(
      "`basePath` must be an absolute path without a trailing slash",
    );
  }
  let ownerUrl: URL;
  try {
    ownerUrl = new URL(config.ownerUrl ?? base, origin);
  } catch {
    throw configError("`ownerUrl` is not a valid URL");
  }
  if (!ownerUrl.href.startsWith(`${origin}/`) || ownerUrl.hash !== "") {
    throw configError("`ownerUrl` must be on the publication's origin");
  }
  const maxWritesPerRun = config.maxWritesPerRun ?? DEFAULT_MAX_WRITES;
  if (!Number.isInteger(maxWritesPerRun) || maxWritesPerRun <= 0) {
    throw configError("`maxWritesPerRun` must be a positive integer");
  }
  const clientMetadata = `${base}/client-metadata.json`;
  const callback = `${base}/callback`;

  return {
    publication,
    ...(icon ? { icon } : {}),
    authenticateOwner: config.authenticateOwner,
    origin,
    ownerUrl: ownerUrl.href,
    paths: {
      base,
      verification: verificationPath(publication),
      clientMetadata,
      callback,
    },
    clientId: `${origin}${clientMetadata}`,
    redirectUri: `${origin}${callback}`,
    // The least that works: these two record types, and nothing else of the
    // account. Not `include:site.standard.authFull`, which adds two more.
    scope: [
      "atproto",
      `repo:${PUBLICATION_COLLECTION}`,
      `repo:${DOCUMENT_COLLECTION}`,
      ...(icon ? ["blob:image/*"] : []),
    ].join(" "),
    ...(config.clientName !== undefined
      ? { clientName: config.clientName }
      : {}),
    maxWritesPerRun,
    plcDirectoryUrl: config.plcDirectoryUrl ?? DEFAULT_PLC_DIRECTORY_URL,
    dohUrl: config.dohUrl ?? DEFAULT_DOH_URL,
    fetch: config.fetch ?? ((input, init) => fetch(input, init)),
    now: config.now ?? Date.now,
    logger: config.logger ?? noopLogger,
    metrics: config.metrics ?? noopMetrics,
  };
}

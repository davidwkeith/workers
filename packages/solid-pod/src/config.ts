/**
 * Configuration, the declared Cloudflare `Env` fragment, and config resolution
 * for `@dwk/solid-pod`.
 *
 * Per the composition contract, the package never reads the global environment
 * directly: all tunables (base URL, token issuer/JWKS, accepted audience,
 * offload threshold, replay/GC windows) are passed into {@link createSolidPod}
 * and {@link createSolidPodGc}, so a pod can be instantiated multiple times and
 * unit-tested in isolation. The Cloudflare bindings — the per-pod Durable
 * Object namespace and the R2 blob bucket — are the only runtime coupling, and
 * a missing one fails loudly at startup.
 */

import { noopLogger, noopMetrics, type Logger, type Metrics } from "@dwk/log";

import type { SolidPodObject } from "./pod.js";

/** Cloudflare bindings required by the Solid Pod handler and Durable Object. */
export interface SolidPodEnv {
  /** Durable Object namespace for the per-pod class ({@link SolidPodObject}). */
  readonly POD: DurableObjectNamespace<SolidPodObject>;
  /** R2 bucket holding blob bodies. */
  readonly BLOBS: R2Bucket;
  /**
   * Shared D1 database tracking orphaned blob keys for the out-of-band GC cron.
   * Optional: when bound, the DO opportunistically forwards its transactional
   * orphan outbox here after writes so {@link createSolidPodGc} can reclaim them
   * without ever waking a Durable Object.
   */
  readonly GC_DB?: D1Database;
  /**
   * App-password hashing pepper for the WebDAV façade's `CredentialStore`
   * (`@dwk/webdav`'s `WebdavEnv.WEBDAV_PEPPER`). Optional: when unset, app
   * passwords hash without a pepper (salt alone), same as before this binding
   * existed.
   */
  readonly WEBDAV_PEPPER?: string;
}

/** Cloudflare bindings required by the out-of-band R2 garbage-collection cron. */
export interface SolidPodGcEnv {
  /** R2 bucket holding blob bodies. */
  readonly BLOBS: R2Bucket;
  /** Shared D1 database tracking orphaned blob keys (see `@dwk/store`). */
  readonly GC_DB: D1Database;
}

/**
 * A verification key set used to validate issuer-signed access tokens. Supply
 * either static {@link SolidPodConfig.jwks} (hermetic, no network) or a
 * {@link SolidPodConfig.jwksUri} the handler fetches and caches.
 */
export type Jwks = readonly JsonWebKey[];

/** Configuration passed to {@link createSolidPod}. */
export interface SolidPodConfig {
  /**
   * The pod's identity root / base URL, e.g. `https://pod.example`. Used as the
   * origin for absolute resource IRIs in WAC and content negotiation, and as
   * the default token audience. No trailing slash.
   */
  readonly baseUrl: string;

  /**
   * The pod owner's WebID(s). An owner is always granted full access
   * (`Read`/`Write`/`Append`/`Control`) regardless of ACLs, which bootstraps
   * ACL management — without it, no one could create the first `.acl`.
   */
  readonly owner?: string | readonly string[];

  /**
   * Accepted access-token issuer (`iss`). When set, a token whose `iss` differs
   * is rejected. Required unless a custom {@link SolidPodConfig.authenticate}
   * hook is supplied.
   */
  readonly issuer?: string;

  /**
   * Accepted token audience(s) (`aud`). A token is accepted when its `aud`
   * intersects this set. Defaults to `["solid", baseUrl]`.
   */
  readonly audience?: string | readonly string[];

  /**
   * Required access-token header `typ`. Solid-OIDC / RFC 9068 access tokens
   * carry `typ: at+jwt`; enforcing it stops an ID token or other issuer-signed
   * JWT sharing the same `iss`/`aud`/`webid` from being replayed as an access
   * token (token-type confusion). Compared case-insensitively, tolerating the
   * `application/at+jwt` media-type form. Set to `null` to skip the check for
   * issuers that omit `typ`. Defaults to `"at+jwt"`.
   */
  readonly accessTokenType?: string | null;

  /** Static JWK verification keys for the issuer (hermetic alternative to {@link jwksUri}). */
  readonly jwks?: Jwks;

  /** Issuer JWKS endpoint; fetched and cached when {@link jwks} is not given. */
  readonly jwksUri?: string;

  /**
   * Bodies larger than this (bytes) are offloaded to R2 as opaque blobs instead
   * of the DO SQLite quad store. Defaults to the ~2 MB DO-cell ceiling.
   */
  readonly maxInlineBytes?: number;

  /**
   * Allow **unauthenticated** writes (`PUT`/`POST`/`PATCH`/`DELETE`) when WAC
   * grants the public agent class (`acl:agentClass foaf:Agent`) the needed
   * mode. Such requests carry no DPoP proof, so they get **no `jti` replay /
   * anti-abuse protection** — the "DPoP everywhere" guarantee does not hold for
   * them. Defaults to `false`: a tokenless write is refused `401` even where a
   * public-write ACL would otherwise permit it. Set `true` to opt into
   * public write as an explicit, documented tradeoff.
   */
  readonly allowAnonymousWrites?: boolean;

  /**
   * GC safety window (ms) advertised to the cron handler; an orphaned R2 object
   * is only reclaimed once it is older than this. MUST be ≥ the maximum write
   * duration. Defaults to five minutes.
   */
  readonly gcSafetyWindowMs?: number;

  /** Injectable clock (epoch ms) for deterministic tests. Defaults to `Date.now`. */
  readonly now?: () => number;

  /** `fetch` implementation used to resolve {@link jwksUri}; defaults to global `fetch`. */
  readonly fetch?: typeof fetch;

  /**
   * Override the edge authentication step entirely. When provided, the handler
   * calls this instead of the built-in JWKS + DPoP validation — useful for
   * tests and for issuers the default verifier does not cover. Returning
   * `null` means "no/invalid credentials" and the request proceeds
   * unauthenticated (WAC then decides public access).
   */
  readonly authenticate?: (
    request: Request,
  ) => Promise<AuthContext | null> | AuthContext | null;

  /**
   * Logger for auth/authz events; defaults to a no-op. Wired once here at the
   * composition boundary (see `@dwk/log`) to surface edge-authentication
   * rejections and the Durable Object's WAC denials, anonymous-write refusals,
   * and DPoP replay rejections instead of swallowing them.
   */
  readonly logger?: Logger;
  /**
   * Metrics sink for the same events; defaults to a no-op. Wire an adapter (e.g.
   * `analyticsEngineMetrics` from `@dwk/log`) to chart what the logger names —
   * auth rejections by reason, WAC denials/min, replay rejections.
   */
  readonly metrics?: Metrics;
}

/** Configuration passed to {@link createSolidPodWebdav}. */
export interface SolidPodWebdavConfig extends SolidPodConfig {
  /**
   * The URL path that the WebDAV door answers at, e.g. `/dav`. With it, the door
   * shows the files of the pod: `/dav/x` is the resource `/pod/x` of a pod with
   * the `baseUrl` `https://example.com/pod`. The door can also be on another host
   * than the pod.
   *
   * Without it, the URL path of a request is the name of the file, so a door at
   * `/dav` has a folder of its own, next to the one of the pod. Move those files
   * before you set this (see the README): the door does not show them after.
   */
  readonly mountPath?: string;
}

/** The authenticated facts the front door hands to the Durable Object. */
export interface AuthContext {
  /** The authenticated agent's WebID. */
  readonly webid: string;
  /** The verified DPoP proof's `jti`, for write replay enforcement in the DO. */
  readonly jti: string;
  /** The DPoP key thumbprint the token is bound to (`cnf.jkt`). */
  readonly jkt: string;
}

/** Fully-resolved configuration with defaults applied. */
export interface ResolvedConfig {
  readonly baseUrl: string;
  readonly origin: string;
  /**
   * The storage root container's path — the `baseUrl` pathname normalized to a
   * trailing slash (`"/"` for an origin-root pod). This container is undeletable.
   */
  readonly storageRoot: string;
  readonly owners: readonly string[];
  readonly issuer?: string;
  readonly audience: readonly string[];
  readonly accessTokenType: string | null;
  readonly jwks?: Jwks;
  readonly jwksUri?: string;
  readonly maxInlineBytes?: number;
  readonly allowAnonymousWrites: boolean;
  readonly gcSafetyWindowMs: number;
  readonly now: () => number;
  readonly fetch: typeof fetch;
  readonly authenticate?: SolidPodConfig["authenticate"];
  readonly logger: Logger;
  readonly metrics: Metrics;
}

/** Default GC safety window: five minutes, comfortably above any write. */
const DEFAULT_GC_SAFETY_WINDOW_MS = 5 * 60 * 1000;

/** Internal headers the trusted front door uses to hand auth facts to the DO. */
export const INTERNAL_HEADERS = {
  /** Authenticated agent WebID (absent ⇒ unauthenticated request). */
  webid: "x-solid-webid",
  /** Verified DPoP `jti` (present on authenticated writes for replay control). */
  jti: "x-solid-jti",
  /** Verified DPoP key thumbprint (`cnf.jkt`). */
  jkt: "x-solid-jkt",
  /** JSON-encoded subset of config the DO needs (offload threshold, etc.). */
  config: "x-solid-config",
  /**
   * Front-door→DO: marks a request as the WebDAV "second door" (`@dwk/webdav`).
   * When set, the DO routes the request through the Class 2 verb router over the
   * per-pod store + lock/app-password SQLite, rather than the Solid LDP path.
   * Set only by the WebDAV front door, never passed through from the client.
   */
  webdav: "x-solid-webdav",
  /**
   * Front-door→DO: marks the owner-gated WebDAV app-password management endpoint
   * (mint / list / revoke). Reached only after the Solid front door has verified
   * a DPoP-bound owner token; the DO re-checks ownership. Set only by the
   * credentials front door, never passed through from the client.
   */
  webdavAdmin: "x-solid-webdav-admin",
  /**
   * DO→front-door: a machine-readable authorization outcome (see `PodOutcome`)
   * the composition boundary logs via the injected seams, then strips before the
   * response reaches the client.
   */
  outcome: "x-solid-outcome",
} as const;

/** Strip the trailing slash from a base URL so path joins are unambiguous. */
function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
}

/** Apply defaults and derived values to raw {@link SolidPodConfig}. */
export function resolveConfig(config: SolidPodConfig): ResolvedConfig {
  if (!config.baseUrl) {
    throw new Error("@dwk/solid-pod: `baseUrl` is required");
  }
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const url = new URL(baseUrl);
  const origin = url.origin;
  // The storage root is the pod's pathname as an LDP container (trailing slash);
  // an origin-root pod normalizes to "/". This container MUST NOT be deletable.
  const storageRoot = url.pathname.endsWith("/")
    ? url.pathname
    : `${url.pathname}/`;
  const audience =
    config.audience === undefined
      ? ["solid", baseUrl]
      : typeof config.audience === "string"
        ? [config.audience]
        : [...config.audience];

  const owners =
    config.owner === undefined
      ? []
      : typeof config.owner === "string"
        ? [config.owner]
        : [...config.owner];

  return {
    baseUrl,
    origin,
    storageRoot,
    owners,
    issuer: config.issuer,
    audience,
    accessTokenType:
      config.accessTokenType === undefined ? "at+jwt" : config.accessTokenType,
    jwks: config.jwks,
    jwksUri: config.jwksUri,
    maxInlineBytes: config.maxInlineBytes,
    allowAnonymousWrites: config.allowAnonymousWrites ?? false,
    gcSafetyWindowMs: config.gcSafetyWindowMs ?? DEFAULT_GC_SAFETY_WINDOW_MS,
    now: config.now ?? (() => Date.now()),
    fetch: config.fetch ?? fetch,
    authenticate: config.authenticate,
    logger: config.logger ?? noopLogger,
    metrics: config.metrics ?? noopMetrics,
  };
}

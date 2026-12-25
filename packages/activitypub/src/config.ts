/**
 * Configuration, the declared Cloudflare `Env` fragment, and config resolution
 * for `@dwk/activitypub`.
 *
 * Per the composition contract the package never reads the global environment
 * directly: the actor profile, key material, and delivery policy are all passed
 * into {@link createActivityPub}, so an actor can be instantiated multiple times
 * and unit-tested in isolation. The only runtime coupling is the per-actor
 * Durable Object namespace, and a missing binding fails loudly at startup.
 */

import {
  hostFromUrl,
  noopLogger,
  noopMetrics,
  type Logger,
  type Metrics,
} from "@dwk/log";

import {
  assertWebPushConfig,
  type MastodonApiEnv,
  type WebPushConfig,
} from "@dwk/mastodon-api";
import { safeFetch, SsrfError } from "@dwk/safe-fetch";

import {
  isActivityMediaType,
  type ActorIris,
  type ActorProfile,
} from "./as2.js";
import { readJsonCapped } from "./discovery.js";
import { assertIntegrityKey } from "./integrity.js";
import { DEFAULT_USER_AGENT } from "./http.js";
import { ActivityPubLogEvent } from "./log.js";
import { profileSource } from "./profile.js";
import {
  KEY_GONE,
  keyGone,
  signGetRequest,
  type KeyGone,
  type KeyResolver,
  type ResolvedKey,
  type SignerKey,
  type VerifyResult,
  type InboxRequest,
} from "./signature.js";
import type { SoftwareInfo } from "./nodeinfo.js";
import type { ActivityPubObject } from "./object.js";

export { DEFAULT_USER_AGENT } from "./http.js";

/** Cloudflare bindings required by the ActivityPub handler and Durable Object. */
export interface ActivityPubEnv {
  /**
   * Durable Object namespace for the per-actor class
   * ({@link ActivityPubObject}). The single authoritative store for the inbox,
   * outbox, follower/following collections, activity-`id` dedup, and the
   * delivery queue.
   */
  readonly ACTOR: DurableObjectNamespace<ActivityPubObject>;
}

/**
 * The bindings with {@link ActivityPubConfig.webPush}: also `AUTH_DB`, where the
 * Durable Object finds the push subscriptions. It is not in
 * {@link ActivityPubEnv}, not even as an optional one: a Worker's `Env` that
 * extends that type and another package's required `AUTH_DB` would not compile.
 */
export type WebPushEnv = ActivityPubEnv & MastodonApiEnv;

/** How group-relayed (`Announce`-unwrapped) activities are origin-verified. */
export type RelayVerificationMode = "tiered" | "immediate" | "off";

/** An override for inbound signature verification (see `@dwk/http-signatures`, #59). */
export type InboxVerifier = (
  request: InboxRequest,
) => Promise<VerifyResult> | VerifyResult;

/** Configuration passed to {@link createActivityPub}. */
export interface ActivityPubConfig {
  /**
   * The actor's identity root / base URL, e.g. `https://example.com`. The actor
   * IRI and every collection IRI are derived from it. No trailing slash. Mount
   * the package under a path prefix by including it here (e.g.
   * `https://example.com/ap`).
   */
  readonly baseUrl: string;

  /** The single actor this deployment serves (v1 is one actor per `baseUrl`). */
  readonly actor: ActorProfile;

  /**
   * The domain used in the actor's WebFinger handle (`<username>@<domain>`),
   * federated as the FEP-2c59 `webfinger` property on the actor document.
   * Defaults to the host of {@link baseUrl}. Override when the handle domain
   * differs from the actor-URL host (e.g. handles live on the apex while the
   * actor is served from a subdomain).
   */
  readonly acctDomain?: string;

  /**
   * PEM-encoded SPKI **public** key, published inline in the actor document so
   * peers can verify this actor's outbound signatures.
   */
  readonly publicKeyPem: string;

  /**
   * PEM-encoded PKCS#8 **private** key (a secret binding's value) used to sign
   * outbound deliveries. Required to federate outbound (e.g. `Accept` a follow);
   * omit it for a read-only actor that never delivers.
   */
  readonly privateKeyPem?: string;

  /**
   * Ed25519 **private** JWK (`kty: "OKP"`, `crv: "Ed25519"`, with `x` and `d`;
   * a secret binding's value, parsed) for FEP-8b32 object integrity proofs.
   * When set, the actor document publishes the public half as a FEP-521a
   * `assertionMethod` `Multikey` (`<actor>#ed25519-key`), and every activity
   * this actor authors is delivered with an `eddsa-jcs-2022`
   * `DataIntegrityProof`. Optional: omit it and deliveries carry only the HTTP
   * signature. A malformed key fails at startup.
   */
  readonly integrityKey?: JsonWebKey;

  /**
   * Bearer token authorizing the owner-only publish endpoint
   * (`POST <actor>/outbox`). When unset, that endpoint is disabled. This is the
   * `@dwk/micropub` publish → `Create` fan-out seam; full C2S is out of scope
   * for v1.
   */
  readonly publishToken?: string;

  /**
   * Whether to serve and advertise an instance-level **shared inbox** at
   * `${baseUrl}/inbox` (ActivityPub §4.1 / §7.1.3), letting large peers
   * batch-deliver to this actor. Defaults to `true`; set `false` to publish no
   * `endpoints.sharedInbox` and serve no shared-inbox route.
   */
  readonly sharedInbox?: boolean;

  /**
   * Whether inbound event RSVPs require manual approval. When `false` (the
   * default) a `Join` targeting an event this actor owns is auto-`Accept`ed —
   * the participant is recorded `accepted` and a signed `Accept` is delivered to
   * their inbox, mirroring the auto-`Accept` of a `Follow`. When `true` the
   * participant is recorded `pending` and no `Accept` is sent; emitting the
   * eventual `Accept`/`Reject` is a C2S concern (out of scope for v1, like
   * manual follower approval).
   */
  readonly manuallyApprovesJoins?: boolean;

  /**
   * Origin verification for group-relayed (FEP-1b12 `Announce`-unwrapped)
   * activities — always asynchronous, never in the inbox POST path
   * (spec/fediverse-interop.md §2.2):
   *
   * - `"tiered"` (default): content (`Create`/`Update`/`Delete`) is verified
   *   on the next alarm tick; votes (`Like`/`Dislike`) are verified in
   *   periodic batched sweeps and stay provisional until swept.
   * - `"immediate"`: every relayed activity verifies on the next alarm tick.
   * - `"off"`: trust the followed group; rows stay `pending` and rely on
   *   their `relayed_by` provenance alone.
   */
  readonly verifyRelayedObjects?: RelayVerificationMode;

  /**
   * Actor IRIs authorized to moderate a `Group` actor (`actor.type ===
   * "Group"`): a signed `Remove` targeting the `followers` collection bans
   * the named member (drops them and rejects their future activities); a
   * signed `Remove` targeting the `outbox` un-announces a member post (the
   * FEP-1b12 producer side's moderation primitives, #376). Ignored for a
   * `Person` actor. Checked against the HTTP-signature-verified signer, never
   * the unverified `actor` field alone. Defaults to empty (no moderators).
   */
  readonly moderators?: readonly string[];

  /**
   * Let the owner change the display name, the bio and the profile fields from
   * a Mastodon client app, through `createActivitypubMastodonApi`. Defaults to
   * `false`. The actor's Durable Object stores the change, and it then wins over
   * {@link actor} part by part: a part that the owner has not changed still
   * follows the config. The actor document is then read from the Durable Object
   * on each request. Set `false` again to go back to the configured profile;
   * followers are told, and the stored change stays.
   */
  readonly editableProfile?: boolean;

  /**
   * Send Web Push to the owner's Mastodon apps, which subscribe through
   * `createActivitypubMastodonApi`: a mention, a like, a boost or a new follower
   * then reaches an app that is closed. The key is a secret binding's value,
   * parsed. It needs `@dwk/mastodon-api`'s D1 binding `AUTH_DB` in the Worker
   * that has the Durable Object. Without this, apps cannot subscribe. A malformed key fails at
   * startup.
   */
  readonly webPush?: WebPushConfig;

  /** Members served per `OrderedCollection` page. Defaults to 50. */
  readonly pageSize?: number;

  /** Max delivery attempts before a queued activity is dropped. Defaults to 8. */
  readonly deliveryMaxAttempts?: number;

  /** Base backoff (ms) for delivery retries (doubled per attempt). Defaults to 60_000. */
  readonly deliveryBaseDelayMs?: number;

  /**
   * How long a resolved (`Ignore`d) inbound `Flag` report is kept before its
   * `inbox` row is hard-deleted (#502). `Ignore` only tombstones a report
   * (sets `resolved_at`); this bounds how long a dismissed report still
   * occupies DO SQLite storage — otherwise a hostile peer directly controls
   * how much storage its reports cost, even after every one is resolved.
   * A report that the owner makes from a Mastodon app is kept as long.
   * Defaults to 30 days.
   */
  readonly reportRetentionDays?: number;

  /** Accepted clock skew (seconds) on inbound signed `Date` headers. Defaults to 300. */
  readonly clockSkewSeconds?: number;

  /** Software identity for the NodeInfo document. Defaults to this package. */
  readonly software?: SoftwareInfo;

  /**
   * `User-Agent` sent on every outbound fediverse request (key resolution,
   * delivery, discovery). Defaults to {@link DEFAULT_USER_AGENT}. Some
   * peers — and the anti-scraper challenge layers (e.g.
   * [Anubis](https://github.com/TecharoHQ/anubis/issues/31)) a growing number
   * of hosts run in front of federated software — allow- or deny-list on this
   * header; override it to identify this deployment specifically (e.g. with
   * an operator contact URL), the usual courtesy for peers that allowlist by
   * UA.
   */
  readonly userAgent?: string;

  /**
   * Resolve a `keyId` to its owner + PEM key for inbound verification. Defaults
   * to fetching the `keyId` (an actor or key IRI) as AS2 and reading
   * `publicKey`. Supply your own to add caching or a key store.
   */
  readonly keyResolver?: KeyResolver;

  /**
   * Override inbound signature verification entirely (e.g. to plug in
   * `@dwk/http-signatures`). When set, the built-in draft-cavage verifier and
   * {@link keyResolver} are bypassed.
   */
  readonly verifyInboxSignature?: InboxVerifier;

  /** `fetch` used for key resolution and outbound delivery. Defaults to global `fetch`. */
  readonly fetch?: typeof fetch;

  /** Injectable clock (epoch ms) for deterministic tests. Defaults to `Date.now`. */
  readonly now?: () => number;

  /** Structured-logging seam; defaults to a no-op. */
  readonly logger?: Logger;
  /** Metrics seam; defaults to a no-op. */
  readonly metrics?: Metrics;
}

/** Fully-resolved configuration with defaults applied and IRIs derived. */
export interface ResolvedConfig {
  readonly baseUrl: string;
  readonly actor: ActorProfile;
  readonly iris: ActorIris;
  /** The actor's canonical WebFinger handle, `acct:<username>@<domain>` (FEP-2c59). */
  readonly webfinger: string;
  /** The actor's profile-page IRI, emitted as the actor document's `url`. */
  readonly url: string;
  /** Instance-level shared inbox IRI, or `undefined` when not served. */
  readonly sharedInbox?: string;
  /** Whether inbound event RSVPs (`Join`) are held `pending` instead of auto-accepted. */
  readonly manuallyApprovesJoins: boolean;
  readonly verifyRelayedObjects: RelayVerificationMode;
  /** Actor IRIs authorized to moderate a `Group` actor. Defaults to empty. */
  readonly moderators: readonly string[];
  readonly publicKeyPem: string;
  readonly privateKeyPem?: string;
  readonly integrityKey?: JsonWebKey;
  readonly publishToken?: string;
  readonly editableProfile: boolean;
  readonly webPush?: WebPushConfig;
  /** {@link profileSource} of the config this was resolved from. */
  readonly profileSource: string;
  readonly pageSize: number;
  readonly deliveryMaxAttempts: number;
  readonly deliveryBaseDelayMs: number;
  /** Retention window (ms) for a resolved or own `Flag` report before hard-delete (#502). */
  readonly reportRetentionMs: number;
  readonly clockSkewSeconds: number;
  readonly software: SoftwareInfo;
  readonly userAgent: string;
  readonly keyResolver: KeyResolver;
  readonly verifyInboxSignature?: InboxVerifier;
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly logger: Logger;
  readonly metrics: Metrics;
}

/**
 * Internal headers the trusted front door uses to hand verified facts and the
 * config subset the DO needs (including signing key material, which never leaves
 * Cloudflare's network) to the Durable Object.
 */
export const INTERNAL_HEADERS = {
  /** The verified actor IRI that signed an inbound `POST /inbox` (absent ⇒ unverified). */
  signedActor: "x-ap-signed-actor",
  /** JSON config subset the DO needs (IRIs, delivery policy, signing key). */
  config: "x-ap-config",
  /**
   * Marks an owner-authorized request — one the front door only forwards after
   * checking the publish bearer token: `POST <actor>/outbox`,
   * `POST <actor>/publish`, and the owner blocklist read `GET <actor>/blocked`.
   */
  publish: "x-ap-publish",
  /**
   * Marks an owner-authorized quiet-insert publish (`?skipDelivery=1` on
   * `POST <actor>/outbox` or `POST <actor>/publish`): insert into the outbox
   * without follower fan-out, relationship routing, community delivery, or
   * arming the delivery alarm — the backfill seam (#451).
   */
  skipDelivery: "x-ap-skip-delivery",
  /**
   * On an owner's `Follow`, or `Undo` of one: do nothing, and answer `200`,
   * when there is nothing to change (the target is already followed, requested
   * or blocked, or is not followed). The check is in the Durable Object because
   * two presses of one button can arrive together.
   */
  once: "x-ap-once",
  /**
   * Marks a request for an owner-only **internal** DO route (`__inbox`,
   * `__following`, `__profile`) that has no public front-door equivalent. Set
   * only by the composing Worker's own trusted callers (the MCP tool /
   * syndication provider, the front door itself); the DO refuses those routes without it, so a future front-door
   * route that forwarded such a path could not expose the owner's inbox.
   */
  internal: "x-ap-internal",
} as const;

/** The config subset the front door forwards to the DO via {@link INTERNAL_HEADERS.config}. */
export interface ForwardedConfig {
  readonly iris: ActorIris;
  readonly actorName: string;
  /** The actor's AS2 type; `"Group"` enables member-post `Announce` fan-out and moderation (#376). */
  readonly actorType: "Person" | "Group";
  /** Shared inbox IRI the DO should also accept inbound `POST`s on, if served. */
  readonly sharedInbox?: string;
  readonly manuallyApprovesFollowers: boolean;
  /** Set when the account does not want to be found. */
  readonly undiscoverable?: true;
  /** Set while the owner's stored profile edit is in use. */
  readonly editableProfile?: true;
  /** Whether inbound event RSVPs (`Join`) are held `pending` instead of auto-accepted. */
  readonly manuallyApprovesJoins: boolean;
  /** Origin-verification mode for group-relayed activities (§2.2). */
  readonly verifyRelayedObjects: RelayVerificationMode;
  /** Actor IRIs authorized to moderate this `Group` actor. Empty for a `Person`. */
  readonly moderators: readonly string[];
  readonly pageSize: number;
  readonly deliveryMaxAttempts: number;
  readonly deliveryBaseDelayMs: number;
  /** Retention window (ms) for a resolved or own `Flag` report before hard-delete (#502). */
  readonly reportRetentionMs: number;
  readonly keyId: string;
  /** Private key (PKCS#8 PEM) so the DO can sign deliveries from its alarm. */
  readonly privateKeyPem?: string;
  /** Ed25519 JWK so the DO can add FEP-8b32 proofs to deliveries from its alarm. */
  readonly integrityKey?: JsonWebKey;
  /** VAPID key and contact so the DO can send Web Push from its alarm. */
  readonly webPush?: WebPushConfig;
  /** `User-Agent` the DO sends on outbound deliveries from its alarm. */
  readonly userAgent: string;
}

const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_MAX_ATTEMPTS = 8;
const DEFAULT_BASE_DELAY_MS = 60_000;
const DEFAULT_CLOCK_SKEW_SECONDS = 300;
const DEFAULT_REPORT_RETENTION_DAYS = 30;

/** An ISO 8601 date, or a date-time with an offset (`actor.published`). */
const JOIN_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;

/** Whether `value` is such a date, and one that exists. */
function isJoinDate(value: unknown): value is string {
  if (typeof value !== "string" || !JOIN_DATE_RE.test(value)) return false;
  // `Date.parse` reads February 30 as March 2.
  const day = value.slice(0, 10);
  const parsed = new Date(day);
  return (
    !Number.isNaN(Date.parse(value)) &&
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === day
  );
}

const DEFAULT_SOFTWARE: SoftwareInfo = {
  name: "dwk-activitypub",
  version: "0.0.0",
};

/** Strip a trailing slash so path joins are unambiguous. */
function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
}

/** Derive the actor + collection IRIs from a base URL and username. */
export function deriveIris(baseUrl: string, username: string): ActorIris {
  return irisOf(`${baseUrl}/users/${encodeURIComponent(username)}`);
}

/** The addresses that go with an actor's own address. */
export function irisOf(id: string): ActorIris {
  return {
    id,
    inbox: `${id}/inbox`,
    outbox: `${id}/outbox`,
    followers: `${id}/followers`,
    following: `${id}/following`,
    keyId: `${id}#main-key`,
  };
}

/** Ceiling on an untrusted key/actor document's size (bytes). */
const MAX_KEY_DOC_BYTES = 1024 * 1024;

/**
 * The default key resolver: fetch the `keyId` (an actor or fragment IRI) as AS2
 * and read its embedded `publicKey`. Returns `null` when the document cannot be
 * fetched or carries no usable key, which the verifier maps to a rejection.
 *
 * The `keyId` comes from an unauthenticated inbound `POST /inbox`, so the fetch
 * runs through `@dwk/safe-fetch`'s {@link safeFetch} — the repo's SSRF-safe
 * primitive that re-validates the host on **every** redirect hop (not just the
 * initial URL), refusing non-`https:` schemes and private / loopback /
 * link-local targets. A plain guard on the initial URL would be bypassable via
 * a `302` from a public host to `169.254.169.254`; hop-by-hop revalidation
 * closes that. The body is read with a hard byte ceiling so a hostile remote
 * cannot exhaust memory.
 *
 * Critically, the resolved `owner` is bound to the origin that served the key:
 * a key document may only speak for an actor on its **own** origin. Without this
 * an attacker could host a key document at `https://evil.example/key` declaring
 * `owner: https://victim.example/users/alice`, sign an activity with their own
 * key, and have the verifier attribute it to the victim (actor impersonation),
 * since the signature is checked against *this* document's key.
 *
 * A server can also show files that its users made. So the document must have an
 * ActivityPub media type, and unless it is the account's own document, the
 * account must name the key too ({@link accountHasKey}).
 */
function defaultKeyResolver(
  fetchImpl: typeof fetch,
  logger: Logger,
  userAgent: string,
  signer: SignerKey | null,
): KeyResolver {
  const getDocument = async (url: string) =>
    safeFetch(
      fetchImpl,
      url,
      {
        headers: {
          ...(signer ? await signGetRequest(url, signer) : {}),
          accept: "application/activity+json",
          "user-agent": userAgent,
        },
      },
      { allowedSchemes: ["https:"], timeoutMs: 10_000 },
    );

  /** Whether the document of the account `owner` has this key. */
  const accountHasKey = async (
    owner: string,
    keyId: string,
    pem: string,
  ): Promise<boolean> => {
    let account: unknown;
    try {
      const { response, url } = await getDocument(owner);
      if (
        !response.ok ||
        !isActivityMediaType(response.headers.get("content-type")) ||
        new URL(url).origin !== new URL(owner).origin
      ) {
        await response.body?.cancel();
        return false;
      }
      account = await readJsonCapped(response, MAX_KEY_DOC_BYTES);
    } catch {
      return false;
    }
    if (!account || typeof account !== "object") return false;
    const { id, publicKey } = account as Record<string, unknown>;
    return (
      id === owner &&
      (Array.isArray(publicKey) ? publicKey : [publicKey]).some(
        (key: Record<string, unknown> | null | undefined) =>
          key?.id === keyId && key.publicKeyPem === pem,
      )
    );
  };

  return async (keyId: string): Promise<ResolvedKey | KeyGone | null> => {
    // The key IRI is the actor (or key) document URL with its fragment
    // stripped. Parse it as a URL so the fragment is removed per the URL spec
    // (rather than by string surgery) and an unparseable `keyId` is rejected
    // before it reaches `fetch`.
    let keyUrl: URL;
    try {
      keyUrl = new URL(keyId);
      keyUrl.hash = "";
    } catch {
      // `keyId` comes straight off an unauthenticated inbound `Signature`
      // header, so a malformed one costs an attacker nothing to produce —
      // `debug`, not `warn`, so spamming it isn't a free way to generate
      // operator-facing noise. No `host`: the IRI never parsed, so there's
      // none to report.
      logger.debug(ActivityPubLogEvent.KeyResolutionFailed, {
        reason: "bad_key_id",
      });
      return null;
    }
    const host = hostFromUrl(keyUrl.href);
    let response: Response;
    // The URL the document was actually served from, after any redirects — the
    // binding below uses THIS, not the requested `keyId`, so an open redirect on
    // the requested origin (`keyId` on victim.example → 302 → attacker content)
    // cannot smuggle an attacker-served key in under the victim's origin.
    let servedUrl: string;
    try {
      // `safeFetch` enforces `https:`-only + a public host on the initial URL
      // and on every redirect hop (throwing `SsrfError` on any violation); a
      // rejection resolves to `null`. `timeoutMs` bounds the whole chain so a
      // slow remote cannot stall inbox verification. A descriptive `User-Agent`
      // is sent because some hosts' anti-scraper challenge layers treat an
      // unidentified client as a bot (see {@link ActivityPubConfig.userAgent}).
      // Unlike `guardedFetch` (which wraps an arbitrary caller-supplied
      // `init` and so preserves a caller-set `User-Agent`), this request is
      // built entirely by this function — there is no caller header to
      // preserve, so it's set unconditionally.
      // Signed as this actor when it has a private key: a peer in Mastodon's
      // authorized-fetch mode answers an unsigned key fetch with `401`.
      ({ response, url: servedUrl } = await getDocument(keyUrl.href));
    } catch (error) {
      // Covers both a network/timeout failure and `safeFetch` giving up after
      // too many redirect hops — the latter is the shape a challenge/bot-wall
      // that redirects a cookieless client back to itself produces. The error
      // `message` is never logged: for `SsrfError` and for the redirect-loop
      // case it embeds the full requested URL(s) (per `@dwk/log`'s redaction
      // policy — see `hostFromUrl` — only sanitized hosts belong in a log
      // line), so only machine-readable detail is recorded: the error's
      // `name`, and `SsrfError`'s own `reason` and (host-only) `host`.
      logger.warn(ActivityPubLogEvent.KeyResolutionFailed, {
        reason: "fetch_error",
        host,
        errorName: error instanceof Error ? error.name : "unknown",
        ...(error instanceof SsrfError
          ? { ssrfReason: error.reason, ssrfHost: error.host }
          : {}),
      });
      return null;
    }
    if (response.status === 410) {
      // `410 Gone` means the key document is gone for good — Mastodon answers
      // it for a deleted account, then broadcasts that account's `Delete` to
      // every inbox it knows. No retry will ever verify such an activity, so
      // this is `KEY_GONE`, not a `null` miss that asks the peer to redeliver.
      // `404` stays a `null` miss: it can be temporary (a replica answering
      // before the actor row exists, a misroute during a migration, or a
      // server that hides a block behind `404`), and dropping a real activity
      // on it would be a silent loss. `debug`: any `keyId` can point at a
      // `410`, so it's no operator-facing signal.
      logger.debug(ActivityPubLogEvent.KeyResolutionFailed, {
        reason: "gone",
        host,
        status: response.status,
      });
      // Name the gone document (so the actor's Durable Object can drop it as
      // a follower) only when the `410` came from its own origin. A redirect
      // to another origin's `410` says nothing about this IRI.
      let servedOrigin: string | null = null;
      try {
        servedOrigin = new URL(servedUrl).origin;
      } catch {
        // `safeFetch` reports a parsed URL; this only guards the contract.
      }
      return servedOrigin === keyUrl.origin ? keyGone(keyUrl.href) : KEY_GONE;
    }
    if (!response.ok) {
      logger.warn(ActivityPubLogEvent.KeyResolutionFailed, {
        reason: "http_status",
        host,
        status: response.status,
      });
      return null;
    }
    if (!isActivityMediaType(response.headers.get("content-type"))) {
      await response.body?.cancel();
      logger.debug(ActivityPubLogEvent.KeyResolutionFailed, {
        reason: "content_type",
        host,
      });
      return null;
    }
    const doc = await readJsonCapped(response, MAX_KEY_DOC_BYTES);
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      // The document's shape is fully attacker-controlled once they own (or
      // merely point `keyId` at) a reachable URL, so this is `debug` noise
      // alongside `bad_key_id` rather than an operator-facing `warn`.
      logger.debug(ActivityPubLogEvent.KeyResolutionFailed, {
        reason: "bad_shape",
        host,
      });
      return null;
    }
    const publicKey = (doc as Record<string, unknown>).publicKey;
    if (!publicKey || typeof publicKey !== "object") {
      logger.debug(ActivityPubLogEvent.KeyResolutionFailed, {
        reason: "no_public_key",
        host,
      });
      return null;
    }
    const pem = (publicKey as Record<string, unknown>).publicKeyPem;
    const owner =
      (publicKey as Record<string, unknown>).owner ??
      (doc as Record<string, unknown>).id;
    if (typeof pem !== "string" || typeof owner !== "string") {
      logger.debug(ActivityPubLogEvent.KeyResolutionFailed, {
        reason: "bad_shape",
        host,
      });
      return null;
    }
    // Bind the key to the origin that actually served it (post-redirect): reject
    // a document that claims ownership by an actor on a different origin (the
    // impersonation vector).
    let ownerUrl: URL;
    let servedOrigin: string;
    try {
      ownerUrl = new URL(owner);
      servedOrigin = new URL(servedUrl).origin;
    } catch {
      logger.debug(ActivityPubLogEvent.KeyResolutionFailed, {
        reason: "bad_owner_url",
        host,
      });
      return null;
    }
    if (ownerUrl.origin !== servedOrigin) {
      // An actual impersonation attempt (or a misconfigured peer), not mere
      // malformed input — worth an operator's attention, so `warn`.
      logger.warn(ActivityPubLogEvent.KeyResolutionFailed, {
        reason: "owner_origin_mismatch",
        host,
      });
      return null;
    }
    const isAccount =
      ownerUrl.href === new URL(servedUrl).href &&
      (doc as Record<string, unknown>).id === owner;
    if (!isAccount && !(await accountHasKey(owner, keyId, pem))) {
      logger.warn(ActivityPubLogEvent.KeyResolutionFailed, {
        reason: "owner_unconfirmed",
        host,
      });
      return null;
    }
    return { owner, publicKeyPem: pem };
  };
}

/** Apply defaults and derive IRIs from raw {@link ActivityPubConfig}. */
export function resolveConfig(config: ActivityPubConfig): ResolvedConfig {
  if (!config.baseUrl) {
    throw new Error("@dwk/activitypub: `baseUrl` is required");
  }
  if (!config.actor || !config.actor.username) {
    throw new Error("@dwk/activitypub: `actor.username` is required");
  }
  if (!config.publicKeyPem) {
    throw new Error("@dwk/activitypub: `publicKeyPem` is required");
  }
  if (config.integrityKey !== undefined)
    assertIntegrityKey(config.integrityKey);
  if (config.webPush !== undefined) assertWebPushConfig(config.webPush);
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const fetchImpl = config.fetch ?? fetch;
  const sharedInbox =
    (config.sharedInbox ?? true) ? `${baseUrl}/inbox` : undefined;
  // FEP-2c59 handle: the WebFinger `acct:` URI for this actor. The domain
  // defaults to the actor-URL hostname (not `host` — a WebFinger handle never
  // carries a port) but may be overridden when handles live on a different
  // domain than the actor is served from.
  const acctDomain = config.acctDomain ?? new URL(baseUrl).hostname;
  const webfinger = `acct:${config.actor.username}@${acctDomain}`;
  // Profile page: one actor per baseUrl, so its home page is the profile
  // unless the owner points elsewhere. Peers follow this link verbatim, so a
  // relative or malformed override fails loudly here rather than shipping a
  // broken "open profile" link to every peer. A bare origin gets its `/`:
  // Mastodon compares a page's `rel="me"` links with this value as text, and the
  // form without the slash is a different string. Nothing else is rewritten, as
  // `new URL().href` would: an IDN host or a non-ASCII path in its serialized
  // form no longer equals the owner's links, or the host of the actor `id`.
  const profileUrl = config.actor.url ?? `${baseUrl}/`;
  if (!URL.canParse(profileUrl)) {
    throw new Error("@dwk/activitypub: `actor.url` must be an absolute URL");
  }
  const url = /^https?:\/\/[^/?#\\]+$/i.test(profileUrl)
    ? `${profileUrl}/`
    : profileUrl;
  // Header image: peers fetch it to cache their own copy, so a relative or
  // non-web URL, or one that would publish credentials, fails loudly here.
  const image = config.actor.image;
  if (image !== undefined) {
    const parsed = URL.canParse(image) ? new URL(image) : undefined;
    if (parsed?.protocol !== "http:" && parsed?.protocol !== "https:") {
      throw new Error(
        "@dwk/activitypub: `actor.image` must be an absolute http(s) URL",
      );
    }
    if (parsed.username !== "" || parsed.password !== "") {
      throw new Error(
        "@dwk/activitypub: `actor.image` must not carry credentials",
      );
    }
  }
  // alsoKnownAs (#534): a Mastodon Move target's aliases are followed
  // verbatim by every peer resolving the migration, so a malformed one fails
  // loudly here rather than shipping a broken alias to the fediverse.
  for (const alias of config.actor.alsoKnownAs ?? []) {
    const protocol = URL.canParse(alias) ? new URL(alias).protocol : undefined;
    if (protocol !== "http:" && protocol !== "https:") {
      throw new Error(
        "@dwk/activitypub: `actor.alsoKnownAs` entries must be absolute http(s) URLs",
      );
    }
  }

  // Profile fields are published verbatim in the public actor document, so a
  // malformed entry, or a URL carrying credentials, fails loudly here.
  const fields = config.actor.fields;
  if (fields !== undefined && !Array.isArray(fields)) {
    throw new Error("@dwk/activitypub: `actor.fields` must be an array");
  }
  for (const field of fields ?? []) {
    if (
      typeof field?.name !== "string" ||
      field.name.trim() === "" ||
      typeof field.value !== "string" ||
      field.value.trim() === ""
    ) {
      throw new Error(
        "@dwk/activitypub: `actor.fields` entries need a non-empty `name` and `value`",
      );
    }
    const value = field.value.trim();
    if (URL.canParse(value)) {
      const url = new URL(value);
      if (url.username !== "" || url.password !== "") {
        throw new Error(
          "@dwk/activitypub: `actor.fields` URLs must not carry credentials",
        );
      }
    }
  }

  // The join date is sent to every peer. A time without an offset would mean
  // another moment on each host, and free text such as "July 5" is no date.
  const { published } = config.actor;
  if (published !== undefined && !isJoinDate(published)) {
    throw new Error(
      "@dwk/activitypub: `actor.published` must be an ISO 8601 date, or a date-time with an offset",
    );
  }

  const logger = config.logger ?? noopLogger;
  const userAgent = config.userAgent ?? DEFAULT_USER_AGENT;
  const iris = deriveIris(baseUrl, config.actor.username);
  const signer = config.privateKeyPem
    ? { keyId: iris.keyId, privateKeyPem: config.privateKeyPem }
    : null;

  return {
    baseUrl,
    actor: config.actor,
    iris,
    webfinger,
    url,
    sharedInbox,
    manuallyApprovesJoins: config.manuallyApprovesJoins ?? false,
    verifyRelayedObjects: config.verifyRelayedObjects ?? "tiered",
    moderators: config.moderators ?? [],
    publicKeyPem: config.publicKeyPem,
    privateKeyPem: config.privateKeyPem,
    ...(config.integrityKey ? { integrityKey: config.integrityKey } : {}),
    ...(config.webPush ? { webPush: config.webPush } : {}),
    publishToken: config.publishToken,
    editableProfile: config.editableProfile ?? false,
    profileSource: profileSource(config),
    pageSize: config.pageSize ?? DEFAULT_PAGE_SIZE,
    deliveryMaxAttempts: config.deliveryMaxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    deliveryBaseDelayMs: config.deliveryBaseDelayMs ?? DEFAULT_BASE_DELAY_MS,
    reportRetentionMs:
      (config.reportRetentionDays ?? DEFAULT_REPORT_RETENTION_DAYS) *
      24 *
      60 *
      60 *
      1000,
    clockSkewSeconds: config.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS,
    software: config.software ?? DEFAULT_SOFTWARE,
    userAgent,
    keyResolver:
      config.keyResolver ??
      defaultKeyResolver(fetchImpl, logger, userAgent, signer),
    verifyInboxSignature: config.verifyInboxSignature,
    fetch: fetchImpl,
    now: config.now ?? (() => Date.now()),
    logger,
    metrics: config.metrics ?? noopMetrics,
  };
}

/**
 * The conformance target's single env→config seam. `ConformanceEnv` is the
 * union of every mounted package's `Env` fragment — expressed as an interface
 * extends-chain so the compiler proves the fragments compose (shared bindings
 * like `BLOBS`, `GC_DB`, `AUTH_DB` must agree in type). `configsFor` builds
 * every package's config object from it; no package reads env directly
 * (spec/composition-contract.md).
 *
 * Not protocol logic: this package is deploy/test infrastructure and is never
 * published.
 *
 * @see docs/superpowers/specs/2026-07-04-conformance-target-design.md
 */

import {
  remoteInteractionLinks,
  type ActivityPubConfig,
  type ActivityPubEnv,
} from "@dwk/activitypub";
import type { AtprotoOauthConfig, AtprotoOauthEnv } from "@dwk/atproto-oauth";
import type { AtprotoPdsConfig, AtprotoPdsEnv } from "@dwk/atproto-pds";
import type { HostMetaConfig, HostMetaEnv } from "@dwk/host-meta";
import type { IndieAuthConfig, IndieAuthEnv } from "@dwk/indieauth";
import type { MastodonApiConfig, MastodonApiEnv } from "@dwk/mastodon-api";
import type { MicropubConfig, MicropubEnv } from "@dwk/micropub";
import type { MicrosubConfig, MicrosubEnv } from "@dwk/microsub";
import type { RemoteStorageConfig, RemoteStorageEnv } from "@dwk/remotestorage";
import type { SolidPodConfig, SolidPodEnv } from "@dwk/solid-pod";
import type { VcConfig, VcEnv } from "@dwk/vc";
import type { WebAuthnConfig, WebAuthnEnv } from "@dwk/webauthn";
import type { WebfingerConfig, WebfingerEnv } from "@dwk/webfinger";
import type { WebmentionConfig, WebmentionEnv } from "@dwk/webmention";
import type { WebSubConfig, WebSubEnv } from "@dwk/websub";

import type { AccessEnv } from "./access.js";
import {
  approveAuthorization,
  approveMastodonAuthorization,
} from "./approval.js";
import { storageAuthenticate } from "./storage-tokens.js";
import { timingSafeEqual } from "./timing-safe-equal.js";

/** The local part of the test identity's `acct:` handle and AP username. */
export const USERNAME = "conformance";

/** The join date of the account: the target's first deploy (#227). */
const JOINED = "2026-07-05T18:30:44.000Z";

/** Where other fediverse sites send their visitors; Mastodon's own path. */
export const REMOTE_INTERACTION_PATH = "/authorize_interaction";

/**
 * The topics that websub.rocks makes for its hub tests: it publishes them
 * itself and checks what this hub sends on. The own home page is the only other
 * topic, so the target does not work as a hub for everybody.
 */
const WEBSUB_ROCKS_TOPIC = /^https:\/\/websub\.rocks\/hub\/\d+\/pub\/\w+$/;

/** The scopes micropub.rocks requests; the only ones a Bearer token may carry. */
const MICROPUB_BEARER_SCOPES = [
  "create",
  "update",
  "delete",
  "undelete",
  "media",
] as const;

/**
 * Union of every mounted package's Env fragment, plus this Worker's own vars
 * and secrets. The extends-chain is deliberate: it fails to compile if two
 * packages ever declare the same binding at incompatible types.
 */
export interface ConformanceEnv
  extends
    IndieAuthEnv,
    MastodonApiEnv,
    MicropubEnv,
    MicrosubEnv,
    WebmentionEnv,
    WebSubEnv,
    WebfingerEnv,
    HostMetaEnv,
    ActivityPubEnv,
    WebAuthnEnv,
    VcEnv,
    SolidPodEnv,
    RemoteStorageEnv,
    AtprotoPdsEnv,
    AtprotoOauthEnv,
    AccessEnv {
  /** Public origin of the deployment (no trailing slash), e.g. `https://conformance.dwk.io`. */
  readonly BASE_URL: string;
  /** Always bound by this deployment; narrows the fragments' optional GC_DB. */
  readonly GC_DB: D1Database;
  /** Shared-secret bearer that authenticates as the pod owner (secret; interim until Solid-OIDC, P4). */
  readonly CONFORMANCE_ADMIN_TOKEN: string;
  /** ActivityPub actor keypair (PEM; private half is a secret). */
  readonly ACTIVITYPUB_PUBLIC_KEY_PEM: string;
  readonly ACTIVITYPUB_PRIVATE_KEY_PEM: string;
  /**
   * Bearer for the owner publish endpoints (`POST <actor>/outbox` and
   * `/publish`) — the fedify suite's fanout/announce-unwrap cases drive them
   * (secret; optional: when unset, owner publishing stays disabled and those
   * cases report `skipped`).
   */
  readonly ACTIVITYPUB_PUBLISH_TOKEN?: string;
  /**
   * VAPID key for Web Push to Mastodon apps: a private P-256 JWK as JSON
   * (secret; optional: when unset, apps cannot subscribe).
   */
  readonly WEB_PUSH_KEY?: string;
  /** atproto session credentials (secrets). */
  readonly ATPROTO_PASSWORD: string;
  readonly ATPROTO_JWT_SECRET: string;
}

/** The test identity's WebID (owner of both pods). */
export function ownerWebId(env: ConformanceEnv): string {
  return `${env.BASE_URL}/profile/card#me`;
}

/**
 * Interim owner authentication for the Solid pods: a shared-secret bearer
 * resolves to the owner WebID. Replaced by real Solid-OIDC in P4.
 */
function adminAuthenticate(
  env: ConformanceEnv,
): SolidPodConfig["authenticate"] {
  return (request) => {
    // Refuse outright when the secret is unset — otherwise a literal
    // "Bearer undefined" header would authenticate.
    const auth = request.headers.get("authorization");
    if (
      env.CONFORMANCE_ADMIN_TOKEN &&
      auth !== null &&
      timingSafeEqual(auth, `Bearer ${env.CONFORMANCE_ADMIN_TOKEN}`)
    ) {
      return {
        webid: ownerWebId(env),
        jti: crypto.randomUUID(),
        jkt: "conformance-admin",
      };
    }
    return null;
  };
}

/** `/storage/<account>/<path>` → the account and the path in its storage. */
function parseStoragePath(
  pathname: string,
): { account: string; path: string } | null {
  const match = /^\/storage\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!match || match[1] === undefined) return null;
  return { account: decodeURIComponent(match[1]), path: match[2] ?? "/" };
}

export interface TargetConfigs {
  readonly webfinger: WebfingerConfig;
  readonly hostMeta: HostMetaConfig;
  readonly indieauth: IndieAuthConfig;
  readonly mastodonApi: Omit<MastodonApiConfig, "backend">;
  readonly micropub: MicropubConfig;
  readonly microsub: MicrosubConfig;
  readonly webmention: WebmentionConfig;
  readonly websub: WebSubConfig;
  readonly activitypub: ActivityPubConfig;
  readonly remotestorage: RemoteStorageConfig;
  readonly solidPod: SolidPodConfig;
  readonly davPod: SolidPodConfig;
  readonly webauthn: WebAuthnConfig;
  readonly vc: VcConfig;
  readonly atproto: AtprotoPdsConfig;
  readonly atprotoOauth: AtprotoOauthConfig;
}

/** Build every package's config from the deployment env. */
export function configsFor(env: ConformanceEnv): TargetConfigs {
  const base = env.BASE_URL;
  const host = new URL(base).host;
  const me = `${base}/`;
  return {
    webfinger: {
      resources: {
        [`acct:${USERNAME}@${host}`]: {
          subject: `acct:${USERNAME}@${host}`,
          links: [
            {
              rel: "http://webfinger.net/rel/profile-page",
              href: me,
            },
            {
              rel: "self",
              type: "application/activity+json",
              href: `${base}/users/${USERNAME}`,
            },
            ...remoteInteractionLinks(`${base}${REMOTE_INTERACTION_PATH}`),
          ],
        },
      },
    },
    hostMeta: { webfingerUrl: `${base}/.well-known/webfinger` },
    indieauth: {
      baseUrl: base,
      approveAuthorization: approveAuthorization(env),
      // micropub.rocks only sends Bearer tokens, so without this it can't
      // authenticate here and the Micropub suite can't run
      // (conformance/micropub-qa.md). Narrowed to the Micropub scopes, and
      // only Micropub accepts them (`acceptBearerTokens` below): the rest of
      // the target stays DPoP-only.
      bearerTokens: { scopes: MICROPUB_BEARER_SCOPES },
    },
    mastodonApi: {
      baseUrl: base,
      instance: {
        title: "Conformance Target",
        description:
          "Deployed composition of the @dwk/workers packages; the target the hosted conformance suites run against.",
      },
      account: {
        username: USERNAME,
        displayName: "Conformance Target",
        // Without this, clients render the entity fallback epoch as "Joined
        // December 31, 1969" (client-QA run 2026-07-23,
        // conformance/mastodon-client-qa.md).
        createdAt: JOINED,
      },
      approveAuthorization: approveMastodonAuthorization(env),
      // So that the write routes get a client-QA run here before a release.
      allowWrites: true,
    },
    micropub: { baseUrl: base, me, acceptBearerTokens: true },
    microsub: { baseUrl: base, me },
    webmention: { baseUrl: base },
    websub: {
      baseUrl: base,
      hubUrl: `${base}/websub`,
      isAllowedTopic: (topic) =>
        topic === me || topic === base || WEBSUB_ROCKS_TOPIC.test(topic),
    },
    activitypub: {
      baseUrl: base,
      actor: {
        username: USERNAME,
        name: "Conformance Target",
        // The same date for the apps of people on other servers.
        published: JOINED,
      },
      publicKeyPem: env.ACTIVITYPUB_PUBLIC_KEY_PEM,
      privateKeyPem: env.ACTIVITYPUB_PRIVATE_KEY_PEM,
      // The owner's edit screen in a Mastodon client
      // (conformance/mastodon-client-qa.md).
      editableProfile: true,
      ...(env.ACTIVITYPUB_PUBLISH_TOKEN
        ? { publishToken: env.ACTIVITYPUB_PUBLISH_TOKEN }
        : {}),
      ...(env.WEB_PUSH_KEY
        ? {
            webPush: {
              privateKey: JSON.parse(env.WEB_PUSH_KEY) as JsonWebKey,
              contact: me,
            },
          }
        : {}),
    },
    remotestorage: {
      baseUrl: base,
      parsePath: parseStoragePath,
      authenticate: storageAuthenticate(
        env,
        (pathname) => parseStoragePath(pathname)?.account,
      ),
    },
    solidPod: {
      baseUrl: `${base}/pod`,
      owner: ownerWebId(env),
      authenticate: adminAuthenticate(env),
    },
    // The litmus pod: its own DO (keyed by baseUrl), deliberately separate
    // from /pod — same-pod dual-door mounting is deferred to P4.
    davPod: {
      baseUrl: `${base}/dav`,
      owner: ownerWebId(env),
      authenticate: adminAuthenticate(env),
    },
    webauthn: {
      rpId: host,
      rpName: "dwk conformance target",
      origin: base,
      // A test site with no real users: the suites register and issue freely.
      authorize: () => true,
    },
    vc: { baseUrl: base, authorize: () => true },
    atproto: {
      baseUrl: base,
      password: env.ATPROTO_PASSWORD,
      jwtSecret: env.ATPROTO_JWT_SECRET,
    },
    atprotoOauth: { baseUrl: base, clientName: "Conformance Target" },
  };
}

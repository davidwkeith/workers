/**
 * Configuration for {@link createMastodonApi}. Per the composition contract the
 * package never reads the global environment — instance metadata, the owner
 * account, and the approval hook all arrive here, so it can be instantiated
 * multiple times and tested in isolation.
 */

import type { MastodonBackend } from "./backend.js";
import type { WebPushConfig } from "./web-push.js";

/** Cloudflare bindings required by `@dwk/mastodon-api`. */
export interface MastodonApiEnv {
  /**
   * D1 database holding apps, codes, tokens, markers, and push subscriptions
   * (shared `AUTH_DB`).
   */
  readonly AUTH_DB: D1Database;
}

/**
 * The binding for pictures, which a deployment can leave out: the media routes
 * then answer `404`. It is not an optional member of {@link MastodonApiEnv},
 * because an `Env` could then not extend both that and the env of
 * `@dwk/micropub`, where the same binding is required.
 */
export interface MastodonMediaEnv {
  /**
   * R2 bucket for the pictures that an app uploads. It has the name that
   * `@dwk/micropub` uses, so that a site has one bucket for its media. The keys
   * here start with `mastodon/`.
   */
  readonly MEDIA: R2Bucket;
}

/** What the handler reads. */
export type MastodonHandlerEnv = MastodonApiEnv & Partial<MastodonMediaEnv>;

/** One rule of the site, as an app shows it. */
export interface InstanceRule {
  readonly text: string;
  /** A longer explanation. */
  readonly hint?: string;
}

/** A longer text about the site, with the date of its last change. */
export interface InstanceDocument {
  /** The text, as HTML. It goes to the apps as it is. */
  readonly content: string;
  /** When the text last changed (ISO 8601). */
  readonly updatedAt: string;
}

/** Instance-level metadata served by the `instance` endpoints. */
export interface InstanceMetadata {
  /** Instance title. */
  readonly title: string;
  /** Longer instance description. */
  readonly description?: string;
  /** Contact email surfaced in the instance documents. */
  readonly contactEmail?: string;
  /** ISO 639-1 content languages. Defaults to `["en"]`. */
  readonly languages?: readonly string[];
  /** Thumbnail image URL. */
  readonly thumbnail?: string;
  /** The rules, in order. The id of a rule is its place in this list, from 1. */
  readonly rules?: readonly InstanceRule[];
  /** The privacy policy. Without it, its call answers `404`. */
  readonly privacyPolicy?: InstanceDocument;
  /** The text of an "About" page. */
  readonly extendedDescription?: InstanceDocument;
}

/** The single owner account this deployment serves. */
export interface OwnerAccount {
  /** The `acct:` local part / login handle. */
  readonly username: string;
  /** Display name; defaults to {@link username}. */
  readonly displayName?: string;
  /** Bio, as HTML. Defaults to empty. */
  readonly note?: string;
  /** Profile page URL; defaults to `${baseUrl}/users/${username}`. */
  readonly url?: string;
  /** Avatar image URL; a transparent-pixel data URI when unset. */
  readonly avatar?: string;
  /** Header image URL; a transparent-pixel data URI when unset. */
  readonly header?: string;
  /** Account creation date (ISO 8601). Defaults to the Unix epoch. */
  readonly createdAt?: string;
}

/** A validated authorization request handed to the approval hook. */
export interface MastodonAuthorizationRequest {
  readonly clientId: string;
  /** Registered `client_name`, for the consent screen. */
  readonly clientName: string;
  /** The exact-matched redirect URI (may be `urn:ietf:wg:oauth:2.0:oob`). */
  readonly redirectUri: string;
  /** Space-separated requested scopes (echoed as granted, never narrowed). */
  readonly scope: string;
  readonly scopes: readonly string[];
  /** Opaque client state, echoed back on redirect. */
  readonly state?: string;
}

/** The approval hook's affirmative decision. */
export interface MastodonApproval {
  readonly approved: true;
}

/**
 * Authentication + consent hook — the deployer's concern, exactly as
 * `@dwk/indieauth`'s `approveAuthorization`. Return a {@link MastodonApproval}
 * to mint a code and redirect, or a `Response` to take over the exchange
 * (render a login/consent page); the library returns that `Response` unchanged.
 */
export type ApproveMastodonAuthorization = (
  request: MastodonAuthorizationRequest,
  httpRequest: Request,
) => Promise<MastodonApproval | Response>;

/** Configuration passed to {@link createMastodonApi}. */
export interface MastodonApiConfig {
  /** Public origin of the composed Worker, e.g. `https://example.com`. */
  readonly baseUrl: string;
  readonly instance: InstanceMetadata;
  readonly account: OwnerAccount;
  readonly approveAuthorization: ApproveMastodonAuthorization;
  /**
   * Suffix for the compatibility `version` string
   * `"4.3.0 (compatible; dwk-workers/<softwareVersion>)"`. Defaults to `"0"`.
   */
  readonly softwareVersion?: string;
  /** Authorization-code lifetime in seconds. Defaults to 600. */
  readonly authorizationCodeLifetimeSeconds?: number;
  /** Page-size defaults/ceiling for the phase-2 list endpoints. */
  readonly pageSize?: { readonly default: number; readonly max: number };
  /** Live-count + timeline backend; absent in phase 1 (counts render as 0). */
  readonly backend?: MastodonBackend;
  /**
   * Opt-in owner write surface. Default (absent / `false`) keeps the API
   * read-only — every write route answers `404`, so the plain-bearer token
   * exception stays strictly read-only as documented. Setting it `true`
   * extends that documented DPoP-everywhere exception to **owner-scoped
   * writes**: a `write`-scoped bearer for the single owner account may author
   * on this deployment. See `spec/packages/mastodon-api.md` § Write surface.
   */
  readonly allowWrites?: boolean;
  /**
   * Let the owner's apps subscribe to Web Push. Without it, the push routes
   * answer `404` and no document names a key. The {@link backend} must also
   * send: `@dwk/activitypub`'s adapter sets this from its own `webPush`.
   */
  readonly webPush?: WebPushConfig;
}

/** The one local account id this deployment ever mints (single-owner). */
export const OWNER_ACCOUNT_ID = "1";

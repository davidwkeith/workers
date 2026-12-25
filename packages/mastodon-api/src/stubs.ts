/**
 * Valid-but-empty stub endpoints. Clients call these at startup and several
 * hard-error on `404`/`500`, so each returns `200` with an empty-but-valid
 * body. The roster is data-driven so conformance runs can grow it without
 * new code paths (spec/mastodon-client-api.md, Decision 3).
 */

import type { Scope } from "./auth.js";
import { refuseUnlessToken } from "./authorize.js";
import type { RouteContext } from "./handler.js";

/** Mastodon `Preferences` defaults for a public, non-sensitive account. */
const PREFERENCES_DEFAULTS = {
  "posting:default:visibility": "public",
  "posting:default:sensitive": false,
  "posting:default:language": null,
  "reading:expand:media": "default",
  "reading:expand:spoilers": false,
} as const;

/** One valid-but-empty stub: `GET path` → `200` with `body`. */
export interface StubRoute {
  readonly path: string;
  /** Whether a valid bearer is required. */
  readonly auth: boolean;
  /** The scope the bearer needs; absent when Mastodon asks for none. */
  readonly scope?: Scope;
  readonly body: unknown;
}

/** The roster (design's "valid-but-empty stubs" list, verbatim). */
export const STUB_ROUTES: readonly StubRoute[] = [
  { path: "/api/v1/custom_emojis", auth: false, body: [] },
  { path: "/api/v1/announcements", auth: true, body: [] },
  {
    path: "/api/v1/preferences",
    auth: true,
    scope: "read:accounts",
    body: PREFERENCES_DEFAULTS,
  },
  // The Trending and Explore views (2026-12-24 Ice Cubes run). Trends rank what
  // many accounts on one server share, and suggestions come from the same data,
  // so a single-owner server has nothing to put here. Trends are public in
  // Mastodon.
  { path: "/api/v1/trends/tags", auth: false, body: [] },
  { path: "/api/v1/trends/statuses", auth: false, body: [] },
  { path: "/api/v1/trends/links", auth: false, body: [] },
  { path: "/api/v1/suggestions", auth: true, scope: "read:accounts", body: [] },
  { path: "/api/v2/suggestions", auth: true, scope: "read:accounts", body: [] },
  // The servers that this one knows, and those that it blocks. Always empty,
  // because everyone can ask: a list would show whom the owner knows or avoids.
  { path: "/api/v1/instance/peers", auth: false, body: [] },
  { path: "/api/v1/instance/domain_blocks", auth: false, body: [] },
  // Nothing is translated here (`configuration.translation.enabled`).
  { path: "/api/v1/instance/translation_languages", auth: false, body: {} },
];

/** Build the `"GET <path>" → handler` entries the router registers. */
export function stubRouteEntries(): readonly [
  string,
  (ctx: RouteContext) => Promise<Response>,
][] {
  return STUB_ROUTES.map((stub) => [
    `GET ${stub.path}`,
    async (ctx: RouteContext): Promise<Response> => {
      if (stub.auth) {
        const refusal = await refuseUnlessToken(
          ctx,
          ...(stub.scope ? [stub.scope] : []),
        );
        if (refusal) return refusal;
      }
      return Response.json(stub.body);
    },
  ]);
}

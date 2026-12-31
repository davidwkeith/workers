/**
 * `createMastodonApi` — the `/api/v1/*`, `/api/v2/*`, and `/oauth/*` router.
 * Routes are registered by feature modules; everything unrouted under `/api/`
 * gets Mastodon's 404 error shape. The whole surface is CORS-open (`*`) so
 * web clients (Elk, Phanpy) can call it; native apps ignore CORS.
 */

import { limitRequestBody, readBytesCapped } from "@dwk/safe-fetch";

import {
  handleAccountStatuses,
  handleGetAccount,
  handleGetProfile,
  handleRelationships,
  handleSetFollowing,
  handleVerifyAccountCredentials,
} from "./accounts.js";
import {
  handleRemovePicture,
  handleUpdateCredentials,
  handleUpdateProfile,
} from "./accounts-update.js";
import {
  handleAccounts,
  handleDirectory,
  handleLookup,
  handleSetNote,
  handleUserinfo,
} from "./accounts-more.js";
import { handleCreateApp, handleVerifyAppCredentials } from "./apps.js";
import { COLLECTION_ID_ROUTES, COLLECTION_ROUTES } from "./collections.js";
import type { MastodonApiConfig, MastodonHandlerEnv } from "./config.js";
import {
  handleConversations,
  handleReadConversation,
  handleRemoveConversation,
} from "./conversations.js";
import { mastodonError, recordNotFound } from "./errors.js";
import {
  handleAccountEndorsements,
  handleCreateFeaturedTag,
  handleDeleteFeaturedTag,
  handleEndorsements,
  handleFeaturedTags,
  handleFeaturedTagSuggestions,
  handleOwnFeaturedTags,
  handleSetEndorsed,
  handleSetTagFeatured,
} from "./featured.js";
import { FILTER_V1_ID_ROUTES, FILTER_V1_ROUTES } from "./filters-v1.js";
import { FILTER_ID_ROUTES, FILTER_ROUTES } from "./filters.js";
import {
  handleFollowRequestRespond,
  handleFollowRequests,
} from "./follow-requests.js";
import {
  handleAccountFollows,
  handleFamiliarFollowers,
  handleRemoveFollower,
} from "./follows.js";
import { handleHiddenAccounts, handleSetHidden } from "./hidden-accounts.js";
import {
  assertInstanceMetadata,
  handleActivity,
  handleExtendedDescription,
  handleInstanceV1,
  handleInstanceV2,
  handlePrivacyPolicy,
  handleRules,
} from "./instance.js";
import { handleInteractedWith, handleSetInteraction } from "./interactions.js";
import {
  handleAccountLists,
  handleAddToList,
  handleCreateList,
  handleDeleteList,
  handleGetList,
  handleListAccounts,
  handleLists,
  handleRemoveFromList,
  handleUpdateList,
} from "./lists.js";
import { handleGetMarkers, handleSaveMarkers } from "./markers.js";
import { handleMedia, handleMediaFile, handleUploadMedia } from "./media.js";
import {
  handleDismissGroup,
  handleGetGroup,
  handleGroupAccounts,
  handleGroupedNotifications,
  handleUnreadGroupCount,
} from "./notification-groups.js";
import {
  handleClearNotifications,
  handleDismissNotification,
  handleGetNotification,
  handleNotifications,
  handleUnreadCount,
} from "./notifications.js";
import {
  handleAnswerRequests,
  handleGetPolicy,
  handleRequest,
  handleRequests,
  handleRequestsMerged,
  handleUpdatePolicy,
} from "./notification-policy.js";
import { handleAuthorize, handleRevoke, handleToken } from "./oauth-flow.js";
import { handleGetPoll, handleVote } from "./polls.js";
import {
  handleCreatePush,
  handleDeletePush,
  handleGetPush,
  handleUpdatePush,
} from "./push.js";
import {
  handleQuotes,
  handleRevokeQuote,
  handleSetQuotePolicy,
} from "./quotes.js";
import { handleCreateReport } from "./reports.js";
import {
  handleCancelScheduled,
  handleGetScheduledStatus,
  handleReschedule,
  handleScheduledStatuses,
} from "./scheduled-statuses.js";
import { handleAccountSearch, handleSearch } from "./search.js";
import { handleGetStatus, handleGetStatusContext } from "./statuses.js";
import {
  handleEditStatus,
  handleStatusHistory,
  handleStatusSource,
} from "./statuses-edit.js";
import {
  handleInteractedBy,
  handleSetPinned,
  handleSetThreadMuted,
  handleStatuses,
} from "./statuses-more.js";
import { handleCreateStatus, handleDeleteStatus } from "./statuses-write.js";
import {
  handleBlockServer,
  handleServerBlocks,
  handleUnblockServer,
} from "./server-blocks.js";
import { handleStreaming, handleStreamingHealth } from "./streaming.js";
import { stubRouteEntries } from "./stubs.js";
import {
  handleFollowedTags,
  handleGetTag,
  handleSetTagFollowing,
} from "./tags.js";
import {
  handleDirectTimeline,
  handleHomeTimeline,
  handleLinkTimeline,
  handleListTimeline,
  handlePublicTimeline,
  handleTagTimeline,
} from "./timelines.js";
import { assertWebPushConfig } from "./web-push.js";

/** Per-request context threaded to route handlers. */
export interface RouteContext {
  readonly config: MastodonApiConfig;
  readonly env: MastodonHandlerEnv;
  readonly request: Request;
  readonly url: URL;
}

type RouteHandler = (ctx: RouteContext) => Promise<Response>;

/**
 * The largest body of a route that anyone can call without a token. What these
 * routes store comes from it.
 */
const MAX_OPEN_BODY_BYTES = 8 * 1024;

/** The largest body of the other routes. */
const MAX_BODY_BYTES = 1024 * 1024;

/** The form of these can have pictures, and has a limit of its own. */
const PICTURE_ROUTES =
  /^(POST \/api\/v[12]\/media|PATCH \/api\/v1\/(profile|accounts\/update_credentials))$/;

function withBodyLimit(request: Request, route: string): Request {
  const type = request.headers.get("content-type") ?? "";
  return type.includes("multipart/form-data") && PICTURE_ROUTES.test(route)
    ? request
    : limitRequestBody(request, MAX_BODY_BYTES);
}

/** `handle`, but only for a body of at most {@link MAX_OPEN_BODY_BYTES}. */
const limited =
  (handle: RouteHandler): RouteHandler =>
  async (ctx) => {
    const { request } = ctx;
    const body = await readBytesCapped(
      new Response(request.body, { headers: request.headers }),
      MAX_OPEN_BODY_BYTES,
    );
    if (body === null) return mastodonError(413, "The request is too large");
    const { url, method, headers } = request;
    return handle({
      ...ctx,
      request: new Request(url, { method, headers, body }),
    });
  };

/** Exact-path routes, keyed `"METHOD /path"`. Feature modules add entries. */
const ROUTES: ReadonlyMap<string, RouteHandler> = new Map<string, RouteHandler>(
  [
    ["POST /api/v1/apps", limited(handleCreateApp)],
    ["GET /api/v1/apps/verify_credentials", handleVerifyAppCredentials],
    ["GET /api/v1/accounts/verify_credentials", handleVerifyAccountCredentials],
    ["PATCH /api/v1/accounts/update_credentials", handleUpdateCredentials],
    ["GET /api/v1/profile", handleGetProfile],
    ["PATCH /api/v1/profile", handleUpdateProfile],
    [
      "DELETE /api/v1/profile/avatar",
      (ctx) => handleRemovePicture(ctx, "avatar"),
    ],
    [
      "DELETE /api/v1/profile/header",
      (ctx) => handleRemovePicture(ctx, "header"),
    ],
    // An exact route, so `relationships` is never misread as an account id by
    // the dynamic `accounts/:id` pattern (a 404 in the 2026-07-23 QA run).
    ["GET /api/v1/accounts/relationships", handleRelationships],
    ["GET /api/v1/accounts/search", handleAccountSearch],
    ["GET /api/v1/accounts/lookup", handleLookup],
    ["GET /api/v1/accounts/familiar_followers", handleFamiliarFollowers],
    ["GET /api/v1/accounts", handleAccounts],
    ["GET /api/v2/search", handleSearch],
    ["GET /api/v1/instance", handleInstanceV1],
    ["GET /api/v2/instance", handleInstanceV2],
    ["GET /api/v1/instance/activity", handleActivity],
    ["GET /api/v1/instance/extended_description", handleExtendedDescription],
    ["GET /api/v1/instance/privacy_policy", handlePrivacyPolicy],
    ["GET /api/v1/instance/rules", handleRules],
    ["GET /api/v1/directory", handleDirectory],
    ["GET /api/v1/markers", handleGetMarkers],
    ["POST /api/v1/markers", handleSaveMarkers],
    ["GET /api/v1/timelines/home", handleHomeTimeline],
    ["GET /api/v1/timelines/public", handlePublicTimeline],
    ["GET /api/v1/timelines/link", handleLinkTimeline],
    ["GET /api/v1/timelines/direct", handleDirectTimeline],
    ["GET /api/v1/conversations", handleConversations],
    ["GET /api/v1/followed_tags", handleFollowedTags],
    ...COLLECTION_ROUTES,
    ["GET /api/v1/endorsements", handleEndorsements],
    ["GET /api/v1/featured_tags", handleOwnFeaturedTags],
    ["POST /api/v1/featured_tags", handleCreateFeaturedTag],
    ["GET /api/v1/featured_tags/suggestions", handleFeaturedTagSuggestions],
    ...FILTER_V1_ROUTES,
    ["GET /api/v1/statuses", handleStatuses],
    ...FILTER_ROUTES,
    ["POST /api/v1/statuses", handleCreateStatus],
    ["GET /api/v1/scheduled_statuses", handleScheduledStatuses],
    ["POST /api/v1/media", handleUploadMedia],
    ["POST /api/v2/media", handleUploadMedia],
    ["GET /api/v1/notifications", handleNotifications],
    ["GET /api/v2/notifications", handleGroupedNotifications],
    ["GET /api/v1/notifications/unread_count", handleUnreadCount],
    ["GET /api/v2/notifications/unread_count", handleUnreadGroupCount],
    ["POST /api/v1/notifications/clear", handleClearNotifications],
    ["GET /api/v2/notifications/policy", handleGetPolicy],
    ["PATCH /api/v2/notifications/policy", handleUpdatePolicy],
    ["PUT /api/v2/notifications/policy", handleUpdatePolicy],
    ["GET /api/v1/notifications/requests", handleRequests],
    ["GET /api/v1/notifications/requests/merged", handleRequestsMerged],
    ...(["accept", "dismiss"] as const).map(
      (answer): [string, RouteHandler] => [
        `POST /api/v1/notifications/requests/${answer}`,
        (ctx) => handleAnswerRequests(ctx, answer),
      ],
    ),
    ["GET /api/v1/follow_requests", handleFollowRequests],
    ["GET /api/v1/favourites", (ctx) => handleInteractedWith(ctx, "favourite")],
    ["GET /api/v1/bookmarks", (ctx) => handleInteractedWith(ctx, "bookmark")],
    ["GET /api/v1/blocks", (ctx) => handleHiddenAccounts(ctx, "blocked")],
    ["GET /api/v1/mutes", (ctx) => handleHiddenAccounts(ctx, "muted")],
    ["GET /api/v1/domain_blocks", handleServerBlocks],
    ["POST /api/v1/domain_blocks", handleBlockServer],
    ["DELETE /api/v1/domain_blocks", handleUnblockServer],
    ["POST /api/v1/reports", handleCreateReport],
    ["GET /api/v1/lists", handleLists],
    ["POST /api/v1/lists", handleCreateList],
    ["POST /api/v1/push/subscription", handleCreatePush],
    ["GET /api/v1/push/subscription", handleGetPush],
    ["PUT /api/v1/push/subscription", handleUpdatePush],
    ["DELETE /api/v1/push/subscription", handleDeletePush],
    ["GET /api/v1/streaming", handleStreaming],
    ["GET /api/v1/streaming/health", handleStreamingHealth],
    ["GET /oauth/authorize", handleAuthorize],
    ["POST /oauth/token", limited(handleToken)],
    ["POST /oauth/revoke", limited(handleRevoke)],
    // OpenID Connect asks for both methods.
    ["GET /oauth/userinfo", handleUserinfo],
    ["POST /oauth/userinfo", handleUserinfo],
    ...stubRouteEntries(),
  ],
);

type DynamicRouteHandler = (
  ctx: RouteContext,
  id: string,
  second: string,
) => Promise<Response>;

/** `METHOD` + a regex capturing the path parameters, one or two. */
const DYNAMIC_ROUTES: readonly [string, RegExp, DynamicRouteHandler][] = [
  [
    "GET",
    /^\/api\/v1\/statuses\/([^/]+)$/,
    (ctx, id) => handleGetStatus(ctx, id),
  ],
  [
    "DELETE",
    /^\/api\/v1\/statuses\/([^/]+)$/,
    (ctx, id) => handleDeleteStatus(ctx, id),
  ],
  ["PUT", /^\/api\/v1\/statuses\/([^/]+)$/, handleEditStatus],
  ["GET", /^\/api\/v1\/statuses\/([^/]+)\/source$/, handleStatusSource],
  ["GET", /^\/api\/v1\/statuses\/([^/]+)\/history$/, handleStatusHistory],
  ["GET", /^\/api\/v1\/scheduled_statuses\/([^/]+)$/, handleGetScheduledStatus],
  ["PUT", /^\/api\/v1\/scheduled_statuses\/([^/]+)$/, handleReschedule],
  ["DELETE", /^\/api\/v1\/scheduled_statuses\/([^/]+)$/, handleCancelScheduled],
  ...(["favourite", "reblog", "bookmark"] as const).flatMap((kind) =>
    [true, false].map((active): (typeof DYNAMIC_ROUTES)[number] => [
      "POST",
      new RegExp(`^/api/v1/statuses/([^/]+)/${active ? "" : "un"}${kind}$`),
      (ctx, id) => handleSetInteraction(ctx, id, kind, active),
    ]),
  ),
  [
    "GET",
    /^\/api\/v1\/statuses\/([^/]+)\/context$/,
    (ctx, id) => handleGetStatusContext(ctx, id),
  ],
  ...(["favourite", "reblog"] as const).map(
    (kind): (typeof DYNAMIC_ROUTES)[number] => [
      "GET",
      new RegExp(
        `^/api/v1/statuses/([^/]+)/${kind === "reblog" ? "reblogged" : "favourited"}_by$`,
      ),
      (ctx, id) => handleInteractedBy(ctx, id, kind),
    ],
  ),
  ...(
    [
      ["pin", handleSetPinned],
      ["mute", handleSetThreadMuted],
    ] as const
  ).flatMap(([action, handle]) =>
    [true, false].map((active): (typeof DYNAMIC_ROUTES)[number] => [
      "POST",
      new RegExp(`^/api/v1/statuses/([^/]+)/${active ? "" : "un"}${action}$`),
      (ctx, id) => handle(ctx, id, active),
    ]),
  ),
  ["GET", /^\/api\/v1\/statuses\/([^/]+)\/quotes$/, handleQuotes],
  [
    "PUT",
    /^\/api\/v1\/statuses\/([^/]+)\/interaction_policy$/,
    handleSetQuotePolicy,
  ],
  [
    "POST",
    /^\/api\/v1\/statuses\/([^/]+)\/quotes\/([^/]+)\/revoke$/,
    handleRevokeQuote,
  ],
  ["GET", /^\/api\/v1\/polls\/([^/]+)$/, handleGetPoll],
  ["POST", /^\/api\/v1\/polls\/([^/]+)\/votes$/, handleVote],
  // Only digits, because `requests` and `policy` are other calls in Mastodon.
  ["GET", /^\/api\/v1\/notifications\/(\d+)$/, handleGetNotification],
  [
    "POST",
    /^\/api\/v1\/notifications\/(\d+)\/dismiss$/,
    handleDismissNotification,
  ],
  // Each key has a hyphen, and `policy` is another call in Mastodon. Only the
  // first hyphen can match, so that a long path of them costs nothing.
  ["GET", /^\/api\/v2\/notifications\/([^/-]+-[^/]+)$/, handleGetGroup],
  [
    "GET",
    /^\/api\/v2\/notifications\/([^/-]+-[^/]+)\/accounts$/,
    handleGroupAccounts,
  ],
  [
    "POST",
    /^\/api\/v2\/notifications\/([^/-]+-[^/]+)\/dismiss$/,
    handleDismissGroup,
  ],
  [
    "GET",
    /^\/api\/v1\/accounts\/([^/]+)$/,
    (ctx, id) => handleGetAccount(ctx, id),
  ],
  [
    "GET",
    /^\/api\/v1\/accounts\/([^/]+)\/statuses$/,
    (ctx, id) => handleAccountStatuses(ctx, id),
  ],
  ...(["followers", "following"] as const).map(
    (kind): (typeof DYNAMIC_ROUTES)[number] => [
      "GET",
      new RegExp(`^/api/v1/accounts/([^/]+)/${kind}$`),
      (ctx, id) => handleAccountFollows(ctx, id, kind),
    ],
  ),
  ["GET", /^\/api\/v1\/accounts\/([^/]+)\/featured_tags$/, handleFeaturedTags],
  [
    "GET",
    /^\/api\/v1\/accounts\/([^/]+)\/endorsements$/,
    handleAccountEndorsements,
  ],
  // `pin` is the name from before Mastodon 4.4.
  ...["endorse", "pin"].flatMap((action) =>
    [true, false].map((active): (typeof DYNAMIC_ROUTES)[number] => [
      "POST",
      new RegExp(`^/api/v1/accounts/([^/]+)/${active ? "" : "un"}${action}$`),
      (ctx, id) => handleSetEndorsed(ctx, id, active),
    ]),
  ),
  ["DELETE", /^\/api\/v1\/featured_tags\/([^/]+)$/, handleDeleteFeaturedTag],
  [
    "POST",
    /^\/api\/v1\/accounts\/([^/]+)\/remove_from_followers$/,
    handleRemoveFollower,
  ],
  ["POST", /^\/api\/v1\/accounts\/([^/]+)\/note$/, handleSetNote],
  [
    "POST",
    /^\/api\/v1\/accounts\/([^/]+)\/follow$/,
    (ctx, id) => handleSetFollowing(ctx, id, true),
  ],
  [
    "POST",
    /^\/api\/v1\/accounts\/([^/]+)\/unfollow$/,
    (ctx, id) => handleSetFollowing(ctx, id, false),
  ],
  ...(["block", "mute"] as const).flatMap((action) =>
    [true, false].map((active): (typeof DYNAMIC_ROUTES)[number] => [
      "POST",
      new RegExp(`^/api/v1/accounts/([^/]+)/${active ? "" : "un"}${action}$`),
      (ctx, id) => handleSetHidden(ctx, id, action, active),
    ]),
  ),
  ["GET", /^\/api\/v1\/timelines\/tag\/([^/]+)$/, handleTagTimeline],
  ["GET", /^\/api\/v1\/timelines\/list\/([^/]+)$/, handleListTimeline],
  ["GET", /^\/api\/v1\/lists\/([^/]+)$/, handleGetList],
  ["PUT", /^\/api\/v1\/lists\/([^/]+)$/, handleUpdateList],
  ["DELETE", /^\/api\/v1\/lists\/([^/]+)$/, handleDeleteList],
  ["GET", /^\/api\/v1\/lists\/([^/]+)\/accounts$/, handleListAccounts],
  ["POST", /^\/api\/v1\/lists\/([^/]+)\/accounts$/, handleAddToList],
  ["DELETE", /^\/api\/v1\/lists\/([^/]+)\/accounts$/, handleRemoveFromList],
  ["GET", /^\/api\/v1\/accounts\/([^/]+)\/lists$/, handleAccountLists],
  ["POST", /^\/api\/v1\/conversations\/([^/]+)\/read$/, handleReadConversation],
  ["DELETE", /^\/api\/v1\/conversations\/([^/]+)$/, handleRemoveConversation],
  // Ice Cubes asks for `/api/v1/tags/<name>/`.
  ["GET", /^\/api\/v1\/tags\/([^/]+)\/?$/, handleGetTag],
  ...[true, false].map((following): (typeof DYNAMIC_ROUTES)[number] => [
    "POST",
    new RegExp(`^/api/v1/tags/([^/]+)/${following ? "" : "un"}follow$`),
    (ctx, name) => handleSetTagFollowing(ctx, name, following),
  ]),
  ...[true, false].map((featuring): (typeof DYNAMIC_ROUTES)[number] => [
    "POST",
    new RegExp(`^/api/v1/tags/([^/]+)/${featuring ? "" : "un"}feature$`),
    (ctx, name) => handleSetTagFeatured(ctx, name, featuring),
  ]),
  ...(
    [
      ["GET", "read"],
      ["PUT", "describe"],
      ["DELETE", "delete"],
    ] as const
  ).map(([method, action]): (typeof DYNAMIC_ROUTES)[number] => [
    method,
    /^\/api\/v1\/media\/([^/]+)$/,
    (ctx, id) => handleMedia(ctx, id, action),
  ]),
  ...["GET", "HEAD"].map((method): (typeof DYNAMIC_ROUTES)[number] => [
    method,
    /^\/api\/v1\/media\/files\/([^/]+)$/,
    handleMediaFile,
  ]),
  ["GET", /^\/api\/v1\/notifications\/requests\/([^/]+)$/, handleRequest],
  ...(["accept", "dismiss"] as const).map(
    (answer): (typeof DYNAMIC_ROUTES)[number] => [
      "POST",
      new RegExp(`^/api/v1/notifications/requests/([^/]+)/${answer}$`),
      (ctx, id) => handleAnswerRequests(ctx, answer, id),
    ],
  ),
  [
    "POST",
    /^\/api\/v1\/follow_requests\/([^/]+)\/authorize$/,
    (ctx, id) => handleFollowRequestRespond(ctx, id, "authorize"),
  ],
  [
    "POST",
    /^\/api\/v1\/follow_requests\/([^/]+)\/reject$/,
    (ctx, id) => handleFollowRequestRespond(ctx, id, "reject"),
  ],
  ...COLLECTION_ID_ROUTES,
  ...FILTER_V1_ID_ROUTES,
  ...FILTER_ID_ROUTES,
];

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  // Phanpy sends `Idempotency-Key` with a new post.
  "access-control-allow-headers":
    "authorization, content-type, idempotency-key",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  // Without this, a script in a browser cannot read the address of the next page.
  "access-control-expose-headers": "Link",
} as const;

function withCors(response: Response): Response {
  const wrapped = new Response(response.body, response);
  for (const [name, value] of Object.entries(CORS_HEADERS)) {
    wrapped.headers.set(name, value);
  }
  return wrapped;
}

/** Create the Mastodon client-API handler (composition-contract shape). */
export function createMastodonApi(
  config: MastodonApiConfig,
): (
  request: Request,
  env: MastodonHandlerEnv,
  ctx: ExecutionContext,
) => Promise<Response> {
  assertInstanceMetadata(config);
  if (config.webPush) assertWebPushConfig(config.webPush);
  return async (incoming, env, _ctx) => {
    if (!env.AUTH_DB) {
      throw new Error(
        "@dwk/mastodon-api: missing required D1 binding `AUTH_DB`",
      );
    }
    try {
      const verb = incoming.method.toUpperCase();
      if (verb === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      const url = new URL(incoming.url);
      const name = `${verb} ${url.pathname}`;
      const request = withBodyLimit(incoming, name);
      const route = ROUTES.get(name);
      if (route) {
        return withCors(await route({ config, env, request, url }));
      }
      for (const [method, pattern, dynamicHandler] of DYNAMIC_ROUTES) {
        if (verb !== method) continue;
        const match = pattern.exec(url.pathname);
        if (match?.[1]) {
          let id: string;
          let second: string;
          try {
            id = decodeURIComponent(match[1]);
            second = decodeURIComponent(match[2] ?? "");
          } catch {
            return withCors(recordNotFound());
          }
          return withCors(
            await dynamicHandler({ config, env, request, url }, id, second),
          );
        }
      }
      return withCors(recordNotFound());
    } catch (err) {
      console.error("@dwk/mastodon-api: unhandled route error", err);
      return withCors(mastodonError(500, "Internal server error"));
    }
  };
}

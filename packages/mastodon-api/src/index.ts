/**
 * `@dwk/mastodon-api` — a Mastodon-compatible client API subset.
 *
 * An endpoint package (Cloudflare specifics allowed): off-the-shelf
 * Mastodon-API clients (Pixelfed's app, Tusky, Elk) log in via the
 * Mastodon-shaped app OAuth flow — built on `@dwk/oauth`'s building blocks,
 * with opaque SHA-256-hashed bearer tokens in D1 as the repo's documented,
 * mitigated exception to the DPoP-everywhere rule — and browse. The surface is
 * **read-only** unless the deployment opts in to the owner's writes: posts,
 * likes, boosts, follows, blocks and mutes (`allowWrites`), or the profile (a
 * backend with `updateProfile`). The Durable-Object-backed data arrives through the injected
 * {@link MastodonBackend} seam, which `@dwk/activitypub`'s
 * `createActivitypubMastodonApi` adapter implements (the webdav/solid-pod
 * precedent); the protocol core here has no DO knowledge and tests against
 * in-memory fakes.
 *
 * @see spec/packages/mastodon-api.md
 * @packageDocumentation
 */

export { createMastodonApi } from "./handler.js";
export {
  createAppAccess,
  type AppAccess,
  type ApprovedApp,
} from "./app-access.js";
export {
  OWNER_ACCOUNT_ID,
  type MastodonApiConfig,
  type MastodonApiEnv,
  type MastodonHandlerEnv,
  type MastodonMediaEnv,
  type InstanceDocument,
  type InstanceMetadata,
  type InstanceRule,
  type OwnerAccount,
  type MastodonAuthorizationRequest,
  type MastodonApproval,
  type ApproveMastodonAuthorization,
} from "./config.js";
export type {
  MastodonBackend,
  BackendAccount,
  BackendAccountCounts,
  BackendAccountSettings,
  BackendOwnerProfile,
  BackendProfileField,
  BackendProfileUpdate,
  BackendCursorPage,
  BackendFeatureApproval,
  BackendFeatureGroup,
  BackendGroupQuery,
  BackendHashtag,
  BackendHeldPost,
  BackendHiddenAccount,
  BackendInteraction,
  BackendListedAccount,
  BackendPage,
  BackendNotificationFilter,
  BackendNotificationPolicy,
  BackendNotificationGroup,
  BackendNotificationQuery,
  BackendNotificationRequest,
  BackendPageQuery,
  BackendPolicyState,
  BackendPollInput,
  BackendPublicFilter,
  BackendEntry,
  BackendActorProfile,
  BackendContext,
  BackendEditInput,
  BackendRelationship,
  BackendSearchQuery,
  BackendSearchResults,
  BackendStatusFilter,
  BackendStatusSource,
  BackendUnreadQuery,
  BackendViewer,
  BackendPicture,
  BackendPublishInput,
  BackendQuoteApproval,
  BackendRefusal,
  BackendReportInput,
  QuotePolicy,
  QuoteState,
  Visibility,
} from "./backend.js";
export { MAX_PINNED_STATUSES, repeatSeconds } from "./backend.js";
export {
  COLLECTION_LIMITS,
  type BackendCollection,
  type BackendCollectionItem,
  type BackendCollectionItemState,
  type BackendCollectionPage,
  type BackendCollections,
  type BackendCollectionSettings,
  type BackendOffsetQuery,
} from "./backend-collections.js";
export type {
  BackendConversation,
  BackendConversations,
} from "./backend-conversations.js";
export {
  MAX_FEATURED_HASHTAGS,
  type BackendFeatured,
  type BackendFeaturedHashtag,
} from "./backend-featured.js";
export type {
  BackendList,
  BackendLists,
  BackendListSettings,
} from "./backend-lists.js";
export {
  MAX_SCHEDULED_STATUSES,
  MIN_SCHEDULE_MS,
  SCHEDULED_TOO_SOON,
  type BackendScheduled,
  type BackendScheduledStatus,
} from "./backend-scheduled.js";
export type { BackendServerBlocks } from "./backend-server-blocks.js";
export { htmlToMarkdown, markdownToHtml } from "./markdown.js";
export { assertWebPushConfig, type WebPushConfig } from "./web-push.js";
export {
  createPushSender,
  type PushNotification,
  type PushResult,
  type PushSender,
} from "./push-send.js";
export {
  readStreamMessage,
  sendStreamEvent,
  type BackendStreams,
  type StreamConnection,
  type StreamEvent,
  type StreamName,
  type StreamSocket,
} from "./streaming.js";
export type { PushPolicy } from "./store.js";
export {
  isPollEnded,
  isSamePoll,
  readPoll,
  type Poll,
  type PollOption,
} from "./poll.js";
export { mastodonError, RetryLaterError } from "./errors.js";
export {
  encodeSnowflake,
  decodeSnowflake,
  type DecodedSnowflake,
} from "./snowflake.js";
export {
  encodeRemoteAccountId,
  decodeRemoteAccountId,
  remoteAccountEntity,
  statusEntity,
  notificationEntity,
  visibility,
} from "./entities.js";

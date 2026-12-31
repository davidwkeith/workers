/**
 * `@dwk/micropub` — Micropub create/update/delete endpoint with an R2-backed
 * media endpoint.
 *
 * Endpoint package: exports a factory returning a `fetch`-compatible handler,
 * mountable under a path prefix so it composes with other `@dwk` packages in one
 * Worker. It consumes the DPoP-bound IndieAuth access tokens issued by
 * `@dwk/indieauth` — verifying the token signature, completing the DPoP
 * proof-of-possession binding via `@dwk/dpop`, honouring revocation, and gating
 * each action on the token's scope.
 *
 * Published posts are stored as microformats2 source in D1 (a strongly-
 * consistent store — never KV); media blob bodies are streamed to R2. The
 * handler fails loudly at startup if any required binding is missing.
 *
 * @see spec/packages/micropub.md
 * @packageDocumentation
 */

export {
  createMicropub,
  createMicropubScheduled,
  absoluteUrl,
  publishPost,
} from "./handler.js";
export type {
  MicropubEnv,
  MicropubScheduledHandler,
  MicropubHandler,
  PublishPostResult,
} from "./handler.js";

export { createMicropubMcpTools } from "./mcp-tools.js";
export type { MicropubMcpToolsConfig } from "./mcp-tools.js";

export { resolveConfig } from "./config.js";
export type {
  MicropubConfig,
  ResolvedConfig,
  SyndicationTarget,
  SyndicationTargetsProvider,
  GeneratePostUrl,
  ExtensionMaturity,
  ExtensionGroupsConfig,
  PostTypeConfig,
  MicropubContactStoreProvider,
  AudienceConfig,
} from "./config.js";

export {
  FEDIVERSE_TARGET_UID,
  entryToFediversePost,
  deliverFediversePost,
  syndicateEntry,
  retractFediverseCopies,
  ownFediverseCopies,
  fediverseActorUrls,
  type FediverseSyndicationConfig,
  type FediversePost,
  type SyndicationResult,
  type RetractionResult,
} from "./fediverse.js";

export {
  createMicropubStore,
  recordToMf2,
  type MicropubStore,
  type OpenRetraction,
  type MicropubStoreEnv,
  type PostRecord,
  type SourceListQuery,
} from "./store.js";

export {
  createMicropubContactStore,
  canonicalContactUrl,
  contactView,
  contactWrite,
  normalizeContactText,
  ContactValidationError,
  INTERNAL_CONTACT_URL,
} from "./contacts.js";
export type {
  ContactListQuery,
  ContactRecord,
  ContactWrite,
  MicropubContactStore,
  MicropubContactStoreEnv,
} from "./contacts.js";

export {
  parseFormBody,
  parseJsonBody,
  parseUpdateOperations,
  applyUpdate,
  sourceView,
  sourceListView,
  validateVocabulary,
  POST_STATUS_VALUES,
  VISIBILITY_VALUES,
  LOCATION_VISIBILITY_VALUES,
  normalizeProposedVocabulary,
  Mf2ParseError,
  type Mf2Object,
  type MicropubCommands,
  type UpdateOperations,
  type ParsedBody,
} from "./mf2.js";

export {
  parsePageRequest,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  type PageRequest,
} from "./pagination.js";

export {
  decodeSourceListCursor,
  encodeSourceListCursor,
  hasProposedSourceFilter,
  MAX_SOURCE_FILTER_VALUES,
  parseSourceListFilters,
  sourceFilterFingerprint,
  SourceFilterError,
} from "./source-filters.js";
export type {
  PropertyValueFilter,
  SourceListCursor,
  SourceListFilters,
  SourceListOrder,
} from "./source-filters.js";

export {
  H_EVENT,
  isEvent,
  renderHEvent,
  hEventToCalendarEvent,
} from "./event.js";

export {
  authorize,
  tokenFromHeader,
  hasScope,
  type AuthEnv,
  type AuthResult,
  type AuthSuccess,
  type AuthFailure,
} from "./auth.js";

export { MicropubLogEvent } from "./log.js";
export type { Logger, Metrics } from "@dwk/log";
export {
  createMicropubVenueStore,
  parseVenueSearchParams,
  VenueValidationError,
  type GeoPoint,
  type GeoSuggestion,
  type MicropubVenueStore,
  type Venue,
  type VenueSearchQuery,
  type VenueStoreEnv,
} from "./venues.js";

export {
  createMicropubMediaStore,
  mediaKeyFromUrl,
  parseMediaSourceParams,
  MediaValidationError,
  type MediaRecord,
  type MediaSourceQuery,
  type MediaStoreEnv,
  type MicropubMediaStore,
} from "./media.js";

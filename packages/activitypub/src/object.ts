/**
 * The per-actor Durable Object: the single-threaded consistency authority for
 * one ActivityPub actor.
 *
 * The stateless front door (`handler.ts`) verifies inbound HTTP signatures at
 * the edge and hands the verified facts to this object via internal headers;
 * everything that must be strongly consistent — activity-`id` dedup, the
 * follower/following collections, the outbox, and the signed outbound delivery
 * queue — happens here, where Cloudflare guarantees a single thread per actor.
 * Delivery retries are driven by the DO **alarm** with exponential backoff.
 * Consumers bind this class as a Durable Object namespace.
 */

import { DurableObject } from "cloudflare:workers";

import {
  AS2_CONTENT_TYPE,
  AS2_NS,
  PUBLIC_AUDIENCE,
  actorIri,
  buildCollection,
  buildCollectionPage,
  featuredCollectionsIri,
  featuredIri,
  isActivityMediaType,
  isTooDeep,
  mentionsActor,
  objectId,
  objectType,
  quoteAuthorizationsIri,
  quotedObjectIri,
  sameOrigin,
  wantsActivityJson,
  type ActivityObject,
  type ActorIris,
  type JsonValue,
} from "./as2.js";
import { hostFromUrl } from "@dwk/log";
import {
  createPushSender,
  encodeSnowflake,
  isPollEnded,
  isSamePoll,
  MAX_PINNED_STATUSES,
  MAX_SCHEDULED_STATUSES,
  readPoll,
  type PushNotification,
  type PushPolicy,
  type PushSender,
  type StreamConnection,
  type StreamEvent,
  type WebPushConfig,
  type BackendCollectionSettings,
  type BackendEntry,
  type BackendFeatureApproval,
  type BackendFeaturedHashtag,
  type BackendHashtag,
  type BackendList,
  type BackendListSettings,
  type BackendQuoteApproval,
  type QuotePolicy,
  type QuoteState,
} from "@dwk/mastodon-api";
import { readBodyCapped, safeFetch } from "@dwk/safe-fetch";
import type { SignatureProfile } from "@dwk/http-signatures";

import {
  ApOutcome,
  ActivityPubLogEvent,
  METRICS_DRAIN_HEADER,
  METRICS_HEADER,
  OUTCOME_ACTIVITY_HEADER,
  OUTCOME_HEADER,
  type PendingMetric,
} from "./log.js";
import { ClientCollections } from "./client-collections.js";
import { CollectionExchange } from "./collection-exchange.js";
import {
  ClientConversations,
  type ConversationRow,
  type DirectQuery,
  type DirectRow,
} from "./client-conversations.js";
import { ClientFeatured, type FeaturedTagRow } from "./client-featured.js";
import {
  ClientLists,
  listedRows,
  notExclusive,
  type ListRefusal,
} from "./client-lists.js";
import {
  ClientPolls,
  isHidden as hidesResults,
  readVote,
  withResults,
} from "./client-polls.js";
import {
  asksPermission,
  ClientQuotes,
  interactionPolicy,
  permitsQuote,
  quoteApproval,
  quoteAuthorization,
  readQuoteRequest,
  withQuoteTerms,
  type QuoteRow,
  type StoredQuoteState,
} from "./client-quotes.js";
import {
  ClientScheduled,
  refusedTime,
  toScheduledPost,
  type ScheduledRow,
  type ScheduleRequest,
} from "./client-scheduled.js";
import {
  postMatches,
  queryWords,
  rankAccount,
  wordFilter,
} from "./client-search.js";
import { ClientStreams } from "./client-streams.js";
import { htmlToText } from "./compose.js";
import { participationTarget } from "./events.js";
import {
  authorizationsIri,
  collectionIri,
  readFeatureApproval,
  type OwnCollection,
} from "./featured-collections.js";
import {
  countGroups,
  dismissGroup,
  groupKeys,
  listGroupActors,
  listGroups,
  readGroup,
  type NotificationGroup,
  type NotificationSource,
  type RowSource,
} from "./notification-groups.js";
import { hashtagKey, hashtagNames, postHashtags } from "./hashtag.js";
import {
  acceptRequest,
  createPolicyTables,
  dismissRequest,
  FILTERED,
  HELD,
  heldRows,
  isOpen,
  isPermitted,
  judge,
  readPolicy,
  requestActor,
  requestRows,
  requestTotals,
  settle,
  type NotificationPolicy,
  type NotificationRequest,
  type RequestSource,
} from "./notification-policy.js";
import {
  buildAnnounceActivity,
  buildPostActivity,
  buildPostObject,
  classifyActivity,
  isValidPublished,
  parseAppPost,
  parsePostInput,
  postAddressing,
  POST_CONTEXT,
  type PostInput,
  type PostQuote,
} from "./objects.js";
import { hasLink, linkText } from "./post-links.js";
import { INTERNAL_HEADERS, irisOf, type ForwardedConfig } from "./config.js";
import {
  assertPublicHttpsTarget,
  deliverActivity,
  DeliveryBlockedError,
} from "./delivery.js";
import { DEFAULT_USER_AGENT } from "./http.js";
import {
  toBackendEntry,
  type ClientEntryRow,
  type StreamSettings,
} from "./mastodon-api.js";
import {
  PROFILE_UPDATE_DELAY_MS,
  applyProfileEdit,
  buildProfileUpdate,
  configuredSource,
  editedProfileSource,
  mergeProfileEdit,
  ownerProfile,
  type ProfileEdit,
  type ProfileEditRequest,
  type ProfileReport,
} from "./profile.js";
import { onBlockedServer, ServerBlocks, serverOf } from "./server-blocks.js";
import { signGetRequest } from "./signature.js";
import {
  importIntegritySigner,
  signOwnActivity,
  type IntegritySigner,
} from "./integrity.js";
import { isForwardable } from "./forwarding.js";
import { MAX_INBOX_BODY_BYTES } from "./body.js";
import { InboxQuota } from "./inbox-quota.js";
import type { ActivityPubEnv, WebPushEnv } from "./config.js";

/**
 * The tables whose `next_at` the actor alarm is armed from (`#armAlarm`). Add a
 * new queue here, not in the query: the test teardown
 * (`test/clear-alarms.ts`, #604) empties this same list.
 */
export const ALARM_QUEUES = [
  "delivery",
  "pending_accept",
  "verify_queue",
  "actor_profile_queue",
  "report_prune",
  "profile_update",
  "rejected_follow",
  "client_report",
  "push_queue",
  "poll_update",
  "scheduled_post",
  "quote",
  "featured_in",
] as const;

/** Where an actor document has the address of each list that the client reads. */
const REMOTE_LIST_ADDRESS: Readonly<Record<string, string>> = {
  followers: "$.followers",
  following: "$.following",
  collections: "$.featuredCollections",
};
/** The largest document of a collection that is read: 150 accounts. */
const COLLECTION_MAX_BODY_BYTES = 256 * 1024;

/** What `POST __client/collections` can do, for the owner. */
export type CollectionWrite =
  | {
      readonly action: "create";
      readonly settings: BackendCollectionSettings;
      /** Actor IRIs, also the owner's own. */
      readonly actors: readonly string[];
      /** The configured profile, which goes out with the first collection. */
      readonly report: Omit<ProfileReport, "action">;
    }
  | {
      readonly action: "update";
      readonly id: string;
      readonly change: Partial<BackendCollectionSettings>;
    }
  | { readonly action: "delete"; readonly id: string }
  | {
      readonly action: "add" | "remove";
      readonly id: string;
      readonly actor: string;
    }
  /** `collection` is its address. */
  | { readonly action: "leave"; readonly collection: string };

/** How long the owner can see that a follow was rejected (30 days, #646). */
const REJECTED_FOLLOW_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A push that did not go out in this time is news no more (48 hours). */
const PUSH_TTL_MS = 48 * 60 * 60 * 1000;
/**
 * How long one try of a push can take. Until then no other pass sends the same
 * one, also when this pass died halfway.
 */
const PUSH_LEASE_MS = 60_000;
/** How long a seen activity `id` is remembered for dedup (7 days). */
const SEEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * How long a peer's RFC 9421 signature preference (learned when it rejected a
 * draft-cavage delivery) is remembered before double-knocking it again (7 days),
 * so a preference that no longer holds goes away by itself.
 */
const SIG_PREF_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Delivery circuit breaker. After this many consecutive retryable failures
 * (network error, `5xx`, `408`, `429`) to one host — counted across all its
 * delivery rows — the host's circuit opens and its rows are deferred, not
 * attempted, so a dead peer stops tying up the alarm with timeouts.
 */
const CIRCUIT_FAILURE_THRESHOLD = 5;
/** First open-circuit cooldown; doubles on each re-trip, capped below. */
const CIRCUIT_BASE_COOLDOWN_MS = 10 * 60_000;
/** Longest open-circuit cooldown — a dead host is still probed daily. */
const CIRCUIT_MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;
/**
 * A host failing continuously for this long is treated as gone (Mastodon's
 * "unavailable domain" window): rows that reach it while its circuit is open
 * are dropped instead of deferred. One probe per cooldown still goes out, and
 * a success — or any signed activity from the host — closes the circuit.
 */
const CIRCUIT_DEAD_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
/** Max delivery rows processed per alarm wake. */
const DELIVERY_BATCH = 20;
/** Timeout (ms) bounding any single outbound fetch (actor lookup / delivery). */
const OUTBOUND_TIMEOUT_MS = 10_000;

/**
 * How long one queue that reads from other servers can take in one alarm. The
 * rest stays due, so the alarm fires again at once, and the deliveries go out in
 * between.
 */
const LOOKUP_BUDGET_MS = 60_000;
/** The embedded activity kinds a FEP-1b12 group announce may relay (§2.2). */
const RELAYED_ACTIVITY_TYPES = [
  "Create",
  "Update",
  "Delete",
  "Like",
  "Dislike",
];
/** An AS2 `url`/`icon` value as one http(s) href: a string, a `Link`, or the first of a list. */
function linkHref(value: JsonValue | undefined): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  const href =
    typeof first === "string"
      ? first
      : first && typeof first === "object" && !Array.isArray(first)
        ? (first as Record<string, JsonValue>).href
        : undefined;
  return typeof href === "string" && /^https?:\/\//.test(href)
    ? href
    : undefined;
}

/** The post that this post answers, or `null`. */
function parentIri(post: JsonValue | undefined): string | null {
  return post && typeof post === "object" && !Array.isArray(post)
    ? (objectId((post as Record<string, JsonValue>).inReplyTo) ?? null)
    : null;
}

/**
 * What an inbound activity interacts with, for the inbox `target` column:
 * the object of a reaction or boost, or the post a `Create` replies to.
 */
function interactionTarget(activity: ActivityObject): string | undefined {
  if (
    typeof activity.type === "string" &&
    UNDOABLE_TYPES.includes(activity.type)
  ) {
    return objectId(activity.object as JsonValue);
  }
  if (activity.type !== "Create") return undefined;
  const object = activity.object;
  if (!object || typeof object !== "object" || Array.isArray(object)) {
    return undefined;
  }
  return objectId((object as Record<string, JsonValue>).inReplyTo);
}

/**
 * Inbound activity types that count as a favourite and that an `Undo` from
 * the same actor retracts: a `Like` and a Pleroma/Akkoma `EmojiReact`.
 */
const REACTION_TYPES: readonly string[] = ["Like", "EmojiReact"];
/** Inbound activities an `Undo` from their own actor withdraws: reactions and boosts. */
const UNDOABLE_TYPES: readonly string[] = [...REACTION_TYPES, "Announce"];
/** How long relayed votes wait for their batched verification sweep (§2.2). */
const VOTE_SWEEP_MS = 10 * 60_000;
/** Small debounce before a newly seen actor document is hydrated. */
const ACTOR_PROFILE_DEBOUNCE_MS = 1_000;
/** Actor documents are optional display metadata; keep their cache well below a DO SQLite cell. */
const ACTOR_PROFILE_MAX_BODY_BYTES = 128 * 1024;
/** The answer to an isolate of a previous deploy (see `#isStaleProfile`). */
const STALE_PROFILE = "A previous version of the site answered. Try again.";

/** How long a remote actor's profile counts are used before a refresh. */
const ACTOR_COUNTS_TTL_MS = 6 * 60 * 60 * 1000;
/** Most actors whose counts (three fetches each) one alarm run refreshes. */
const ACTOR_COUNTS_BATCH = 5;
/** How long a list that another server gave stands, and how long it is kept. */
const REMOTE_LIST_FRESH_MS = 10 * 60_000;
const REMOTE_LIST_KEPT_MS = 24 * 60 * 60 * 1000;
/** SQL for an inbox row's actor IRI, bare or embedded (indexed). */
const INBOX_ACTOR =
  "COALESCE(json_extract(json, '$.actor.id'), json_extract(json, '$.actor'))";
/**
 * SQL for an `inbox` row that the home timeline can show: from an account, or
 * relayed by a group, that the owner followed when it came or follows now.
 * `followed` is `NULL` in a row from before that was stored: such a row still
 * shows.
 */
const HOME_ROW = `(followed IS NOT 0 OR EXISTS (SELECT 1 FROM following f
   WHERE f.actor IN (${INBOX_ACTOR}, relayed_by) AND f.state = 'accepted'))`;
/**
 * SQL for the earliest follow or activity between this actor and a remote one.
 * `actor` is a trusted SQL expression; `NULL` when there was none.
 */
const firstContact = (actor: string): string => `(SELECT MIN(at) FROM (
    SELECT added_at AS at FROM followers WHERE followers.actor = ${actor}
    UNION ALL SELECT added_at FROM following WHERE following.actor = ${actor}
    UNION ALL SELECT MIN(received_at) FROM inbox WHERE ${INBOX_ACTOR} = ${actor}
    UNION ALL SELECT MIN(received_at) FROM inbox WHERE relayed_by = ${actor}))`;
/** An inbox row's activity type, also for a row older than the column. */
const INBOX_TYPE = "COALESCE(type, json_extract(json, '$.type'))";
/** A type in the list of notifications. A request to follow is a `follow` there. */
type ListedNotification = Exclude<PushNotification["type"], "follow_request">;
/**
 * SQL for the inbox rows that any client read can show. The `+` keeps SQLite from
 * the index on `removed_at`: almost each row has no value there, so that index
 * reads and sorts the full inbox where another one gives a page in order.
 */
const READABLE_ROW = "verify_state IS NOT 'failed' AND +removed_at IS NULL";
/** The `kv` key of the owner's notification policy, as JSON. */
const NOTIFICATION_POLICY = "notificationPolicy";
/** The `kv` key of the last inbox `seq` that `notifications/clear` dismissed. */
const CLEARED_SEQ = "notificationsClearedSeq";
/** The `kv` key of the actor for which all older inbox rows are `notable`. */
const NOTABLE_FOR = "notableFor";
/**
 * SQL for the inbox rows that the owner did not dismiss as a notification. A
 * dismissed activity stays in `inbox`: threads, counts and the backfeed read it.
 * The `+` keeps SQLite from a walk through all rows by `seq`.
 */
const NOT_DISMISSED = `inbox.dismissed_at IS NULL AND +inbox.seq > COALESCE(
  (SELECT CAST(v AS INTEGER) FROM kv WHERE k = '${CLEARED_SEQ}'), 0)`;
/**
 * SQL without the accounts that the owner blocked, alone or with their server, or
 * muted; `now` is a parameter.
 */
const notHidden = (
  kind: "timeline" | "notifications",
  now: "?" | `?${number}` = "?",
): string =>
  `NOT EXISTS (
     SELECT 1 FROM (
       SELECT actor FROM blocked
       UNION ALL
       SELECT actor FROM muted WHERE (until IS NULL OR until > ${now})
         ${kind === "notifications" ? "AND notifications = 1" : ""}
     ) hidden WHERE hidden.actor IN (${INBOX_ACTOR}, relayed_by))
   AND NOT ${onBlockedServer(INBOX_ACTOR, "relayed_by")}`;
/** The activity types behind each Mastodon notification type. */
const NOTIFICATION_ACTIVITIES: Readonly<
  Record<ListedNotification, readonly string[]>
> = {
  mention: ["Create"],
  quote: ["Create"],
  favourite: ["Like", "EmojiReact"],
  reblog: ["Announce"],
  follow: ["Follow", "Join"],
};
/** The activity types for a `types=mention,follow` parameter; all without one. */
const activityTypesOf = (types: string | null): readonly string[] => [
  ...new Set(
    (types?.split(",") ?? Object.keys(NOTIFICATION_ACTIVITIES)).flatMap(
      (type) => NOTIFICATION_ACTIVITIES[type as ListedNotification] ?? [],
    ),
  ),
];
/** SQL for the types of an `Announce`d object that is an activity, not a post. */
const ANNOUNCED_ACTIVITY_TYPES = [
  ...RELAYED_ACTIVITY_TYPES,
  "Undo",
  "Announce",
  "Add",
  "Remove",
  "Block",
  "Lock",
  "Flag",
]
  .map((type) => `'${type}'`)
  .join(", ");
/** What an inbox row likes or boosts, for a query that also reads `outbox`. */
const REACTED_TO = `COALESCE(inbox.target,
  json_extract(inbox.json, '$.object.id'), json_extract(inbox.json, '$.object'))`;
/**
 * SQL for the inbox rows that can be a notification, with the parameters of
 * `notificationParams`.
 *
 * All of this is in SQL because the scan stops at `MAX_SCAN_BATCHES`: rows that
 * are no notification must not use it up and hide the older ones. Those are the
 * posts of the followed accounts that do not name the owner, their boosts of
 * other people's posts, the likes of other people's posts that a group relays,
 * and what the owner did, when a group sends it back: as it is, or as an
 * `Announce` of the whole activity (FEP-1b12), which is no boost. A post of the owner is
 * under the actor's IRI, or in the outbox with an address of its own, such as a
 * page on the site.
 */
const notificationRows = (types: readonly string[]): string =>
  `${NOT_DISMISSED} AND ${notableRows(types)}`;
/**
 * `notificationRows` without what the owner dismissed: what an app does cannot
 * change it, so the `notable` column has the answer for all types.
 */
const notableRows = (types: readonly string[]): string =>
  `${INBOX_TYPE} IN (${types.map(() => "?").join(", ")})
   AND ${INBOX_ACTOR} IS NOT ?
   AND (${INBOX_TYPE} <> 'Create' OR instr(json, ?) > 0)
   AND (${INBOX_TYPE} <> 'Announce'
     OR COALESCE(json_extract(json, '$.object.type'), '')
          NOT IN (${ANNOUNCED_ACTIVITY_TYPES}))
   AND (${INBOX_TYPE} NOT IN ('Announce', 'Like', 'EmojiReact')
     OR substr(${REACTED_TO}, 1, length(?) + 1) = ? || '/'
     OR EXISTS (SELECT 1 FROM outbox
          WHERE json_extract(outbox.json, '$.object.id') = ${REACTED_TO}))`;
/** The parameters of `notificationRows`: the activity types, and the actor. */
const notificationParams = (
  types: readonly string[],
  ownId: string,
): string[] => [...types, ownId, ownId, ownId, ownId];
/** Most stored rows one post search reads in each table, newest first. */
const MAX_SEARCHED_ROWS = 10_000;
/** Most posts one search parses to test their text. */
const MAX_SEARCH_CANDIDATES = 500;
/** Most posts above and below one post in its thread (Mastodon: 40 and 60). */
const MAX_CONTEXT_ANCESTORS = 40;
const MAX_CONTEXT_DESCENDANTS = 60;
/** Most posts between a reply and the start of its thread, to know the thread. */
const MAX_THREAD_DEPTH = 100;
/**
 * SQL for the {@link READABLE_ROW}s that are not in doubt: a row that a group
 * relayed is, until its origin confirmed it.
 */
const CONFIRMED_ROW = `+removed_at IS NULL
  AND (verify_state IS NULL OR verify_state = 'verified')`;
/** The object types that are posts. */
const POST_SHAPES: readonly (string | undefined)[] = [
  "Note",
  "Article",
  "Page",
  "Video",
  "Question",
];
/**
 * The address of a list of followers, by its name: the author's document is not at
 * hand. Friendica has the account after it.
 */
const FOLLOWERS_LIST = /\/followers(\/|$)/;
/** Most participants of a conversation that an app gets. */
const MAX_SHOWN_PARTICIPANTS = 20;
/** The days in the usage of a hashtag, and the most posts that one count reads. */
const HASHTAG_HISTORY_DAYS = 7;
const MAX_COUNTED_POSTS = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Most hashtags to suggest for the profile, and for how long a post counts. */
const MAX_SUGGESTED_TAGS = 10;
const SUGGESTED_TAG_AGE_MS = 365 * DAY_MS;
/** Most profile fields shown for a remote actor. */
const MAX_PROFILE_FIELDS = 16;
/**
 * Hard cap on batches scanned per client-list page in `#serveClientList`,
 * both for the inbox (notifications: favourite/reblog/mention) and for the
 * outbox owner-post merge into the timeline. Without it, an inbox or outbox
 * dominated by unwanted activity types (plain Create/Update rows for
 * notifications; Like/Announce/etc. for the timeline merge) forces a
 * near-full-table scan per request; past this cap the page simply returns
 * fewer than `limit` matches rather than exhausting the table.
 */
const MAX_SCAN_BATCHES = 25;
/**
 * Cardinality cap on the pending-metrics table: at most this many distinct
 * `(event, fields)` keys accumulate between drains. Delivery fields include
 * the target host and attempt number, so a large follower set could otherwise
 * grow the table without bound while the front door is quiet; at the cap, new
 * keys tally into a single overflow counter instead (loss of attribution, not
 * of count).
 */
const MAX_PENDING_METRIC_ROWS = 256;
/** Max distinct deltas drained per response (bounds the header size). */
const DRAIN_ROW_LIMIT = 32;
/**
 * Max total occurrences drained per response: the front door replays each
 * drained delta as `n` individual `Metrics.count` calls, so this bounds the
 * per-request replay burst. A backlog larger than this drains over successive
 * requests (rows are decremented, not dropped).
 */
const DRAIN_COUNT_BUDGET = 256;

function json(
  status: number,
  body: JsonValue,
  headers: HeadersInit = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": AS2_CONTENT_TYPE, ...headers },
  });
}

function text(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/**
 * Whether an owner-published activity is a **single-target relationship**
 * activity (#447, #473) — one aimed at a single actor's relationship with
 * this one, rather than content for the follower set: `Reject` (of a
 * `Follow`), `Block`, `Undo(Block)`, and `Accept` (confirming a pending
 * follower).
 *
 * Every `Reject`/`Accept` qualifies, not only one carrying a well-formed
 * `Follow`: the failure this guards against is a control activity leaking
 * into the follower fan-out, so an unroutable one is claimed here and
 * dropped rather than broadcast. `Reject`/`Accept` of an event `Join` is not
 * a case this actor can produce — manual `Join` approval is out of scope
 * for v1 (spec §"Events & RSVPs").
 */
function isFollowerControlActivity(
  activity: Record<string, JsonValue>,
): boolean {
  if (
    activity.type === "Block" ||
    activity.type === "Reject" ||
    activity.type === "Accept"
  ) {
    return true;
  }
  return (
    activity.type === "Undo" &&
    objectType(activity.object as JsonValue) === "Block"
  );
}

/**
 * Address a follower-control activity to its single recipient (#447). The owner
 * may have sent it carrying `cc: [<followers>]` or a public `to` copied from an
 * ordinary post; delivering privately while the body claims a wider audience
 * would misdescribe what happened to the one server that receives it.
 */
function addressPrivately(
  activity: Record<string, JsonValue>,
  target: string,
): void {
  activity.to = [target];
  delete activity.cc;
  delete activity.bto;
  delete activity.bcc;
  delete activity.audience;
}

/** Cheap, local (no network) check so an unsafe actor IRI never reaches the queue. */
function isSafeTarget(actor: string): boolean {
  try {
    assertPublicHttpsTarget(actor);
    return true;
  } catch {
    return false;
  }
}

/**
 * What to send when `me` moves its follow from `mover` to `target`, as the JSON
 * {@link ActivityPubObject} keeps on a `move` row.
 */
function moveBodies(me: string, mover: string, target: string): string {
  return JSON.stringify({
    follow: {
      "@context": AS2_NS,
      id: `${me}#follows/${crypto.randomUUID()}`,
      type: "Follow",
      actor: me,
      object: target,
    },
    undo: {
      "@context": AS2_NS,
      id: `${me}#undos/${crypto.randomUUID()}`,
      type: "Undo",
      actor: me,
      object: { type: "Follow", actor: me, object: mover },
    },
  });
}

/**
 * The `outbox o` rows that anyone may read: not a restricted publish (#496),
 * and not a post that the owner has since deleted. The `Delete` itself stays.
 */
const PUBLIC_OUTBOX = `COALESCE(o.restricted, 0) = 0
  AND ((json_extract(o.json, '$.type') IS NOT 'Create'
        AND json_extract(o.json, '$.type') IS NOT 'Update')
    OR (NOT EXISTS (
          SELECT 1 FROM outbox d
           WHERE json_extract(d.json, '$.type') = 'Delete'
             AND json_extract(d.json, '$.object')
                 = json_extract(o.json, '$.object.id'))
        AND NOT EXISTS (
          SELECT 1 FROM outbox d
           WHERE json_extract(d.json, '$.object.id')
                 = json_extract(o.json, '$.object.id')
             AND json_extract(d.json, '$.type') = 'Delete')))`;

export class ActivityPubObject extends DurableObject<ActivityPubEnv> {
  readonly #sql: SqlStorage;
  /** The lists of accounts that the owner made in an app. */
  readonly #lists: ClientLists;
  readonly #quota: InboxQuota;
  /** The accounts and hashtags on the owner's profile. */
  readonly #featured: ClientFeatured;
  /**
   * The use of the featured hashtags in the owner's public posts, while the last
   * outbox row is `version`: a new, edited or deleted post is always a new row.
   * Any app can ask for these numbers, and to count them reads many posts.
   */
  #featuredUse = {
    version: -1,
    isPublic: new Map<number, boolean>(),
    byTag: new Map<string, { posts: number; lastPostAt?: number }>(),
  };
  /** The votes in polls. */
  readonly #polls: ClientPolls;
  readonly #quotes: ClientQuotes;
  readonly #streams: ClientStreams;
  /** New activities whose live event waits for the profile of an actor. */
  #unnamed: { readonly seq: number; readonly actors: readonly string[] }[] = [];
  /** The owner's direct posts, and the conversations that they make. */
  readonly #conversations: ClientConversations;
  /** The posts from an app that go out later. */
  readonly #scheduled: ClientScheduled;
  readonly #serverBlocks: ServerBlocks;
  /** The collections of accounts, and the messages about them. */
  readonly #collections: ClientCollections;
  readonly #exchange: CollectionExchange;
  #config: ForwardedConfig | null = null;
  /** Whether this isolate made sure of `#indexStoredDirectPosts`. */
  #directPostsIndexed = false;
  /** The imported FEP-8b32 signer, keyed by the persisted actor + JWK it came from. */
  #integrityCache: { key: string; signer: IntegritySigner | null } | null =
    null;

  constructor(state: DurableObjectState, env: ActivityPubEnv) {
    super(state, env);
    this.#sql = state.storage.sql;
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)`,
    );
    // `follow_id` is the inbound `Follow` activity's own IRI, kept so an
    // owner-published `Reject` can name the very activity it rejects (#447);
    // NULL when the follower arrived without one (or via the FEP-1b12 `Join`
    // membership synonym).
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS followers (
         actor TEXT PRIMARY KEY, inbox TEXT, added_at INTEGER NOT NULL,
         shared_inbox TEXT, follow_id TEXT, accepted_at INTEGER)`,
    );
    // `actor_type` is the followed actor's AS2 type (`Person`, `Group`, …),
    // resolved from its actor document off the critical path; a `Group` row is
    // what qualifies its Announces for FEP-1b12 unwrapping (§2.2). NULL means
    // "not yet resolved" (lazily backfilled); 'Unknown' means resolution
    // permanently failed (never re-tried, never a Group).
    // `delivery` is what happened to our `Follow` (#646): 'delivered' or
    // 'undelivered'; NULL means the row predates the column. Whether it still
    // retries is not stored: the queues say so (`#queuedFollows`).
    // `tried_at`/`try_status` are the last try and its HTTP status (NULL when
    // no answer came).
    // `follow_id` is the last `Follow` we sent, so that an unfollow can name
    // it; NULL means the row predates the column.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS following (
         actor TEXT PRIMARY KEY, state TEXT NOT NULL, added_at INTEGER NOT NULL,
         actor_type TEXT, inbox TEXT, shared_inbox TEXT,
         delivery TEXT, tried_at INTEGER, try_status INTEGER, follow_id TEXT)`,
    );
    // Follows of ours that the peer rejected (#646), kept for the owner to see
    // until `next_at`. A table of its own, not a `following` state: every other
    // reader of `following` takes a row to mean that the follow still stands.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS rejected_follow (
         actor TEXT PRIMARY KEY, added_at INTEGER NOT NULL, tried_at INTEGER,
         try_status INTEGER, rejected_at INTEGER NOT NULL,
         next_at INTEGER NOT NULL)`,
    );
    // The posts that the owner liked (`Like`), boosted (`Announce`),
    // bookmarked (`Bookmark`) or pinned to the profile (`Pin`) from a Mastodon
    // app, one row for each post. `activity` is what we sent, because its `Undo`
    // must name it. A like is nowhere else: only the author gets it. A bookmark
    // is sent to nobody, and what is sent for a pin needs no `Undo`.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS client_interaction (
         seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
         object TEXT NOT NULL, activity TEXT NOT NULL, UNIQUE (kind, object))`,
    );
    // Posts that a Mastodon app sent, so that a second press of the button does
    // not post twice (`#clientPublish`). `key` is the app's `Idempotency-Key`,
    // or a hash of the post when it sends none.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS client_post (
         key TEXT PRIMARY KEY, outbox_id TEXT NOT NULL, until INTEGER NOT NULL)`,
    );
    // Follows of ours that went to another address, because the account moved
    // there (#645). The owner can still open the old profile, and an unfollow
    // there must reach the address that is really followed. A row goes when the
    // old account no longer says that it moved (#forgetMove).
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS moved_follow (
         actor TEXT PRIMARY KEY, target TEXT NOT NULL)`,
    );
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, seen_at INTEGER NOT NULL)`,
    );
    // `relayed_by` marks group-relayed (Announce-unwrapped) content — never
    // confusable with directly-signed activities — and `verify_state` tracks
    // its async origin verification: NULL (direct), 'pending', or 'verified'
    // (a failed verification deletes the row). See §2.2.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS inbox (
         seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, json TEXT NOT NULL,
         received_at INTEGER NOT NULL, object_type TEXT, audience TEXT,
         relayed_by TEXT, verify_state TEXT)`,
    );
    // The lists of an app read by time. Without it, each page sorts the inbox.
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_inbox_received_at ON inbox (received_at, seq)`,
    );
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS outbox (
         seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, json TEXT NOT NULL,
         published_at INTEGER NOT NULL)`,
    );
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_outbox_published_at ON outbox (published_at, seq)`,
    );
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS delivery (
         seq INTEGER PRIMARY KEY AUTOINCREMENT, inbox TEXT NOT NULL, json TEXT NOT NULL,
         attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL)`,
    );
    // Auto-`Accept` (Follow/Join) whose target inbox is not yet resolved. The
    // resolution (an outbound actor-document fetch) runs from the alarm, not
    // inline on the inbound POST — see #resolveInbox / #processPendingAccepts.
    // `event` is only set for a `join` row (the RSVP's target), so a Leave that
    // lands before the alarm runs can be detected without parsing `json`.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS pending_accept (
         seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, actor TEXT NOT NULL,
         event TEXT, json TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
         next_at INTEGER NOT NULL)`,
    );
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_pending_accept_next_at ON pending_accept (next_at)`,
    );
    // Event RSVPs (#171): one row per (event, participant). `status` is
    // 'accepted' (auto-accepted, or after a manual Accept) or 'pending'
    // (awaiting manual approval). A Leave deletes the row.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS attendees (
         event TEXT NOT NULL, actor TEXT NOT NULL, status TEXT NOT NULL,
         added_at INTEGER NOT NULL, PRIMARY KEY (event, actor))`,
    );
    // `Group`-hosting moderation (#376): an actor banned here (by a
    // moderator-signed `Remove` targeting `followers`) is dropped as a
    // follower and every subsequent activity it sends is rejected outright —
    // see `#isBanned` / `#onModerationRemove`. Meaningless for a `Person`
    // actor (never populated).
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS banned (
         actor TEXT PRIMARY KEY, banned_at INTEGER NOT NULL)`,
    );
    // Owner blocklist (#447): an actor the owner blocked through the
    // follower-control publish path. Unlike `banned` (a `Group` moderator
    // decision, moderator-signed over the inbox) this is the actor owner's own
    // decision for any actor type, and it is reversible — an owner-published
    // `Undo(Block)` deletes the row. Consulted on every inbound activity, so a
    // blocked actor can neither re-follow nor reach the inbox at all.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS blocked (
         actor TEXT PRIMARY KEY, blocked_at INTEGER NOT NULL)`,
    );
    // Accounts that the owner muted from a Mastodon app. Never sent to anyone:
    // it only hides their posts, and with `notifications` their notifications,
    // from the owner's app, until `until` (NULL: until the owner ends it).
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS muted (
         actor TEXT PRIMARY KEY, notifications INTEGER NOT NULL, until INTEGER)`,
    );
    // Threads that the owner muted from a Mastodon app, each by the first post
    // that we knew of it. Never sent to anyone (`#isThreadMuted`).
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS muted_thread (object TEXT PRIMARY KEY)`,
    );
    // Async origin verification of group-relayed activities (§2.2): one row
    // per stored relayed activity awaiting verification. `target` is the IRI
    // fetched from its origin; `expect` is 'present' (2xx + id match),
    // 'gone' (404/410 confirms a relayed Delete), or 'vote' (like 'present',
    // but a 404 is inconclusive — vote IRIs are often not public). Terminal
    // outcomes delete the row; a *refutation* also deletes the inbox row.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS verify_queue (
         seq INTEGER PRIMARY KEY AUTOINCREMENT, activity_id TEXT NOT NULL,
         target TEXT NOT NULL, expect TEXT NOT NULL,
         attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL)`,
    );
    // Remote actor documents used only to enrich the optional Mastodon client
    // API. They are populated from the alarm, never from a client request, so
    // a slow peer cannot hold the actor's input gate while a timeline renders.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS actor_cache (
         actor TEXT PRIMARY KEY, json TEXT NOT NULL, fetched_at INTEGER NOT NULL)`,
    );
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS actor_profile_queue (
         actor TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0,
         next_at INTEGER NOT NULL)`,
    );
    // Who follows another account, or whom it follows, as its own server lists
    // them for the owner's app. `json` is a `RemoteList`: what was read so far.
    // A row goes after `REMOTE_LIST_KEPT_MS`.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS remote_list (
         actor TEXT NOT NULL, kind TEXT NOT NULL, json TEXT NOT NULL,
         read_at INTEGER NOT NULL, PRIMARY KEY (actor, kind))`,
    );
    // The owner's private notes about accounts. Never sent to anyone.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS account_note (
         actor TEXT PRIMARY KEY, note TEXT NOT NULL)`,
    );
    // The owner's own reports about accounts. `posts` is a JSON list of addresses,
    // and the row goes at `next_at`. What others report is in `inbox`. With
    // `AUTOINCREMENT`, no later report gets an id that an app already has.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS client_report (
         id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL,
         posts TEXT NOT NULL, comment TEXT NOT NULL, category TEXT NOT NULL,
         forwarded INTEGER NOT NULL, created_at INTEGER NOT NULL,
         next_at INTEGER NOT NULL)`,
    );
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_actor_profile_queue_next_at
         ON actor_profile_queue (next_at)`,
    );
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_verify_queue_next_at ON verify_queue (next_at)`,
    );
    // Resolved-report hard-delete schedule (#502): one row per `Flag` id an
    // `Ignore` has resolved, so a tombstoned report actually leaves DO
    // SQLite storage on a retention delay instead of accumulating forever
    // under a hostile reporter's control. Processed from the alarm like
    // every other queue table — see `#pruneResolvedReports`.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS report_prune (
         id TEXT PRIMARY KEY, next_at INTEGER NOT NULL)`,
    );
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_report_prune_next_at ON report_prune (next_at)`,
    );
    // The changed profile waiting to be sent to followers (#644): at most one
    // row, replaced by each further change, due once the changes have settled.
    // The last profile sent is the `profileSource` kv entry, and `since` (kv
    // `profileSince`) is when an isolate last started to serve that profile.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS profile_update (
         id INTEGER PRIMARY KEY CHECK (id = 1), source TEXT NOT NULL,
         since INTEGER NOT NULL, document TEXT NOT NULL, next_at INTEGER NOT NULL)`,
    );
    // Web Push messages to send (`#processPushes`). A row without a
    // `subscription` is a new notification: it becomes one row for each
    // subscription that wants it, so that each has its own retries. `type` is
    // Mastodon's name for the notification.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS push_queue (
         seq INTEGER PRIMARY KEY AUTOINCREMENT, inbox_seq INTEGER NOT NULL,
         type TEXT NOT NULL, subscription INTEGER,
         attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL)`,
    );
    // Counter deltas for alarm-driven work (delivery outcomes), accumulated
    // here because the DO cannot call the injected `Metrics` seam across the
    // isolate boundary; drained to the front door via a response header on the
    // next forwarded request (see #drainPendingMetrics). `fields` is the
    // canonical (sorted-key) JSON of the same field bag the log line carries,
    // so identical outcomes coalesce into one row.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS pending_metrics (
         event TEXT NOT NULL, fields TEXT NOT NULL, n INTEGER NOT NULL,
         PRIMARY KEY (event, fields))`,
    );
    // Delivery hosts that rejected a draft-cavage signature but accepted
    // RFC 9421 (see `deliverActivity`'s double-knock), so later deliveries
    // skip the doomed first knock. Rows older than SIG_PREF_TTL_MS are ignored
    // and pruned on the next delivery pass.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS sig_pref (
         host TEXT PRIMARY KEY, profile TEXT NOT NULL, at INTEGER NOT NULL)`,
    );
    // Per-host delivery circuit breaker (see CIRCUIT_* above). A row exists
    // only while the host is failing; any success deletes it. `trips` counts
    // how many times the circuit has opened during this failure streak, so
    // each re-open doubles the cooldown.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS peer_circuit (
         host TEXT PRIMARY KEY, failures INTEGER NOT NULL,
         first_failed_at INTEGER NOT NULL, open_until INTEGER NOT NULL DEFAULT 0,
         trips INTEGER NOT NULL DEFAULT 0)`,
    );
    // Additive-column migrations for objects created before fediverse interop
    // phases 1–2 (#274/#275); fresh objects already get these from the CREATE
    // TABLEs above. Nullable by design: `object_type`/`audience` classify
    // stored inbound activities for reads (never validation), `relayed_by`/
    // `verify_state` carry relay provenance (§2.2), `shared_inbox` lets
    // fan-out batch per instance, and the `following` columns type the follow
    // target for FEP-1b12 (§2.1).
    this.#ensureColumn("inbox", "object_type", "TEXT");
    this.#ensureColumn("inbox", "audience", "TEXT");
    this.#ensureColumn("inbox", "relayed_by", "TEXT");
    this.#ensureColumn("inbox", "verify_state", "TEXT");
    // Set when a moderator un-announces a member post (#376 remove-post); a
    // non-NULL value tombstones the row for reads without deleting history.
    this.#ensureColumn("inbox", "removed_at", "INTEGER");
    // The activity's own top-level AS2 `type` (#489) — distinct from
    // `object_type`, which classifies the *embedded* object and is null for
    // bare-IRI objects like most `Flag`s/`Like`s. Populated going forward by
    // `#storeInbox`; no backfill needed, because no `Flag` was ever stored
    // before this feature (it hit the `default` switch case and was
    // dropped), so a NULL `type` on a pre-existing row can never
    // misclassify it as an open report.
    this.#ensureColumn("inbox", "type", "TEXT");
    // Report resolution (#489): NULL means still open; a timestamp means the
    // owner dismissed it via `Ignore` (see `#publish`). Mirrors `removed_at`'s
    // tombstone pattern.
    this.#ensureColumn("inbox", "resolved_at", "INTEGER");
    // Set when the owner dismissed the notification that this row is, from a
    // Mastodon app, or had muted its thread when it came. `clear` moves
    // `CLEARED_SEQ` up instead of writing each row.
    this.#ensureColumn("inbox", "dismissed_at", "INTEGER");
    // What the owner's notification policy said when the notification arrived.
    this.#ensureColumn("inbox", "filtered", "INTEGER");
    // `1` in each row that can be a notification (`notableRows`), so that a page of
    // them does not read all the posts in between. See `#markNotable`.
    this.#ensureColumn("inbox", "notable", "INTEGER");
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_inbox_notable
         ON inbox (received_at, seq) WHERE notable = 1`,
    );
    createPolicyTables(this.#sql);
    // Backs both `#listReports` queries (the `COUNT` and the ordered
    // `LIMIT/OFFSET` read) so the table most exposed to a hostile peer's own
    // storage growth — inbound `Flag`s — never falls back to a full scan
    // (#501). `seq` trailing the filter columns means the index also
    // satisfies the `ORDER BY seq DESC` without a separate sort.
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_inbox_type_resolved_seq
         ON inbox (type, resolved_at, seq)`,
    );
    // Same rationale for `#listInbox`'s equivalent unindexed scan (#501):
    // `removed_at` doesn't share a column with the index above, so it needs
    // its own.
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_inbox_removed_seq
         ON inbox (removed_at, seq)`,
    );
    // What an interaction is about (`#listInteractions`, the backfeed): the
    // object a `Like`/`EmojiReact`/`Announce` names, or the post a `Create`
    // replies to. A column, not a JSON expression, so the lookup per own post
    // is an index seek however large peers grow the inbox (#501). Filled by
    // `#storeInbox`; rows predating it are backfilled once, when it is added.
    if (this.#ensureColumn("inbox", "target", "TEXT")) {
      this.#sql.exec(
        `UPDATE inbox SET target = CASE
           WHEN COALESCE(type, json_extract(json, '$.type'))
                IN ('Like', 'EmojiReact', 'Announce')
             THEN COALESCE(json_extract(json, '$.object.id'),
                           json_extract(json, '$.object'))
           WHEN COALESCE(type, json_extract(json, '$.type')) = 'Create'
             THEN COALESCE(json_extract(json, '$.object.inReplyTo.id'),
                           json_extract(json, '$.object.inReplyTo'))
         END`,
      );
    }
    // Whether the owner followed the author, or the group that relayed it, when it
    // came (`HOME_ROW`). No backfill: nobody can tell for the older rows.
    this.#ensureColumn("inbox", "followed", "INTEGER");
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_inbox_target_seq ON inbox (target, seq)`,
    );
    this.#ensureColumn("followers", "shared_inbox", "TEXT");
    // The rejected `Follow`'s own IRI, for owner follower-control (#447).
    this.#ensureColumn("followers", "follow_id", "TEXT");
    this.#ensureColumn("following", "actor_type", "TEXT");
    this.#ensureColumn("following", "inbox", "TEXT");
    this.#ensureColumn("following", "shared_inbox", "TEXT");
    // What happened to our `Follow` (#646). No backfill: the result of an
    // older delivery was only logged, so NULL reads as not known.
    this.#ensureColumn("following", "delivery", "TEXT");
    this.#ensureColumn("following", "tried_at", "INTEGER");
    this.#ensureColumn("following", "try_status", "INTEGER");
    this.#ensureColumn("following", "follow_id", "TEXT");
    // The `Block` that we sent, so that its `Undo` can name it.
    this.#ensureColumn("blocked", "block_id", "TEXT");
    // Blind-addressed restricted publishes (#496): a non-zero value keeps the
    // row out of the public outbox collection and the NodeInfo counts. NULL
    // (every pre-existing row) reads as public.
    this.#ensureColumn("outbox", "restricted", "INTEGER");
    // The inbox row that a forward sends on. NULL for each other delivery, which
    // has its text in `json`.
    if (this.#ensureColumn("delivery", "inbox_seq", "INTEGER")) {
      // One time: what is above the limit, from before there was one, is not
      // shown any more, because a page of such rows can be too much for the
      // memory. The rows stay. `1` tells them from what a moderator removed.
      this.#sql.exec(
        `UPDATE inbox SET removed_at = 1
           WHERE removed_at IS NULL AND length(json) > ?`,
        MAX_INBOX_BODY_BYTES,
      );
      // Also from before a limit (`isTooDeep`). The next fetch fills the cache.
      this.#sql.exec(`DELETE FROM actor_cache WHERE NOT json_valid(json)`);
    }
    // What the owner typed in the app that sent this post or edit, as JSON
    // (`AppText`). NULL for what did not come from an app: the site has the
    // original of that, so an app MUST NOT change or delete it (#679).
    if (this.#ensureColumn("outbox", "app_text", "TEXT")) {
      // An older row does not say where it came from. A post from the site gives
      // its page in `url`; an app only ever sent a `Note` without one.
      this.#sql.exec(
        `UPDATE outbox SET app_text = '{}'
           WHERE json_extract(json, '$.type') = 'Create'
             AND json_extract(json, '$.object.type') = 'Note'
             AND json_extract(json, '$.object.id') = id || '/object'
             AND json_extract(json, '$.object.url') IS NULL
             AND json_extract(json, '$.object.name') IS NULL`,
      );
    }
    // Posts for named readers that an older version stored as public. Once.
    if (this.#kvGet("namedReadersRestricted") === null) {
      for (const { seq, json } of this.#sql
        .exec<{ seq: number; json: string }>(
          // A post before the edits and the delete of it, which depend on it.
          `SELECT seq, json FROM outbox WHERE COALESCE(restricted, 0) = 0
             ORDER BY json_extract(json, '$.type') = 'Create' DESC`,
        )
        .toArray()) {
        let activity: Record<string, JsonValue>;
        try {
          activity = JSON.parse(json) as Record<string, JsonValue>;
        } catch {
          continue;
        }
        if (!isForNamedReaders(activity) || this.#isAboutPublicPost(activity)) {
          continue;
        }
        this.#sql.exec(`UPDATE outbox SET restricted = 1 WHERE seq = ?`, seq);
      }
      this.#kvPut("namedReadersRestricted", "1");
    }
    // Dereferencing an object by IRI (`#serveOutboxItem`) finds its `Create`,
    // `Update`s and `Delete` by the embedded object's id.
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_outbox_object_id
         ON outbox (json_extract(json, '$.object.id'))`,
    );
    // `#resolveLocalObject`'s inbox lookup (reply, boost and quote hydration
    // on every client timeline read) by the embedded object's id: a peer can
    // send any number of replies or quotes, so this must not be a full scan
    // (the #501 rationale).
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_inbox_object_id
         ON inbox (json_extract(json, '$.object.id'))`,
    );
    // The hashtags of each `Create` and `Update` in `inbox` (source 0) and
    // `outbox` (source 1), by their `hashtagKey`. `at` is the time of the row.
    // This says nothing about who may see the post: `#publicPost` does.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS post_tag (
         source INTEGER NOT NULL, seq INTEGER NOT NULL, tag TEXT NOT NULL,
         at INTEGER NOT NULL, PRIMARY KEY (source, seq, tag)) WITHOUT ROWID`,
    );
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_post_tag_tag ON post_tag (tag, source, at)`,
    );
    this.#indexStoredHashtags();
    // The hashtags that the owner follows in an app, by their `hashtagKey`, with
    // the name as the owner gave it. Known to nobody else.
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS followed_tag (
         seq INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT NOT NULL UNIQUE,
         name TEXT NOT NULL)`,
    );
    // The owner's replies to one post (`statuses/:id/context`); the inbox side
    // uses `idx_inbox_target_seq`.
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_outbox_in_reply_to
         ON outbox (json_extract(json, '$.object.inReplyTo'))`,
    );
    // One actor's held posts, newest first (`accounts/:id/statuses`).
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_inbox_actor_received_at
         ON inbox (${INBOX_ACTOR}, received_at, seq)`,
    );
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_inbox_relayed_by_received_at
         ON inbox (relayed_by, received_at, seq) WHERE relayed_by IS NOT NULL`,
    );
    this.#sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_outbox_delete_object
         ON outbox (json_extract(json, '$.object'))
         WHERE json_extract(json, '$.type') = 'Delete'`,
    );
    // Owner-admin follow confirmation (#473): NULL means still awaiting the
    // owner's `Accept`; non-NULL (the timestamp) means confirmed — either
    // auto-accepted at insert time (#onFollow) or owner-triggered later
    // (#routeFollowerControl's Accept branch). Every pre-existing row
    // predates this column and has no other stored signal of whether it was
    // genuinely still pending at migration time; backfilling all of them to
    // "already settled" (their `added_at`) avoids surfacing years of
    // ordinary auto-accepted followers as false "pending" requests. This
    // must run only the one time the column is actually added — never on
    // every cold start, or it would silently re-confirm every currently-
    // pending follower on every restart.
    if (this.#ensureColumn("followers", "accepted_at", "INTEGER")) {
      this.#sql.exec(
        `UPDATE followers SET accepted_at = added_at WHERE accepted_at IS NULL`,
      );
    }
    // `totalItems` of the actor's own collections, for the profile counts of
    // the Mastodon client API. NULL: not published, or not read yet. When the
    // columns are new, refresh every cached actor once, so a profile does not
    // show zeros until that actor's next activity.
    this.#ensureColumn("actor_cache", "followers_total", "INTEGER");
    this.#ensureColumn("actor_cache", "following_total", "INTEGER");
    this.#ensureColumn("actor_cache", "statuses_total", "INTEGER");
    // When a list showed the account, for a row that nothing else needs. NULL
    // for all others, and for each row from before the column.
    this.#ensureColumn("actor_cache", "listed_at", "INTEGER");
    if (this.#ensureColumn("actor_cache", "counted_at", "INTEGER")) {
      this.#sql.exec(
        `INSERT OR IGNORE INTO actor_profile_queue (actor, attempts, next_at)
           SELECT actor, 0, ? FROM actor_cache`,
        Date.now(),
      );
    }
    // The join date of an actor whose server sends none: the first contact with
    // it. `fetched_at` moves with each refresh, and a follow can end; this stays.
    if (this.#ensureColumn("actor_cache", "first_seen_at", "INTEGER")) {
      // `+` drops the column's affinity, without which SQLite would read the
      // whole `inbox` index for each actor.
      const contact = firstContact("+actor_cache.actor");
      this.#sql.exec(
        `UPDATE actor_cache SET first_seen_at =
           MIN(fetched_at, COALESCE(${contact}, fetched_at))`,
      );
    }
    this.#lists = new ClientLists(this.#sql);
    this.#quota = new InboxQuota(this.#sql);
    this.#featured = new ClientFeatured(this.#sql);
    this.#serverBlocks = new ServerBlocks(this.#sql);
    this.#polls = new ClientPolls(this.#sql);
    this.#foldPollUpdates();
    this.#quotes = new ClientQuotes(this.#sql);
    this.#indexStoredQuotes();
    this.#streams = new ClientStreams(this.ctx);
    this.#conversations = new ClientConversations(this.#sql);
    this.#scheduled = new ClientScheduled(this.#sql);
    this.#collections = new ClientCollections(this.#sql);
    this.#exchange = new CollectionExchange(this.#collections, {
      iris: () => this.#iris(),
      announce: (activity) => this.#deliverAddressed(activity),
      sendTo: (actor, activity) =>
        this.#enqueueBlindDelivery(actor, JSON.stringify(activity)),
      dropQueued: (iri, isOver) => this.#dropQueued(iri, isOver),
      read: (address) => this.#readCollectionDocument(address),
      backoff: (attempts) =>
        attempts + 1 < this.#deliveryPolicy("deliveryMaxAttempts", 8)
          ? this.#deliveryPolicy("deliveryBaseDelayMs", 60_000) * 2 ** attempts
          : null,
    });
  }

  /**
   * Add a nullable column if this object predates it (additive migration).
   * Checks `PRAGMA table_info` first (matching `@dwk/store`'s pattern) rather
   * than attempting the `ALTER TABLE` and pattern-matching the error string
   * for "duplicate column" — a substring match would silently swallow an
   * unrelated SQLite error (e.g. a disk-full write failure) that happens to
   * mention "duplicate column" in its own message, or miss a legitimate
   * duplicate-column error phrased differently by a future SQLite version.
   * Returns whether the column was just added, so a caller can run a
   * one-time backfill exactly once (see the `followers.accepted_at` call
   * site below) rather than on every constructor invocation.
   */
  #ensureColumn(table: string, column: string, type: string): boolean {
    const columns = this.#sql
      .exec<{ name: string }>(`PRAGMA table_info(${table})`)
      .toArray();
    if (columns.some((c) => c.name === column)) return false;
    this.#sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    return true;
  }

  override async fetch(request: Request): Promise<Response> {
    const config = this.#readConfig(request);
    if (!config) return text(500, "missing internal config");
    this.#config = config;
    this.#persistDeliveryConfig(config);
    this.#indexStoredDirectPosts();

    const response = await this.#route(request, config);
    // Alarm-driven work (delivery retries) has no request of its own, so its
    // counter deltas accumulate in SQLite and ride out on the next forwarded
    // request whose caller opted in to relay them (the front door does, on
    // every request it forwards; see handler.ts). Opt-in keeps a caller that
    // would not relay the header (the MCP tools) from consuming the deltas.
    if (request.headers.get(METRICS_DRAIN_HEADER) !== "1") return response;
    const pending = this.#drainPendingMetrics();
    if (pending.length === 0) return response;
    const headers = new Headers(response.headers);
    headers.set(METRICS_HEADER, JSON.stringify(pending));
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  async #route(request: Request, config: ForwardedConfig): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const iris = config.iris;
    const method = request.method.toUpperCase();

    // Internal routes the front door constructs (never reachable externally).
    if (path === `${pathOf(iris.id)}/__stats`) return this.#stats();
    if (path === `${pathOf(iris.id)}/__resolve`) {
      const resolved = await this.#processPendingAccepts();
      return json(200, { processed: resolved });
    }
    if (path === `${pathOf(iris.id)}/__deliver`) {
      // Resolve due auto-Accepts first so a newly-resolved inbox is attempted
      // in this same pass (see `alarm()`).
      const published = await this.#publishScheduled();
      this.#processPollResults();
      const collections = await this.#processCollections();
      const resolved = await this.#processPendingAccepts();
      this.#processProfileUpdate();
      const due = await this.#processDeliveries();
      const verified = await this.#processVerifications();
      const quotes = await this.#processQuoteChecks();
      const profiles = await this.#processActorProfiles();
      const pushes = await this.#processPushes();
      return json(200, {
        processed:
          published +
          due +
          resolved +
          verified +
          quotes +
          profiles +
          pushes +
          collections,
      });
    }
    // The front door's report that a signer's actor document answered `410`
    // from its own origin (see handler.ts `reportGoneActor`). Internal only.
    if (path === `${pathOf(iris.id)}/__gone`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      if (method !== "POST") return text(405, "Method Not Allowed");
      return this.#onGoneReport(request);
    }
    // The front door's report of the current profile (#644). Internal only.
    if (path === `${pathOf(iris.id)}/__profile`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      if (method !== "POST") return text(405, "Method Not Allowed");
      return this.#onProfileReport(
        (await request.json()) as ProfileReport,
        config,
      );
    }
    // The owner's own changes to the profile, made in a client app: read by the
    // front door and the client API, written by the client API. Internal only.
    if (path === `${pathOf(iris.id)}/__client/profile`) {
      if (
        request.headers.get(INTERNAL_HEADERS.internal) !== "1" ||
        !config.editableProfile
      ) {
        return text(404, "not found");
      }
      if (method === "GET") {
        return json(200, this.#profileEdit(config) as JsonValue);
      }
      if (method !== "POST") return text(405, "Method Not Allowed");
      return this.#onProfileEdit(
        (await request.json()) as ProfileEditRequest,
        config,
      );
    }
    // Owner-only inbox listing for the `@dwk/mcp` tool contribution
    // (`activitypub_list_inbox`). Distinct from `iris.inbox`, which stays
    // write-only to peers (§7.1). This internal route has no public front-door
    // equivalent, so it is gated by an explicit internal marker (defense in
    // depth): even if a future front-door route forwarded this path, the DO
    // refuses it — `404`, as if the route did not exist — without the marker
    // the trusted MCP/syndication callers set.
    if (path === `${pathOf(iris.id)}/__inbox`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#listInbox(request);
    }
    // Owner-only snapshot of the interactions on the owner's own posts
    // (internal, like `__inbox`): backs `listInteractions` (backfeed).
    if (path === `${pathOf(iris.id)}/__interactions`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#listInteractions(request);
    }
    // Owner-only typed following listing (internal, like `__inbox`): accepted
    // follows with their resolved actor_type, for the community syndication
    // targets (§2.4 / #278) and future owner reads. `?type=Group` filters.
    if (path === `${pathOf(iris.id)}/__following`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#listFollowing(request);
    }
    // Owner-only pending-follower listing (internal, like `__following`):
    // backs @dwk/mastodon-api's GET /api/v1/follow_requests (#473).
    if (path === `${pathOf(iris.id)}/__client/follow_requests`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#listFollowRequests();
    }
    // Owner-only cursor-paginated reads for the Mastodon client API phase 2
    // (`@dwk/mastodon-api`'s `MastodonBackend` seam, #349): timeline (posts
    // from followed accounts), notifications (favourite/reblog/mention), and
    // a single-row lookup for `statuses/:id`. Internal-only like `__inbox`.
    if (path === `${pathOf(iris.id)}/__client/timeline`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#listClientEntries(request, "timeline");
    }
    if (path === `${pathOf(iris.id)}/__client/notifications`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#listClientEntries(request, "notifications");
    }
    if (path === `${pathOf(iris.id)}/__client/notification`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientNotification(request);
    }
    if (path === `${pathOf(iris.id)}/__client/weekly_posts`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientWeeklyPosts(Number(url.searchParams.get("since")));
    }
    if (path === `${pathOf(iris.id)}/__client/unread`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientUnread(request);
    }
    if (path === `${pathOf(iris.id)}/__client/dismiss`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientDismiss(request);
    }
    if (path === `${pathOf(iris.id)}/__client/notification_policy`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientNotificationPolicy(request);
    }
    if (path === `${pathOf(iris.id)}/__client/notification_requests`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientNotificationRequests(request);
    }
    if (path === `${pathOf(iris.id)}/__client/notification_groups`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientNotificationGroups(request);
    }
    if (path === `${pathOf(iris.id)}/__client/entry`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientEntry(request);
    }
    if (path === `${pathOf(iris.id)}/__client/actor`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return method === "POST"
        ? this.#cacheFoundActor(request)
        : this.#clientActor(request);
    }
    if (path === `${pathOf(iris.id)}/__client/search`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientSearch(request);
    }
    if (path === `${pathOf(iris.id)}/__client/context`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientContext(request);
    }
    if (path === `${pathOf(iris.id)}/__client/relationships`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientRelationships(request);
    }
    // Owner-write path for the Mastodon client API (`POST /api/v1/statuses`).
    // Internal + publish markers required, exactly like `/publish`; the
    // mastodon-api layer enforces the owner bearer + `write` scope upstream.
    if (path === `${pathOf(iris.id)}/__client/publish`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientPublish(request);
    }
    if (path === `${pathOf(iris.id)}/__client/scheduled`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientScheduled(request);
    }
    if (path === `${pathOf(iris.id)}/__client/delete`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientDelete(request);
    }
    if (path === `${pathOf(iris.id)}/__client/edit`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientEdit(request);
    }
    if (path === `${pathOf(iris.id)}/__client/typed`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientTyped(request);
    }
    if (path === `${pathOf(iris.id)}/__client/versions`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientVersions(request);
    }
    if (path === `${pathOf(iris.id)}/__client/interact`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientInteract(request);
    }
    if (path === `${pathOf(iris.id)}/__client/own_post`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientOwnPost(request);
    }
    if (path === `${pathOf(iris.id)}/__client/mute`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientMute(request);
    }
    if (path === `${pathOf(iris.id)}/__client/hidden`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientHidden(request);
    }
    if (path === `${pathOf(iris.id)}/__client/server_blocks`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientServerBlocks(request);
    }
    if (path === `${pathOf(iris.id)}/__client/interacted_by`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientInteractedBy(request);
    }
    if (path === `${pathOf(iris.id)}/__client/pin`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientPin(request);
    }
    if (path === `${pathOf(iris.id)}/__client/vote`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientVote(request);
    }
    if (path === `${pathOf(iris.id)}/__client/mute_thread`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientMuteThread(request);
    }
    if (path === `${pathOf(iris.id)}/__client/note`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientNote(request);
    }
    if (path === `${pathOf(iris.id)}/__client/report`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientReport(request);
    }
    if (path === `${pathOf(iris.id)}/__client/follows`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientFollows(request);
    }
    if (path === `${pathOf(iris.id)}/__client/remote_list`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return method === "POST"
        ? this.#keepRemoteList(request)
        : this.#clientRemoteList(request);
    }
    if (path === `${pathOf(iris.id)}/__client/profiles`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientProfiles(request);
    }
    if (path === `${pathOf(iris.id)}/__client/interacted`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientInteracted(request);
    }
    if (path === `${pathOf(iris.id)}/__client/hashtag`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientHashtag(request);
    }
    if (path === `${pathOf(iris.id)}/__client/followed_tags`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientFollowedTags(request);
    }
    if (path === `${pathOf(iris.id)}/__client/featured_accounts`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientFeaturedAccounts(request);
    }
    if (path === `${pathOf(iris.id)}/__client/featured_tags`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientFeaturedTags(request);
    }
    if (path === `${pathOf(iris.id)}/__client/lists`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientLists(request);
    }
    if (path === `${pathOf(iris.id)}/__client/list_members`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientListMembers(request);
    }
    if (path === `${pathOf(iris.id)}/__client/collections`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientCollections(request);
    }
    if (path === `${pathOf(iris.id)}/__client/streams`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientStreams(request);
    }
    if (path === `${pathOf(iris.id)}/__client/conversations`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientConversations(request);
    }
    if (path === `${pathOf(iris.id)}/__client/direct`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientDirect(request);
    }
    if (path === `${pathOf(iris.id)}/__client/handles`) {
      if (request.headers.get(INTERNAL_HEADERS.internal) !== "1") {
        return text(404, "not found");
      }
      return this.#clientHandles(request);
    }
    for (const [route, answer] of [
      ["quotes", () => this.#clientQuotes(request)],
      ["quote_policy", () => this.#clientQuotePolicy(request)],
      ["quote_revoke", () => this.#clientQuoteRevoke(request)],
    ] as const) {
      if (path !== `${pathOf(iris.id)}/__client/${route}`) continue;
      return request.headers.get(INTERNAL_HEADERS.internal) === "1"
        ? answer()
        : text(404, "not found");
    }

    if (path === pathOf(iris.followers)) {
      return this.#serveCollection(request, iris.followers, "followers");
    }
    if (path === pathOf(iris.following)) {
      return this.#serveCollection(request, iris.following, "following");
    }
    if (path === pathOf(featuredIri(iris))) return this.#serveFeatured();
    if (path.startsWith(`${pathOf(quoteAuthorizationsIri(iris))}/`)) {
      return this.#serveQuoteAuthorization(new URL(path, iris.id).href);
    }
    if (
      path === pathOf(featuredCollectionsIri(iris)) ||
      path.startsWith(`${pathOf(featuredCollectionsIri(iris))}/`) ||
      path.startsWith(`${pathOf(authorizationsIri(iris))}/`)
    ) {
      const document =
        method === "GET"
          ? this.#exchange.document(new URL(path, iris.id).href)
          : null;
      return document ? json(200, document) : text(404, "Not Found");
    }
    if (path === pathOf(iris.outbox)) {
      if (method === "POST") return this.#publish(request);
      return this.#serveCollection(request, iris.outbox, "outbox");
    }
    // An outbox activity or its object, by IRI (AP §3.1: ids dereference).
    if (path.startsWith(`${pathOf(iris.outbox)}/`)) {
      if (method !== "GET") return text(405, "Method Not Allowed");
      return this.#serveOutboxItem(
        `${iris.outbox}${path.slice(pathOf(iris.outbox).length)}`,
        request.headers.get("accept"),
      );
    }
    // Owner shaped-post publish (`PostInput` → Create(Note|Article|Page)); the
    // outbox POST above stays purely AS2 (spec/fediverse-interop.md).
    if (path === `${pathOf(iris.id)}/publish`) {
      if (method === "POST") return this.#publishPost(request);
      return text(405, "Method Not Allowed");
    }
    // Owner blocklist read (#447). Not an AS2 collection and never public: the
    // owner's blocks are private, so this is gated by the same owner marker the
    // publish endpoints carry — the front door only sets it after checking the
    // publish bearer token.
    //
    // One rule, deliberately: anything that is not an authorized `GET` is
    // `404`, never `405`. A `405` would confirm the route exists to anyone who
    // probed it with the wrong verb, which is the one thing a private
    // blocklist must not do — and it would disagree with the front door, whose
    // fall-through answers `404` for exactly the same reason the publish
    // endpoints do when publishing is disabled.
    if (path === `${pathOf(iris.id)}/blocked`) {
      if (
        method !== "GET" ||
        request.headers.get(INTERNAL_HEADERS.publish) !== "1"
      ) {
        return text(404, "Not Found");
      }
      return this.#listBlocked();
    }
    // Owner pending-follower read (#487): bearer-gated equivalent of
    // `__client/follow_requests` above, reachable from the public front door
    // behind the owner's publish token rather than only the internal marker
    // trusted in-process callers set. Same `404`-not-`405` rule as `/blocked`.
    if (path === `${pathOf(iris.id)}/follow_requests`) {
      if (
        method !== "GET" ||
        request.headers.get(INTERNAL_HEADERS.publish) !== "1"
      ) {
        return text(404, "Not Found");
      }
      return this.#listPendingFollowers();
    }
    // Owner read of the follows that are not accepted (#646): bearer-gated,
    // like `/blocked` and `/follow_requests` above. Same 404-not-405 rule.
    if (path === `${pathOf(iris.following)}/pending`) {
      if (
        method !== "GET" ||
        request.headers.get(INTERNAL_HEADERS.publish) !== "1"
      ) {
        return text(404, "Not Found");
      }
      return this.#listUnacceptedFollows();
    }
    // Owner report read (#489): bearer-gated, like `/blocked` and
    // `/follow_requests` above. Same 404-not-405 rule.
    if (path === `${pathOf(iris.id)}/reports`) {
      if (
        method !== "GET" ||
        request.headers.get(INTERNAL_HEADERS.publish) !== "1"
      ) {
        return text(404, "Not Found");
      }
      return this.#listReports(request);
    }
    if (path === pathOf(iris.inbox)) {
      if (method === "POST") return this.#handleInbox(request);
      // The inbox is write-only to peers; reads are not part of S2S.
      return text(405, "Method Not Allowed");
    }
    // The instance-level shared inbox (§7.1.3), when served, routes here too:
    // the single actor is the only recipient, so it is handled like the inbox.
    if (config.sharedInbox && path === pathOf(config.sharedInbox)) {
      if (method === "POST") return this.#handleInbox(request);
      return text(405, "Method Not Allowed");
    }
    return text(404, "Not Found");
  }

  // -- inbound ---------------------------------------------------------------

  async #handleInbox(request: Request): Promise<Response> {
    const config = this.#config!;
    const body = await request.text();
    let activity: ActivityObject;
    try {
      activity = JSON.parse(body) as ActivityObject;
    } catch {
      return text(400, "Malformed activity JSON");
    }
    if (!activity || typeof activity !== "object" || isTooDeep(activity)) {
      return text(400, "Malformed activity");
    }

    // The front door verified the HTTP signature and reports the signing actor.
    // Refuse an activity attributed to anyone other than the verified signer:
    // a validly-signed peer must not be able to inject activities on behalf of
    // a different actor (impersonation). `Announce` is unaffected — its top-level
    // `actor` is the announcer (the signer); only the wrapped object differs.
    // The activity must name that actor, so everything below can use `author`.
    // Only a `FeatureRequest`, which Mastodon sends without one, is the signer's.
    const signer = request.headers.get(INTERNAL_HEADERS.signedActor);
    const author =
      activity.actor === undefined && activity.type === "FeatureRequest"
        ? signer
        : actorIri(activity.actor);
    if (!signer || author !== signer) {
      return text(403, "Activity actor does not match the signing actor");
    }
    // From here on, `actor` is the signer's address, and `id` is one of its own
    // server's or none: a peer cannot take an id that another server will use.
    if (typeof activity.actor === "object") {
      activity = { ...activity, actor: author };
    }
    if (typeof activity.id !== "string" || !sameOrigin(activity.id, author)) {
      const { id: _id, ...rest } = activity;
      activity = rest;
    }
    // FEP-1b12 group moderation (#376): a banned member's activities are
    // rejected outright, whether or not this particular one is a repeat
    // offense — the ban itself is the enforcement point, not each activity.
    if (config.actorType === "Group" && this.#isBanned(author)) {
      return text(403, "Actor is banned from this group");
    }
    // Owner block (#447): everything a blocked actor sends is refused, not just
    // a re-`Follow` — a block that still accepted their replies, likes and
    // mentions into the owner's inbox would only be half a block. Checked
    // before dedup so a blocked actor never consumes a `seen` row either.
    if (this.#isBlocked(author)) {
      return text(403, "Actor is blocked");
    }
    // A host that just sent us a validly-signed activity is up: close its
    // delivery circuit so queued deliveries to it resume at once rather than
    // waiting out the cooldown (Mastodon does the same for unavailable domains).
    const signerHost = hostFromUrl(signer);
    if (signerHost) this.#closeCircuit(signerHost);

    // A follow or its end sets a state, and can come again with the same id:
    // Friendica and Pixelfed make the ids of both from the two accounts. So
    // neither is ever a duplicate. An old copy is stopped by its signature.
    const isFollowChange =
      activity.type === "Follow" ||
      (activity.type === "Undo" && objectType(activity.object) === "Follow");
    const id = activity.id;
    const hasId = !isFollowChange && typeof id === "string" && id.length > 0;
    if (hasId && this.#alreadySeen(id)) {
      return new Response(null, {
        status: 202,
        headers: { [OUTCOME_HEADER]: ApOutcome.InboxDuplicate },
      });
    }
    // Before the id is recorded, so that the peer can send it again later.
    if (
      !this.#isFollowed(author) &&
      !this.#quota.take(signerHost ?? "unknown", body.length)
    ) {
      return new Response("Too many activities today", {
        status: 429,
        headers: { "retry-after": "3600" },
      });
    }
    if (hasId) this.#recordSeen(id);

    // Reaching here means the activity id was not already seen (the dedup check
    // above returns 202 early for a duplicate). A truthy `firstSeen` is what
    // §7.1.2 requires before considering inbox forwarding.
    const firstSeen = hasId;

    const type = typeof activity.type === "string" ? activity.type : "";
    switch (type) {
      case "Follow":
        await this.#onFollow(activity, config);
        break;
      case "Undo":
        this.#onUndo(activity);
        break;
      case "Join":
        // FEP-1b12: a `Join` targeting the Group actor itself (not one of our
        // owned events) is a membership request — the same auto-`Accept`
        // shape as a `Follow` (#376). A `Join` targeting an event we own
        // stays the existing calendar-RSVP path (#171).
        if (
          config.actorType === "Group" &&
          participationTarget(activity) === config.iris.id
        ) {
          await this.#onFollow(activity, config);
        } else {
          await this.#onJoin(activity, config);
        }
        break;
      case "Leave":
        if (
          config.actorType === "Group" &&
          participationTarget(activity) === config.iris.id
        ) {
          const member = actorIri(activity.actor);
          if (member) {
            this.#sql.exec(`DELETE FROM followers WHERE actor = ?`, member);
          }
        } else {
          this.#onLeave(activity, config);
        }
        break;
      case "FeatureRequest":
        // Someone wants the owner in a collection.
        await this.#onFeatureRequest(activity, author, config);
        break;
      case "Add":
        await this.#onCollectionChange(activity);
        break;
      case "Remove":
        if (await this.#onCollectionChange(activity)) break;
        await this.#onModerationRemove(activity, config);
        break;
      case "QuoteRequest":
        await this.#onQuoteRequest(activity);
        break;
      case "Accept":
      case "Reject":
        if (await this.#onQuoteAnswer(activity)) break;
        // Before a follow, because an `Accept` does not have to name its follow.
        if (this.#exchange.onAnswer(activity)) await this.#armAlarm();
        else if (type === "Accept") this.#onAccept(activity);
        else await this.#onReject(activity);
        break;
      case "Delete":
        this.#onDelete(activity);
        await this.#onPermissionDeleted(activity);
        await this.#armAlarm();
        break;
      case "Create":
      case "Update":
        // Light content validation (§3 SHOULD): a peer signs as itself, so an
        // embedded object it authors must be attributed to that same actor.
        // Reject a `Create`/`Update` whose object names a *different*
        // `attributedTo` — that is an impersonated object slipped past the
        // top-level actor===signer check. `Announce`/`Like` legitimately wrap
        // another account's object and are exempt (handled below).
        if (!attributionMatches(activity)) {
          return text(403, "Embedded object attributedTo does not match actor");
        }
        if (!ownsObjects(activity)) {
          return text(403, "Embedded object is not on the server of the actor");
        }
        if (type === "Update" && (await this.#onCollectionChange(activity))) {
          break;
        }
        // Neither a post nor for anyone else: a vote is a secret of the voter,
        // and new results are part of the post that is stored already.
        if (await this.#receiveVote(activity)) break;
        if (await this.#receiveSamePost(activity)) {
          this.#streamResults(activity.object, actorIri(activity.actor));
          break;
        }
        await this.#storeInbox(activity);
        await this.#maybeForward(activity, firstSeen, config);
        // FEP-1b12 producer side (#376): a member's `Create` is additionally
        // boosted to the whole membership. `Update` is never re-announced —
        // followers who saw the original `Create`'s `Announce` already have
        // the object's id and will fetch the edit through it.
        if (type === "Create") {
          await this.#maybeAnnounceMemberPost(activity, config);
        }
        break;
      // Pleroma/Akkoma `EmojiReact` is stored like a `Like` (and surfaced to
      // Mastodon clients as a favourite, which has no reaction type).
      case "Like":
      case "Dislike":
      case "EmojiReact":
        await this.#storeInbox(activity);
        await this.#maybeForward(activity, firstSeen, config);
        break;
      case "Announce":
        await this.#storeInbox(activity);
        await this.#maybeForward(activity, firstSeen, config);
        // FEP-1b12: a followed Group relays member activities wrapped in its
        // own Announce — unwrap and store the inner activity too (§2.2).
        await this.#maybeUnwrapAnnounce(activity, config);
        break;
      case "Move":
        // An account we follow migrated (Mastodon `Move`): follow the target
        // once it proves the alias, from the alarm (see #onMove).
        await this.#onMove(activity, config);
        break;
      case "Flag":
        // A report (#489). Stored like Like/Dislike/Announce, but
        // deliberately WITHOUT #maybeForward — a report must never fan out
        // to followers or anyone else, even if it happened to name the
        // followers collection as its audience.
        await this.#storeInbox(activity);
        break;
      default:
        // Be liberal: an unknown activity is accepted (and ignored) so we do not
        // reject future vocabulary a peer reasonably expects us to tolerate.
        break;
    }

    return new Response(null, {
      status: 202,
      headers: {
        [OUTCOME_HEADER]: ApOutcome.InboxAccepted,
        [OUTCOME_ACTIVITY_HEADER]: type || "Unknown",
      },
    });
  }

  /**
   * Record the follower and, unless the actor manually approves, auto-`Accept`
   * by queuing the follower's inbox for resolution and the signed `Accept` for
   * delivery once it resolves — both run from the alarm (see
   * {@link #processPendingAccepts}), never inline, so a slow or hung remote
   * actor never holds this DO's single input gate open against the peer's POST
   * (or any other request to this actor).
   */
  async #onFollow(
    activity: ActivityObject,
    config: ForwardedConfig,
  ): Promise<void> {
    const follower = actorIri(activity.actor);
    // `participationTarget` (object, falling back to target) rather than a
    // bare `objectId(activity.object)`: a `Follow` only ever sets `object`,
    // but the FEP-1b12 membership `Join` synonym (#376) may name the Group
    // actor via `target` instead — the same dual-field addressing the
    // `#onJoin`/`#onLeave` event-RSVP path already accepts. Using the same
    // resolver here that the dispatch switch used to route here keeps the two
    // checks from disagreeing (a `Join` addressed via `target` alone would
    // otherwise pass routing and then be silently dropped here).
    const target = participationTarget(activity);
    // The Follow must target this actor; a misaddressed Follow is ignored.
    if (!follower || target !== config.iris.id) return;

    // Record the follower first (inbox filled in on the auto-accept path), so a
    // manually-approved actor never triggers an outbound actor fetch here.
    const now = Date.now();
    const alreadyFollowing =
      this.#sql
        .exec(`SELECT 1 FROM followers WHERE actor = ?`, follower)
        .toArray().length > 0;
    // The `Follow`'s own IRI is kept so a later owner `Reject` can name the
    // activity it rejects (#447). Only a real `Follow` contributes one — the
    // FEP-1b12 membership `Join` synonym routes here too, and labelling its id
    // as a `Follow` id would misname it on the wire. A re-`Follow` refreshes a
    // NULL id without disturbing `added_at` or an already-resolved `inbox`.
    const followId =
      activity.type === "Follow" && typeof activity.id === "string"
        ? activity.id
        : null;
    // Owner-admin follow confirmation (#473): auto-accept sets accepted_at
    // immediately; manual approval leaves it NULL until the owner's later
    // Accept action (#routeFollowerControl). A re-Follow must never un-set an
    // already-recorded acceptance, hence the COALESCE in ON CONFLICT below —
    // same "refresh without disturbing settled state" shape as follow_id's.
    const acceptedAt = config.manuallyApprovesFollowers ? null : now;
    this.#sql.exec(
      `INSERT INTO followers (actor, inbox, added_at, follow_id, accepted_at)
         VALUES (?, NULL, ?, ?, ?)
         ON CONFLICT(actor) DO UPDATE
           SET follow_id = COALESCE(excluded.follow_id, followers.follow_id),
               accepted_at = COALESCE(followers.accepted_at, excluded.accepted_at)`,
      follower,
      now,
      followId,
      acceptedAt,
    );
    // A *new* follower is also stored in `inbox` so the Mastodon client API's
    // notifications read surfaces it as a `follow` (see #classifyClientEntry);
    // a re-Follow from an existing follower is not a fresh notification. This
    // also queues the follower's actor-profile fetch, so the notification
    // renders with a real display name/avatar.
    if (!alreadyFollowing) {
      await this.#storeInbox(activity);
    }

    if (config.manuallyApprovesFollowers) return;
    // An unsafe target is rejected synchronously (no network, no queue row) —
    // matches the guard #resolveInbox itself applies before ever fetching.
    if (!isSafeTarget(follower)) return;

    const accept: Record<string, JsonValue> = {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: `${config.iris.id}#accepts/${crypto.randomUUID()}`,
      type: "Accept",
      actor: config.iris.id,
      object: activityAsObject(activity),
    };
    this.#enqueuePendingAccept("follow", follower, JSON.stringify(accept));
    await this.#armAlarm();
  }

  /**
   * Handle an `Undo`: of a `Follow` (unfollow), or of a reaction or boost
   * (see `#undoReaction`); other undos are ignored.
   */
  #onUndo(activity: ActivityObject): void {
    // Only an embedded `Follow` object is an unfollow. A bare string `object`
    // is an activity IRI this handler does not resolve, so treating it as a
    // `Follow` would let an `Undo Like`/`Undo Announce` carrying a string id
    // silently drop a follower. Require the typed form.
    const undone = objectType(activity.object);
    // A bare IRI (or an untyped object) may name a reaction or boost: that
    // path only ever deletes the undoer's own `Like`/`EmojiReact`/`Announce`
    // rows, never a follower, so it is safe to try where the `Follow` path above is not.
    if (undone === undefined || UNDOABLE_TYPES.includes(undone)) {
      this.#undoReaction(activity);
      return;
    }
    if (undone !== "Follow") return;
    const follower = actorIri(activity.actor);
    if (follower)
      this.#sql.exec(`DELETE FROM followers WHERE actor = ?`, follower);
  }

  /**
   * Handle an `Undo` of a `Like`, `EmojiReact` or `Announce`: delete the
   * stored reaction or boost so it stops counting (and stops being
   * backfed). The undone activity is named by id (a bare IRI or an embedded
   * object's `id`), and only a row of an undoable type whose `actor` is the
   * `Undo`'s actor (already bound to the HTTP signer) is deleted, so nobody
   * can retract someone else's reaction or boost. An unknown id is a no-op.
   */
  #undoReaction(activity: ActivityObject): void {
    const undoer = actorIri(activity.actor);
    const undoneId = objectId(activity.object as JsonValue);
    if (!undoer || !undoneId) return;
    // `type` is the column `#storeInbox` fills (rows predating it fall back
    // to the JSON); `actor` may be stored as an IRI or an embedded `{ id }`
    // object, so match either shape the way `actorIri` reads it.
    this.#sql.exec(
      `DELETE FROM inbox WHERE id = ?
         AND COALESCE(type, json_extract(json, '$.type'))
           IN (${UNDOABLE_TYPES.map(() => "?").join(", ")})
         AND COALESCE(json_extract(json, '$.actor.id'), json_extract(json, '$.actor')) = ?`,
      undoneId,
      ...UNDOABLE_TYPES,
      undoer,
    );
  }

  /**
   * Handle an inbound `Join` — the ActivityPub mirror of an Indie RSVP (#171).
   * Record the participant against the event it targets, but only when that
   * event is one WE own (a local resource); a `Join` aimed at someone else's
   * event is ignored so we are not used to amplify arbitrary RSVPs. Unless the
   * owner manually approves joins, auto-`Accept` by recording `accepted` and
   * enqueuing a signed `Accept` delivered to the participant's inbox — exactly
   * the auto-`Accept`-on-`Follow` shape. The front door already rejected any
   * activity whose `actor` is not the signer, so the participant is the signer.
   */
  async #onJoin(
    activity: ActivityObject,
    config: ForwardedConfig,
  ): Promise<void> {
    const participant = actorIri(activity.actor);
    const event = participationTarget(activity);
    if (!participant || !event || !isLocalResource(event, config.iris)) return;

    // Idempotent re-Join. A *distinct* Join activity (a fresh `id`, so not caught
    // by the activity-`id` dedup) for an already-`accepted` participant must not
    // (a) demote them back to `pending` via the upsert below, nor (b) re-run the
    // outbound inbox resolution + `Accept` delivery on every replay — an
    // amplification vector. Once accepted there is nothing more to do.
    const existing = this.#sql
      .exec<{
        status: string;
      }>(
        `SELECT status FROM attendees WHERE event = ? AND actor = ?`,
        event,
        participant,
      )
      .toArray()[0];
    if (existing?.status === "accepted") return;

    const status = config.manuallyApprovesJoins ? "pending" : "accepted";
    this.#sql.exec(
      `INSERT INTO attendees (event, actor, status, added_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(event, actor) DO UPDATE SET status = excluded.status`,
      event,
      participant,
      status,
      Date.now(),
    );

    if (config.manuallyApprovesJoins) return;
    if (!isSafeTarget(participant)) return;

    const accept: Record<string, JsonValue> = {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: `${config.iris.id}#accepts/${crypto.randomUUID()}`,
      type: "Accept",
      actor: config.iris.id,
      object: activityAsObject(activity),
    };
    // Resolve the participant's inbox and deliver from the background alarm,
    // never inline, so the participant's POST is not blocked on our outbound
    // network (see #processPendingAccepts).
    this.#enqueuePendingAccept(
      "join",
      participant,
      JSON.stringify(accept),
      event,
    );
    await this.#armAlarm();
  }

  /**
   * Handle an inbound `Leave` — withdraw an RSVP. Delete the participant's row
   * for the targeted event. Because the front door enforces `actor === signer`,
   * a participant can only withdraw their own RSVP, never someone else's.
   */
  #onLeave(activity: ActivityObject, config: ForwardedConfig): void {
    const participant = actorIri(activity.actor);
    const event = participationTarget(activity);
    if (!participant || !event || !isLocalResource(event, config.iris)) return;
    this.#sql.exec(
      `DELETE FROM attendees WHERE event = ? AND actor = ?`,
      event,
      participant,
    );
  }

  /** Handle a remote `Accept` of our `Follow`: mark that following confirmed. */
  #onAccept(activity: ActivityObject): void {
    const remote = actorIri(activity.actor);
    if (remote) {
      this.#sql.exec(
        `UPDATE following SET state = 'accepted' WHERE actor = ?`,
        remote,
      );
    }
  }

  /**
   * Handle a remote `Reject` of our `Follow`: drop the `following` row for the
   * rejecting actor. A `Reject` of a `Follow` we sent leaves the row stuck
   * `pending` forever otherwise, so the request never retries or clears. The
   * rejection itself is kept for a while in `rejected_follow`, so the owner can
   * tell it from a follow that was never sent (#646). That happens only for a
   * row we had, so a peer cannot fill the table with rejections of nothing.
   */
  async #onReject(activity: ActivityObject): Promise<void> {
    // Only a `Reject` whose object is the `Follow` we sent concerns us; any
    // other rejected object is for an activity we never tracked here.
    if (objectType(activity.object) !== "Follow") return;
    const remote = actorIri(activity.actor);
    if (!remote) return;
    const row = this.#sql
      .exec<{
        added_at: number;
        tried_at: number | null;
        try_status: number | null;
      }>(
        `DELETE FROM following WHERE actor = ?
           RETURNING added_at, tried_at, try_status`,
        remote,
      )
      .toArray()[0];
    if (!row) return;
    const now = Date.now();
    this.#sql.exec(
      `INSERT OR REPLACE INTO rejected_follow
         (actor, added_at, tried_at, try_status, rejected_at, next_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      remote,
      row.added_at,
      row.tried_at,
      row.try_status,
      now,
      now + REJECTED_FOLLOW_TTL_MS,
    );
    await this.#armAlarm();
  }

  /** Forget that `actor` moved: it no longer says so, or is followed itself. */
  #forgetMove(actor: string): void {
    this.#sql.exec(`DELETE FROM moved_follow WHERE actor = ?`, actor);
  }

  /** Forget a past rejection: the owner follows again, unfollows or blocks. */
  #forgetRejectedFollow(actor: string): void {
    this.#sql.exec(`DELETE FROM rejected_follow WHERE actor = ?`, actor);
  }

  /**
   * Record the result of one try to deliver a `Follow` of ours (#646), for
   * `GET <actor>/following/pending`. `body` is the queued activity; any other
   * type is ignored. `status` is the peer's HTTP status, 0 when no answer came.
   *
   * A `Follow` that was delivered once stays delivered when the owner sends it
   * again and the second one fails: the peer still has the first. The peer can
   * answer while the delivery is in flight, so an accepted row is left alone
   * and a rejection gets the date of the try that caused it.
   */
  #recordFollowTry(body: string, status: number): void {
    const target = followTarget(body);
    if (!target) return;
    this.#sql.exec(
      `UPDATE following SET delivery = ?
         WHERE actor = ? AND state = 'pending' AND delivery IS NOT 'delivered'`,
      status >= 200 && status < 300 ? "delivered" : "undelivered",
      target,
    );
    for (const table of ["following", "rejected_follow"]) {
      this.#sql.exec(
        `UPDATE ${table} SET tried_at = ?, try_status = ? WHERE actor = ?`,
        Date.now(),
        status || null,
        target,
      );
    }
  }

  /**
   * The actors that a `Follow` of ours is still queued for (#646). Read from
   * the queues, not stored on the row: two `Follow`s to one actor can be queued
   * at once, and one queued before an upgrade counts too.
   */
  #queuedFollows(): Set<string> {
    const targets = this.#sql
      .exec<{ json: string }>(
        `SELECT json FROM delivery WHERE instr(json, '"Follow"')
         UNION ALL
         SELECT json FROM pending_accept
           WHERE kind = 'deliver' AND instr(json, '"Follow"')`,
      )
      .toArray()
      .map((row) => followTarget(row.json));
    return new Set(targets.filter((target) => target !== undefined));
  }

  // -- quotes ----------------------------------------------------------------

  /** Whether this is the address of a post of the owner, also of a deleted one. */
  #isOwnPost(iri: string | undefined): boolean {
    return (
      iri !== undefined &&
      this.#sql
        .exec<{ n: number }>(
          `SELECT EXISTS (SELECT 1 FROM outbox
             WHERE json_extract(json, '$.object.id') = ?
               AND json_extract(json, '$.type') = 'Create') AS n`,
          iri,
        )
        .one().n > 0
    );
  }

  /**
   * Someone asks to quote a post of the owner. The policy in the post answers at
   * once. A quote that the owner took back stays refused, and a permitted one keeps
   * its permission also when the policy is another one now.
   */
  async #onQuoteRequest(activity: ActivityObject): Promise<void> {
    const request = readQuoteRequest(activity);
    if (!request || !this.#isOpenPost(request.quoted)) return;
    const { id, actor, quoted, post } = request;
    const { iris } = this.#config!;
    const known = this.#quotes.of(post, actor);
    const before = known?.quoted === quoted ? known : undefined;
    const isRevoked = this.#quotes.isRevoked(post, quoted);
    const isPermitted =
      before?.state === "accepted" && before.approval !== null;
    const { currentUser } = quoteApproval(this.#ownPost(quoted), iris.id, {
      actor,
      isFollower: () => this.#relationship(actor).followedBy,
      isFollowed: () => this.#relationship(actor).following,
    });
    const isAccepted =
      isPermitted || (!isRevoked && currentUser === "automatic");
    const approval = isPermitted
      ? before.approval
      : `${quoteAuthorizationsIri(iris)}/${crypto.randomUUID()}`;
    if (!isPermitted && !isRevoked) {
      this.#quotes.put({
        post,
        actor,
        quoted,
        author: null,
        state: isAccepted ? "accepted" : "rejected",
        request: null,
        approval: isAccepted ? approval : null,
      });
    }
    if (isSafeTarget(actor)) {
      const name = isAccepted ? "accepts" : "rejects";
      this.#enqueuePendingDelivery(
        actor,
        JSON.stringify(
          withQuoteTerms({
            "@context": AS2_NS,
            id: `${iris.id}#${name}/quote_requests/${crypto.randomUUID()}`,
            type: isAccepted ? "Accept" : "Reject",
            actor: iris.id,
            to: [actor],
            object: {
              id,
              type: "QuoteRequest",
              actor,
              object: quoted,
              instrument: post,
            },
            ...(isAccepted ? { result: approval } : {}),
          }),
        ),
      );
    }
    if (!isPermitted) this.#showQuote(post, actor);
    await this.#armAlarm();
  }

  /**
   * The state of a quote of the owner's post changed. The post with it can be here
   * already; when it is not, `#storeInbox` does this.
   */
  #showQuote(post: string, actor: string): void {
    this.#streamResults(post, actor);
    const row = this.#editedRow({ seq: Number.MAX_SAFE_INTEGER }, {
      actor,
      object: post,
    } as ActivityObject);
    if (!row) return;
    const activity = JSON.parse(row.json) as ActivityObject;
    if (activity.type !== "Create") return;
    this.#applyNotificationPolicy(row.seq, activity);
    this.#queuePush(row.seq, activity);
    this.#tellApps(() => this.#streamNotification(row.seq));
  }

  /** The permission for a quote of the owner's post, for anyone who asks. */
  #serveQuoteAuthorization(iri: string): Response {
    const quote = this.#quotes
      .withApproval(iri)
      .find(
        ({ state, quoted }) => state === "accepted" && this.#isOpenPost(quoted),
      );
    return quote
      ? json(
          200,
          withQuoteTerms({
            "@context": AS2_NS,
            ...quoteAuthorization(quote, this.#iris().id),
          }),
        )
      : text(404, "Not Found");
  }

  /** Ask the author of a post for the permission to quote it. */
  #askToQuote(
    post: Record<string, JsonValue>,
    { object: quoted, author }: PostQuote,
  ): void {
    const { id: me } = this.#iris();
    const isOwn = author === me;
    const request = `${me}#quote_requests/${crypto.randomUUID()}`;
    this.#quotes.put({
      post: post.id as string,
      actor: me,
      quoted,
      author,
      state: isOwn ? "accepted" : "pending",
      request: isOwn ? null : request,
      approval: null,
    });
    if (isOwn || !isSafeTarget(author)) return;
    this.#enqueuePendingDelivery(
      author,
      JSON.stringify({
        "@context": POST_CONTEXT,
        id: request,
        type: "QuoteRequest",
        actor: me,
        object: quoted,
        // The author can read the post before they decide.
        instrument: withoutBlindAddressing(post),
      }),
    );
  }

  /**
   * An `Accept` or `Reject` of a `QuoteRequest` of the owner. `true` when it is
   * one, also when it changes nothing: it must not count for a follow.
   */
  async #onQuoteAnswer({
    type,
    actor,
    object,
    result,
  }: ActivityObject): Promise<boolean> {
    const quote = this.#quotes.requested(objectId(object) ?? "");
    const author = actorIri(actor);
    if (!quote || !author || quote.author !== author) {
      return objectType(object) === "QuoteRequest";
    }
    const approval = objectId(result);
    if (type === "Reject") {
      this.#settleOwnQuote(
        quote,
        quote.state === "accepted" ? "revoked" : "rejected",
        null,
      );
    } else if (
      quote.state === "pending" &&
      approval &&
      isSafeTarget(approval) &&
      sameOrigin(approval, author)
    ) {
      this.#settleOwnQuote(quote, "accepted", approval);
    }
    await this.#armAlarm();
    return true;
  }

  /**
   * A quote in a post of the owner has another state. The permission is in the post
   * itself, so everyone who has the post gets it again.
   */
  #settleOwnQuote(
    quote: QuoteRow,
    state: StoredQuoteState,
    approval: string | null,
  ): void {
    if (quote.state === state) return;
    this.#quotes.settle(quote, state, approval);
    this.#changeOwnPost(quote.post, {
      quoteAuthorization: approval ?? undefined,
    });
  }

  /** Change these fields of a post of the owner, here and everywhere it is. */
  #changeOwnPost(
    iri: string,
    fields: Readonly<Record<string, JsonValue | undefined>>,
  ): void {
    const before = this.#ownPost(iri);
    this.#quotes.patch("outbox", iri, this.#iris().id, fields);
    const post = this.#ownPost(iri);
    if (!before || !post) return;
    if (JSON.stringify(before) === JSON.stringify(post)) {
      // For the apps alone: only the state is another one.
      this.#streamPublished({ type: "Update", object: post });
      return;
    }
    this.#renewQueuedPost(iri, post);
    this.#sendAgain(post);
  }

  /** The author of a quoted post took the permission back. */
  async #onPermissionDeleted(activity: ActivityObject): Promise<void> {
    const deleter = actorIri(activity.actor);
    const gone = objectId(activity.object);
    if (!deleter || !gone) return;
    for (const quote of this.#quotes.withApproval(gone)) {
      const author =
        quote.author ?? this.#resolveLocalObject(quote.quoted)?.authorIri;
      if (author && author !== deleter) continue;
      if (!sameOrigin(deleter, quote.quoted)) continue;
      if (quote.actor === this.#iris().id) {
        this.#settleOwnQuote(quote, "revoked", null);
      } else {
        this.#quotes.settle(quote, "revoked", quote.approval);
        this.#streamResults(quote.post, quote.actor);
      }
    }
    await this.#armAlarm();
  }

  /**
   * Keep what a post from the inbox quotes. A post says itself that it has the
   * permission, so the alarm checks that; for a post of the owner, the
   * `QuoteRequest` decides, and nothing in the post does.
   */
  #keepQuote(activity: ActivityObject, isRelayed: boolean): void {
    const { type, object } = activity;
    const actor = actorIri(activity.actor);
    const post = objectId(object);
    if (type !== "Create" && type !== "Update") return;
    if (!actor || !post || !sameOrigin(actor, post)) return;
    const before = this.#quotes.of(post, actor);
    // A group can say anything in the name of the author.
    if (before && isRelayed) return;
    const quoted = quotedObjectIri(object);
    if (!quoted) {
      if (before) this.#quotes.forget(post, actor);
      return;
    }
    const known = before?.quoted === quoted ? before : undefined;
    const fields = object as Record<string, JsonValue>;
    const quote = { post, actor, quoted, author: null, request: null };
    if (this.#isOwnPost(quoted)) {
      if (known) return;
      const state = this.#quotes.isRevoked(post, quoted)
        ? "revoked"
        : asksPermission(fields)
          ? "pending"
          : "accepted";
      this.#quotes.put({ ...quote, state, approval: null });
      return;
    }
    const author = this.#resolveLocalObject(quoted)?.authorIri ?? null;
    if (!asksPermission(fields) || author === actor) {
      this.#quotes.put({ ...quote, author, state: "accepted", approval: null });
      return;
    }
    const approval = objectId(fields.quoteAuthorization) ?? null;
    if (known && known.approval === approval) return;
    const isReadable =
      approval !== null &&
      isSafeTarget(approval) &&
      sameOrigin(approval, quoted);
    this.#quotes.put(
      { ...quote, author, state: "pending", approval },
      { check: isReadable },
    );
  }

  /** The quotes in the posts that an older version stored. Once. */
  #indexStoredQuotes(): void {
    if (this.#kvGet("quotesIndexed")) return;
    // One post at a time: all of them can be too much for the memory.
    const rows = this.#sql
      .exec<{ seq: number }>(
        `SELECT seq FROM inbox
           WHERE instr(json, 'quote') > 0 AND ${READABLE_ROW}
             AND ${INBOX_TYPE} IN ('Create', 'Update')
           ORDER BY seq`,
      )
      .toArray();
    for (const { seq } of rows) {
      const { json, relayed_by: relayedBy } = this.#sql
        .exec<{ json: string; relayed_by: string | null }>(
          `SELECT json, relayed_by FROM inbox WHERE seq = ?`,
          seq,
        )
        .one();
      try {
        this.#keepQuote(JSON.parse(json) as ActivityObject, relayedBy !== null);
      } catch {
        // This runs in the constructor: one strange post must not stop the actor.
      }
    }
    this.#kvPut("quotesIndexed", "1");
  }

  /**
   * Take what is new in a post that says the same as before: a permission, a policy
   * or the results of a poll. `false` when there is more, and it must be stored.
   */
  async #receiveSamePost(activity: ActivityObject): Promise<boolean> {
    const isPermission = await this.#receivePermission(activity);
    return this.#receivePollResults(activity) || isPermission;
  }

  /**
   * An `Update` that changes only who can quote the post, or the permission for its
   * own quote. Mastodon sends one after each `Accept`. It goes into the stored
   * versions, because a row of its own would show as a new post. `true` when that is
   * all of it, apart from the results of a poll.
   */
  async #receivePermission(activity: ActivityObject): Promise<boolean> {
    const { type, object } = activity;
    const author = actorIri(activity.actor);
    const iri = objectId(object);
    if (
      type !== "Update" ||
      !author ||
      !iri ||
      objectType(object) === undefined
    )
      return false;
    const held = this.#resolveLocalObject(iri, READABLE_ROW, author);
    const before = held?.source === 0 ? held.object : null;
    if (!before || typeof before !== "object") return false;
    const [old, post] = [before, object] as Record<string, JsonValue>[];
    const fields = {
      quoteAuthorization: post!.quoteAuthorization,
      interactionPolicy: post!.interactionPolicy,
    };
    const isSame = (Object.keys(fields) as (keyof typeof fields)[]).every(
      (field) => JSON.stringify(old![field]) === JSON.stringify(fields[field]),
    );
    if (
      isSame ||
      !sameVersion(old!, post!) ||
      quotedObjectIri(old) !== quotedObjectIri(post) ||
      !isSamePoll(readPoll(old), readPoll(post))
    ) {
      return false;
    }
    this.#quotes.patch("inbox", iri, author, fields);
    // The permission names the owner, where the post perhaps did not.
    this.#markNotable("json_extract(json, '$.object.id') = ?", iri);
    this.#keepQuote(activity, false);
    await this.#armAlarm();
    return true;
  }

  /**
   * Read the permissions that posts of others name, from the server of the quoted
   * author. Only an answer decides; without one, the quote stays `pending`.
   */
  async #processQuoteChecks(): Promise<number> {
    const due = this.#quotes.due(DELIVERY_BATCH);
    if (due.length === 0) return 0;
    const max = this.#deliveryPolicy("deliveryMaxAttempts", 8);
    const base = this.#deliveryPolicy("deliveryBaseDelayMs", 60_000);
    const start = Date.now();
    for (const quote of due) {
      if (Date.now() - start >= LOOKUP_BUDGET_MS) break;
      const approval = quote.approval!;
      let doc: unknown;
      let isGone = false;
      try {
        const { response, url } = await safeFetch(
          fetch,
          approval,
          { headers: await this.#signedGetHeaders(approval) },
          { allowedSchemes: ["https:"], timeoutMs: OUTBOUND_TIMEOUT_MS },
        );
        const type = response.headers.get("content-type");
        const isTheirs = sameOrigin(url, approval);
        isGone =
          isTheirs && (response.status === 404 || response.status === 410);
        if (!response.ok) {
          await response.body?.cancel();
        } else if (!isTheirs || !isActivityMediaType(type)) {
          // From another server, or a file that someone uploaded: no permission.
          await response.body?.cancel();
          doc = null;
        } else {
          const body = await readBodyCapped(
            response,
            ACTOR_PROFILE_MAX_BODY_BYTES,
          );
          doc = body === null ? undefined : (JSON.parse(body) as unknown);
        }
      } catch {
        doc = undefined;
      }
      // The post can have another permission by now, or be deleted.
      const now = this.#quotes.of(quote.post, quote.actor);
      if (now?.approval !== approval || now.state !== "pending") continue;
      if (doc === undefined && !isGone) {
        const isLast = quote.attempts + 1 >= max;
        this.#quotes.retry(quote, isLast ? null : base * 2 ** quote.attempts);
        continue;
      }
      const state = isGone
        ? "revoked"
        : permitsQuote(doc, quote)
          ? "accepted"
          : "pending";
      this.#quotes.settle(quote, state, approval);
      this.#streamResults(quote.post, quote.actor);
    }
    await this.#armAlarm();
    return due.length;
  }

  /**
   * The state of a quote that `quote` has no row for. A post from the site has none.
   * For a post of someone else, the row can be about another quote, or gone, because
   * the post changed: then nothing says that this one is permitted.
   */
  #unkeptQuote(
    object: JsonValue | undefined,
    quoted: string,
  ): StoredQuoteState {
    const post = objectId(object);
    if (post && this.#quotes.isRevoked(post, quoted)) return "revoked";
    const asks = asksPermission((object ?? {}) as Record<string, JsonValue>);
    return asks && !this.#isOwnPost(post) ? "pending" : "accepted";
  }

  /** What an app shows of the quote in a post (`object`) by `actor`. */
  #quoteState(
    object: JsonValue | undefined,
    actor: string | undefined,
    quoted: string,
    author: string | null | undefined,
  ): QuoteState {
    const quote = this.#quotes.of(objectId(object) ?? "", actor ?? "");
    const state =
      quote?.quoted === quoted
        ? quote.state
        : this.#unkeptQuote(object, quoted);
    if (state !== "accepted") return state;
    if (!author) return this.#ownPostDeleted(quoted) ? "deleted" : state;
    if (this.#isAccountBlocked(author)) return "blocked_account";
    if (this.#serverBlocks.has(author)) return "blocked_domain";
    return this.#muteOf(author) ? "muted_account" : state;
  }

  /** Who can quote a post, and whether the owner can. */
  #quoteApproval(
    activity: Record<string, JsonValue>,
    author: string | null | undefined,
  ): BackendQuoteApproval | undefined {
    const { id: me } = this.#iris();
    if (!author) return undefined;
    const approval = quoteApproval(activity.object, author, {
      actor: me,
      isFollower: () => this.#relationship(author).following,
      isFollowed: () => this.#relationship(author).followedBy,
    });
    const isOpen =
      author === me ? !isDirect(activity) : isForEveryone(activity);
    return isOpen ? approval : { ...approval, currentUser: "denied" };
  }

  /**
   * `__client/quotes?received_at=…&seq_low=…&source=…` — the held posts that quote
   * a held post with permission, with the cursors of `__client/interacted`.
   */
  #clientQuotes(request: Request): Response {
    const url = new URL(request.url);
    const post = this.#heldPost(url);
    if (!post) return json(404, { error: "not found" } as JsonValue);
    const rows = this.#cursorPage<{ post: string; actor: string }>(
      `(SELECT seq, post, actor FROM quote
          WHERE quoted = ?4 AND state = 'accepted')`,
      url.searchParams,
      post.iri,
    );
    const items = rows.flatMap(({ post: iri, actor }) => {
      const held = this.#isHidden(actor)
        ? null
        : this.#resolveLocalObject(iri, READABLE_ROW, actor);
      const row = held && this.#clientRowBySeq(held.source, held.seq);
      return row ? [this.#renderClientRow(row)] : [];
    });
    return json(200, {
      items,
      // Of the rows, as in `#clientInteracted`.
      first: rows[0]?.seq ?? null,
      last: rows.at(-1)?.seq ?? null,
    });
  }

  /**
   * `__client/quote_policy?received_at=…&seq_low=…&source=1&policy=…` — say who can
   * quote a post of the owner from now on, and answer the post. Nothing changes for
   * a post that not everyone can read.
   */
  async #clientQuotePolicy(request: Request): Promise<Response> {
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const url = new URL(request.url);
    const row = this.#findClientRow(url);
    const { type, object } = JSON.parse(row?.json ?? "{}") as ActivityObject;
    const iri = objectId(object);
    if (
      row?.source !== 1 ||
      !iri ||
      (type !== "Create" && type !== "Update") ||
      !POST_SHAPES.includes(objectType(object))
    ) {
      return json(404, { error: "not found" } as JsonValue);
    }
    const policy = interactionPolicy(
      url.searchParams.get("policy") as QuotePolicy,
      this.#config!.iris,
    );
    const before = this.#ownPost(iri)?.interactionPolicy;
    if (
      this.#isOpenPost(iri) &&
      JSON.stringify(before) !== JSON.stringify(policy)
    ) {
      this.#changeOwnPost(iri, { interactionPolicy: policy });
      await this.#armAlarm();
    }
    return json(200, this.#renderClientRow(this.#clientRowBySeq(1, row.seq)!));
  }

  /** An edit from the site that does not say who can quote the post keeps that. */
  #keepPolicy(activity: Record<string, JsonValue>): Record<string, JsonValue> {
    const { type, object } = activity;
    if (type !== "Update" || objectType(object) === undefined) return activity;
    const post = object as Record<string, JsonValue>;
    const kept = this.#ownPost(objectId(post))?.interactionPolicy;
    return kept === undefined || post.interactionPolicy !== undefined
      ? activity
      : withQuoteTerms({
          ...activity,
          object: { ...post, interactionPolicy: kept },
        });
  }

  /**
   * `__client/quote_revoke?received_at=…&seq_low=…&source=…&quoted=<iri>` — take
   * back the permission for the quote in this held post, tell everyone, and answer
   * the post. `404` when it does not quote that post of the owner now.
   */
  async #clientQuoteRevoke(request: Request): Promise<Response> {
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const { iris } = this.#config!;
    const url = new URL(request.url);
    const post = this.#heldPost(url);
    const writer =
      post && actorIri((JSON.parse(post.row.json) as ActivityObject).actor);
    const quote = writer && this.#quotes.of(post.iri, writer);
    const quoted = url.searchParams.get("quoted") ?? "";
    if (
      !quote ||
      quote.quoted !== quoted ||
      quote.state !== "accepted" ||
      !this.#ownPost(quoted)
    ) {
      return json(404, { error: "not found" } as JsonValue);
    }
    const { approval, actor } = quote;
    if (approval === null) {
      const reason =
        actor === iris.id
          ? "This is your own quote. Delete the post that has it"
          : "The other server does not know the permission to quote, so nobody can take this quote back";
      return json(422, { error: `Validation failed: ${reason}` } as JsonValue);
    }
    for (const ended of this.#quotes.revoke(quote)) {
      this.#deliverAddressed(
        withQuoteTerms({
          "@context": AS2_NS,
          id: `${ended.approval}#delete`,
          type: "Delete",
          actor: iris.id,
          to: [PUBLIC_AUDIENCE],
          cc: [iris.followers, ended.actor],
          object: quoteAuthorization(ended, iris.id),
        }),
      );
      this.#streamResults(ended.post, ended.actor);
    }
    await this.#armAlarm();
    return json(
      200,
      this.#renderClientRow(
        this.#clientRowBySeq(post.row.source, post.row.seq)!,
      ),
    );
  }

  /** Handle `Delete` of an actor: drop it from followers if present. */
  #onDelete(activity: ActivityObject): void {
    const gone = objectId(activity.object);
    if (!gone) return;
    // The deleting actor is already bound to the HTTP signer, so this is who
    // really sent the `Delete`.
    const deleter = actorIri(activity.actor);
    if (!deleter) return;
    // Only an actor's own `Delete` of itself removes it from followers: a
    // signed peer must not be able to unfollow someone else on their behalf
    // by naming that follower as the `Delete`'s object.
    if (gone === deleter) {
      this.#sql.exec(`DELETE FROM followers WHERE actor = ?`, gone);
    }
    this.#exchange.onDelete(gone, deleter);
    // A deleted post (a reply, say): drop the `Create`/`Update` rows that carry
    // it, but only ones from the deleting actor, so nobody can delete someone
    // else's post from this inbox.
    const dropped = this.#sql
      .exec<{ seq: number; received_at: number }>(
        `DELETE FROM inbox
           WHERE COALESCE(type, json_extract(json, '$.type')) IN ('Create', 'Update')
             AND json_extract(json, '$.object.id') = ?
             AND ${INBOX_ACTOR} = ? RETURNING seq, received_at`,
        gone,
        deleter,
      )
      .toArray();
    for (const { seq } of dropped) this.#forgetHashtags(seq);
    if (!this.#isHidden(deleter)) this.#streamGone(dropped);
    if (dropped.length > 0 && sameOrigin(gone, deleter)) {
      this.#forgetInteractions(gone, deleter);
    }
  }

  /**
   * Forget what the owner did with a post that `actor` deleted. Nothing is sent:
   * every server drops the likes and boosts of a post with the post.
   */
  #forgetInteractions(object: string, actor: string): void {
    this.#sql.exec(
      `DELETE FROM outbox WHERE id IN (
         SELECT json_extract(activity, '$.id') FROM client_interaction
           WHERE kind = 'Announce' AND object = ?)`,
      object,
    );
    this.#sql.exec(`DELETE FROM client_interaction WHERE object = ?`, object);
    this.#polls.forget(object);
    this.#quotes.onDeleted(object, actor);
  }

  /** Whether an actor is banned from this `Group` (#376). */
  #isBanned(actor: string): boolean {
    return (
      this.#sql
        .exec<{
          n: number;
        }>(`SELECT COUNT(*) AS n FROM banned WHERE actor = ?`, actor)
        .one().n > 0
    );
  }

  /**
   * Whether the owner has blocked an actor, alone or with its whole server. Use
   * this one to refuse or hide something, and {@link onBlockedServer} in SQL.
   */
  #isBlocked(actor: string): boolean {
    return this.#isAccountBlocked(actor) || this.#serverBlocks.has(actor);
  }

  /** Whether the owner has blocked this one account (#447). */
  #isAccountBlocked(actor: string): boolean {
    return (
      this.#sql
        .exec<{
          n: number;
        }>(`SELECT COUNT(*) AS n FROM blocked WHERE actor = ?`, actor)
        .one().n > 0
    );
  }

  /**
   * `Group` moderation (#376, #473): either bans a member (`target` names our
   * `followers` collection, `object` names the member) or un-announces a
   * member post (`target` names our `outbox`, `object` names the `Announce`
   * id we authored for it). Ignored for a `Person` actor. Shared by the
   * inbound moderator-signed path (`#onModerationRemove`, which checks
   * `config.moderators` before calling this) and the owner-publish path
   * (`#publish`'s `Remove` branch, which skips that check — the owner is
   * implicitly the top moderator of their own actor). `deliver` gates only
   * the un-announce fan-out (`?skipDelivery=1`); the ban branch has no
   * delivery to suppress either way.
   */
  async #applyModerationRemove(
    activity: ActivityObject,
    config: ForwardedConfig,
    deliver: boolean,
  ): Promise<void> {
    if (config.actorType !== "Group") return;
    const object = objectId(activity.object);
    if (!object) return;
    const target = objectId(activity.target);

    if (target === config.iris.followers) {
      this.#sql.exec(`DELETE FROM followers WHERE actor = ?`, object);
      this.#sql.exec(
        `INSERT INTO banned (actor, banned_at) VALUES (?, ?)
           ON CONFLICT(actor) DO UPDATE SET banned_at = excluded.banned_at`,
        object,
        Date.now(),
      );
      return;
    }
    if (target === config.iris.outbox) {
      await this.#removeAnnouncedPost(object, config, deliver);
    }
  }

  /**
   * `Group` moderation (#376): a signed `Remove` from a listed
   * `config.moderators` actor invokes {@link #applyModerationRemove}.
   * Ignored when the (HTTP-signature-verified — see the `signer ===
   * activity.actor` check in {@link #handleInbox}) requester is not a
   * configured moderator. Inbound moderation always delivers — there is no
   * backfill concept for it.
   */
  async #onModerationRemove(
    activity: ActivityObject,
    config: ForwardedConfig,
  ): Promise<void> {
    const moderator = actorIri(activity.actor);
    if (!moderator || !config.moderators.includes(moderator)) return;
    await this.#applyModerationRemove(activity, config, /* deliver */ true);
  }

  /**
   * Un-announce a member post (#376 remove-post): delete the `Announce` we
   * authored for it from our outbox, tombstone the relayed inbox copy so
   * reads stop surfacing it — both always applied — and, unless `deliver` is
   * `false` (`?skipDelivery=1` on an owner-triggered Remove, #473), fan out a
   * self-signed `Undo(Announce)` to the membership so their servers retract
   * the boost too — the same `followers`-inbox fan-out
   * {@link #maybeAnnounceMemberPost} uses.
   */
  async #removeAnnouncedPost(
    announceId: string,
    config: ForwardedConfig,
    deliver: boolean = true,
  ): Promise<void> {
    const row = this.#sql
      .exec<{
        json: string;
      }>(`SELECT json FROM outbox WHERE id = ?`, announceId)
      .toArray()[0];
    if (!row) return;
    let announce: ActivityObject;
    try {
      announce = JSON.parse(row.json) as ActivityObject;
    } catch {
      return;
    }
    if (
      announce.type !== "Announce" ||
      actorIri(announce.actor) !== config.iris.id
    ) {
      return;
    }
    this.#sql.exec(`DELETE FROM outbox WHERE id = ?`, announceId);
    const innerId = objectId(announce.object);
    if (innerId) {
      this.#streamGone(
        this.#sql
          .exec<{ seq: number; received_at: number }>(
            `UPDATE inbox SET removed_at = ? WHERE id = ?
               RETURNING seq, received_at`,
            Date.now(),
            innerId,
          )
          .toArray(),
      );
    }
    if (!deliver) return;
    const undo: Record<string, JsonValue> = {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: `${config.iris.id}#undos/${crypto.randomUUID()}`,
      type: "Undo",
      actor: config.iris.id,
      to: [PUBLIC_AUDIENCE],
      cc: [config.iris.followers],
      object: announce as JsonValue,
    };
    const body = JSON.stringify(undo);
    let any = false;
    for (const row of this.#sql
      .exec<{
        inbox: string | null;
      }>(`SELECT DISTINCT inbox FROM followers WHERE inbox IS NOT NULL`)
      .toArray()) {
      if (row.inbox) {
        this.#enqueueDelivery(row.inbox, body);
        any = true;
      }
    }
    if (any) await this.#armAlarm();
  }

  /**
   * FEP-1b12 producer side (#376): a `Create` from a current member (a row in
   * `followers` — "members = followers" per the design) is wrapped in a
   * server-authored `Announce` and fanned out to the whole membership, the
   * "boost everything a member posts" pattern Lemmy/Mastodon expect from a
   * hosted community. A non-member's `Create` reaching this inbox is stored
   * (by the caller, above) but never announced, so this actor cannot be used
   * to amplify arbitrary content. Ignored for a `Person` actor.
   */
  async #maybeAnnounceMemberPost(
    activity: ActivityObject,
    config: ForwardedConfig,
  ): Promise<void> {
    if (config.actorType !== "Group") return;
    const author = actorIri(activity.actor);
    if (!author) return;
    const member = this.#sql
      .exec<{
        actor: string;
      }>(`SELECT actor FROM followers WHERE actor = ?`, author)
      .toArray()[0];
    if (!member) return;

    const announceId = `${config.iris.outbox}/${crypto.randomUUID()}`;
    const announce = buildAnnounceActivity(
      config.iris,
      announceId,
      new Date().toISOString(),
      activity,
    );
    this.#sql.exec(
      `INSERT OR IGNORE INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
      announceId,
      JSON.stringify(announce),
      Date.now(),
    );
    const body = JSON.stringify(announce);
    let any = false;
    for (const row of this.#sql
      .exec<{
        inbox: string | null;
      }>(`SELECT DISTINCT inbox FROM followers WHERE inbox IS NOT NULL`)
      .toArray()) {
      if (row.inbox) {
        this.#enqueueDelivery(row.inbox, body);
        any = true;
      }
    }
    if (any) await this.#armAlarm();
  }

  /**
   * FEP-1b12 group-relay unwrapping (§2.2). When an `Announce` comes from a
   * `Group` we follow (accepted) and wraps an embedded activity of a known
   * kind, store that inner activity attributed to its real author — deduped
   * by the INNER activity id, tagged with the group as `audience` fallback
   * and `relayed_by` provenance, and queued for async origin verification per
   * the configured mode. The outer `Announce` is what the edge signature
   * verified; the inner activity is relayed, unsigned content and is never
   * confusable with directly-signed rows (it always carries `relayed_by`).
   */
  async #maybeUnwrapAnnounce(
    activity: ActivityObject,
    config: ForwardedConfig,
  ): Promise<void> {
    const announcer = actorIri(activity.actor);
    if (!announcer) return;
    const group = this.#sql
      .exec<{
        actor_type: string | null;
      }>(
        `SELECT actor_type FROM following WHERE actor = ? AND state = 'accepted'`,
        announcer,
      )
      .toArray()[0];
    if (!group || group.actor_type !== "Group") return;

    const inner = activity.object;
    if (!inner || typeof inner !== "object" || Array.isArray(inner)) return;
    const innerActivity = inner as ActivityObject;
    const innerType =
      typeof innerActivity.type === "string" ? innerActivity.type : "";
    if (!RELAYED_ACTIVITY_TYPES.includes(innerType)) return;
    const innerId =
      typeof innerActivity.id === "string" ? innerActivity.id : "";
    // The activity, and the post in it, must be on the server of the author.
    const author = actorIri(innerActivity.actor);
    if (!author || !sameOrigin(innerId, author)) return;
    if (
      (innerType === "Create" || innerType === "Update") &&
      !ownsObjects(innerActivity)
    ) {
      return;
    }
    // Dedup on the INNER id: the same member activity reaches us once per
    // group announce (and possibly directly); only the first copy stores. What
    // a group says does not count as the activity itself, so its own key keeps
    // the author's copy welcome.
    const relayedId = `${announcer} ${innerId}`;
    if (this.#alreadySeen(innerId) || this.#alreadySeen(relayedId)) return;
    this.#recordSeen(relayedId);

    const mode = this.#verifyMode(config);
    const verifyTarget = relayedVerificationTarget(innerActivity);
    const verifiable = mode !== "off" && verifyTarget !== null;
    const isNew = await this.#storeInbox(innerActivity, {
      relayedBy: announcer,
      verifyState: "pending",
      audienceFallback: announcer,
    });
    // The row of another group's copy is in the queue already.
    if (verifiable && isNew) {
      // Content verifies on the next alarm tick; votes wait for the periodic
      // batched sweep unless the mode forces everything immediate.
      const isVote = innerType === "Like" || innerType === "Dislike";
      const dueAt =
        mode === "tiered" && isVote ? Date.now() + VOTE_SWEEP_MS : Date.now();
      this.#sql.exec(
        `INSERT INTO verify_queue (activity_id, target, expect, attempts, next_at)
           VALUES (?, ?, ?, 0, ?)`,
        innerId,
        verifyTarget.target,
        verifyTarget.expect,
        dueAt,
      );
      await this.#armAlarm();
    }
  }

  /** Store an activity that arrived. Returns whether it is a new row. */
  async #storeInbox(
    activity: ActivityObject,
    relay?: {
      /** The Group actor that relayed this activity (provenance, §2.2). */
      relayedBy: string;
      /** Initial verification state (`pending`; async verification advances it). */
      verifyState: "pending";
      /** Audience recorded when the activity itself names none (the group). */
      audienceFallback: string;
    },
  ): Promise<boolean> {
    const id =
      typeof activity.id === "string" ? activity.id : crypto.randomUUID();
    // Classification only (object type + community audience) so reads can
    // filter without re-parsing JSON; never validation — unknown shapes store
    // with NULL columns exactly as before.
    const { objectType, audience } = classifyActivity(activity);
    const type = typeof activity.type === "string" ? activity.type : null;
    // The author's own copy comes in place of the one that a group relayed.
    if (!relay && this.#confirmRelayed(id, activity, true)) return false;
    const receivedAt = Date.now();
    const target = interactionTarget(activity);
    const [stored] = this.#sql
      .exec<{ seq: number }>(
        `INSERT OR IGNORE INTO inbox
           (id, json, received_at, object_type, audience, relayed_by, verify_state, type, target, dismissed_at, followed)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
        id,
        JSON.stringify(activity),
        receivedAt,
        objectType ?? null,
        audience ?? relay?.audienceFallback ?? null,
        relay?.relayedBy ?? null,
        relay?.verifyState ?? null,
        type,
        target ?? null,
        // As in Mastodon, it does not come back when the owner ends the mute.
        target && this.#isThreadMuted(target) ? receivedAt : null,
        Number(this.#followsAny(actorIri(activity.actor), relay?.relayedBy)),
      )
      .toArray();
    if (stored) {
      this.#markNotable("seq = ?", stored.seq);
      this.#indexHashtags(0, stored.seq, receivedAt, activity);
      if (!relay) this.#keepDirectPost(0, stored.seq, receivedAt, activity);
      this.#keepQuote(activity, !!relay);
      this.#applyNotificationPolicy(stored.seq, activity);
      this.#queuePush(stored.seq, activity);
    }
    const actor = actorIri(activity.actor);
    if (actor && isSafeTarget(actor)) this.#queueActorProfile(actor);
    if (relay?.relayedBy && isSafeTarget(relay.relayedBy)) {
      this.#queueActorProfile(relay.relayedBy);
    }
    if (stored) this.#streamReceived(stored.seq, [actor, relay?.relayedBy]);
    await this.#armAlarm();
    return !!stored;
  }

  /**
   * ActivityPub §7.1.2 inbox forwarding ("ghost replies"). When a remote
   * activity (a) is freshly seen, (b) addresses a collection this actor owns —
   * in practice our `followers` collection (directly or via the Public
   * collection) — and (c) references via `object` / `target` / `inReplyTo` /
   * `tag` an object WE own (i.e. an IRI under this actor's resources), we
   * re-deliver the VERBATIM activity to our followers. Without this, a reply to
   * one of our posts never reaches the followers who only saw the original
   * through us ("ghost replies").
   *
   * Conservative by design: we forward only when we actually own the referenced
   * local object, so a peer cannot use us to amplify arbitrary traffic. The
   * §7.1.2 depth limit is satisfied implicitly — we forward only when we are the
   * ORIGIN of the addressed local object (the referenced IRI is ours), never
   * because some upstream server forwarded the activity to us.
   *
   * Only an activity that every receiver reads in the same way is forwarded
   * (see {@link isForwardable}).
   */
  async #maybeForward(
    activity: ActivityObject,
    firstSeen: boolean,
    config: ForwardedConfig,
  ): Promise<void> {
    if (!firstSeen) return;
    if (!isForwardable(activity, config.iris.id)) return;
    if (!this.#addressesFollowers(activity, config.iris)) return;
    if (!this.#referencesLocalObject(activity, config.iris)) return;

    // Re-deliver the activity exactly as received (verbatim) to our followers.
    // The inbox row has the text, so that not each delivery is a copy of it.
    const row = this.#sql
      .exec<{ seq: number }>(
        `SELECT seq FROM inbox WHERE id = ? AND json = ?`,
        activity.id as string,
        JSON.stringify(activity),
      )
      .toArray()[0];
    if (!row) return;
    this.#sql.exec(
      `INSERT INTO delivery (inbox, json, attempts, next_at, inbox_seq)
         SELECT DISTINCT inbox, '', 0, ?, ? FROM followers
           WHERE inbox IS NOT NULL AND inbox != ''`,
      Date.now(),
      row.seq,
    );
    await this.#armAlarm();
  }

  /** Whether the owner follows `actor`. */
  #isFollowed(actor: string): boolean {
    return (
      this.#sql
        .exec(
          `SELECT 1 FROM following WHERE actor = ? AND state = 'accepted'`,
          actor,
        )
        .toArray().length > 0
    );
  }

  /** Whether `iri` is something that the owner published, and did not delete. */
  #isOwnPublished(iri: string): boolean {
    return (
      this.#sql
        .exec(
          `SELECT 1 FROM outbox WHERE (id = ?1 OR json_extract(json, '$.object.id') = ?1)
             AND COALESCE(restricted, 0) = 0 LIMIT 1`,
          iri,
        )
        .toArray().length > 0 && !this.#ownPostDeleted(iri)
    );
  }

  /**
   * Whether the activity's addressing (`to` / `cc` / `audience`) names a
   * collection we own — our `followers` collection, either directly or via the
   * special Public collection that fans out to followers.
   */
  #addressesFollowers(activity: ActivityObject, iris: ActorIris): boolean {
    const recipients = new Set<string>();
    for (const field of ["to", "cc", "audience", "bto", "bcc"] as const) {
      for (const value of audienceValues(activity[field])) {
        recipients.add(value);
      }
    }
    return recipients.has(iris.followers) || recipients.has(PUBLIC_AUDIENCE);
  }

  /**
   * Whether the activity references — via `object`, `target`, `inReplyTo`, or
   * `tag` — an object WE own, i.e. one that this actor published. The
   * `inReplyTo` may sit on the wrapped object (e.g. a `Create`'s `Note`), so we
   * inspect both the activity and its embedded object.
   */
  #referencesLocalObject(activity: ActivityObject, iris: ActorIris): boolean {
    const refs: (JsonValue | undefined)[] = [
      activity.object,
      activity.target,
      activity.inReplyTo,
      activity.tag,
    ];
    const inner = activity.object;
    if (inner && typeof inner === "object" && !Array.isArray(inner)) {
      const obj = inner as Record<string, JsonValue>;
      // The §7.1.2 reference fields, as they appear on the WRAPPED object (a
      // `Create`'s `Note` carries the `inReplyTo`). The object's own `id` is not
      // a reference to something we own, so it is intentionally excluded.
      refs.push(obj.inReplyTo, obj.target, obj.tag);
    }
    for (const ref of refs) {
      for (const iri of referenceIris(ref)) {
        if (isLocalResource(iri, iris) && this.#isOwnPublished(iri))
          return true;
      }
    }
    return false;
  }

  // -- publish (owner C2S seam) ----------------------------------------------

  /**
   * Publish an owner-supplied activity to the outbox and fan it out to every
   * follower's inbox, plus a named `audience` Group's inbox when present (a
   * Lemmy vote: `{"type": "Like"/"Dislike", "object": "<post-iri>",
   * "audience": "<community-iri>"}` — the community is the only way such a
   * vote reaches anyone, since a vote's `object` names content, not an actor,
   * so there is no inbox to derive from it directly). A bare object (e.g. a
   * `Note`) is wrapped in a `Create`. The front door has already authorized
   * this request via the publish token.
   */
  async #publish(request: Request): Promise<Response> {
    const config = this.#config!;
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    let input: ActivityObject;
    try {
      input = (await request.json()) as ActivityObject;
    } catch {
      return text(400, "Malformed activity JSON");
    }
    if (input.published !== undefined && !isValidPublished(input.published)) {
      return text(
        400,
        "`published` must be a valid date-time (ISO-8601 recommended)",
      );
    }

    // No `await` between this check and the insert below, so two requests that
    // arrive together cannot both pass it.
    if (request.headers.get(INTERNAL_HEADERS.once) === "1") {
      const needed = this.#neededChange(input, config.iris);
      if (!needed) return json(200, null);
      input = needed;
    }

    let activity = this.#asOutboxActivity(input, config.iris);
    if (CONTENT_TYPES.has(activity.type)) {
      // Guessing the readers of a post could show it to everyone.
      if (hasUnreadableAddressing(activity)) {
        return text(400, "`to`, `cc`, `bto` and `bcc` must name actors by id");
      }
      this.#keepReaders(activity);
      activity = this.#keepPolicy(activity);
      // The post itself stays public, with the text before the edit.
      if (
        activity.type === "Update" &&
        isForNamedReaders(activity) &&
        this.#isAboutPublicPost(activity)
      ) {
        return text(
          400,
          "The post is public. Address the `Update` to the public, or delete the post",
        );
      }
    }
    const id = activity.id as string;
    const skipDelivery =
      request.headers.get(INTERNAL_HEADERS.skipDelivery) === "1";

    // Owner follower control (#447): a `Reject`(Follow), `Block` or
    // `Undo(Block)` names one actor and is a private control activity — it is
    // never written to the outbox (which is served publicly, so an outbox row
    // would publish the owner's moderation decisions) and never fanned out to
    // the follower set. `?skipDelivery=1` keeps its literal meaning here: the
    // local state change still applies, only the federated notification is
    // suppressed — a silent removal. Answers `202` rather than `201` because
    // no addressable resource was created.
    if (isFollowerControlActivity(activity)) {
      const delivered = this.#routeFollowerControl(activity, !skipDelivery);
      if (delivered) await this.#armAlarm();
      return json(202, activity as JsonValue);
    }

    // Owner Group moderation (#473): ban a member / un-announce a post. Not
    // added to isFollowerControlActivity — its delivery model differs (ban
    // has no delivery at all; un-announce's fan-out is a broadcast to the
    // whole membership, not a single target). No config.moderators check
    // here: bearer publishToken auth at the front door is authorization
    // enough, and the owner is implicitly the top moderator of their own
    // actor — this succeeds even when moderators is empty or doesn't list
    // the owner's own actor IRI.
    if (activity.type === "Remove") {
      // Scoped to the two Group-moderation targets this feature defines
      // (ban a member / un-announce a post) — AS2 `Remove` is also the
      // standard mechanism for other collection-removal uses that this
      // endpoint doesn't implement (e.g. to unpin a post: `#clientPin`), so a
      // `Remove` naming some other `target` falls through unrouted below
      // rather than being hard-blocked here.
      const target = objectId(activity.target);
      if (target === config.iris.followers || target === config.iris.outbox) {
        if (config.actorType !== "Group") {
          return text(400, "`Remove` moderation requires a Group actor");
        }
        await this.#applyModerationRemove(activity, config, !skipDelivery);
        return json(202, activity as JsonValue);
      }
    }

    // Owner report resolution (#489): dismiss an open Flag. Own top-level
    // branch, like Remove above -- not folded into isFollowerControlActivity,
    // since Ignore(Flag) never delivers to anyone (purely local review
    // state, like the ban half of Remove). Not Group-gated: reports apply to
    // Person actors too. An id with no matching open Flag row is a silent
    // no-op (UPDATE affects zero rows) -- the same "unroutable → dropped"
    // convention Accept/Reject/Block already use for a normal race (e.g. the
    // report was already resolved through another client).
    if (activity.type === "Ignore") {
      const target = objectId(activity.object);
      if (target) {
        const resolvedAt = Date.now();
        this.#sql.exec(
          `UPDATE inbox SET resolved_at = COALESCE(resolved_at, ?)
             WHERE id = ? AND type = 'Flag'`,
          resolvedAt,
          target,
        );
        // Schedule the resolved report's hard-delete (#502) so dismissed
        // reports don't accumulate in DO SQLite storage forever under a
        // hostile reporter's control (see `#pruneResolvedReports`). Harmless
        // to enqueue even when `target` named no open Flag row -- the sweep
        // just finds nothing to delete. `ON CONFLICT DO NOTHING` keeps a
        // replayed Ignore from resetting an already-scheduled prune.
        this.#sql.exec(
          `INSERT INTO report_prune (id, next_at) VALUES (?, ?)
             ON CONFLICT(id) DO NOTHING`,
          target,
          // Fallback mirrors config.ts's DEFAULT_REPORT_RETENTION_DAYS (30 days).
          resolvedAt +
            this.#deliveryPolicy("reportRetentionMs", 30 * 24 * 60 * 60 * 1000),
        );
        await this.#armAlarm();
      }
      return json(202, activity as JsonValue);
    }

    // Blind addressing (#496): `bto`/`bcc` recipients are delivered to
    // individually; an activity addressed ONLY blindly is restricted — stored
    // out of the public outbox collection and never fanned out to followers.
    const blind = blindRecipients(activity, config.iris);
    // Everyone may know that a public post is deleted.
    const isPrivate =
      isForNamedReaders(activity) && !this.#isAboutPublicPost(activity);
    const restricted =
      isPrivate ||
      (blind.length > 0 && !isPubliclyAddressed(activity, config.iris));
    this.#insertOwnActivity(id, activity, restricted);

    // Quiet-insert mode (#451, backfill): write the historical activity to
    // the outbox and stop — no follower fan-out, no relationship routing (a
    // backfilled Follow shouldn't record a live relationship), no community
    // delivery, no alarm. Set only by an owner request the front door
    // already authorized (`?skipDelivery=1` on this endpoint).
    if (skipDelivery) {
      return json(201, activity as JsonValue, { location: id });
    }
    this.#streamPublished(activity);

    const body = JSON.stringify(activity);
    // An owner Follow (or Undo-Follow) targets one actor, not our followers:
    // record the relationship and deliver to the target's inbox — resolved
    // from the alarm like every other outbound actor fetch (§2.1).
    if (this.#routeRelationshipActivity(activity, body)) {
      await this.#armAlarm();
      return json(201, activity as JsonValue, { location: id });
    }

    if (isPrivate) {
      this.#deliverAddressed(activity);
      await this.#armAlarm();
      return json(201, activity as JsonValue, { location: id });
    }

    // A vote (Like/Dislike) or any other activity naming a community
    // `audience` (e.g. a Lemmy downvote) additionally reaches that community's
    // inbox — the raw outbox never infers a delivery target from `object`
    // itself (a vote's `object` is a content IRI, not an actor), so this is
    // the only way an outbox-published Like/Dislike reaches anyone but our own
    // followers. Same mechanism {@link #publishPost} uses for community posts.
    this.#deliverOwnerActivity(
      activity,
      blind,
      restricted,
      typeof activity.audience === "string" ? activity.audience : undefined,
    );
    // Fan-out runs in the background alarm worker, not inline, so a large
    // follower set never slows the owner's publish response.
    await this.#armAlarm();

    return json(201, activity as JsonValue, { location: id });
  }

  /**
   * What to publish for an owner's `Follow`, `Block`, `Undo` of one or `Reject`
   * of a follower that must act once, or `null` when there is nothing to change. `Undo(Follow)` names
   * the address that is really followed and, when we know it, the id of the
   * `Follow` we sent, because some servers find the follow only by that id.
   */
  #neededChange(input: ActivityObject, iris: ActorIris): ActivityObject | null {
    if (input.type === "Block") {
      const target = objectId(input.object as JsonValue);
      return target &&
        target !== iris.id &&
        isSafeTarget(target) &&
        !this.#isAccountBlocked(target)
        ? input
        : null;
    }
    if (input.type === "Follow") {
      const target = objectId(input.object as JsonValue);
      if (!target || target === iris.id || !isSafeTarget(target)) return null;
      const now = this.#relationship(target);
      return now.following || now.requested || this.#isBlocked(target)
        ? null
        : input;
    }
    if (input.type === "Reject") {
      const target = this.#singleFollowTarget(
        input as Record<string, JsonValue>,
      );
      return target && this.#relationship(target).followedBy ? input : null;
    }
    const object = input.object as JsonValue;
    if (input.type === "Undo" && objectType(object) === "Block") {
      const target = objectId((object as Record<string, JsonValue>).object);
      return target && this.#isAccountBlocked(target) ? input : null;
    }
    if (input.type !== "Undo" || objectType(object) !== "Follow") return input;
    const target = objectId((object as Record<string, JsonValue>).object);
    const followed = target && this.#followedAddress(target);
    if (!followed) return null;
    const sent = this.#sql
      .exec<{ id: string | null }>(
        // The outbox is only for a row that predates `follow_id`.
        `SELECT COALESCE(
           (SELECT follow_id FROM following WHERE actor = ?1),
           (SELECT id FROM outbox
              WHERE json_extract(json, '$.type') = 'Follow'
                AND COALESCE(json_extract(json, '$.object.id'),
                             json_extract(json, '$.object')) = ?1
              ORDER BY seq DESC LIMIT 1)
         ) AS id`,
        followed,
      )
      .toArray()[0];
    return {
      type: "Undo",
      object: {
        ...(sent?.id ? { id: sent.id } : {}),
        type: "Follow",
        actor: iris.id,
        object: followed,
      },
    };
  }

  /**
   * The address that we really follow (or asked to follow) for `actor`: its
   * own, or the one it moved to (`moved_follow`). `undefined` when neither.
   */
  #followedAddress(actor: string): string | undefined {
    const seen = new Set<string>();
    let address: string | undefined = actor;
    while (address && !seen.has(address)) {
      seen.add(address);
      const row: { followed: number; target: string | null } = this.#sql
        .exec<{ followed: number; target: string | null }>(
          `SELECT EXISTS (SELECT 1 FROM following WHERE actor = ?1) AS followed,
                  (SELECT target FROM moved_follow WHERE actor = ?1) AS target`,
          address,
        )
        .one();
      if (row.followed) return address;
      address = row.target ?? undefined;
    }
    return undefined;
  }

  /**
   * Handle an inbound `Move` (Mastodon account migration): when the mover is
   * an actor this actor follows, queue a `move` row whose alarm pass fetches
   * the target and, only if the target lists the mover in `alsoKnownAs`,
   * follows the target and unfollows the mover (#onMoveVerified). The fetch
   * stays off the inbound POST's critical path, like `pending_accept`.
   *
   * The front door already bound the activity's `actor` to the HTTP signer,
   * so requiring `object` to equal `actor` means only the account itself can
   * announce its move. Anything else — a `Move` of some other object, one we
   * don't follow, an unsafe or self target — is accepted and ignored.
   */
  async #onMove(
    activity: ActivityObject,
    config: ForwardedConfig,
  ): Promise<void> {
    const mover = actorIri(activity.actor);
    const target = objectId(activity.target as JsonValue);
    if (
      !mover ||
      objectId(activity.object as JsonValue) !== mover ||
      !target ||
      target === mover ||
      !isSafeTarget(target)
    ) {
      return;
    }
    const followed =
      this.#sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM following WHERE actor = ?`,
          mover,
        )
        .one().n > 0;
    const queued =
      this.#sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM pending_accept WHERE kind = 'move' AND event = ?`,
          mover,
        )
        .one().n > 0;
    if (!followed || queued) return;
    // Built now, while the forwarded config (our actor IRI) is in hand: the
    // alarm that sends them can wake on a cold isolate without it.
    this.#sql.exec(
      `INSERT INTO pending_accept (kind, actor, event, json, attempts, next_at)
         VALUES ('move', ?, ?, ?, 0, ?)`,
      target,
      mover,
      moveBodies(config.iris.id, mover, target),
      Date.now(),
    );
    await this.#armAlarm();
  }

  /**
   * The owner's `Follow` in `row` is about to go to an account whose actor
   * document names a new address (`movedTo`, #645). Mastodon refuses a follow
   * of a moved account, so follow the new one in its place, after the same
   * check as for an inbound `Move`. The new account's own `movedTo` is not
   * followed, so a loop is not possible.
   *
   * - `done`: nothing is left to send for this row.
   * - `retry`: the new account cannot be fetched now.
   * - `deliver`: the new account is not followed (the reason is logged), or
   *   `row` is not a `Follow`. The row goes to the old address, as the owner
   *   asked.
   */
  async #followMovedAccount(
    row: { actor: string; json: string; attempts: number },
    movedTo: string,
  ): Promise<"done" | "retry" | "deliver"> {
    const activity = JSON.parse(row.json) as ActivityObject;
    const me = actorIri(activity.actor);
    if (activity.type !== "Follow" || !me) return "deliver";
    const reject = (reason: string) => {
      this.#logDelivery(ActivityPubLogEvent.MoveRejected, {
        fromHost: hostFromUrl(row.actor) ?? "unknown",
        toHost: hostFromUrl(movedTo) ?? "unknown",
        reason,
      });
      return "deliver" as const;
    };
    if (movedTo === me || !isSafeTarget(movedTo)) {
      return reject("target_invalid");
    }
    if (this.#isBlocked(movedTo)) return reject("target_blocked");
    const target = await this.#resolveInbox(movedTo);
    // The owner unfollowed it (maybe during the fetch), or an earlier copy of
    // this `Follow` already went to the new address.
    const wanted =
      this.#sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM following WHERE actor = ?`,
          row.actor,
        )
        .one().n > 0;
    if (!wanted) return "done";
    if (!target) {
      return row.attempts + 1 < this.#deliveryPolicy("deliveryMaxAttempts", 8)
        ? "retry"
        : reject("target_unreachable");
    }
    if (!target.alsoKnownAs.includes(row.actor)) return reject("alias_missing");
    if (target.movedTo) return reject("target_moved");
    this.#onMoveVerified(
      row.actor,
      movedTo,
      target,
      moveBodies(me, row.actor, movedTo),
    );
    return "done";
  }

  /**
   * Handle the front door's report that `actor`'s own origin answered `410
   * Gone` for its actor document (a deleted account, whose `Delete` could not
   * be verified). When `actor` is exactly a `followers` row, queue a `gone`
   * row: the alarm fetches the document again and removes the follower only
   * if its origin still answers `410` (#onGoneChecked). Anything else is a
   * no-op, so the many `Delete`s of accounts that never followed this actor
   * cost one indexed read. At most one `gone` row is queued per actor.
   */
  async #onGoneReport(request: Request): Promise<Response> {
    let actor: unknown;
    try {
      actor = ((await request.json()) as { actor?: unknown }).actor;
    } catch {
      return text(400, "bad gone report");
    }
    if (typeof actor !== "string") return text(400, "bad gone report");
    const follower =
      this.#sql
        .exec<{
          n: number;
        }>(`SELECT COUNT(*) AS n FROM followers WHERE actor = ?`, actor)
        .one().n > 0;
    const queued =
      this.#sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM pending_accept WHERE kind = 'gone' AND actor = ?`,
          actor,
        )
        .one().n > 0;
    if (!follower || queued) return text(202, "Accepted");
    this.#sql.exec(
      `INSERT INTO pending_accept (kind, actor, event, json, attempts, next_at)
         VALUES ('gone', ?, NULL, '{}', 0, ?)`,
      actor,
      Date.now(),
    );
    await this.#armAlarm();
    return text(202, "Accepted");
  }

  /**
   * Fetch a reported-gone follower's actor document again, from the alarm.
   * `gone`: its own origin answered `410` (after any same-origin redirects),
   * so the follower is removed. `present`: it answered `2xx`, so the follower
   * stays. `retry`: anything else (a network error, a `404`, a `5xx`, or a
   * `410` served from another origin), which never removes a follower.
   */
  async #checkGone(actor: string): Promise<"gone" | "present" | "retry"> {
    try {
      assertPublicHttpsTarget(actor);
    } catch {
      return "retry";
    }
    try {
      const { response, url } = await safeFetch(
        fetch,
        actor,
        { headers: await this.#signedGetHeaders(actor) },
        { allowedSchemes: ["https:"], timeoutMs: OUTBOUND_TIMEOUT_MS },
      );
      await response.body?.cancel();
      if (response.status === 410 && sameOrigin(url, actor)) return "gone";
      if (response.ok) return "present";
      return "retry";
    } catch {
      return "retry";
    }
  }

  /**
   * Apply a verified `Move` from `mover` to `target`: follow `target` (unless
   * already following it), drop the `mover` following row, and send `mover` an
   * `Undo(Follow)`. Mastodon matches that `Undo` on actor + object, so the
   * original `Follow` id is not needed, and ignores one for a follow it does
   * not have (#followMovedAccount never sent the `Follow` to `mover`).
   */
  #onMoveVerified(
    mover: string,
    target: string,
    resolved: {
      inbox: string;
      sharedInbox: string | null;
      actorType: string | null;
    },
    json: string,
  ): void {
    let bodies: { follow: { id?: string }; undo: unknown };
    try {
      bodies = JSON.parse(json) as typeof bodies;
    } catch {
      return;
    }
    // A follow whose delivery was given up (#646) reached nobody: send it again.
    const { following, requested } = this.#relationship(target);
    const alreadyFollowing = following || requested;
    if (!alreadyFollowing) {
      this.#sql.exec(
        `INSERT OR REPLACE INTO following
           (actor, state, added_at, actor_type, inbox, shared_inbox, delivery,
            follow_id)
           VALUES (?, 'pending', ?, ?, ?, ?, 'undelivered', ?)`,
        target,
        Date.now(),
        resolved.actorType ?? "Unknown",
        resolved.inbox,
        resolved.sharedInbox,
        bodies.follow.id ?? null,
      );
      this.#forgetRejectedFollow(target);
      this.#dropQueued(target, (queued) => undoes(queued, "Follow", target));
      this.#enqueueDelivery(resolved.inbox, JSON.stringify(bodies.follow));
    }
    this.#sql.exec(
      `INSERT OR REPLACE INTO moved_follow (actor, target) VALUES (?, ?)`,
      mover,
      target,
    );
    this.#lists.move(mover, target);
    const old = this.#sql
      .exec<{ inbox: string | null }>(
        `DELETE FROM following WHERE actor = ? RETURNING inbox`,
        mover,
      )
      .toArray()[0];
    const undo = JSON.stringify(bodies.undo);
    if (old?.inbox) this.#enqueueDelivery(old.inbox, undo);
    else this.#enqueuePendingDelivery(mover, undo);
    this.#logDelivery(ActivityPubLogEvent.MoveFollowed, {
      fromHost: hostFromUrl(mover) ?? "unknown",
      toHost: hostFromUrl(target) ?? "unknown",
      alreadyFollowing,
    });
  }

  /**
   * Route an owner-published relationship activity (`Follow`, `Undo(Follow)`)
   * to its single target: upsert/delete the `following` row (state `pending`
   * until the remote `Accept` arrives) and queue a targeted delivery whose
   * inbox resolution — which also records the target's `actor_type` for
   * FEP-1b12 group detection — runs from the alarm. Returns whether the
   * activity was routed here (in which case follower fan-out is skipped).
   */
  #routeRelationshipActivity(
    activity: Record<string, JsonValue>,
    body: string,
  ): boolean {
    if (activity.type === "Follow") {
      const target = objectId(activity.object as JsonValue);
      if (!target || !isSafeTarget(target)) return true; // routed (dropped)
      this.#sql.exec(
        `INSERT INTO following (actor, state, added_at, delivery, follow_id)
           VALUES (?, 'pending', ?, 'undelivered', ?)
           ON CONFLICT(actor) DO UPDATE SET follow_id = excluded.follow_id,
             delivery = CASE
               WHEN state = 'pending' AND delivery IS NOT 'delivered'
               THEN 'undelivered' ELSE delivery END`,
        target,
        Date.now(),
        activity.id as string,
      );
      // If it did move, the alarm finds the new address again.
      this.#forgetMove(target);
      this.#forgetRejectedFollow(target);
      this.#dropQueued(target, (queued) => undoes(queued, "Follow", target));
      this.#enqueuePendingDelivery(target, body);
      return true;
    }
    if (
      activity.type === "Undo" &&
      objectType(activity.object as JsonValue) === "Follow"
    ) {
      const followed = activity.object as Record<string, JsonValue>;
      const target = objectId(followed.object);
      if (!target) return true;
      this.#sql.exec(`DELETE FROM following WHERE actor = ?`, target);
      this.#forgetRejectedFollow(target);
      this.#dropQueued(
        target,
        (queued) =>
          queued.type === "Follow" && objectId(queued.object) === target,
      );
      if (isSafeTarget(target)) this.#enqueuePendingDelivery(target, body);
      return true;
    }
    return false;
  }

  /**
   * Apply an owner follower-control activity (#447) — `Reject`(Follow),
   * `Block`, `Undo(Block)` — to exactly one actor: mutate the local
   * relationship state and, unless `deliver` is false, queue the activity for
   * that actor's inbox alone through the same targeted queue an owner `Follow`
   * uses. `activity` is normalized in place, so the body the caller echoes back
   * is the body the peer receives. Returns whether a delivery was queued (the
   * caller arms the alarm).
   *
   * Only ever reached for an activity {@link isFollowerControlActivity} claimed,
   * so an unroutable one (no resolvable target) is dropped rather than falling
   * through to follower fan-out — the bug this path exists to prevent.
   */
  #routeFollowerControl(
    activity: Record<string, JsonValue>,
    deliver: boolean,
  ): boolean {
    const iris = this.#config!.iris;
    const now = Date.now();
    // These never reach the outbox, so the outbox-namespaced id
    // `#asOutboxActivity` minted would dereference to a 404 on the peer's
    // side. Re-mint as a fragment of the actor IRI — the same convention the
    // other non-stored activities this package authors use (`#accepts/…`,
    // `#undos/…`).
    activity.id = `${iris.id}#${(activity.type as string).toLowerCase()}s/${crypto.randomUUID()}`;

    if (activity.type === "Accept") {
      const follower = this.#singleFollowTarget(activity);
      if (!follower) return false;
      const row = this.#sql
        .exec<{
          follow_id: string | null;
        }>(`SELECT follow_id FROM followers WHERE actor = ?`, follower)
        .toArray()[0];
      // Unlike Reject's drift-repair looseness: confirming a follow that was
      // never recorded doesn't make sense, so an unknown actor no-ops.
      if (!row) return false;
      // Local state always applies, independent of `deliver`/skipDelivery,
      // which only gates the outbound notification below — same rule every
      // other branch in this method follows.
      this.#sql.exec(
        `UPDATE followers SET accepted_at = COALESCE(accepted_at, ?) WHERE actor = ?`,
        now,
        follower,
      );
      activity.object = {
        ...(row.follow_id ? { id: row.follow_id } : {}),
        type: "Follow",
        actor: follower,
        object: iris.id,
      };
      addressPrivately(activity, follower);
      if (!deliver || !isSafeTarget(follower)) return false;
      // Unlike Reject/Block/Undo(Block) below, this Accept's target inbox is
      // not yet known — a manually-approved follower is recorded with
      // `inbox = NULL` (#onFollow) since only the auto-accept path resolves
      // it inline. Route through the same `kind = 'follow'` pending-accept
      // queue #onFollow's own auto-accept uses, so the alarm resolves the
      // inbox, persists it back onto `followers.inbox` (see
      // `#processPendingAccepts`), and only then delivers this `Accept` —
      // otherwise every future fan-out query (`WHERE inbox IS NOT NULL`)
      // would silently skip this follower forever.
      this.#enqueuePendingAccept("follow", follower, JSON.stringify(activity));
      return true;
    }

    if (activity.type === "Reject") {
      const follower = this.#singleFollowTarget(activity);
      if (!follower) return false;
      // The `Follow` being rejected, named by its own IRI when we recorded one
      // (either from the caller or from the row the inbound `Follow` wrote).
      // Mastodon matches a `Reject` on the follow URI when present and falls
      // back to the actor pair, so both shapes sever the relationship.
      const row = this.#sql
        .exec<{
          follow_id: string | null;
        }>(`SELECT follow_id FROM followers WHERE actor = ?`, follower)
        .toArray()[0];
      const embedded =
        objectType(activity.object) === "Follow"
          ? (activity.object as Record<string, JsonValue>)
          : undefined;
      const followId =
        (typeof embedded?.id === "string" ? embedded.id : undefined) ??
        row?.follow_id ??
        undefined;
      this.#sql.exec(`DELETE FROM followers WHERE actor = ?`, follower);
      // Normalize to the canonical `Reject(Follow)` shape whatever the caller
      // sent (an actor-IRI shorthand, a bare `Follow` id, or a full activity):
      // the peer needs `object.actor` = them and `object.object` = us to match
      // the relationship on their side.
      activity.object = {
        ...(followId ? { id: followId } : {}),
        type: "Follow",
        actor: follower,
        object: iris.id,
      };
      addressPrivately(activity, follower);
      if (!deliver || !isSafeTarget(follower)) return false;
      this.#enqueuePendingDelivery(follower, JSON.stringify(activity));
      return true;
    }

    if (activity.type === "Block") {
      const target = objectId(activity.object);
      if (!target) return false;
      // A block severs the relationship in both directions — the peer's server
      // does the same on receipt — so our own `following` row goes too, and no
      // separate `Undo(Follow)` is sent for it. A queued auto-`Accept` for this
      // actor dies with the `followers` row (see `#pendingAcceptStillActive`).
      this.#sql.exec(`DELETE FROM followers WHERE actor = ?`, target);
      // When the account moved, we follow its new address, which does not get
      // the block: tell it.
      const moved = this.#followedAddress(target);
      if (moved && moved !== target) this.#endFollow(moved, deliver);
      this.#sql.exec(`DELETE FROM following WHERE actor = ?`, target);
      this.#forgetRejectedFollow(target);
      this.#sql.exec(
        `INSERT INTO blocked (actor, blocked_at, block_id) VALUES (?, ?, ?)
           ON CONFLICT(actor) DO UPDATE SET blocked_at = excluded.blocked_at,
             block_id = excluded.block_id`,
        target,
        now,
        activity.id as string,
      );
      // It is a message to others too, also when the block itself is not sent.
      this.#exchange.part((actor) => actor === target);
      // One that still waits would arrive after the block.
      this.#dropQueued(
        target,
        (queued) =>
          (queued.type === "Follow" && objectId(queued.object) === target) ||
          undoes(queued, "Block", target),
      );
      activity.object = target;
      addressPrivately(activity, target);
      if (!deliver || !isSafeTarget(target)) return false;
      this.#enqueuePendingDelivery(target, JSON.stringify(activity));
      return true;
    }

    // `Undo(Block)` — unblock, and tell the peer so their server restores the
    // ability to interact. The follow relationship is not restored: re-following
    // is the blocked actor's own decision to make again.
    const inner = activity.object as Record<string, JsonValue>;
    const target = objectId(inner.object);
    if (!target) return false;
    const [row] = this.#sql
      .exec<{ block_id: string | null }>(
        `DELETE FROM blocked WHERE actor = ? RETURNING block_id`,
        target,
      )
      .toArray();
    if (row?.block_id) inner.id = row.block_id;
    this.#dropQueued(
      target,
      (queued) => queued.type === "Block" && objectId(queued.object) === target,
    );
    inner.actor = iris.id;
    inner.object = target;
    addressPrivately(activity, target);
    if (!deliver || !isSafeTarget(target)) return false;
    this.#enqueuePendingDelivery(target, JSON.stringify(activity));
    return true;
  }

  /**
   * End the owner's follow of `actor` because of a block, and unless `deliver` is
   * false, tell it. The `Undo` is not in the public outbox, or it would show the
   * block.
   */
  #endFollow(actor: string, deliver: boolean): void {
    const { iris } = this.#config!;
    if (!deliver) {
      this.#sql.exec(`DELETE FROM following WHERE actor = ?`, actor);
      return;
    }
    const undo = {
      "@context": AS2_NS,
      id: `${iris.id}#undos/${crypto.randomUUID()}`,
      actor: iris.id,
      ...this.#neededChange(
        { type: "Undo", object: { type: "Follow", object: actor } },
        iris,
      ),
    };
    this.#routeRelationshipActivity(undo, JSON.stringify(undo));
  }

  /**
   * The follower a single-target `Reject`/`Accept` names. Canonically its
   * `object` is the `Follow` being rejected/accepted (target = that
   * activity's `actor`). As a shorthand the owner may pass a bare IRI, which
   * is read as the stored `Follow`'s id when it matches one we recorded and
   * as the follower's actor IRI otherwise — the two readings a client can
   * reasonably take of "reject/accept this follow".
   *
   * That last fallback deliberately does **not** require a matching
   * `followers` row for `Reject` — a `Reject` is most needed exactly when
   * our state and the peer's disagree — see `#routeFollowerControl`'s
   * `Reject` branch for that looseness; `Accept` layers its own stricter
   * "row must exist" check on top, since confirming a follow that was never
   * recorded doesn't make sense.
   */
  #singleFollowTarget(activity: Record<string, JsonValue>): string | undefined {
    const object = activity.object;
    if (typeof object === "string") {
      const row = this.#sql
        .exec<{
          actor: string;
        }>(
          `SELECT actor FROM followers WHERE actor = ?1 OR follow_id = ?1
             ORDER BY actor = ?1 DESC LIMIT 1`,
          object,
        )
        .toArray()[0];
      return row?.actor ?? object;
    }
    if (objectType(object) !== "Follow") return undefined;
    return actorIri((object as Record<string, JsonValue>).actor);
  }

  /**
   * Drop the queued activities that a newer one replaces. Each row has its own
   * retries, so without this a `Follow` that failed once could arrive after the
   * `Undo` that the owner sent later (or the reverse), and the peer would keep
   * the state that the owner changed. `iri` is one that each of them contains.
   */
  #dropQueued(
    iri: string,
    replaced: (activity: ActivityObject) => boolean,
  ): void {
    for (const table of ["pending_accept", "delivery"]) {
      const rows = this.#sql
        .exec<{ seq: number; json: string }>(
          `SELECT seq, json FROM ${table} WHERE instr(json, ?)${
            table === "pending_accept"
              ? " AND kind IN ('deliver', 'deliver_direct')"
              : ""
          }`,
          JSON.stringify(iri),
        )
        .toArray();
      for (const row of rows) {
        if (!replaced(JSON.parse(row.json) as ActivityObject)) continue;
        this.#sql.exec(`DELETE FROM ${table} WHERE seq = ?`, row.seq);
      }
    }
  }

  /**
   * Put the text of an edit into each queued `Create` of the post. A peer that
   * did not answer yet can get that one after the `Update`, and would then show
   * the text from before the edit.
   */
  #renewQueuedPost(iri: string, object: Record<string, JsonValue>): void {
    for (const table of ["pending_accept", "delivery"]) {
      const rows = this.#sql
        .exec<{ seq: number; json: string }>(
          `SELECT seq, json FROM ${table} WHERE instr(json, ?)`,
          JSON.stringify(iri),
        )
        .toArray();
      for (const row of rows) {
        const queued = JSON.parse(row.json) as Record<string, JsonValue>;
        if (queued.type !== "Create" || objectId(queued.object) !== iri) {
          continue;
        }
        this.#sql.exec(
          `UPDATE ${table} SET json = ? WHERE seq = ?`,
          JSON.stringify(withoutBlindAddressing({ ...queued, object })),
          row.seq,
        );
      }
    }
  }

  /** Queue a delivery to one actor whose inbox resolves from the alarm. */
  #enqueuePendingDelivery(actor: string, body: string): void {
    this.#sql.exec(
      `INSERT INTO pending_accept (kind, actor, event, json, attempts, next_at)
         VALUES ('deliver', ?, NULL, ?, 0, ?)`,
      actor,
      body,
      Date.now(),
    );
  }

  /**
   * Queue a blind (`bto`/`bcc`) delivery to one recipient (#496). Resolution
   * runs from the alarm like {@link #enqueuePendingDelivery}, but the
   * delivery targets the recipient's **own** inbox, never
   * `endpoints.sharedInbox`: the payload carries no blind addressing
   * (AP §6.1), so only the inbox itself still identifies the recipient — a
   * shared-inbox copy would be unattributable on the receiving side. Cached
   * `followers`/`following` inboxes are not reused for the same reason: they
   * store the shared-preferred inbox.
   */
  #enqueueBlindDelivery(actor: string, body: string): void {
    if (!isSafeTarget(actor)) return;
    this.#sql.exec(
      `INSERT INTO pending_accept (kind, actor, event, json, attempts, next_at)
         VALUES ('deliver_direct', ?, NULL, ?, 0, ?)`,
      actor,
      body,
      Date.now(),
    );
  }

  /**
   * Deliver an owner-published, already-stored activity (#496) — the one
   * fan-out path shared by `#publish` (raw AS2 outbox) and `#storePost`
   * (typed post inputs), so blind-addressing rules can never drift between
   * the two seams. Every delivered copy drops the blind addressing (AP §6.1)
   * — a peer must learn only that IT was a recipient, never the rest of the
   * list. Blind recipients are delivered to individually; a restricted
   * activity (blind-only addressing) never fans out to followers and never
   * reaches a community `audience` (the Group would `Announce` it to its
   * whole membership).
   */
  #deliverOwnerActivity(
    activity: Record<string, JsonValue>,
    blind: readonly string[],
    restricted: boolean,
    audience: string | undefined,
  ): void {
    const deliveredBody =
      blind.length > 0
        ? JSON.stringify(withoutBlindAddressing(activity))
        : JSON.stringify(activity);
    for (const recipient of blind) {
      this.#enqueueBlindDelivery(recipient, deliveredBody);
    }
    if (restricted) return;
    for (const row of this.#sql
      .exec<{
        inbox: string | null;
      }>(`SELECT DISTINCT inbox FROM followers WHERE inbox IS NOT NULL`)
      .toArray()) {
      if (row.inbox) this.#enqueueDelivery(row.inbox, deliveredBody);
    }
    if (audience) this.#deliverToAudience(audience, deliveredBody);
  }

  /**
   * Compare the reported profile with the last one followers were told about
   * (#644), or act on the owner's own request (see `ProfileReportAction`).
   *
   * An actor with nothing recorded yet (new, or upgraded from a version
   * without this) records the profile and sends nothing: there is no telling
   * whether it changed, and sending would make every upgraded site message
   * all of its followers at once.
   *
   * Isolates of the previous deploy can still answer, and report the profile
   * they were deployed with. Such a report is out of date, not a change back,
   * so it is ignored (or, for the owner's own request, refused).
   *
   * The report names the configured profile. The owner's stored edit goes over
   * it here, in the one place that has both, so a report never undoes an edit.
   */
  async #onProfileReport(
    report: ProfileReport,
    config: ForwardedConfig,
  ): Promise<Response> {
    const { action, since } = report;
    const edit = this.#profileEdit(config);
    const source = editedProfileSource(report.source, edit);
    const document = applyProfileEdit(report.document, edit);
    const sent = this.#kvGet("profileSource");
    if (this.#isStaleProfile(report, config)) {
      return action === "compare"
        ? new Response(null, { status: 204 })
        : text(409, STALE_PROFILE);
    }
    this.#kvPut("profileEditable", config.editableProfile ? "1" : "0");
    if (action === "send") {
      const activity = this.#sendProfileUpdate(
        source,
        since,
        document,
        "owner",
      );
      await this.#armAlarm();
      return json(202, activity);
    }
    if (action === "record" || sent === null || sent === source) {
      // Nothing to tell, which also withdraws a change that was undone.
      this.#recordProfileSent(source, since);
      return action === "record"
        ? json(202, buildProfileUpdate(document))
        : new Response(null, { status: 204 });
    }
    // A further change restarts the delay; a repeat of the same one (each
    // isolate reports for itself) does not.
    this.#sql.exec(
      `INSERT INTO profile_update (id, source, since, document, next_at)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           next_at = CASE WHEN source = excluded.source
                          THEN next_at ELSE excluded.next_at END,
           source = excluded.source, since = MAX(since, excluded.since),
           document = excluded.document`,
      source,
      since,
      JSON.stringify(document),
      Date.now() + PROFILE_UPDATE_DELAY_MS,
    );
    await this.#armAlarm();
    return new Response(null, { status: 204 });
  }

  /**
   * Whether the reporting isolate is one of a previous deploy: the config or
   * the `editableProfile` option differs from the last accepted report, and it
   * first saw its own before that. The edit itself is not compared: only this
   * object knows the current one.
   */
  #isStaleProfile(
    { source, since }: Pick<ProfileReport, "source" | "since">,
    config: ForwardedConfig,
  ): boolean {
    const waiting = this.#sql
      .exec<{ source: string; since: number }>(
        `SELECT source, since FROM profile_update`,
      )
      .toArray()[0];
    const current = waiting ?? {
      source: this.#kvGet("profileSource"),
      since: Number(this.#kvGet("profileSince") ?? 0),
    };
    const wasEditable = this.#kvGet("profileEditable") === "1";
    return (
      (source !== configuredSource(current.source) ||
        wasEditable !== (config.editableProfile ?? false)) &&
      since < current.since
    );
  }

  /** The owner's stored profile edit, while the deployment allows one. */
  #profileEdit(
    config: Pick<ForwardedConfig, "editableProfile">,
  ): ProfileEdit | null {
    const raw = config.editableProfile ? this.#kvGet("profileEdit") : null;
    return raw === null ? null : (JSON.parse(raw) as ProfileEdit);
  }

  /**
   * Store what the owner changed in a client app. It then goes the way of any
   * other profile change: one `Update` to the followers, after the delay, so
   * several saves in a row send one, and an edit that is undone sends none.
   */
  async #onProfileEdit(
    { change, report }: ProfileEditRequest,
    config: ForwardedConfig,
  ): Promise<Response> {
    if (this.#isStaleProfile(report, config)) return text(409, STALE_PROFILE);
    // Nothing recorded yet: followers have the profile as it was before this.
    if (this.#kvGet("profileSource") === null) {
      this.#recordProfileSent(
        editedProfileSource(report.source, this.#profileEdit(config)),
        report.since,
      );
    }
    const edit = mergeProfileEdit(this.#profileEdit(config), change);
    if (edit) this.#kvPut("profileEdit", JSON.stringify(edit));
    else this.#sql.exec(`DELETE FROM kv WHERE k = 'profileEdit'`);
    return this.#onProfileReport({ action: "compare", ...report }, config);
  }

  /** Send the waiting profile change, once it is due. */
  #processProfileUpdate(): void {
    const row = this.#sql
      .exec<{ source: string; since: number; document: string }>(
        `SELECT source, since, document FROM profile_update WHERE next_at <= ?`,
        Date.now(),
      )
      .toArray()[0];
    if (!row) return;
    this.#sendProfileUpdate(
      row.source,
      row.since,
      JSON.parse(row.document) as Record<string, JsonValue>,
      "change",
    );
  }

  /**
   * Queue an `Update` of the actor for every confirmed follower, and record
   * the profile as sent. One copy per distinct inbox: the activity names no
   * follower, so followers behind one shared inbox need only one. Never
   * written to the outbox, whose total peers show as the number of posts.
   */
  #sendProfileUpdate(
    source: string,
    since: number,
    document: Record<string, JsonValue>,
    trigger: "change" | "owner",
  ): Record<string, JsonValue> {
    const activity = buildProfileUpdate(document);
    const body = JSON.stringify(activity);
    const inboxes = this.#sql
      .exec<{ inbox: string }>(
        `SELECT DISTINCT inbox FROM followers WHERE inbox IS NOT NULL`,
      )
      .toArray();
    for (const { inbox } of inboxes) this.#enqueueDelivery(inbox, body);
    this.#recordProfileSent(source, since);
    this.#logDelivery(ActivityPubLogEvent.ProfileUpdate, {
      outcome: "queued",
      trigger,
      inboxes: inboxes.length,
    });
    return activity;
  }

  /** Record the profile followers have, which leaves no change waiting. */
  #recordProfileSent(source: string, since: number): void {
    const known =
      configuredSource(this.#kvGet("profileSource")) ===
      configuredSource(source)
        ? Number(this.#kvGet("profileSince") ?? 0)
        : 0;
    this.#kvPut("profileSource", source);
    this.#kvPut("profileSince", String(Math.max(known, since)));
    this.#sql.exec(`DELETE FROM profile_update`);
  }

  /**
   * Additionally deliver an owner-published activity to a named `audience`
   * Group's inbox, when it resolves to a safe target (FEP-1b12 §2.3): a
   * community post or vote reaches the community this way, which then
   * `Announce`s it to members — we never fan out to members ourselves. Uses
   * the resolved inbox from `following` when we already have it (we do, once
   * the community has been followed and its `Accept` processed); otherwise
   * queues a `pending_accept` delivery whose inbox resolution runs from the
   * alarm, same as every other outbound actor fetch.
   */
  #deliverToAudience(audience: string, body: string): void {
    if (!isSafeTarget(audience)) return;
    const known = this.#sql
      .exec<{
        inbox: string | null;
        shared_inbox: string | null;
      }>(`SELECT inbox, shared_inbox FROM following WHERE actor = ?`, audience)
      .toArray()[0];
    const groupInbox = known?.shared_inbox ?? known?.inbox;
    if (groupInbox) {
      this.#enqueueDelivery(groupInbox, body);
    } else {
      this.#enqueuePendingDelivery(audience, body);
    }
  }

  /**
   * Publish a shaped post (`PostInput`) as a `Create(Note|Article|Page)`:
   * validate, mint server-assigned ids, store to the outbox, and fan out to
   * followers exactly like {@link #publish}. The front door has already
   * authorized the request via the publish token.
   */
  async #publishPost(request: Request): Promise<Response> {
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return text(400, "Malformed post JSON");
    }
    const parsed = parsePostInput(body);
    if (!parsed.ok) return text(400, parsed.error);

    const skipDelivery =
      request.headers.get(INTERNAL_HEADERS.skipDelivery) === "1";
    const stored = this.#storePost(parsed.input, { skipDelivery });
    if (!skipDelivery) {
      this.#streamPublished(stored.activity);
      await this.#armAlarm();
    }
    return json(201, stored.activity as JsonValue, {
      location: stored.activityId,
    });
  }

  /**
   * Build a `Create(Note|Article|Page)` from a parsed {@link PostInput}, store
   * it to the outbox, and queue it for everyone it is addressed to. The caller
   * arms the alarm and tells the open apps (`#streamPublished`). Shared by `#publishPost`, `#clientPublish` and
   * `#publishScheduled`.
   */
  #storePost(
    input: PostInput,
    opts: { skipDelivery?: boolean; activityId?: string } = {},
  ): { activityId: string; activity: Record<string, JsonValue> } {
    const iris = this.#iris();
    const activityId =
      opts.activityId ?? `${iris.outbox}/${crypto.randomUUID()}`;
    const published = isValidPublished(input.published)
      ? new Date(input.published).toISOString()
      : new Date().toISOString();
    const activity = buildPostActivity(input, iris, {
      activityId,
      objectId: `${activityId}/object`,
      published,
    });
    // Only a post for the public is served to anyone who asks (`restricted`):
    // one for followers or for a few accounts reaches them by delivery alone.
    this.#insertOwnActivity(activityId, activity, !isForEveryone(activity));
    if (input.poll) {
      this.#schedulePollEnd(activity.object as Record<string, JsonValue>);
    }

    // Quiet-insert mode (#451, backfill): store the row and stop — no
    // follower fan-out, no community delivery, no alarm. `#clientPublish`
    // never sets this, so its live-posting behavior is unchanged.
    if (!opts.skipDelivery) this.#deliverAddressed(activity, input.audience);
    if (input.quote) {
      this.#askToQuote(
        activity.object as Record<string, JsonValue>,
        input.quote,
      );
    }
    return { activityId, activity };
  }

  /** The actor's addresses, also in an alarm on a cold isolate (`#config`). */
  #iris(): ForwardedConfig["iris"] {
    if (this.#config) return this.#config.iris;
    const stored = this.#kvGet("iris");
    if (stored) return JSON.parse(stored) as ForwardedConfig["iris"];
    // An alarm before the first request after an upgrade: earlier versions did
    // not always store the addresses, but they stored the one of the key.
    return irisOf(this.#kvGet("keyId")!.replace(/#.*$/, ""));
  }

  /** The readers of one of the owner's polls get the results at its end. */
  #schedulePollEnd(post: Record<string, JsonValue>): void {
    const { endsAt } = readPoll(post) ?? {};
    if (endsAt) this.#polls.schedule(post.id as string, endsAt);
  }

  /**
   * Count a vote in one of the owner's polls. `true` when the activity is a vote,
   * also one that does not count: a vote is not a post, and only the voter and
   * this actor know of it.
   *
   * @see https://docs.joinmastodon.org/spec/activitypub/#Question
   */
  async #receiveVote(activity: ActivityObject): Promise<boolean> {
    const vote = readVote(activity);
    // It was on its way when the owner deleted the poll.
    if (vote && this.#ownPostDeleted(vote.poll)) return true;
    const post = vote ? this.#ownPost(vote.poll) : undefined;
    const poll = readPoll(post);
    if (!vote || !post || !poll) return false;
    if (!poll.options.some(({ title }) => title === vote.choice)) return false;
    const { iris } = this.#config!;
    const voter = actorIri(activity.actor);
    const readers = addressees({ to: post.to ?? null, cc: post.cc ?? null });
    if (
      voter === undefined ||
      voter === iris.id ||
      isPollEnded(poll) ||
      !(
        readers.has(PUBLIC_AUDIENCE) ||
        readers.has(voter) ||
        (readers.has(iris.followers) && this.#relationship(voter).followedBy)
      ) ||
      !this.#polls.cast(vote.poll, poll, voter, [vote.choice])
    ) {
      return true;
    }
    this.#storeResults(vote.poll, post, hidesResults(poll));
    this.#schedulePollEnd(post);
    if (!hidesResults(poll)) this.#polls.scheduleResults(vote.poll);
    // The results go to the voter too, and this finds the inbox.
    if (isSafeTarget(voter)) this.#queueActorProfile(voter);
    await this.#armAlarm();
    return true;
  }

  /** Put the votes that this actor counted into one of the owner's polls. */
  #storeResults(
    iri: string,
    post: Record<string, JsonValue>,
    isHidden: boolean,
    closed?: string,
  ): void {
    const votes = this.#polls.count(iri);
    const results = withResults(
      post,
      (option) => (isHidden ? null : (votes.get(option) ?? 0)),
      this.#polls.voters(iri).length,
    );
    this.#polls.store("outbox", iri, this.#iris().id, {
      ...results,
      type: "Question",
      ...(closed ? { closed } : {}),
    });
  }

  /**
   * Send the results of the polls that are due: some time after a vote, and at the
   * end, when nobody can vote any more. The `Update` goes to the readers of the
   * post and to the voters. It is not in the outbox, where it would look like a
   * post, and its number of rows would depend on the votes. `#config` can be `null`
   * here (an alarm on a cold isolate).
   */
  #processPollResults(): void {
    for (const iri of this.#polls.takeDue()) {
      const before = this.#ownPost(iri);
      const poll = readPoll(before);
      if (!before || !poll) {
        this.#polls.forget(iri);
        continue;
      }
      const isEnded = isPollEnded(poll);
      if (isEnded) {
        const closed = new Date(poll.endsAt ?? Date.now()).toISOString();
        this.#storeResults(iri, before, false, closed);
      }
      this.#sendAgain(this.#ownPost(iri)!);
      if (isEnded) this.#polls.forget(iri);
      else if (poll.endsAt) this.#polls.schedule(iri, poll.endsAt);
    }
  }

  /**
   * Send a post of the owner again to everyone who has it, because something in it
   * changed that is not its text. The `Update` is not in the outbox, where it would
   * look like a post, and it has no new `updated`.
   */
  #sendAgain(post: Record<string, JsonValue>): void {
    const { id } = this.#iris();
    const iri = post.id as string;
    const activity: Record<string, JsonValue> = {
      "@context": POST_CONTEXT as JsonValue,
      id: `${id}#updates/${crypto.randomUUID()}`,
      type: "Update",
      actor: id,
      published: new Date().toISOString(),
      ...(post.to === undefined ? {} : { to: post.to }),
      ...(post.cc === undefined ? {} : { cc: post.cc }),
      object: post,
    };
    // This one has the text of an edit that still waits, too.
    this.#dropQueued(
      iri,
      ({ type, object: queued }) =>
        type === "Update" && objectId(queued) === iri,
    );
    this.#deliverAddressed(
      activity,
      typeof post.audience === "string" ? post.audience : undefined,
    );
    this.#deliverToVoters(iri, activity);
    this.#streamPublished(activity);
  }

  /** Deliver news about a poll to the voters whom its addressing does not name. */
  #deliverToVoters(iri: string, activity: Record<string, JsonValue>): void {
    const voters = this.#polls.voters(iri);
    if (voters.length === 0) return;
    const iris = this.#iris();
    const body = JSON.stringify(withoutBlindAddressing(activity));
    const named = addressees(activity);
    const toFollowers = isPubliclyAddressed(activity, iris);
    const inboxes = new Set<string>();
    for (const actor of voters) {
      if (named.has(actor)) continue;
      if (toFollowers && this.#hasFollowerInbox(actor)) continue;
      const [known] = this.#sql
        .exec<{ inbox: SqlStorageValue }>(
          `SELECT COALESCE(json_extract(json, '$.endpoints.sharedInbox'),
                           json_extract(json, '$.inbox')) AS inbox
             FROM actor_cache WHERE actor = ?`,
          actor,
        )
        .toArray();
      if (typeof known?.inbox === "string") {
        // The followers on the same server have it from there.
        if (!toFollowers || !this.#isFollowerInbox(known.inbox)) {
          inboxes.add(known.inbox);
        }
      } else if (isSafeTarget(actor)) this.#enqueuePendingDelivery(actor, body);
    }
    for (const inbox of inboxes) this.#enqueueDelivery(inbox, body);
  }

  /**
   * New results of a poll that someone else published. Servers send them as an
   * `Update` of the post, up to one every few minutes, so they go into the stored
   * post and make no row of their own. `true` when there is nothing more to store:
   * the text is the same, or the poll is not held. Of a real edit, only the
   * results are taken here.
   */
  #receivePollResults(
    { type, actor, object }: ActivityObject,
    last?: number,
  ): boolean {
    const poll = readPoll(object);
    const author = actorIri(actor);
    const iri = objectId(object);
    if (type !== "Update" || !poll || !author || !iri) return false;
    if (!sameOrigin(author, iri)) return false;
    const post = object as Record<string, JsonValue>;
    const before = this.#polls.store("inbox", iri, author, post, last);
    if (!before) return true;
    if (!isSamePoll(readPoll(before), poll)) {
      // Other options: as in Mastodon, the owner can vote again.
      this.#polls.forget(iri);
      return false;
    }
    return sameVersion(before, post);
  }

  /** Take the results that an older version stored as rows of their own. Once. */
  #foldPollUpdates(): void {
    if (this.#kvGet("pollUpdatesFolded")) return;
    let rows: { seq: number; json: string }[] = [];
    do {
      rows = this.#sql
        .exec<{ seq: number; json: string }>(
          `SELECT seq, json FROM inbox
             WHERE seq > ? AND object_type = 'Question' AND relayed_by IS NULL
               AND ${INBOX_TYPE} = 'Update'
             ORDER BY seq LIMIT 200`,
          rows.at(-1)?.seq ?? 0,
        )
        .toArray();
      for (const { seq, json } of rows) {
        const activity = JSON.parse(json) as ActivityObject;
        if (!this.#receivePollResults(activity, seq - 1)) continue;
        this.#sql.exec(`DELETE FROM inbox WHERE seq = ?`, seq);
        this.#forgetHashtags(seq);
      }
    } while (rows.length > 0);
    this.#kvPut("pollUpdatesFolded", "1");
  }

  /**
   * `__client/vote?received_at=…&seq_low=…&source=…&choice=0` — vote in the poll of
   * a held post, once, with a `choice` for each option. Only the author gets the
   * votes: nobody else can read them, not even in the outbox. Answers the post, or
   * `422` with the reason in Mastodon's words.
   */
  async #clientVote(request: Request): Promise<Response> {
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const url = new URL(request.url);
    const held = this.#heldPost(url);
    const post = held && this.#resolveLocalObject(held.iri)?.object;
    const poll = readPoll(post);
    if (!held || !post || !poll) {
      return json(404, { error: "not found" } as JsonValue);
    }
    const { iri, author, row } = held;
    const { iris } = this.#config!;
    const titles = url.searchParams
      .getAll("choice")
      .flatMap((choice) => poll.options[Number(choice)]?.title ?? []);
    const refused =
      author === iris.id
        ? "You cannot vote in your own polls"
        : isPollEnded(poll)
          ? "The poll has already ended"
          : titles.length < url.searchParams.getAll("choice").length
            ? "The chosen vote option does not exist"
            : !poll.multiple && titles.length > 1
              ? "You can choose only one option"
              : null;
    const isNew = this.#polls.choices(iri, iris.id).length === 0;
    // Until the author sends the new results, as in Mastodon.
    const results = withResults(
      post as Record<string, JsonValue>,
      (option, votes) =>
        votes === null ? null : votes + (titles.includes(option) ? 1 : 0),
      poll.voters === null ? null : poll.voters + (isNew ? 1 : 0),
    );
    if (refused || !this.#polls.cast(iri, poll, iris.id, titles)) {
      const reason = refused ?? "You have already voted on this poll";
      return json(422, { error: `Validation failed: ${reason}` } as JsonValue);
    }
    this.#polls.store("inbox", iri, author, { ...results, type: "Question" });
    this.#streamResults(iri, author);
    for (const title of titles) {
      const id = `${iris.id}#votes/${crypto.randomUUID()}`;
      this.#deliverAddressed({
        "@context": AS2_NS,
        id: `${id}/activity`,
        type: "Create",
        actor: iris.id,
        to: [author],
        object: {
          id,
          type: "Note",
          name: title,
          attributedTo: iris.id,
          inReplyTo: iri,
          to: [author],
        },
      });
    }
    await this.#armAlarm();
    return json(
      200,
      this.#renderClientRow(this.#clientRowBySeq(row.source, row.seq)!),
    );
  }

  /** Store what the owner published, once, and index a post. */
  #insertOwnActivity(
    id: string,
    activity: Record<string, JsonValue>,
    restricted: boolean,
  ): void {
    const publishedAt = Date.parse(activity.published as string);
    const [stored] = this.#sql
      .exec<{ seq: number }>(
        `INSERT OR IGNORE INTO outbox (id, json, published_at, restricted)
           VALUES (?, ?, ?, ?) RETURNING seq`,
        id,
        JSON.stringify(activity),
        publishedAt,
        restricted ? 1 : 0,
      )
      .toArray();
    if (stored) {
      // A like or a boost can come before the post is here.
      const object = objectId(activity.object);
      if (object) this.#markNotable("target = ?", object);
      this.#indexHashtags(1, stored.seq, publishedAt, activity);
      this.#keepDirectPost(1, stored.seq, publishedAt, activity);
    }
  }

  /** Whether this is an `Update` or `Delete` of a post that anyone can read. */
  #isAboutPublicPost(activity: Record<string, JsonValue>): boolean {
    return (
      (activity.type === "Update" || activity.type === "Delete") &&
      this.#sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM outbox
             WHERE json_extract(json, '$.object.id') = ?
               AND json_extract(json, '$.type') = 'Create'
               AND COALESCE(restricted, 0) = 0`,
          objectId(activity.object) ?? "",
        )
        .one().n > 0
    );
  }

  /**
   * An `Update` or `Delete` that names nobody goes to those who got the post,
   * when that is private. Otherwise it would tell everyone about it.
   */
  #keepReaders(activity: Record<string, JsonValue>): void {
    if (activity.type !== "Update" && activity.type !== "Delete") return;
    const isAddressed = addressingSources(activity).some((source) =>
      ADDRESSING.some((field) => audienceValues(source[field]).length > 0),
    );
    if (isAddressed) return;
    const [row] = this.#sql
      .exec<{ json: string }>(
        `SELECT json FROM outbox
           WHERE json_extract(json, '$.object.id') = ?
             AND json_extract(json, '$.type') = 'Create' AND restricted = 1`,
        objectId(activity.object) ?? "",
      )
      .toArray();
    if (!row) return;
    const post = JSON.parse(row.json) as Record<string, JsonValue>;
    for (const field of ADDRESSING) {
      if (post[field] !== undefined) activity[field] = post[field];
    }
  }

  /**
   * Deliver an owner's activity to everyone it is addressed to: the followers
   * when it names them or the public, each account in `to`/`cc`, the blind
   * recipients (#496), and for a public one the community `audience`, which
   * announces what it gets to all its members.
   */
  #deliverAddressed(
    activity: Record<string, JsonValue>,
    community?: string,
  ): void {
    const iris = this.#iris();
    const audience = isForEveryone(activity) ? community : undefined;
    const toFollowers = isPubliclyAddressed(activity, iris);
    this.#deliverOwnerActivity(
      activity,
      blindRecipients(activity, iris),
      !toFollowers,
      audience,
    );
    const body = JSON.stringify(withoutBlindAddressing(activity));
    for (const actor of addressees(activity)) {
      if (
        actor === PUBLIC_AUDIENCE ||
        actor === iris.followers ||
        actor === iris.id ||
        actor === audience ||
        !isSafeTarget(actor)
      ) {
        continue;
      }
      // A follower already gets the copy for the followers.
      if (toFollowers && this.#hasFollowerInbox(actor)) continue;
      this.#enqueuePendingDelivery(actor, body);
    }
  }

  #isFollowerInbox(inbox: string): boolean {
    return (
      this.#sql
        .exec<{ n: number }>(
          `SELECT EXISTS (SELECT 1 FROM followers WHERE inbox = ?) AS n`,
          inbox,
        )
        .one().n > 0
    );
  }

  #hasFollowerInbox(actor: string): boolean {
    return (
      this.#sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM followers
             WHERE actor = ? AND inbox IS NOT NULL`,
          actor,
        )
        .one().n > 0
    );
  }

  /**
   * Internal owner-write path for the Mastodon client API (`POST
   * /api/v1/statuses`, #349 phase-4 writes): publish a status and return it in
   * the `__client/*` row shape, so the adapter renders it with the same
   * `statusEntity` mapper the read path uses. The mastodon-api layer has
   * already authenticated the owner and enforced the `write` scope before
   * setting the publish marker; this route requires both the internal and
   * publish markers, exactly like `/publish`.
   *
   * `key` and `key_ttl` in the query name the request: a second one with the
   * same key, within that many milliseconds, answers the first post and
   * publishes nothing. `typed` in the body is the {@link AppText}.
   */
  async #clientPublish(request: Request): Promise<Response> {
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return text(400, "Malformed post JSON");
    }
    const parsed = parseAppPost(body);
    if (!parsed.ok) return text(400, parsed.error);

    const params = new URL(request.url).searchParams;
    const key = params.get("key");
    const now = Date.now();
    this.#sql.exec(`DELETE FROM client_post WHERE until <= ?`, now);
    // No `await` from here to the insert of the post, so two requests that
    // arrive together cannot both pass the check.
    const known = this.#sql
      .exec<{ outbox_id: string }>(
        `SELECT outbox_id FROM client_post WHERE key = ?`,
        key,
      )
      .toArray()[0];
    const activityId =
      known?.outbox_id ?? `${this.#config!.iris.outbox}/${crypto.randomUUID()}`;
    if (!known) {
      if (key) {
        this.#sql.exec(
          `INSERT INTO client_post (key, outbox_id, until) VALUES (?, ?, ?)`,
          key,
          activityId,
          now + Number(params.get("key_ttl")),
        );
      }
      const { activity } = this.#storePost(parsed.input, { activityId });
      // Before the first `await`, so no post from an app is without its mark.
      this.#keepTyped(activityId, body);
      this.#streamPublished(activity);
      await this.#armAlarm();
    }
    const { seq } = this.#sql
      .exec<{ seq: number }>(`SELECT seq FROM outbox WHERE id = ?`, activityId)
      .one();
    return json(200, this.#renderClientRow(this.#clientRowBySeq(1, seq)!));
  }

  /**
   * `__client/scheduled` — the posts from an app that go out later: the one with
   * `id`, or a page with the cursors of `__client/interacted`. `POST` with a
   * {@link ScheduleRequest} keeps one, with `key` and `key_ttl` as for
   * `__client/publish`. With `id`, `PUT` gives it another time and `DELETE` drops
   * it. Nothing is sent to anyone before `#publishScheduled`.
   */
  async #clientScheduled(request: Request): Promise<Response> {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");
    const answer = (row: ScheduledRow | null): Response =>
      row
        ? json(200, toScheduledPost(row) as unknown as JsonValue)
        : text(404, "Record not found");
    if (request.method === "GET") {
      if (id !== null) return answer(this.#scheduled.get(id));
      const rows = this.#cursorPage<ScheduledRow>(
        "scheduled_post",
        searchParams,
      );
      return json(200, {
        items: rows.map(toScheduledPost),
        first: rows[0]?.seq ?? null,
        last: rows.at(-1)?.seq ?? null,
      } as unknown as JsonValue);
    }
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    if (request.method === "POST") {
      return this.#schedulePost(
        (await request.json()) as ScheduleRequest,
        searchParams,
      );
    }
    const change = (await request.json()) as { at: number } | null;
    // No `await` from here to the write: the alarm could publish the post.
    const row = this.#scheduled.get(id ?? "");
    if (!row) return answer(null);
    if (request.method === "DELETE") {
      this.#scheduled.remove(row.seq);
      // The owner can schedule the same post again at once.
      this.#sql.exec(
        `DELETE FROM client_post WHERE outbox_id = ?`,
        row.activity_id,
      );
      return answer(row);
    }
    const { at } = change!;
    const refused = refusedTime(at, Date.now());
    if (refused) return text(422, refused);
    this.#scheduled.move(row.seq, at);
    await this.#armAlarm();
    return answer({ ...row, next_at: at });
  }

  async #schedulePost(
    body: ScheduleRequest,
    params: URLSearchParams,
  ): Promise<Response> {
    // The same check as in `#clientPublish`: the alarm has nobody to tell.
    const parsed = parsePostInput(body.post);
    if (!parsed.ok) return text(400, parsed.error);
    const key = params.get("key") ?? "";
    const now = Date.now();
    this.#sql.exec(`DELETE FROM client_post WHERE until <= ?`, now);
    // No `await` from here to the insert, as in `#clientPublish`.
    const [known] = this.#sql
      .exec<{ outbox_id: string }>(
        `SELECT outbox_id FROM client_post WHERE key = ?`,
        key,
      )
      .toArray();
    if (known) {
      const waiting = this.#scheduled.byActivity(known.outbox_id);
      return waiting
        ? json(200, toScheduledPost(waiting) as unknown as JsonValue)
        : text(422, "Validation failed: This scheduled post is already out");
    }
    const refused =
      refusedTime(body.at, now) ??
      (this.#scheduled.isFull()
        ? `Validation failed: You have exceeded the limit of ${MAX_SCHEDULED_STATUSES} scheduled posts`
        : null);
    if (refused) return text(422, refused);

    const { iris } = this.#config!;
    const activityId = `${iris.outbox}/${crypto.randomUUID()}`;
    this.#sql.exec(
      `INSERT INTO client_post (key, outbox_id, until) VALUES (?, ?, ?)`,
      key,
      activityId,
      now + Number(params.get("key_ttl")),
    );
    this.#scheduled.add(activityId, body);
    await this.#armAlarm();
    return json(
      200,
      toScheduledPost(
        this.#scheduled.byActivity(activityId)!,
      ) as unknown as JsonValue,
    );
  }

  /**
   * Publish the scheduled posts whose time has come, exactly as `#clientPublish`
   * would. The post leaves the table and reaches the outbox and the delivery
   * queues in one transaction, so a second alarm finds nothing, and a run that
   * dies halfway publishes nothing. `published` is the time now.
   */
  async #publishScheduled(): Promise<number> {
    const due = this.#scheduled.due(Date.now());
    for (const { seq, activity_id: activityId, post } of due) {
      try {
        const activity = this.ctx.storage.transactionSync(() => {
          const body = JSON.parse(post) as unknown;
          const parsed = parseAppPost(body);
          if (!parsed.ok) throw new Error(parsed.error);
          this.#scheduled.remove(seq);
          const stored = this.#storePost(parsed.input, { activityId });
          this.#keepTyped(activityId, body);
          return stored.activity;
        });
        // Not in the transaction, which can still undo the post.
        this.#streamPublished(activity);
      } catch (error) {
        // One post must not hold up the others, nor the rest of the alarm.
        this.#scheduled.retry(seq, Date.now());
        this.#logDelivery(ActivityPubLogEvent.ScheduledPostFailed, {
          errorName: error instanceof Error ? error.name : "unknown",
        });
      }
    }
    if (due.length > 0) await this.#armAlarm();
    return due.length;
  }

  /**
   * `__client/delete?received_at=…&seq_low=…&source=1` — delete one of the
   * owner's posts (`DELETE /api/v1/statuses/:id`): publish a `Delete` to
   * everyone who got the post, and answer the post as it was. Refused as
   * `#appPost` says.
   */
  async #clientDelete(request: Request): Promise<Response> {
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const { iris } = this.#config!;
    const found = this.#appPost(new URL(request.url));
    if (found instanceof Response) return found;
    const { row, post, object } = found;
    // An edit can name more people than the post did.
    const { to, cc } = this.#lastOwnVersion(object) ?? {};
    const readers: Record<string, JsonValue> = {
      ...post,
      ...(to && { to }),
      ...(cc && { cc }),
    };
    const answer = this.#renderClientRow(row);
    const id = `${iris.outbox}/${crypto.randomUUID()}`;
    const published = new Date().toISOString();
    const activity: Record<string, JsonValue> = {
      "@context": AS2_NS,
      id,
      type: "Delete",
      actor: iris.id,
      published,
      object: { id: object, type: "Tombstone" },
    };
    for (const field of ["to", "cc", "bto", "audience"] as const) {
      const value = readers[field];
      if (value !== undefined) activity[field] = value;
    }
    this.#dropQueued(
      object,
      ({ type, object: queued, instrument }) =>
        ((type === "Create" || type === "Update") &&
          objectId(queued) === object) ||
        (type === "QuoteRequest" && objectId(instrument) === object),
    );
    this.#deliverToVoters(object, activity);
    this.#forgetInteractions(object, this.#iris().id);
    // The owner can delete a post and send the same text again.
    this.#sql.exec(`DELETE FROM client_post WHERE outbox_id = ?`, post.id);
    this.#sql.exec(
      `INSERT INTO outbox (id, json, published_at, restricted) VALUES (?, ?, ?, ?)`,
      id,
      JSON.stringify(activity),
      Date.parse(published),
      isForEveryone(post) ? 0 : 1,
    );
    this.#streamPublished(activity);
    this.#deliverAddressed(
      activity,
      typeof post.audience === "string" ? post.audience : undefined,
    );
    await this.#armAlarm();
    return json(200, answer);
  }

  /**
   * The owner's post that a cursor names, when an app may change it; or the
   * answer that refuses. `404` when it is not the owner's, or is deleted
   * already, and `422` when it did not come from an app.
   */
  #appPost(url: URL):
    | {
        readonly row: ClientRow;
        readonly post: Record<string, JsonValue>;
        /** The IRI of the AS2 object. */
        readonly object: string;
      }
    | Response {
    const row = this.#findClientRow(url);
    const post =
      row?.source === 1
        ? (JSON.parse(row.json) as Record<string, JsonValue>)
        : null;
    const object = post && objectId(post.object);
    // Not a `Follow` row, say, whose object is someone's account.
    if (
      !row ||
      !object ||
      (post?.type !== "Create" && post?.type !== "Update")
    ) {
      return json(404, { error: "not found" } as JsonValue);
    }
    const isFromApp =
      this.#sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM outbox
             WHERE json_extract(json, '$.object.id') = ?
               AND json_extract(json, '$.type') = 'Create'
               AND app_text IS NOT NULL`,
          object,
        )
        .one().n > 0;
    return isFromApp
      ? { row, post, object }
      : json(422, { error: NOT_FROM_APP } as JsonValue);
  }

  /** Keep what the owner typed with the outbox row that was just stored. */
  #keepTyped(activityId: string, body: unknown): void {
    const { typed } = body as { typed?: AppText };
    this.#sql.exec(
      `UPDATE outbox SET app_text = ? WHERE id = ?`,
      JSON.stringify(typed ?? {}),
      activityId,
    );
  }

  /**
   * `__client/edit?received_at=…&seq_low=…&source=1` — change a post that came
   * from an app (`PUT /api/v1/statuses/:id`): publish an `Update` to everyone
   * who got the post, and answer the post. The body is that of
   * `__client/publish`, of which only the text, the content warning, the
   * pictures, the mentions and the hashtags count. The readers stay the same,
   * except that an open post also goes to the accounts that it now names.
   * Nothing is sent when that changes nothing.
   *
   * Refused as `#appPost` says, and with `422` when the text names someone who
   * would not get it: `lost` are the handles that were not found.
   */
  async #clientEdit(request: Request): Promise<Response> {
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return text(400, "Malformed post JSON");
    }
    const parsed = parsePostInput(body);
    if (!parsed.ok) return text(400, parsed.error);
    const { input } = parsed;

    // No `await` from here to the insert, so that two presses make one edit.
    const found = this.#appPost(new URL(request.url));
    if (found instanceof Response) return found;
    const { row, post, object: iri } = found;
    const { iris } = this.#config!;
    const before = this.#lastOwnVersion(iri)!;
    const readers = addressees(before);
    const added = (input.mentions ?? []).filter(
      ({ actor }) => actor !== iris.id && !readers.has(actor),
    );
    if (!isForEveryone(before)) {
      const [lost] = (body as { lost?: string[] }).lost ?? [];
      // A follower gets a post for the followers also without a mention.
      const outsider = added.find(
        ({ actor }) =>
          !readers.has(iris.followers) || !this.#relationship(actor).followedBy,
      );
      const refused = lost
        ? `@${lost} was not found`
        : outsider &&
          `${outsider.name} did not get this post. Write a new one to add someone`;
      if (refused) {
        return json(422, {
          error: `Validation failed: ${refused}`,
        } as JsonValue);
      }
    }

    const activityId = `${iris.outbox}/${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    const edited = buildPostObject(input, iris, {
      activityId,
      objectId: iri,
      published: now,
    });
    // Each one is always there: whoever merges the edit into the post would keep
    // the content warning, say, that the owner took away.
    const changes: Record<string, JsonValue> = {
      content: edited.content!,
      summary: edited.summary ?? null,
      sensitive: edited.sensitive ?? false,
      attachment: edited.attachment ?? [],
      tag: edited.tag ?? [],
    };
    if (sameVersion(before, changes)) {
      return json(200, this.#renderClientRow(row));
    }
    const object: Record<string, JsonValue> = {
      ...before,
      ...changes,
      ...(added.length > 0
        ? {
            cc: [...asArray(before.cc), ...added.map(({ actor }) => actor)],
          }
        : {}),
      updated: now,
    };
    const activity: Record<string, JsonValue> = {
      "@context": POST_CONTEXT as JsonValue,
      id: activityId,
      type: "Update",
      actor: iris.id,
      published: now,
      object,
    };
    for (const field of ["to", "cc"] as const) {
      if (object[field] !== undefined) activity[field] = object[field];
    }
    for (const field of ["bto", "audience"] as const) {
      if (post[field] !== undefined) activity[field] = post[field];
    }
    // An older edit that still waits would bring the older text back.
    this.#dropQueued(
      iri,
      ({ type, object: queued }) =>
        type === "Update" && objectId(queued) === iri,
    );
    this.#renewQueuedPost(iri, object);
    this.#insertOwnActivity(activityId, activity, !isForEveryone(activity));
    this.#keepTyped(activityId, body);
    this.#streamPublished(activity);
    this.#deliverAddressed(
      activity,
      typeof activity.audience === "string" ? activity.audience : undefined,
    );
    this.#deliverToVoters(iri, activity);
    await this.#armAlarm();
    return json(200, this.#renderClientRow(row));
  }

  /**
   * `__client/typed?received_at=…&seq_low=…&source=1` — the {@link AppText} of a
   * post that came from an app, as it is now, with the web address of the held post
   * that it quotes. Refused as `#appPost` says.
   */
  #clientTyped(request: Request): Response {
    const found = this.#appPost(new URL(request.url));
    if (found instanceof Response) return found;
    const [last] = this.#sql
      .exec<{ app_text: string | null }>(
        `SELECT app_text FROM outbox
           WHERE json_extract(json, '$.object.id') = ?
             AND json_extract(json, '$.type') IN ('Create', 'Update')
           ORDER BY seq DESC LIMIT 1`,
        found.object,
      )
      .toArray();
    const typed = JSON.parse(last?.app_text ?? "{}") as AppText;
    const post = this.#lastOwnVersion(found.object) ?? {};
    const { content, summary, tag } = post;
    const quoted = quotedObjectIri(post);
    const { url: quotedUrl } = (this.#resolveLocalObject(quoted ?? "")
      ?.object ?? {}) as Record<string, JsonValue>;
    const html = (value: JsonValue | undefined) =>
      typeof value === "string" ? htmlToText(value, tag) : "";
    return json(200, {
      // Nobody kept the text of an older post, so it comes from the HTML.
      text: typed.text ?? html(content),
      spoilerText: typed.spoilerText ?? (typed.text ? "" : html(summary)),
      ...(quotedUrl === undefined ? {} : { quotedUrl }),
    });
  }

  /**
   * `__client/versions?received_at=…&seq_low=…&source=…` — a held post as it was
   * published and after each edit that is held, oldest first, for
   * `statuses/:id/history`. For a boost, those of the boosted post.
   */
  #clientVersions(request: Request): Response {
    const post = this.#heldPost(new URL(request.url));
    if (!post) return json(404, { error: "not found" } as JsonValue);
    const { iri, author, row } = post;
    const rows = this.#sql
      .exec<Omit<ClientRow, "source">>(
        row.source === 1
          ? `SELECT seq, json, published_at AS received_at, NULL AS relayed_by
               FROM outbox
               WHERE json_extract(json, '$.object.id') = ?
                 AND json_extract(json, '$.type') IN ('Create', 'Update')
               ORDER BY seq`
          : `SELECT seq, json, received_at, NULL AS relayed_by FROM inbox
               WHERE json_extract(json, '$.object.id') = ?
                 AND COALESCE(type, json_extract(json, '$.type')) IN ('Create', 'Update')
                 AND ${READABLE_ROW}
               ORDER BY seq`,
        iri,
      )
      .toArray();
    const versions: JsonValue[] = [];
    let before: Record<string, JsonValue> | undefined;
    for (const { seq, json: stored, received_at: receivedAt } of rows) {
      const activity = JSON.parse(stored) as Record<string, JsonValue>;
      // Someone else's copy of a post is not a version of it.
      if (actorIri(activity.actor) !== author) continue;
      const object = activity.object as Record<string, JsonValue>;
      // The same post again: also relayed by a group, or an edit of the votes.
      if (
        before &&
        sameVersion(before, object) &&
        isSamePoll(readPoll(before), readPoll(object))
      ) {
        continue;
      }
      before = object;
      versions.push(
        this.#renderClientEntry({
          seq,
          receivedAt,
          activity,
          relayedBy: null,
          source: row.source,
        }),
      );
    }
    return json(200, { items: versions });
  }

  /**
   * `__client/interact?received_at=…&seq_low=…&source=…&kind=…` — like
   * (`Like`), boost (`Announce`) or bookmark (`Bookmark`) a held post, or take
   * it back with `undo=1`. Nothing is sent when that changes nothing, and never
   * for a bookmark. Answers the post, or for a new boost the boost.
   * `404` when the post is not held, or is not open enough to boost.
   *
   * `object=<post>&author=<actor>` in place of the first three names a post that
   * need not be held (the remote-interaction page), with `audience` and `open=1`
   * as its own server gives them. The answer is then `#clientViewer`'s; a `GET`
   * reads only that.
   */
  async #clientInteract(request: Request): Promise<Response> {
    const { searchParams } = new URL(request.url);
    const named = searchParams.get("object");
    if (request.method === "GET") {
      return json(200, this.#clientViewer({ object: named }));
    }
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const { iris } = this.#config!;
    const kind = searchParams.get("kind");
    const visibility = searchParams.get("visibility") ?? "public";
    if (
      (kind !== "Like" && kind !== "Announce" && kind !== "Bookmark") ||
      (visibility !== "public" &&
        visibility !== "unlisted" &&
        visibility !== "private")
    ) {
      return text(400, "bad interaction");
    }
    const post = named
      ? {
          iri: named,
          author: searchParams.get("author") ?? "",
          audience: searchParams.get("audience") ?? undefined,
          open: searchParams.get("open") === "1",
          row: null,
        }
      : this.#heldPost(new URL(request.url));
    const undo = searchParams.get("undo") === "1";
    if (!post?.author || (kind === "Announce" && !undo && !post.open)) {
      return json(404, { error: "not found" } as JsonValue);
    }
    const { iri } = post;

    // No `await` from here to the write, so that two presses act once.
    const known = this.#sql
      .exec<{ activity: string }>(
        `SELECT activity FROM client_interaction WHERE kind = ? AND object = ?`,
        kind,
        iri,
      )
      .toArray()[0];
    let sent =
      known && (JSON.parse(known.activity) as Record<string, JsonValue>);
    if (undo && sent) {
      this.#undoInteraction(kind, iri, sent);
      sent = undefined;
    } else if (!undo && !sent) {
      const author = post.author === iris.id ? [] : [post.author];
      const group = post.audience ? [post.audience] : [];
      sent =
        kind === "Bookmark"
          ? {}
          : kind === "Like"
            ? {
                "@context": AS2_NS,
                id: `${iris.id}#likes/${crypto.randomUUID()}`,
                type: kind,
                actor: iris.id,
                object: iri,
                to: [...author, ...group],
              }
            : {
                "@context": AS2_NS,
                id: `${iris.outbox}/${crypto.randomUUID()}`,
                type: kind,
                actor: iris.id,
                published: new Date().toISOString(),
                object: iri,
                ...(postAddressing({ visibility, cc: author }, iris) as {
                  to: string[];
                  cc: string[];
                }),
              };
      this.#sql.exec(
        `INSERT INTO client_interaction (kind, object, activity)
           VALUES (?, ?, ?)`,
        kind,
        iri,
        JSON.stringify(sent),
      );
      if (kind === "Announce") {
        this.#sql.exec(
          `INSERT INTO outbox (id, json, published_at, restricted)
             VALUES (?, ?, ?, ?)`,
          sent.id,
          JSON.stringify(sent),
          Date.parse(sent.published as string),
          visibility === "private" ? 1 : 0,
        );
      } else if (kind === "Like") {
        // An `Undo` that still waits would take this like away again.
        this.#dropQueued(iri, (queued) => undoes(queued, "Like", iri));
      }
      if (kind !== "Bookmark") this.#deliverAddressed(sent);
    }
    await this.#armAlarm();
    if (!post.row) return json(200, this.#clientViewer({ object: iri }));
    const boost = kind === "Announce" && sent && this.#outboxRow(sent.id);
    return json(200, this.#renderClientRow(boost || post.row));
  }

  /**
   * `__client/own_post?object=<iri>` — the owner's own post at an id or a web
   * address: the object as it is now, whatever its type, or `null`. The
   * remote-interaction page asks, which cannot fetch its own hostname.
   */
  #clientOwnPost(request: Request): Response {
    const [found] = this.#sql
      .exec<{ id: string }>(
        `SELECT json_extract(json, '$.object.id') AS id FROM outbox
           WHERE json_extract(json, '$.type') IN ('Create', 'Update')
             AND ?1 IN (json_extract(json, '$.object.id'),
                        json_extract(json, '$.object.url'))
           ORDER BY json_extract(json, '$.object.id') = ?1 DESC, seq DESC
           LIMIT 1`,
        new URL(request.url).searchParams.get("object"),
      )
      .toArray();
    const post = this.#ownPost(found?.id);
    return json(
      200,
      post ? { ...post, attributedTo: this.#config!.iris.id } : null,
    );
  }

  /** The held post to like or boost. For someone's boost, the boosted post. */
  #heldPost(url: URL): {
    iri: string;
    author: string;
    audience?: string;
    open: boolean;
    /** What the app gets as the answer. */
    row: ClientRow;
  } | null {
    const row = this.#findClientRow(url);
    if (!row) return null;
    const { type, object } = JSON.parse(row.json) as ActivityObject;
    const iri = objectId(object);
    const held = iri ? this.#resolveLocalObject(iri) : null;
    const post = held && this.#clientRowBySeq(held.source, held.seq);
    if (!iri || !held?.authorIri || !post) return null;
    const activity = JSON.parse(post.json) as ActivityObject;
    return {
      iri,
      author: held.authorIri,
      audience: classifyActivity(activity).audience,
      open: isForEveryone(activity as Record<string, JsonValue>),
      // The app looks for the id that it asked about, also when the post was
      // edited since: the edit is a row of its own.
      row: type === "Create" || type === "Update" ? row : post,
    };
  }

  /** Take back a like or a boost: forget it, and tell who got it. */
  #undoInteraction(
    kind: "Like" | "Announce" | "Bookmark",
    object: string,
    sent: Record<string, JsonValue>,
  ): void {
    const { iris } = this.#config!;
    this.#sql.exec(
      `DELETE FROM client_interaction WHERE kind = ? AND object = ?`,
      kind,
      object,
    );
    if (kind === "Bookmark") return;
    this.#sql.exec(`DELETE FROM outbox WHERE id = ?`, sent.id as string);
    this.#dropQueued(sent.id as string, (queued) => queued.id === sent.id);
    const { "@context": _context, ...undone } = sent;
    this.#deliverAddressed({
      "@context": AS2_NS,
      id: `${iris.id}#undos/${crypto.randomUUID()}`,
      type: "Undo",
      actor: iris.id,
      ...(sent.to ? { to: sent.to } : {}),
      ...(sent.cc ? { cc: sent.cc } : {}),
      object: undone,
    });
  }

  /** The `outbox` row with this activity id. */
  #outboxRow(id: JsonValue | undefined): ClientRow | null {
    const [row] = this.#sql
      .exec<{ seq: number }>(`SELECT seq FROM outbox WHERE id = ?`, id)
      .toArray();
    return row ? this.#clientRowBySeq(1, row.seq) : null;
  }

  /**
   * `__client/interacted?kind=Like&limit=…` — the held posts that the owner
   * liked, the latest like first (`#cursorPage`). Of the pinned posts, those
   * that the `featured` collection has.
   */
  #clientInteracted(request: Request): Response {
    const { searchParams } = new URL(request.url);
    const kind = searchParams.get("kind") ?? "";
    const rows = this.#cursorPage<{ object: string }>(
      `(SELECT seq, object FROM client_interaction WHERE kind = ?4)`,
      searchParams,
      kind,
    );
    const items = rows.flatMap(({ object }) => {
      if (kind === "Pin" && !this.#isOpenPost(object)) return [];
      const held = this.#resolveLocalObject(object);
      const row = held && this.#clientRowBySeq(held.source, held.seq);
      return row ? [this.#renderClientRow(row)] : [];
    });
    return json(200, {
      items,
      // Of the rows, not the items: a post that is gone must not end the list.
      first: rows[0]?.seq ?? null,
      last: rows.at(-1)?.seq ?? null,
    });
  }

  /**
   * `__client/interacted_by?received_at=…&seq_low=…&source=…&kind=…` — the
   * accounts whose `Like` or `Announce` of a held post we hold, the latest first,
   * with the cursors of `__client/interacted`. The owner is the last of them, and
   * the accounts that the owner blocked or muted are not there, as in Mastodon.
   */
  async #clientInteractedBy(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const post = this.#heldPost(url);
    if (!post) return this.#accountPage([]);
    const kind = url.searchParams.get("kind") ?? "";
    const types = kind === "Announce" ? [kind] : REACTION_TYPES;
    const { id } = JSON.parse(post.row.json) as ActivityObject;
    return this.#accountPage(
      this.#cursorPage<{ actor: string }>(
        `(SELECT MAX(seq) AS seq, actor FROM (
            SELECT seq, ${INBOX_ACTOR} AS actor FROM inbox
              WHERE target IN (?4, ?5) AND ${READABLE_ROW}
                AND ${INBOX_TYPE} IN (${types.map((type) => `'${type}'`).join(", ")})
                AND ${notHidden("timeline", "?8")}
            UNION ALL
            SELECT 0, ?6 FROM client_interaction WHERE object = ?4 AND kind = ?7)
          WHERE actor IS NOT NULL GROUP BY actor)`,
        url.searchParams,
        post.iri,
        id ?? post.iri,
        this.#config!.iris.id,
        kind,
        Date.now(),
      ),
    );
  }

  /**
   * `__client/pin?received_at=…&seq_low=…&source=1` — pin one of the owner's posts
   * to the profile, or take it off with `undo=1`, and tell the followers' servers.
   * The body is the configured profile. Answers the post, `404` when it is not
   * held, or `422` with the `reason` when it cannot be pinned.
   */
  async #clientPin(request: Request): Promise<Response> {
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const report = (await request.json()) as Omit<ProfileReport, "action">;
    const config = this.#config!;
    const { iris } = config;
    const url = new URL(request.url);
    const row = this.#findClientRow(url);
    const { type, object } = JSON.parse(row?.json ?? "{}") as ActivityObject;
    const iri = objectId(object);
    if (!row || !iri) return json(404, { error: "not found" } as JsonValue);

    // No `await` from here to the write, so that two presses act once.
    const undo = url.searchParams.get("undo") === "1";
    const { pinned } = this.#clientViewer({ object: iri });
    // A pin of a post that is no longer public is refused below, as a new one is.
    if (pinned !== undo && (undo || this.#isOpenPost(iri))) {
      return json(200, this.#renderClientRow(row));
    }
    if (undo) {
      this.#sql.exec(
        `DELETE FROM client_interaction WHERE kind = 'Pin' AND object = ?`,
        iri,
      );
    } else {
      if (type === "Announce") return json(422, { reason: "boost" });
      if (row.source !== 1 || (type !== "Create" && type !== "Update")) {
        return json(422, { reason: "not_own" });
      }
      if (!this.#isOpenPost(iri)) return json(422, { reason: "not_public" });
      const others = this.#pinnedPosts();
      if (others.length >= MAX_PINNED_STATUSES) {
        return json(422, { reason: "limit" });
      }
      // Also forgets the pins of posts that are gone.
      this.#sql.exec(
        `DELETE FROM client_interaction WHERE kind = 'Pin'
           AND object NOT IN (SELECT value FROM json_each(?))`,
        JSON.stringify(others),
      );
      this.#sql.exec(
        `INSERT INTO client_interaction (kind, object, activity)
           VALUES ('Pin', ?, '{}')`,
        iri,
      );
    }
    const target = featuredIri(iris);
    this.#dropQueued(
      iri,
      (queued) =>
        (queued.type === "Add" || queued.type === "Remove") &&
        objectId(queued.object) === iri &&
        objectId(queued.target) === target,
    );
    this.#deliverAddressed({
      "@context": AS2_NS,
      id: `${iris.id}#pins/${crypto.randomUUID()}`,
      type: undo ? "Remove" : "Add",
      actor: iris.id,
      to: [PUBLIC_AUDIENCE],
      cc: [iris.followers],
      object: iri,
      target,
    });
    if (!undo && this.#kvGet("featuredSent") === null) {
      // A server that read the profile from an older version does not know the
      // collection, and ignores the `Add`. With the profile it reads both.
      const sent = await this.#onProfileReport(
        { action: "send", ...report },
        config,
      );
      if (sent.ok) this.#kvPut("featuredSent", "1");
    }
    await this.#armAlarm();
    return json(200, this.#renderClientRow(row));
  }

  /** The pinned posts that anyone can read, the latest pin first. */
  #pinnedPosts(): string[] {
    return this.#sql
      .exec<{ object: string }>(
        `SELECT object FROM client_interaction WHERE kind = 'Pin'
           ORDER BY seq DESC`,
      )
      .toArray()
      .map(({ object }) => object)
      .filter((iri) => this.#isOpenPost(iri));
  }

  /** Whether anyone can read this post of the owner, as it is now. */
  #isOpenPost(iri: string): boolean {
    const object = this.#ownPost(iri);
    return (
      !!object &&
      isOpenlyAddressed({ object }) &&
      this.#sql
        .exec<{ n: number }>(
          `SELECT EXISTS (SELECT 1 FROM outbox
             WHERE json_extract(json, '$.object.id') = ?
               AND json_extract(json, '$.type') = 'Create'
               AND COALESCE(restricted, 0) = 0) AS n`,
          iri,
        )
        .one().n > 0
    );
  }

  /**
   * The `featured` collection of the actor. It has the addresses of the posts
   * and not their text, because a peer reads each post from its own address.
   */
  #serveFeatured(): Response {
    const items = this.#pinnedPosts();
    return json(200, {
      "@context": AS2_NS,
      id: featuredIri(this.#config!.iris),
      type: "OrderedCollection",
      totalItems: items.length,
      orderedItems: items,
    });
  }

  /**
   * `__client/mute_thread?received_at=…&seq_low=…&source=…` — mute the thread of
   * a held post, or end that with `undo=1`. Known to nobody but the owner.
   */
  #clientMuteThread(request: Request): Response {
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const url = new URL(request.url);
    const post = this.#heldPost(url);
    if (!post) return json(404, { error: "not found" } as JsonValue);
    const path = this.#threadPath(post.iri);
    if (url.searchParams.get("undo") === "1") {
      this.#sql.exec(
        `DELETE FROM muted_thread
           WHERE object IN (SELECT value FROM json_each(?))`,
        JSON.stringify(path),
      );
    } else {
      this.#sql.exec(
        `INSERT OR IGNORE INTO muted_thread (object) VALUES (?)`,
        path.at(-1),
      );
    }
    return json(200, this.#renderClientRow(post.row));
  }

  /**
   * A post and the posts above it in its thread, up to the first one that we
   * know of. That one need not be held.
   */
  #threadPath(iri: string): string[] {
    // Peers choose every `inReplyTo`, so a thread can be a loop.
    const path = new Set<string>();
    let next: string | null = this.#ownActivityPost(iri);
    while (next && !path.has(next) && path.size < MAX_THREAD_DEPTH) {
      path.add(next);
      const parent = parentIri(this.#resolveLocalObject(next)?.object);
      next = parent && this.#ownActivityPost(parent);
    }
    return [...path];
  }

  /**
   * The post of the owner's activity with this id, or the address as it is. Peers
   * can name the `Create` of a post in place of the post.
   */
  #ownActivityPost(iri: string): string {
    const row = this.#outboxRow(iri);
    return (
      (row && objectId((JSON.parse(row.json) as ActivityObject).object)) || iri
    );
  }

  /** Whether the owner muted the thread that this post is in. */
  #isThreadMuted(iri: string): boolean {
    const isMuted = (where: string, ...args: string[]): boolean =>
      this.#sql
        .exec<{ n: number }>(
          `SELECT EXISTS (SELECT 1 FROM muted_thread WHERE ${where}) AS n`,
          ...args,
        )
        .one().n > 0;
    // Most owners mute none, and this runs for each post in a list.
    return (
      isMuted("1") &&
      isMuted(
        `object IN (SELECT value FROM json_each(?))`,
        JSON.stringify(this.#threadPath(iri)),
      )
    );
  }

  /** What the owner did with the post of an activity. */
  #clientViewer(activity: JsonValue): {
    liked: boolean;
    boosted: boolean;
    bookmarked: boolean;
    pinned: boolean;
    muted: boolean;
    pollVotes: string[];
  } {
    const iri = objectId((activity as Record<string, JsonValue>).object) ?? "";
    const kinds = this.#sql
      .exec<{ kind: string }>(
        `SELECT kind FROM client_interaction WHERE object = ?`,
        iri,
      )
      .toArray()
      .map(({ kind }) => kind);
    return {
      liked: kinds.includes("Like"),
      boosted: kinds.includes("Announce"),
      bookmarked: kinds.includes("Bookmark"),
      pinned: kinds.includes("Pin"),
      muted: this.#isThreadMuted(iri),
      pollVotes: this.#polls.choices(iri, this.#iris().id),
    };
  }

  /**
   * `__client/mute?actor=…&duration=<s>&notifications=0|1` — mute an account,
   * or end it with `undo=1`. Known to nobody but the owner.
   */
  #clientMute(request: Request): Response {
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const { searchParams } = new URL(request.url);
    const actor = searchParams.get("actor") ?? "";
    if (!isSafeTarget(actor) || actor === this.#config!.iris.id) {
      return json(404, { error: "not found" } as JsonValue);
    }
    // Also forgets the mutes that ended.
    this.#sql.exec(
      `DELETE FROM muted WHERE until <= ? OR (actor = ? AND ?)`,
      Date.now(),
      actor,
      searchParams.get("undo") === "1" ? 1 : 0,
    );
    if (searchParams.get("undo") !== "1") {
      const duration = Number(searchParams.get("duration")) || 0;
      this.#sql.exec(
        `INSERT INTO muted (actor, notifications, until) VALUES (?, ?, ?)
           ON CONFLICT(actor) DO UPDATE SET
             notifications = excluded.notifications, until = excluded.until`,
        actor,
        searchParams.get("notifications") === "0" ? 0 : 1,
        duration > 0 ? Date.now() + duration * 1000 : null,
      );
    }
    return json(200, this.#relationship(actor));
  }

  /**
   * `__client/hidden?kind=blocked|muted&limit=…` — the accounts that the owner
   * blocked or muted, the latest first, with the cursors of
   * `__client/interacted`.
   */
  #clientHidden(request: Request): Response {
    const { searchParams } = new URL(request.url);
    const source =
      searchParams.get("kind") === "muted"
        ? `(SELECT rowid AS seq, actor, until FROM muted
              WHERE until IS NULL OR until > ${Date.now()})`
        : `(SELECT rowid AS seq, actor, NULL AS until FROM blocked)`;
    const rows = this.#cursorPage<{ actor: string; until: number | null }>(
      source,
      searchParams,
    );
    return json(200, {
      items: rows.map(({ actor, until }) => ({
        profile: this.#actorProfile(actor),
        until,
      })),
      first: rows[0]?.seq ?? null,
      last: rows.at(-1)?.seq ?? null,
    } as unknown as JsonValue);
  }

  /**
   * `__client/server_blocks?limit=…` — the servers that the owner blocked, the
   * latest first, with the cursors of `__client/interacted`. With `host`, `POST`
   * blocks one and `DELETE` ends that.
   */
  async #clientServerBlocks(request: Request): Promise<Response> {
    const { searchParams } = new URL(request.url);
    if (request.method === "GET") {
      const rows = this.#cursorPage<{ host: string }>(
        "blocked_server",
        searchParams,
      );
      return json(200, {
        items: rows.map(({ host }) => host),
        first: rows[0]?.seq ?? null,
        last: rows.at(-1)?.seq ?? null,
      });
    }
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const host = searchParams.get("host") ?? "";
    if (request.method === "DELETE") {
      this.#serverBlocks.delete(host);
      return json(200, {});
    }
    if (host === serverOf(this.#config!.iris.id)) {
      return text(422, "Validation failed: Domain is your own server");
    }
    if (this.#serverBlocks.add(host)) {
      this.#endFollowsWith(host);
      await this.#armAlarm();
    }
    return json(200, {});
  }

  /**
   * End the follows with each account of a server in both directions, and the
   * requests. As in Mastodon, each account gets the `Reject` or the `Undo` of its
   * own follow, and nothing says that its server is blocked. None of it is in the
   * public outbox, like a `Block`.
   */
  #endFollowsWith(host: string): void {
    const { iris } = this.#config!;
    const onServer = (table: "followers" | "following"): string[] =>
      this.#sql
        .exec<{ actor: string }>(`SELECT actor FROM ${table}`)
        .toArray()
        .flatMap(({ actor }) => (serverOf(actor) === host ? [actor] : []));
    for (const actor of onServer("followers")) {
      this.#routeFollowerControl(
        {
          "@context": AS2_NS,
          type: "Reject",
          actor: iris.id,
          object: { type: "Follow", actor },
        },
        true,
      );
    }
    for (const object of onServer("following")) this.#endFollow(object, true);
    this.#exchange.part((actor) => serverOf(actor) === host);
  }

  /**
   * `__client/note?actor=…` — keep the owner's note about an account, the body
   * of the request; an empty one deletes it. Known to nobody but the owner.
   */
  async #clientNote(request: Request): Promise<Response> {
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const actor = new URL(request.url).searchParams.get("actor") ?? "";
    if (!isSafeTarget(actor) || actor === this.#config!.iris.id) {
      return json(404, { error: "not found" } as JsonValue);
    }
    const note = await request.text();
    if (note) {
      this.#sql.exec(
        `INSERT INTO account_note (actor, note) VALUES (?, ?)
           ON CONFLICT(actor) DO UPDATE SET note = excluded.note`,
        actor,
        note,
      );
    } else {
      this.#sql.exec(`DELETE FROM account_note WHERE actor = ?`, actor);
    }
    return json(200, this.#relationship(actor));
  }

  /**
   * `POST __client/report` — keep the owner's report about an account, and with
   * `forward`, send it as a `Flag` to the account's own inbox. Nobody else may
   * know of it, so it is never in the outbox. The alarm deletes the row after
   * `reportRetentionDays`.
   */
  async #clientReport(request: Request): Promise<Response> {
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const { iris } = this.#config!;
    const { actor, posts, comment, category, forward } =
      (await request.json()) as {
        actor: string;
        posts: string[];
        comment: string;
        category: string;
        forward: boolean;
      };
    if (!isSafeTarget(actor) || actor === iris.id) {
      return json(404, { error: "not found" } as JsonValue);
    }
    const createdAt = Date.now();
    const { id } = this.#sql
      .exec<{ id: number }>(
        `INSERT INTO client_report
           (actor, posts, comment, category, forwarded, created_at, next_at)
           VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        actor,
        JSON.stringify(posts),
        comment,
        category,
        forward ? 1 : 0,
        createdAt,
        // As long as a resolved report of someone else.
        createdAt +
          this.#deliveryPolicy("reportRetentionMs", 30 * 24 * 60 * 60 * 1000),
      )
      .one();
    if (forward) {
      // Mastodon's own form, which other servers read: with no `to`, and the
      // account first. So only the inbox says whom it is for.
      this.#enqueueBlindDelivery(
        actor,
        JSON.stringify({
          "@context": AS2_NS,
          id: `${iris.id}#reports/${crypto.randomUUID()}`,
          type: "Flag",
          actor: iris.id,
          content: comment,
          object: [actor, ...posts],
        }),
      );
    }
    await this.#armAlarm();
    return json(200, { id: String(id), createdAt });
  }

  /**
   * `__client/follows?kind=followers|following&limit=…` — the accounts that
   * follow the owner, or that the owner follows, the latest first, with the
   * cursors of `__client/interacted`. One that still waits for an answer is in
   * neither.
   */
  #clientFollows(request: Request): Promise<Response> {
    const { searchParams } = new URL(request.url);
    return this.#accountPage(
      this.#cursorPage<{ actor: string }>(
        searchParams.get("kind") === "following"
          ? `(SELECT rowid AS seq, actor FROM following WHERE state = 'accepted')`
          : `(SELECT rowid AS seq, actor FROM followers
                WHERE accepted_at IS NOT NULL)`,
        searchParams,
      ),
    );
  }

  /**
   * The answer for a page of accounts. A profile that is not cached is queued for
   * the alarm.
   */
  async #accountPage(
    rows: readonly { actor: string; seq: number }[],
  ): Promise<Response> {
    let isQueued = false;
    const items = rows.map(({ actor }) => {
      const profile = this.#cachedActorProfile(actor);
      if (profile) return profile;
      if (actor !== this.#config!.iris.id && isSafeTarget(actor)) {
        this.#queueActorProfile(actor);
        isQueued = true;
      }
      return this.#actorProfile(actor);
    });
    if (isQueued) await this.#armAlarm();
    return json(200, {
      items,
      first: rows[0]?.seq ?? null,
      last: rows.at(-1)?.seq ?? null,
    } as unknown as JsonValue);
  }

  /**
   * `__client/remote_list?actor=…&kind=…` — the kept list of another account's
   * followers or followed accounts, and the address of the list in the cached
   * actor document. Each can be `null`. The front door does the reading, so that
   * a slow server does not hold this object.
   */
  #clientRemoteList(request: Request): Response {
    const { searchParams } = new URL(request.url);
    const actor = searchParams.get("actor") ?? "";
    const kind = searchParams.get("kind") ?? "";
    const row = this.#sql
      .exec<{ json: string; read_at: number }>(
        `SELECT json, read_at FROM remote_list WHERE actor = ? AND kind = ?`,
        actor,
        kind,
      )
      .toArray()[0];
    const [cached] = this.#sql
      .exec<{ address: SqlStorageValue }>(
        `SELECT json_extract(json, ?) AS address FROM actor_cache
           WHERE actor = ?`,
        REMOTE_LIST_ADDRESS[kind] ?? "$.followers",
        actor,
      )
      .toArray();
    return json(200, {
      list: row ? (JSON.parse(row.json) as JsonValue) : null,
      isFresh: !!row && row.read_at > Date.now() - REMOTE_LIST_FRESH_MS,
      address: typeof cached?.address === "string" ? cached.address : null,
    });
  }

  /** `POST __client/remote_list` — keep what the front door read of a list. */
  async #keepRemoteList(request: Request): Promise<Response> {
    const { searchParams } = new URL(request.url);
    const body = await request.text();
    const now = Date.now();
    this.#sql.exec(
      `DELETE FROM remote_list WHERE read_at <= ?`,
      now - REMOTE_LIST_KEPT_MS,
    );
    // The profiles that came only from a list go too, or each list that the
    // owner opens would add up to 1000 for good.
    this.#sql.exec(
      `DELETE FROM actor_cache WHERE listed_at <= ?
         AND actor NOT IN (SELECT actor FROM followers
                           UNION ALL SELECT actor FROM following
                           UNION ALL SELECT actor FROM blocked
                           UNION ALL SELECT actor FROM muted)`,
      now - REMOTE_LIST_KEPT_MS,
    );
    // More of the same list keeps its time, so that the list is read again from
    // its start when that is due.
    this.#sql.exec(
      `INSERT INTO remote_list (actor, kind, json, read_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(actor, kind) DO UPDATE SET json = excluded.json,
           read_at = CASE WHEN ? THEN excluded.read_at ELSE read_at END`,
      searchParams.get("actor") ?? "",
      searchParams.get("kind") ?? "",
      body,
      now,
      searchParams.get("restarted") === "1" ? 1 : 0,
    );
    return new Response(null, { status: 204 });
  }

  /** `__client/profiles?actor=…&actor=…` — each cached profile, or `null`. */
  #clientProfiles(request: Request): Response {
    return json(200, {
      items: new URL(request.url).searchParams
        .getAll("actor")
        .map((actor) => this.#cachedActorProfile(actor)),
    } as unknown as JsonValue);
  }

  /**
   * `__client/collections` — the owner's collections, or with `id` one of them,
   * with the profiles of its accounts. With `in=1`, those of others and of the
   * owner that have the owner, and with `uri` one of these. `POST` is a
   * {@link CollectionWrite}.
   */
  async #clientCollections(request: Request): Promise<Response> {
    if (request.method === "POST") return this.#changeCollection(request);
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");
    if (id !== null) {
      const collection = this.#collections.get(id);
      return collection
        ? json(200, this.#ownCollection(collection, true))
        : text(404, "Record not found");
    }
    const uri = searchParams.get("uri");
    const isIn = searchParams.get("in") === "1";
    if (uri === null && !isIn) {
      const all = this.#collections.all();
      return json(200, { items: all.map((each) => this.#ownCollection(each)) });
    }
    const one = uri === null ? undefined : this.#collections.inCollection(uri);
    const rows = isIn
      ? this.#collections.accepted({
          offset: Number(searchParams.get("offset")),
          limit: Number(searchParams.get("limit")),
        })
      : one?.state === "accepted"
        ? [one]
        : [];
    return json(200, {
      items: rows.map(({ collection, curator, doc, createdAt }) => {
        const isOwn = curator === this.#config!.iris.id;
        return {
          createdAt,
          collection: doc,
          curator: isOwn ? null : this.#actorProfile(curator),
          own: isOwn
            ? this.#ownCollection(
                this.#collections.get(collection.split("/").at(-1)!)!,
              )
            : null,
        };
      }),
    } as unknown as JsonValue);
  }

  /** One of the owner's collections, as `mastodon-collections.ts` reads it. */
  #ownCollection(collection: OwnCollection, withProfiles = false): JsonValue {
    const { iris } = this.#config!;
    const items = this.#collections.items(collection.id);
    return {
      ...collection,
      uri: collectionIri(iris, collection.id),
      items: items.map(({ actor, state, createdAt }) => ({
        actor,
        state,
        createdAt,
        profile:
          withProfiles && actor !== iris.id ? this.#actorProfile(actor) : null,
      })),
    } as unknown as JsonValue;
  }

  /** What the owner does with a collection, their own or another one. */
  async #changeCollection(request: Request): Promise<Response> {
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const write = (await request.json()) as CollectionWrite;
    const config = this.#config!;
    if (write.action === "leave") {
      if (!this.#exchange.leave(write.collection)) {
        return text(404, "Record not found");
      }
      await this.#armAlarm();
      return json(200, {});
    }
    if (write.action === "create") {
      const { settings, actors, report } = write;
      const collection = this.#exchange.create(settings, actors);
      if ("refused" in collection) return text(422, collection.message);
      if (this.#kvGet("featuredCollectionsSent") === null) {
        // As for the first pin: a server that read the profile from an older
        // version does not know the list, and ignores the `Add`.
        const sent = await this.#onProfileReport(
          { action: "send", ...report },
          config,
        );
        if (sent.ok) this.#kvPut("featuredCollectionsSent", "1");
      }
      await this.#armAlarm();
      return json(200, this.#ownCollection(collection, true));
    }
    const collection = this.#collections.get(write.id);
    if (!collection) return text(404, "Record not found");
    let answer: JsonValue = {};
    if (write.action === "update") {
      const changed = this.#exchange.update(collection, write.change);
      answer = this.#ownCollection(changed, true);
    } else if (write.action === "delete") {
      this.#exchange.delete(collection);
    } else if (write.action === "remove") {
      if (!this.#exchange.remove(collection.id, write.actor)) {
        return text(404, "Record not found");
      }
    } else {
      const item = this.#exchange.add(collection, write.actor);
      if ("refused" in item) return text(422, item.message);
      answer = { state: item.state, createdAt: item.createdAt };
    }
    await this.#armAlarm();
    return json(200, answer);
  }

  /** Whether the policy that the actor document has permits this curator. */
  async #onFeatureRequest(
    activity: ActivityObject,
    curator: string,
    config: ForwardedConfig,
  ): Promise<void> {
    const isWelcome =
      !config.undiscoverable &&
      (!config.manuallyApprovesFollowers ||
        this.#relationship(curator).followedBy);
    this.#exchange.onRequest(activity, curator, isWelcome);
    await this.#armAlarm();
  }

  /** `false` when the activity is not about a collection of accounts. */
  async #onCollectionChange(activity: ActivityObject): Promise<boolean> {
    if (!this.#exchange.onChange(activity)) return false;
    await this.#armAlarm();
    return true;
  }

  /** Read the collections that have the owner, or ask for them. */
  async #processCollections(): Promise<number> {
    const read = await this.#exchange.process();
    if (read > 0) await this.#armAlarm();
    return read;
  }

  /** The document of a collection, for {@link CollectionExchange}. */
  async #readCollectionDocument(
    address: string,
  ): Promise<Record<string, JsonValue> | null | undefined> {
    if (!isSafeTarget(address)) return null;
    try {
      const { response, url } = await safeFetch(
        fetch,
        address,
        { headers: await this.#signedGetHeaders(address) },
        { allowedSchemes: ["https:"], timeoutMs: OUTBOUND_TIMEOUT_MS },
      );
      if (!response.ok) {
        await response.body?.cancel();
        return response.status === 404 || response.status === 410
          ? null
          : undefined;
      }
      const type = response.headers.get("content-type") ?? "";
      // Not from another server, and not a file that someone uploaded.
      if (
        !sameOrigin(url, address) ||
        !/^application\/(?:activity|ld)\+json\s*(?:;|$)/i.test(type)
      ) {
        await response.body?.cancel();
        return null;
      }
      const body = await readBodyCapped(response, COLLECTION_MAX_BODY_BYTES);
      const document: unknown = body === null ? null : JSON.parse(body);
      return document && typeof document === "object"
        ? (document as Record<string, JsonValue>)
        : null;
    } catch (error) {
      return error instanceof SyntaxError ? null : undefined;
    }
  }

  /**
   * `__client/lists` — the owner's lists: all of them, the one with `id`, or those
   * that have the account `member`. `POST` makes one, and with `id`, `PUT` changes
   * it and `DELETE` deletes it. Nothing is sent to anyone.
   */
  async #clientLists(request: Request): Promise<Response> {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id") ?? "";
    if (request.method === "GET") {
      const member = searchParams.get("member");
      const items = id
        ? [this.#lists.get(id)].filter((list) => list !== null)
        : this.#lists.all(
            member === null ? undefined : this.#addressOf(member),
          );
      return json(200, { items } as unknown as JsonValue);
    }
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    if (request.method === "DELETE") {
      this.#lists.delete(id);
      return json(200, {});
    }
    const settings = (await request.json()) as BackendListSettings;
    const list =
      request.method === "POST"
        ? this.#lists.create(settings)
        : this.#lists.update(id, settings);
    if (!list) return text(404, "Record not found");
    if ("refused" in list) return text(list.refused, list.message);
    return json(200, list as unknown as JsonValue);
  }

  /**
   * `__client/list_members?kind=<list id>&limit=…` — the accounts in a list, the
   * latest first, like `__client/follows`. `POST` with `id=<list id>` adds the
   * actor IRIs in the body, and `DELETE` takes them out.
   */
  async #clientListMembers(request: Request): Promise<Response> {
    const { searchParams } = new URL(request.url);
    if (request.method === "GET") {
      return this.#accountPage(
        this.#cursorPage<{ actor: string }>(
          `(SELECT seq, actor FROM client_list_member WHERE list = ?4)`,
          searchParams,
          searchParams.get("kind") ?? "",
        ),
      );
    }
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const id = searchParams.get("id") ?? "";
    const actors = (await request.json()) as string[];
    const addresses = actors.map((actor) => this.#addressOf(actor));
    if (request.method === "DELETE") {
      this.#lists.remove(id, addresses);
      return json(200, {});
    }
    const isFollowed = (actor: string): boolean => {
      const { following, requested } = this.#relationship(actor);
      return following || requested;
    };
    const refusal: ListRefusal | null =
      this.#lists.get(id) && actors.every(isFollowed)
        ? this.#lists.add(id, addresses)
        : { refused: 404, message: "Record not found" };
    return refusal ? text(refusal.refused, refusal.message) : json(200, {});
  }

  /**
   * Put a post that was just stored in its conversation, when it is direct: it
   * names its readers, and neither the public nor a list of followers. One from
   * another account must name the owner, as for the notification of a mention.
   * What a group relayed is not for the owner alone, so it never gets here.
   */
  #keepDirectPost(
    source: 0 | 1,
    seq: number,
    at: number,
    activity: Readonly<Record<string, JsonValue>> | ActivityObject,
    isOld = false,
  ): void {
    const { type, object } = activity;
    if (type !== "Create" || !POST_SHAPES.includes(objectType(object))) return;
    // The alarm publishes scheduled posts, perhaps with no config.
    const iris = this.#iris();
    const { id: me, followers } = iris;
    const id = objectId(object);
    const author = actorIri(activity.actor);
    if (!id || !author || (author === me) !== (source === 1)) return;
    // As in `#resolveLocalObject`: a peer cannot write under another origin.
    if (source === 0 && !sameOrigin(author, id)) return;

    const record = activity as Record<string, JsonValue>;
    const named = addressingSources(record).flatMap((level) =>
      [...ADDRESSING, "audience" as const].flatMap((field) =>
        audienceValues(level[field]),
      ),
    );
    if (
      named.some(
        (iri) =>
          iri === PUBLIC_AUDIENCE ||
          iri === followers ||
          FOLLOWERS_LIST.test(iri),
      )
    ) {
      return;
    }
    const readers = addressees(record);
    if (source === 1) {
      for (const reader of blindRecipients(record, iris)) {
        readers.add(reader);
      }
      if (readers.size === 0) return;
    } else if (
      !readers.has(me) &&
      this.#classifyClientEntry(activity as ActivityObject) === "timeline"
    ) {
      return;
    }

    const parentOf = (post: JsonValue | undefined): string | null => {
      const parent = parentIri(post);
      return parent && this.#ownActivityPost(parent);
    };
    // As in Mastodon, neither a muted account nor a muted thread asks for a look.
    const isQuiet = () => this.#isHidden(author) || this.#isThreadMuted(id);
    this.#conversations.add(
      {
        object: id,
        parent: parentOf(object),
        author,
        participants: [author, ...readers].filter((iri) => iri !== me),
        source,
        seq,
        at,
        unread: source === 1 || isOld ? false : isQuiet() ? null : true,
      },
      (iri) => parentOf(this.#resolveLocalObject(iri)?.object),
    );
  }

  /**
   * Find the direct posts that an older version stored. Once. All of them count as
   * read, because nothing says which ones the owner read.
   */
  #indexStoredDirectPosts(): void {
    if (this.#directPostsIndexed) return;
    this.#directPostsIndexed = true;
    if (this.#kvGet("directPostsIndexed") !== null) return;
    const { id: me } = this.#config!.iris;
    for (const [source, rows] of [
      [
        0,
        `SELECT seq, received_at AS at, json FROM inbox
           WHERE relayed_by IS NULL AND removed_at IS NULL
             AND ${INBOX_TYPE} = 'Create' AND instr(json, ?) > 0`,
      ],
      [
        1,
        `SELECT seq, published_at AS at, json FROM outbox
           WHERE restricted = 1 AND json_extract(json, '$.type') = 'Create'
             AND instr(json, ?) > 0`,
      ],
    ] as const) {
      // In parts, so that a large inbox is not in memory at once.
      let part: { seq: number; at: number; json: string }[] = [];
      do {
        part = this.#sql
          .exec<{ seq: number; at: number; json: string }>(
            `${rows} AND seq > ? ORDER BY seq LIMIT 200`,
            me,
            part.at(-1)?.seq ?? 0,
          )
          .toArray();
        for (const { seq, at, json } of part) {
          const activity = JSON.parse(json) as ActivityObject;
          if (
            source === 1 &&
            this.#ownPostDeleted(objectId(activity.object) ?? "")
          ) {
            continue;
          }
          this.#keepDirectPost(source, seq, at, activity, true);
        }
      } while (part.length > 0);
    }
    this.#kvPut("directPostsIndexed", "1");
  }

  /**
   * `__client/conversations` — the owner's conversations, the one with the latest
   * post first, with the cursors of `__client/interacted`; here they are status
   * ids. `POST` with `id` marks one as read, and `DELETE` removes it from the
   * list. Nothing is sent to anyone.
   */
  async #clientConversations(request: Request): Promise<Response> {
    const { searchParams } = new URL(request.url);
    if (request.method === "GET") {
      const rows = this.#conversations.list(directQuery(searchParams));
      const items = rows.map((row) => this.#renderConversation(row));
      await this.#armAlarm();
      return json(200, {
        items,
        first: rows[0]?.cursor ?? null,
        last: rows.at(-1)?.cursor ?? null,
      } as unknown as JsonValue);
    }
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const id = Number(searchParams.get("id"));
    const row = this.#conversations.get(id);
    if (!row) return text(404, "Record not found");
    if (request.method === "DELETE") {
      this.#conversations.remove(id);
      return json(200, {});
    }
    this.#conversations.markRead(id);
    return json(200, this.#renderConversation({ ...row, unread: false }));
  }

  /** A profile that is not cached is queued for the alarm. */
  #renderConversation(row: ConversationRow): JsonValue {
    const participants = row.participants
      .slice(0, MAX_SHOWN_PARTICIPANTS)
      .map((actor) => {
        const profile = this.#cachedActorProfile(actor);
        if (!profile && isSafeTarget(actor)) this.#queueActorProfile(actor);
        return profile ?? this.#actorProfile(actor);
      });
    return {
      id: row.id,
      unread: row.unread,
      participants,
      lastPost: this.#renderDirectPost(row),
    } as unknown as JsonValue;
  }

  /**
   * `__client/direct` — the direct posts one by one, newest first, with the
   * cursors of `__client/conversations`.
   */
  #clientDirect(request: Request): Response {
    const { searchParams } = new URL(request.url);
    const rows = this.#conversations.posts(directQuery(searchParams));
    return json(200, {
      items: rows.map((row) => this.#renderDirectPost(row)),
      first: rows[0]?.cursor ?? null,
      last: rows.at(-1)?.cursor ?? null,
    });
  }

  /**
   * A direct post with the text of its last edit, under the id of the row that
   * published it, so that an edit does not change its place. The readers are those
   * of the first version too: an edit must not make the post look public. Only the
   * author's own edits count, and not those of another account on the same server.
   */
  #renderDirectPost({ source, seq }: DirectRow): JsonValue {
    // The triggers of `client_direct` delete its row with the post.
    const row = this.#clientRowBySeq(source, seq)!;
    const activity = JSON.parse(row.json) as Record<string, JsonValue>;
    const object = activity.object as Record<string, JsonValue>;
    const last = this.#resolveLocalObject(
      object.id as string,
      // An edit that a group relayed must not show while it is in doubt.
      this.#trustedRow(),
      actorIri(activity.actor),
    )?.object as Record<string, JsonValue> | null | undefined;
    return this.#renderClientEntry({
      seq,
      receivedAt: row.received_at,
      activity: {
        ...activity,
        object: { ...(last ?? object), to: object.to, cc: object.cc },
      } as unknown as JsonValue,
      relayedBy: null,
      source,
    });
  }

  /** The address under which we follow an account that perhaps moved. */
  #addressOf(actor: string): string {
    return this.#followedAddress(actor) ?? actor;
  }

  /**
   * Whether a list shows a post of one of its members: not a direct one, as in
   * Mastodon, and a reply only when the policy of the list lets it through.
   */
  #isListed(
    list: BackendList,
    activity: ActivityObject,
    isRelayed: boolean,
  ): boolean {
    const readers = [...addressees(activity as Record<string, JsonValue>)];
    // The same test as for the visibility that the app shows.
    if (
      !readers.some(
        (iri) => iri === PUBLIC_AUDIENCE || /\/followers\/?$/.test(iri),
      )
    ) {
      return false;
    }
    const parent = objectId(
      (activity.object as Record<string, JsonValue>).inReplyTo,
    );
    const author = actorIri(activity.actor);
    // What a group relayed is a boost by the group, not a reply.
    if (!parent || !author || isRelayed) return true;
    const { replyTo } = this.#clientResolved(activity as unknown as JsonValue);
    return this.#lists.showsReply(
      list,
      { author, parent, parentAuthor: replyTo?.authorIri },
      this.#config!.iris.id,
    );
  }

  /**
   * One page of `source`, a trusted SQL table or subquery with a `seq`, newest
   * first. `before`, `after` and `next_after` (the oldest page above it) are
   * `seq` cursors.
   */
  #cursorPage<T extends Record<string, SqlStorageValue>>(
    source: string,
    params: URLSearchParams,
    ...bound: (string | number)[]
  ): (T & { seq: number })[] {
    const number = (key: string): number | null =>
      params.has(key) ? Number(params.get(key)) || 0 : null;
    const upward = number("next_after");
    const rows = this.#sql
      .exec<T & { seq: number }>(
        `SELECT * FROM ${source}
           WHERE (?1 IS NULL OR seq < ?1) AND (?2 IS NULL OR seq > ?2)
           ORDER BY seq ${upward === null ? "DESC" : "ASC"} LIMIT ?3`,
        number("before"),
        upward ?? number("after"),
        number("limit") ?? 20,
        ...bound,
      )
      .toArray();
    return upward === null ? rows : rows.reverse();
  }

  /** Keep the hashtags of a post that was just stored in `post_tag`. */
  #indexHashtags(
    source: 0 | 1,
    seq: number,
    at: number,
    { type, object }: Readonly<Record<string, JsonValue>> | ActivityObject,
  ): void {
    if (type !== "Create" && type !== "Update") return;
    let row = { seq, at };
    if (source === 1) {
      // The row that published the post has the hashtags of the last edit.
      const [first] = this.#sql
        .exec<{ seq: number; at: number }>(
          `SELECT seq, published_at AS at FROM outbox
             WHERE json_extract(json, '$.object.id') = ?
               AND json_extract(json, '$.type') IN ('Create', 'Update')
             ORDER BY seq LIMIT 1`,
          objectId(object) ?? "",
        )
        .toArray();
      if (first && first.seq !== seq) {
        this.#sql.exec(
          `DELETE FROM post_tag WHERE source = 1 AND seq = ?`,
          first.seq,
        );
        row = first;
      }
    }
    for (const tag of postHashtags(object)) {
      this.#sql.exec(
        `INSERT OR IGNORE INTO post_tag (source, seq, tag, at)
           VALUES (?, ?, ?, ?)`,
        source,
        row.seq,
        tag,
        row.at,
      );
    }
  }

  /** The inbox row is deleted, so its hashtags go too. */
  #forgetHashtags(seq: number): void {
    this.#sql.exec(`DELETE FROM post_tag WHERE source = 0 AND seq = ?`, seq);
  }

  /** Fill `post_tag` from the posts that an older version stored. Once. */
  #indexStoredHashtags(): void {
    const indexed = this.#kvGet("hashtagsIndexed");
    if (indexed === "2") return;
    // "1" had the hashtags of an edit by the owner under the row of the edit. The
    // hashtags of the inbox are right.
    this.#sql.exec(`DELETE FROM post_tag WHERE source = 1`);
    for (const [source, table, timestamp] of [
      ...(indexed === null ? [[0, "inbox", "received_at"] as const] : []),
      [1, "outbox", "published_at"] as const,
    ]) {
      // In parts, so that a large inbox is not in memory at once.
      let rows: { seq: number; at: number; json: string }[] = [];
      do {
        rows = this.#sql
          .exec<{ seq: number; at: number; json: string }>(
            `SELECT seq, ${timestamp} AS at, json FROM ${table}
               WHERE seq > ?
                 AND (json_extract(json, '$.object.tag') IS NOT NULL
                   OR json_extract(json, '$.type') = 'Update')
               ORDER BY seq LIMIT 200`,
            rows.at(-1)?.seq ?? 0,
          )
          .toArray();
        for (const { seq, at, json } of rows) {
          const activity = JSON.parse(json) as ActivityObject;
          this.#indexHashtags(source, seq, at, activity);
        }
      } while (rows.length > 0);
    }
    this.#kvPut("hashtagsIndexed", "2");
  }

  /**
   * `__client/hashtag?name=…` — whether the owner follows a hashtag, and how
   * much it is used in the posts held here. A `POST` follows it first, or ends
   * that with `undo=1`. Nothing is sent to anyone.
   */
  #clientHashtag(request: Request): Response {
    const { searchParams } = new URL(request.url);
    const name = searchParams.get("name") ?? "";
    const tag = hashtagKey(name);
    if (!tag) return json(404, { error: "not found" } as JsonValue);
    if (request.method === "POST") {
      if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
        return text(403, "Publishing is not enabled");
      }
      if (searchParams.get("undo") === "1") {
        this.#sql.exec(`DELETE FROM followed_tag WHERE tag = ?`, tag);
      } else {
        this.#sql.exec(
          `INSERT OR IGNORE INTO followed_tag (tag, name) VALUES (?, ?)`,
          tag,
          name,
        );
      }
    }
    const [followed] = this.#sql
      .exec<{ name: string }>(
        `SELECT name FROM followed_tag WHERE tag = ?`,
        tag,
      )
      .toArray();
    return json(200, {
      name: followed?.name ?? name,
      following: followed !== undefined,
      featuring: this.#featured.tag(tag) !== undefined,
      history: this.#hashtagHistory(tag),
    });
  }

  /**
   * `__client/followed_tags?limit=…` — the hashtags that the owner follows, the
   * latest first, with the cursors of `__client/interacted`.
   */
  #clientFollowedTags(request: Request): Response {
    const rows = this.#cursorPage<{ tag: string; name: string }>(
      "followed_tag",
      new URL(request.url).searchParams,
    );
    return json(200, {
      items: rows.map(({ tag, name }) => ({
        name,
        following: true,
        featuring: this.#featured.tag(tag) !== undefined,
        history: this.#hashtagHistory(tag),
      })),
      first: rows[0]?.seq ?? null,
      last: rows.at(-1)?.seq ?? null,
    });
  }

  /**
   * `__client/featured_accounts?limit=…` — the accounts on the owner's profile, the
   * latest first, with the cursors of `__client/interacted`. With `actor`, `POST`
   * features one that the owner follows (`422` for another) and `DELETE` ends that;
   * both answer the relationship. Nothing is sent to anyone.
   */
  async #clientFeaturedAccounts(request: Request): Promise<Response> {
    const { searchParams } = new URL(request.url);
    if (request.method === "GET") {
      const rows = this.#cursorPage<{ actor: string }>(
        `(SELECT seq, actor FROM client_featured_account WHERE actor IN
            (SELECT actor FROM following WHERE state = 'accepted'))`,
        searchParams,
      );
      // Anyone can ask for this list, so it queues no request for a profile.
      return json(200, {
        items: rows.map(({ actor }) => this.#actorProfile(actor)),
        first: rows[0]?.seq ?? null,
        last: rows.at(-1)?.seq ?? null,
      } as unknown as JsonValue);
    }
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const actor = searchParams.get("actor") ?? "";
    const address = this.#addressOf(actor);
    if (request.method === "DELETE") {
      this.#featured.removeAccount(address);
    } else {
      if (!this.#relationship(actor).following) {
        return text(422, "The account is not followed");
      }
      this.#featured.addAccount(address);
      if (!this.#cachedActorProfile(address)) {
        this.#queueActorProfile(address);
        await this.#armAlarm();
      }
    }
    return json(200, this.#relationship(actor));
  }

  /**
   * `__client/featured_tags` — the hashtags on the owner's profile, the most used
   * first, or with `suggested=1` those that the owner could feature. `POST` with
   * `name` features one (`422` when there are too many), and `DELETE` with `name`
   * or `id` ends that (`404` when it is not there). Nothing is sent to anyone.
   */
  #clientFeaturedTags(request: Request): Response {
    const { searchParams } = new URL(request.url);
    if (request.method === "GET") {
      const items =
        searchParams.get("suggested") === "1"
          ? this.#suggestedHashtags()
          : this.#featured
              .tags()
              .map((row) => this.#featuredTag(row))
              .sort((a, b) => b.posts - a.posts);
      return json(200, { items } as unknown as JsonValue);
    }
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const name = searchParams.get("name") ?? "";
    if (request.method === "POST") {
      const row = hashtagKey(name) ? this.#featured.addTag(name) : null;
      return row
        ? json(200, this.#featuredTag(row) as unknown as JsonValue)
        : text(422, "Too many featured hashtags");
    }
    const id = searchParams.get("id");
    const row =
      id === null
        ? this.#featured.tag(name)
        : this.#featured.tags().find((each) => String(each.id) === id);
    if (!row) return text(404, "Record not found");
    this.#featured.removeTag(row);
    return json(200, {});
  }

  /** A featured hashtag, with its use in the owner's public posts. */
  #featuredTag({ id, tag, name }: FeaturedTagRow): BackendFeaturedHashtag {
    const { version } = this.#sql
      .exec<{ version: number }>(
        `SELECT COALESCE(MAX(seq), 0) AS version FROM outbox`,
      )
      .one();
    if (version !== this.#featuredUse.version) {
      this.#featuredUse = { version, isPublic: new Map(), byTag: new Map() };
    }
    const { isPublic, byTag } = this.#featuredUse;
    let use = byTag.get(tag);
    if (!use) {
      // One post can have more than one of the hashtags.
      const rows = this.#sql
        .exec<{ seq: number; at: number }>(
          `SELECT seq, at FROM post_tag WHERE tag = ? AND source = 1
             ORDER BY at DESC, seq DESC LIMIT ?`,
          tag,
          MAX_COUNTED_POSTS,
        )
        .toArray()
        .filter(({ seq }) => {
          const known = isPublic.get(seq) ?? this.#isPublicOwnRow(seq);
          isPublic.set(seq, known);
          return known;
        });
      use = { posts: rows.length, lastPostAt: rows[0]?.at };
      byTag.set(tag, use);
    }
    return { id: String(id), name, ...use };
  }

  /** Whether an outbox row published a post that is public now. */
  #isPublicOwnRow(seq: number): boolean {
    const [row] = this.#sql
      .exec<{ json: string }>(`SELECT json FROM outbox WHERE seq = ?`, seq)
      .toArray();
    return (
      !!row &&
      this.#publicPost(
        { source: 1, seq },
        JSON.parse(row.json) as ActivityObject,
      ) !== null
    );
  }

  /**
   * As in Mastodon, the hashtags that more than one post of the owner has, from the
   * last year. Those that nobody would find in a public post are left out.
   */
  #suggestedHashtags(): BackendHashtag[] {
    const uses = new Map<string, { name: string; posts: number }>();
    const rows = this.#sql
      .exec<{ seq: number; json: string }>(
        `SELECT seq, json FROM outbox
           WHERE seq IN (SELECT seq FROM post_tag WHERE source = 1 AND at >= ?)
           ORDER BY published_at DESC, seq DESC LIMIT ?`,
        Date.now() - SUGGESTED_TAG_AGE_MS,
        MAX_COUNTED_POSTS,
      )
      .toArray();
    for (const { seq, json } of rows) {
      const activity = JSON.parse(json) as ActivityObject;
      const post = this.#publicPost({ source: 1, seq }, activity);
      for (const [tag, name] of hashtagNames(post?.object)) {
        const use = uses.get(tag);
        // The latest spelling.
        uses.set(tag, {
          name: use?.name ?? name,
          posts: (use?.posts ?? 0) + 1,
        });
      }
    }
    return [...uses]
      .filter(([tag, { posts }]) => posts > 1 && !this.#featured.tag(tag))
      .sort(([, a], [, b]) => b.posts - a.posts)
      .slice(0, MAX_SUGGESTED_TAGS)
      .map(([tag, { name }]) => ({
        name,
        following:
          this.#sql
            .exec(`SELECT 1 FROM followed_tag WHERE tag = ?`, tag)
            .toArray().length > 0,
        featuring: false,
        history: this.#hashtagHistory(tag),
      }));
  }

  /**
   * How many posts in the hashtag's timeline each of the last days (UTC) has,
   * and from how many accounts, today first.
   */
  #hashtagHistory(
    tag: string,
  ): { day: number; uses: number; accounts: number }[] {
    const today = Math.floor(Date.now() / DAY_MS);
    const days = Array.from({ length: HASHTAG_HISTORY_DAYS }, () => ({
      uses: 0,
      accounts: new Set<string | undefined>(),
    }));
    const since = (today - HASHTAG_HISTORY_DAYS + 1) * DAY_MS;
    // One row at a time: all of them can be too much for the memory.
    const rows = this.#sql.exec<ClientRow & Record<string, SqlStorageValue>>(
      `SELECT * FROM (
           SELECT 0 AS source, seq, json, received_at, relayed_by FROM inbox
             WHERE seq IN (SELECT seq FROM post_tag
                             WHERE tag = ?1 AND source = 0 AND at >= ?2)
               AND ${this.#trustedRow()}
           UNION ALL
           SELECT 1 AS source, seq, json, published_at AS received_at,
                  NULL AS relayed_by FROM outbox
             WHERE seq IN (SELECT seq FROM post_tag
                             WHERE tag = ?1 AND source = 1 AND at >= ?2))
           ORDER BY received_at DESC LIMIT ?3`,
      tag,
      since,
      MAX_COUNTED_POSTS,
    );
    for (const row of rows) {
      const activity = JSON.parse(row.json) as ActivityObject;
      const author = actorIri(activity.actor);
      const day = days[today - Math.floor(row.received_at / DAY_MS)];
      if (
        !day ||
        this.#isHidden(author ?? null) ||
        this.#isHidden(row.relayed_by) ||
        !this.#publicPost(row, activity)
      ) {
        continue;
      }
      day.uses += 1;
      day.accounts.add(author);
    }
    return days.map(({ uses, accounts }, ago) => ({
      day: (today - ago) * (DAY_MS / 1000),
      uses,
      accounts: accounts.size,
    }));
  }

  /**
   * The activity of a stored row, when the row has a public post as its author
   * published it last, and `null` for all others: an unlisted, followers-only or
   * direct post, a version that an edit replaced, a deleted post of the owner,
   * and a copy that claims another server's id. Only what passes here may show
   * in a public or hashtag timeline.
   */
  #publicPost(
    { source, seq }: { readonly source: 0 | 1; readonly seq: number },
    activity: ActivityObject,
  ): ActivityObject | null {
    if (activity.type !== "Create" && activity.type !== "Update") return null;
    const id = objectId(activity.object);
    if (!id || !POST_SHAPES.includes(objectType(activity.object))) return null;
    if (source === 1) {
      const post = this.#ownPostOfRow(seq, activity);
      // Also when only an edit says who can read the post.
      const { to, cc } = (post?.object ?? {}) as Record<string, JsonValue>;
      const current = { ...post, to, cc } as Record<string, JsonValue>;
      return post && isListedPublicly(current) ? post : null;
    }
    if (!isListedPublicly(activity as Record<string, JsonValue>)) return null;
    return this.#isLastVersion(seq, activity) ? activity : null;
  }

  /** Whether no later inbox row has an edit of the post that this one has. */
  #isLastVersion(seq: number, { object }: ActivityObject): boolean {
    // An edit that a group relayed must not hide the post while it is in doubt.
    const held = this.#resolveLocalObject(
      objectId(object) ?? "",
      this.#trustedRow(),
    );
    return held?.source === 0 && held.seq === seq;
  }

  /**
   * SQL for the inbox rows that a public list can show. When the owner turned the
   * check of relayed posts off, they stay `pending`, and the owner trusts them.
   */
  #trustedRow(): string {
    return this.#verifyMode() === "off" ? READABLE_ROW : CONFIRMED_ROW;
  }

  /** The owner's mute of an account, or `undefined` when there is none now. */
  #muteOf(actor: string): { notifications: number } | undefined {
    return this.#sql
      .exec<{ notifications: number }>(
        `SELECT notifications FROM muted
           WHERE actor = ? AND (until IS NULL OR until > ?)`,
        actor,
        Date.now(),
      )
      .toArray()[0];
  }

  /** Whether the owner's app leaves out what this account wrote. */
  #isHidden(actor: string | null): boolean {
    return !!actor && (this.#isBlocked(actor) || !!this.#muteOf(actor));
  }

  /**
   * `__client/handles?handle=user@host&…` — the actors that we already know
   * under these handles, from their cached documents. A handle that fits no
   * actor, or more than one, is left out: the caller asks its server.
   */
  #clientHandles(request: Request): Response {
    const items = new URL(request.url).searchParams
      .getAll("handle")
      .flatMap((handle) => {
        const [user, host] = handle.toLowerCase().split("@");
        const rows = this.#sql
          .exec<{ actor: string; url: string | number | null }>(
            `SELECT actor, json_extract(json, '$.url') AS url FROM actor_cache
               WHERE instr(actor, ?) = 1
                 AND lower(json_extract(json, '$.preferredUsername')) = ?`,
            `https://${host}/`,
            user,
          )
          .toArray();
        const [row] = rows;
        if (!row || rows.length > 1) return [];
        const url =
          typeof row.url === "string" ? safeProfileUrl(row.url) : undefined;
        return [{ handle, actor: row.actor, url: url ?? row.actor }];
      });
    return json(200, { items });
  }

  /**
   * Wrap a bare object in a `Create`, assign ids/audience, and timestamp it.
   * A caller-supplied `published` (already validated by `#publish`) is
   * preserved instead of stamped to `now` — the backfill seam (#451).
   */
  #asOutboxActivity(
    input: ActivityObject,
    iris: ActorIris,
  ): Record<string, JsonValue> {
    const isActivity =
      typeof input.type === "string" &&
      [
        "Create",
        "Update",
        "Delete",
        "Announce",
        "Like",
        "Dislike",
        "Follow",
        "Undo",
        // Follower control (#447): these are activities in their own right —
        // wrapping one in a `Create` would publish "the owner created a Block
        // object" instead of performing the block.
        "Block",
        "Reject",
        // Owner admin (#473): confirm a pending follower / Group moderation —
        // same reasoning as Block/Reject above.
        "Accept",
        "Remove",
        // Owner report review (#489): resolve/dismiss a Flag — same
        // reasoning again.
        "Ignore",
      ].includes(input.type);
    const published = isValidPublished(input.published)
      ? new Date(input.published).toISOString()
      : new Date().toISOString();
    const activityId = `${iris.outbox}/${crypto.randomUUID()}`;

    if (isActivity) {
      // Per ActivityPub §6 / §3.1 the SERVER assigns the activity `id`; a
      // client-supplied `id` is ignored/overwritten so a peer cannot dictate
      // our IRI space (matching the bare-object wrap path below).
      return {
        "@context": "https://www.w3.org/ns/activitystreams",
        ...(input as Record<string, JsonValue>),
        id: activityId,
        actor: iris.id,
        published,
      };
    }
    // A bare object: wrap it in a Create addressed to the public + followers
    // — unless it has addressing of its own, visible or blind, in which case
    // defaulting to public would silently publish a restricted post (#496):
    // its fields are hoisted onto the wrapper and the public defaults are
    // withheld.
    const addressed = ADDRESSING.some((field) => {
      const value = input[field];
      return Array.isArray(value) ? value.length > 0 : value !== undefined;
    });
    const addressing: Record<string, JsonValue> = addressed
      ? {
          to: (input.to ?? []) as JsonValue,
          cc: (input.cc ?? []) as JsonValue,
          ...(input.bto !== undefined && { bto: input.bto as JsonValue }),
          ...(input.bcc !== undefined && { bcc: input.bcc as JsonValue }),
        }
      : { to: [PUBLIC_AUDIENCE], cc: [iris.followers] };
    return {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: activityId,
      type: "Create",
      actor: iris.id,
      published,
      ...addressing,
      object: {
        ...(input as Record<string, JsonValue>),
        id: typeof input.id === "string" ? input.id : `${activityId}/object`,
        attributedTo: iris.id,
        published,
      },
    };
  }

  // -- collections -----------------------------------------------------------

  /**
   * Dereference an outbox activity, or the object a `Create` in it carried,
   * by IRI. Restricted (blind-addressed) rows are never served or applied,
   * and served copies drop blind addressing. An object the owner has since
   * `Delete`d answers `410` with a `Tombstone`; the owner's `Update`s to it
   * are merged in order (AP §6.3: partial), in the `Create` too. A browser
   * asking for an object that has a human-facing `url` (POSSE: the original
   * post) is redirected there, so every answer varies on `Accept`.
   */
  #serveOutboxItem(iri: string, accept: string | null): Response {
    const vary = { vary: "accept" };
    const rows = (where: string, ...args: string[]) =>
      this.#sql
        .exec<{ json: string }>(
          `SELECT json FROM outbox WHERE ${where} AND COALESCE(restricted, 0) = 0
             ORDER BY published_at ASC, seq ASC`,
          ...args,
        )
        .toArray()
        .map((row) => JSON.parse(row.json) as Record<string, JsonValue>);
    // The lookups below are served by idx_outbox_object_id and, for a
    // `Delete` naming its object by bare IRI, idx_outbox_delete_object.
    const [activity] = [
      ...rows(`id = ?`, iri),
      ...rows(
        `json_extract(json, '$.object.id') = ? AND json_extract(json, '$.type') = 'Create'`,
        iri,
      ),
    ];
    if (!activity) {
      return new Response("Not Found", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8", ...vary },
      });
    }
    const embedded = activity.object;
    const object =
      (activity.type === "Create" || activity.type === "Update") &&
      embedded &&
      typeof embedded === "object" &&
      !Array.isArray(embedded) &&
      typeof (embedded as Record<string, JsonValue>).id === "string"
        ? (embedded as Record<string, JsonValue>)
        : undefined;
    const wantsObject = activity.id !== iri;

    if (object) {
      const objectIri = object.id as string;
      const deleted = [
        ...rows(
          `json_extract(json, '$.object.id') = ? AND json_extract(json, '$.type') = 'Delete'`,
          objectIri,
        ),
        ...rows(
          `json_extract(json, '$.type') = 'Delete' AND json_extract(json, '$.object') = ?`,
          objectIri,
        ),
      ][0];
      if (deleted) {
        return json(
          410,
          {
            "@context": "https://www.w3.org/ns/activitystreams",
            id: iri,
            type: "Tombstone",
            ...(wantsObject && typeof object.type === "string"
              ? { formerType: object.type }
              : {}),
            ...(typeof deleted.published === "string"
              ? { deleted: deleted.published }
              : {}),
          },
          vary,
        );
      }
      let current = object;
      // An edit shows its own text, and the post that of its last edit.
      const updates = activity.type === "Create";
      for (const update of !updates
        ? []
        : rows(
            `json_extract(json, '$.object.id') = ? AND json_extract(json, '$.type') = 'Update'`,
            objectIri,
          )) {
        const fields = update.object;
        if (fields && typeof fields === "object" && !Array.isArray(fields)) {
          current = {
            ...current,
            ...(fields as Record<string, JsonValue>),
            id: objectIri,
          };
        }
      }
      activity.object = current;
    }
    const served = withoutBlindAddressing(activity);
    if (!wantsObject) return json(200, served, vary);
    const current = served.object as Record<string, JsonValue>;
    if (!wantsActivityJson(accept) && typeof current.url === "string") {
      return new Response(null, {
        status: 302,
        headers: { location: current.url, ...vary },
      });
    }
    return json(
      200,
      {
        "@context":
          activity["@context"] ?? "https://www.w3.org/ns/activitystreams",
        ...current,
      },
      vary,
    );
  }

  #serveCollection(
    request: Request,
    collectionId: string,
    kind: "followers" | "following" | "outbox",
  ): Response {
    const config = this.#config!;
    const total = this.#count(kind);
    const url = new URL(request.url);
    const pageParam = url.searchParams.get("page");
    if (pageParam === null) {
      return json(200, buildCollection(collectionId, total, config.pageSize));
    }
    const page = Math.max(1, Number.parseInt(pageParam, 10) || 1);
    const items = this.#pageItems(kind, page, config.pageSize);
    return json(
      200,
      buildCollectionPage(collectionId, page, config.pageSize, total, items),
    );
  }

  /** Pending followers (accepted_at IS NULL), oldest request first. */
  #pendingFollowers(): { actor: string; added_at: number }[] {
    return this.#sql
      .exec<{
        actor: string;
        added_at: number;
      }>(
        `SELECT actor, added_at FROM followers WHERE accepted_at IS NULL ORDER BY added_at ASC`,
      )
      .toArray();
  }

  /**
   * Pending follow requests (#473): followers awaiting the owner's `Accept`.
   * Unpaged flat JSON, like `#listBlocked` — this list is small, and capping
   * it would silently hide requests from the only view of them there is.
   * Raw storage shape (snake_case, epoch ms): this backs only the
   * internal-marker-gated `__client/follow_requests` route, whose sole
   * consumer (`mastodon-api.ts`'s `followRequests()`) already remaps it to
   * the `BackendFollowRequest` contract's `addedAt: number`.
   */
  #listFollowRequests(): Response {
    const items = this.#pendingFollowers();
    return json(200, { items, total: items.length } as unknown as JsonValue);
  }

  /**
   * Pending follow requests (#487), normalized like `#listBlocked` —
   * camelCase `addedAt` as an ISO string — because this backs the
   * bearer-gated *public* `/follow_requests` route: unlike `__client/*`,
   * its response shape is an external wire contract, not an internal-only
   * payload whose raw column names only `mastodon-api.ts` ever sees.
   */
  #listPendingFollowers(): Response {
    const items = this.#pendingFollowers().map(
      (row) =>
        ({
          actor: row.actor,
          addedAt: new Date(row.added_at).toISOString(),
        }) as JsonValue,
    );
    return json(200, { items, total: items.length });
  }

  /**
   * The owner's follows that are not accepted (#646), newest first, for the
   * bearer-gated `GET <actor>/following/pending`. Flat unpaged JSON like
   * `#listBlocked`: only a follow that the owner sent can put a row here.
   *
   * - `pending`: delivered, and the peer has not answered.
   * - `undelivered`: not delivered. `retrying` tells whether one is queued.
   * - `rejected`: the peer sent a `Reject`, kept for REJECTED_FOLLOW_TTL_MS.
   * - `unknown`: sent before the result was stored. A row that is still queued
   *   or never got an inbox was not delivered, so that one reads `undelivered`.
   */
  #listUnacceptedFollows(): Response {
    const iso = (at: number | null) =>
      at === null ? null : new Date(at).toISOString();
    const queued = this.#queuedFollows();
    const items = this.#sql
      .exec<{
        actor: string;
        state: string;
        added_at: number;
        tried_at: number | null;
        try_status: number | null;
        rejected_at: number | null;
      }>(
        `SELECT actor,
                CASE WHEN delivery = 'delivered' THEN 'pending'
                     WHEN delivery IS NULL AND inbox IS NOT NULL THEN 'unknown'
                     ELSE 'undelivered' END AS state,
                added_at, tried_at, try_status, NULL AS rejected_at
           FROM following WHERE state = 'pending'
         UNION ALL
         SELECT actor, 'rejected', added_at, tried_at, try_status, rejected_at
           FROM rejected_follow
         ORDER BY added_at DESC, actor`,
      )
      .toArray()
      .map((row) => {
        const retrying =
          (row.state === "undelivered" || row.state === "unknown") &&
          queued.has(row.actor);
        return {
          actor: row.actor,
          state: retrying ? "undelivered" : row.state,
          addedAt: iso(row.added_at),
          lastTriedAt: iso(row.tried_at),
          lastStatus: row.try_status,
          retrying,
          rejectedAt: iso(row.rejected_at),
        } as JsonValue;
      });
    return json(200, { items, total: items.length });
  }

  /**
   * The owner's blocklist, newest block first, as flat JSON (`{ items, total }`)
   * rather than an AS2 collection — nothing federates it, and an AS2 envelope
   * would invite exactly that. Unpaged: a personal blocklist is small, and
   * capping it would silently hide blocks from the only view of them there is.
   */
  #listBlocked(): Response {
    const items = this.#sql
      .exec<{
        actor: string;
        blocked_at: number;
      }>(`SELECT actor, blocked_at FROM blocked ORDER BY blocked_at DESC`)
      .toArray()
      .map(
        (row) =>
          ({
            actor: row.actor,
            blockedAt: new Date(row.blocked_at).toISOString(),
          }) as JsonValue,
      );
    return json(200, { items, total: items.length });
  }

  /**
   * Open (unresolved) inbound reports, newest first, for the owner-facing
   * `GET <actor>/reports` route (#489). Unlike `/blocked`/`/follow_requests`
   * — unpaged, because a personal blocklist/approval-queue stays small —
   * this is page/pageSize-paginated like `#listInbox`: reports arrive from
   * arbitrary peers, and a hostile one could flood them. Returns the raw AS2
   * `Flag` JSON (matching `#listInbox`'s shape) so the owner sees the
   * reporter, the reported target, and the free-text reason in full.
   */
  #listReports(request: Request): Response {
    const config = this.#config!;
    const url = new URL(request.url);
    const page = Math.max(
      1,
      Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1,
    );
    const requestedPageSize = Number.parseInt(
      url.searchParams.get("pageSize") ?? "",
      10,
    );
    const pageSize =
      Number.isFinite(requestedPageSize) && requestedPageSize > 0
        ? Math.min(requestedPageSize, config.pageSize)
        : config.pageSize;
    const offset = (page - 1) * pageSize;

    const total = this.#sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM inbox WHERE type = 'Flag' AND resolved_at IS NULL`,
      )
      .one().n;
    const items = this.#sql
      .exec<{ json: string }>(
        `SELECT json FROM inbox WHERE type = 'Flag' AND resolved_at IS NULL
           ORDER BY seq DESC LIMIT ? OFFSET ?`,
        pageSize,
        offset,
      )
      .toArray()
      .map((row) => JSON.parse(row.json) as JsonValue);
    return json(200, { items, total, page, pageSize } as JsonValue);
  }

  #count(kind: "followers" | "following" | "outbox"): number {
    const table =
      kind === "outbox"
        ? "outbox"
        : kind === "followers"
          ? "followers"
          : "following";
    const where =
      kind === "following"
        ? " WHERE state = 'accepted'"
        : kind === "outbox"
          ? ` WHERE ${PUBLIC_OUTBOX}`
          : " WHERE accepted_at IS NOT NULL";
    return this.#sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} o${where}`)
      .one().n;
  }

  /** The owner's public posts, without the other activities in the outbox. */
  #countPosts(): number {
    return this.#sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM outbox o
           WHERE json_extract(o.json, '$.type') = 'Create' AND ${PUBLIC_OUTBOX}`,
      )
      .one().n;
  }

  /** {@link #countPosts} for each week (7 days) from `since`, oldest first. */
  #clientWeeklyPosts(since: number): Response {
    const weeks: number[] = [];
    for (const { week, n } of this.#sql.exec<{ week: number; n: number }>(
      `SELECT CAST((o.published_at - ?1) / 604800000 AS INTEGER) AS week,
              COUNT(*) AS n
         FROM outbox o
        WHERE o.published_at >= ?1 AND o.published_at <= ?2
          AND json_extract(o.json, '$.type') = 'Create' AND ${PUBLIC_OUTBOX}
        GROUP BY week ORDER BY week`,
      since,
      Date.now(),
    )) {
      while (weeks.length < week) weeks.push(0);
      weeks.push(n);
    }
    return json(200, weeks);
  }

  #pageItems(
    kind: "followers" | "following" | "outbox",
    page: number,
    pageSize: number,
  ): JsonValue[] {
    const offset = (page - 1) * pageSize;
    if (kind === "outbox") {
      // A public row that carried `bto` is served without it — blind addressing is delivery-only (AP §6.1).
      return this.#sql
        .exec<{ json: string }>(
          `SELECT json FROM outbox o WHERE ${PUBLIC_OUTBOX}
             ORDER BY published_at DESC, seq DESC LIMIT ? OFFSET ?`,
          pageSize,
          offset,
        )
        .toArray()
        .map(
          (row) =>
            withoutBlindAddressing(
              JSON.parse(row.json) as Record<string, JsonValue>,
            ) as JsonValue,
        );
    }
    const table = kind === "followers" ? "followers" : "following";
    // Who waits for the owner's approval is not a follower, and not public.
    const where =
      kind === "following"
        ? " WHERE state = 'accepted'"
        : " WHERE accepted_at IS NOT NULL";
    return this.#sql
      .exec<{ actor: string }>(
        `SELECT actor FROM ${table}${where} ORDER BY added_at DESC LIMIT ? OFFSET ?`,
        pageSize,
        offset,
      )
      .toArray()
      .map((row) => row.actor as JsonValue);
  }

  /**
   * List received inbox activities, newest first, for the owner-only
   * `activitypub_list_inbox` MCP tool. Page-based like {@link #serveCollection},
   * but returns a flat `{ items, total }` listing rather than an AS2
   * `OrderedCollectionPage` envelope — there is no ActivityPub-federated reader
   * of this route, only the composing Worker's own MCP tool contribution.
   */
  #listInbox(request: Request): Response {
    const config = this.#config!;
    const url = new URL(request.url);
    const page = Math.max(
      1,
      Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1,
    );
    const requestedPageSize = Number.parseInt(
      url.searchParams.get("pageSize") ?? "",
      10,
    );
    const pageSize =
      Number.isFinite(requestedPageSize) && requestedPageSize > 0
        ? Math.min(requestedPageSize, config.pageSize)
        : config.pageSize;
    const offset = (page - 1) * pageSize;

    // A moderator-tombstoned row (#376 remove-post) is excluded: the whole
    // point of `removed_at` is that a removed community post stops
    // surfacing through this actor's own reads, not just through the
    // `Undo(Announce)` fanned out to peers.
    const total = this.#sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM inbox WHERE removed_at IS NULL`,
      )
      .one().n;
    const items = this.#sql
      .exec<{ json: string }>(
        `SELECT json FROM inbox WHERE removed_at IS NULL
           ORDER BY seq DESC LIMIT ? OFFSET ?`,
        pageSize,
        offset,
      )
      .toArray()
      .map((row) => JSON.parse(row.json) as JsonValue);
    return json(200, { items, total, page, pageSize } as JsonValue);
  }

  /**
   * The replies, likes (and emoji reactions) and boosts that currently stand
   * on this actor's own public posts, newest first: inbox rows whose object,
   * or whose reply target, is one of the outbox's `Create`d objects. Undone
   * reactions and boosts and deleted replies are gone from the inbox, so this
   * is a snapshot a consumer can reconcile against. The consumer publishes it,
   * so a reply or a boost that is not for the public is left out. Authors come from the
   * actor cache when it has them. Content is the peer's raw HTML: the consumer
   * sanitizes it before display.
   */
  #listInteractions(request: Request): Response {
    const url = new URL(request.url);
    const requested = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
    const limit =
      Number.isFinite(requested) && requested > 0
        ? Math.min(requested, 1000)
        : 500;
    type InteractionRow = {
      json: string;
      received_at: number;
      oid: string;
      ourl: string | null;
    };
    // The sort holds every match, so it gets no bodies: the loop below reads
    // them one at a time.
    const hits = this.#sql.exec<{
      seq: number;
      oid: string;
      ourl: string | null;
    }>(
      `WITH own AS (
           SELECT o.id AS aid, json_extract(o.json, '$.object.id') AS oid,
                  json_extract(o.json, '$.object.url') AS ourl
             FROM outbox o
            WHERE json_extract(o.json, '$.type') = 'Create'
              AND json_extract(o.json, '$.object.id') IS NOT NULL
              AND ${PUBLIC_OUTBOX}
         ),
         -- CROSS JOIN pins own (the owner's posts) as the outer loop, so
         -- each post is one seek on idx_inbox_target_seq, never an inbox scan.
         hits AS (
           SELECT i.seq, i.verify_state, i.removed_at,
                  own.oid, own.ourl
             FROM own CROSS JOIN inbox i
            WHERE i.target = own.oid
           UNION ALL
           SELECT i.seq, i.verify_state, i.removed_at,
                  own.oid, own.ourl
             FROM own CROSS JOIN inbox i
            WHERE i.target = own.aid AND own.aid <> own.oid
         )
         SELECT seq, oid, ourl FROM hits
          -- Only directly signed or verified rows: a group-relayed activity
          -- stays 'pending' until its origin is verified (§2.2), and the
          -- consumer publishes what this returns.
          WHERE (verify_state IS NULL OR verify_state = 'verified')
            AND removed_at IS NULL
          ORDER BY seq DESC`,
    );
    const toItem = (row: InteractionRow): JsonValue[] => {
      const activity = JSON.parse(row.json) as Record<string, JsonValue>;
      const id = typeof activity.id === "string" ? activity.id : undefined;
      const actor = actorIri(activity.actor);
      if (!id || !actor) return [];
      const kind =
        activity.type === "Create"
          ? "reply"
          : activity.type === "Announce"
            ? "repost"
            : "like";
      let object =
        activity.object &&
        typeof activity.object === "object" &&
        !Array.isArray(activity.object)
          ? (activity.object as Record<string, JsonValue>)
          : undefined;
      if (kind === "reply") {
        // An edited reply: overlay its author's latest `Update`. The edit has
        // its own readers, so what it leaves out is not taken from the `Create`.
        const update =
          typeof object?.id === "string"
            ? this.#latestUpdate(object.id, actor)
            : undefined;
        if (!isOpenlyAddressed(activity)) return [];
        if (update) {
          if (!isOpenlyAddressed(update)) return [];
          object = {
            ...object,
            ...(update.object as Record<string, JsonValue>),
          };
        }
      } else if (
        kind === "repost" &&
        hasAddressing(activity) &&
        !namesPublic(activity)
      ) {
        return [];
      }
      const published =
        (kind === "reply" &&
          typeof object?.published === "string" &&
          object.published) ||
        (typeof activity.published === "string" && activity.published) ||
        new Date(row.received_at).toISOString();
      const item: Record<string, JsonValue> = {
        id,
        type: kind,
        object: row.oid,
        actor: this.#interactionAuthor(actor),
        url: ownAddress(
          actor,
          kind === "reply" ? [linkHref(object?.url), object?.id, id] : [id],
          `${actor.split("#")[0]}#${encodeURIComponent(id)}`,
        ),
        published,
      };
      if (row.ourl) item.objectUrl = row.ourl;
      if (kind === "reply" && typeof object?.content === "string") {
        item.content = object.content;
      }
      return [item];
    };
    // The limit counts what is returned: a consumer takes a list that is
    // shorter as the full one, and removes what is not in it.
    const items: JsonValue[] = [];
    const seen = new Set<string>();
    const blocked = new Map<string, boolean>();
    for (const { seq, oid, ourl } of hits) {
      const { json, received_at } = this.#sql
        .exec<{ json: string; received_at: number }>(
          `SELECT json, received_at FROM inbox WHERE seq = ?`,
          seq,
        )
        .one();
      for (const item of toItem({ json, received_at, oid, ourl })) {
        // An account likes or boosts a post one time, whatever it sends.
        const { type, actor } = item as { type: string; actor: { id: string } };
        // The site takes back what the owner blocked after it came.
        const isBlocked = blocked.get(actor.id) ?? this.#isBlocked(actor.id);
        blocked.set(actor.id, isBlocked);
        if (isBlocked) continue;
        const key = `${type} ${actor.id} ${oid}`;
        if (type !== "reply" && seen.has(key)) continue;
        seen.add(key);
        items.push(item);
      }
      if (items.length >= limit) break;
    }
    return json(200, { items } as JsonValue);
  }

  /**
   * The latest `Update` an actor sent for one of its own objects (verified or
   * directly signed), or nothing when it was never edited.
   */
  #latestUpdate(
    objectIri: string,
    actor: string,
  ): Record<string, JsonValue> | undefined {
    const row = this.#sql
      .exec<{ json: string }>(
        `SELECT json FROM inbox
          WHERE json_extract(json, '$.object.id') = ?
            AND COALESCE(type, json_extract(json, '$.type')) = 'Update'
            AND COALESCE(json_extract(json, '$.actor.id'),
                         json_extract(json, '$.actor')) = ?
            AND (verify_state IS NULL OR verify_state = 'verified')
            AND removed_at IS NULL
          ORDER BY seq DESC LIMIT 1`,
        objectIri,
        actor,
      )
      .toArray()[0];
    if (!row) return undefined;
    return JSON.parse(row.json) as Record<string, JsonValue>;
  }

  /** An interaction's author, from the actor cache when it has the profile. */
  #interactionAuthor(actor: string): Record<string, JsonValue> {
    const cached = this.#sql
      .exec<{ json: string }>(
        `SELECT json FROM actor_cache WHERE actor = ?`,
        actor,
      )
      .toArray()[0];
    const author: Record<string, JsonValue> = { id: actor };
    if (!cached) return author;
    const doc = JSON.parse(cached.json) as Record<string, JsonValue>;
    const name =
      (typeof doc.name === "string" && doc.name) ||
      (typeof doc.preferredUsername === "string" && doc.preferredUsername);
    if (name) author.name = name;
    const url = linkHref(doc.url);
    if (url) author.url = ownAddress(actor, [url], actor);
    const icon = linkHref(
      doc.icon && typeof doc.icon === "object" && !Array.isArray(doc.icon)
        ? (doc.icon as Record<string, JsonValue>).url
        : doc.icon,
    );
    if (icon) author.icon = icon;
    return author;
  }

  /**
   * List accepted `following` rows with their typing columns for the
   * internal `__following` route. Flat JSON (not an AS2 collection) — the
   * only reader is the composing Worker's own trusted call.
   */
  #listFollowing(request: Request): Response {
    const url = new URL(request.url);
    const type = url.searchParams.get("type");
    const rows = this.#sql
      .exec<{
        actor: string;
        actor_type: string | null;
        inbox: string | null;
        shared_inbox: string | null;
      }>(
        type
          ? `SELECT actor, actor_type, inbox, shared_inbox FROM following
               WHERE state = 'accepted' AND actor_type = ? ORDER BY added_at DESC`
          : `SELECT actor, actor_type, inbox, shared_inbox FROM following
               WHERE state = 'accepted' ORDER BY added_at DESC`,
        ...(type ? [type] : []),
      )
      .toArray();
    return json(200, {
      items: rows.map((row) => ({
        actor: row.actor,
        actorType: row.actor_type,
        inbox: row.inbox,
        sharedInbox: row.shared_inbox,
      })),
    } as JsonValue);
  }

  /**
   * Classification used by `__client/timeline`/`__client/notifications`
   * (Mastodon client API phase 2, spec/mastodon-client-api.md Decision 3).
   * Read-time, over the parsed activity JSON — `object_type` alone can't
   * distinguish these (it reflects the *embedded object's* type, not the
   * activity's own, and is null for bare-IRI objects like most `Like`s).
   * A `Follow` (or a FEP-1b12 membership `Join`, its synonym on a `Group`
   * actor) reaches `inbox` only when `#onFollow` recorded a *new* follower,
   * so every stored one is a `follow` notification.
   */
  #classifyClientEntry(
    activity: ActivityObject,
  ):
    | "timeline"
    | "favourite"
    | "reblog"
    | "mention"
    | "tagged"
    | "quote"
    | "follow"
    | null {
    const ownId = this.#iris().id;
    const type = activity.type;
    if (type === "Create" || type === "Update") {
      // A reply/mention targeting this actor is a notification, not a
      // timeline entry (the timeline is "things I follow posted", the
      // notification is "someone addressed me"). This MUST be checked
      // before the post-shape → "timeline" fallback below: a real
      // reply/mention is almost always a Create of a Note (itself a post
      // shape), so checking post-shape first would make this branch
      // unreachable in the common case.
      const object = activity.object;
      const inReplyTo =
        object && typeof object === "object" && !Array.isArray(object)
          ? (object as Record<string, JsonValue>).inReplyTo
          : undefined;
      if (typeof inReplyTo === "string" && inReplyTo.startsWith(ownId)) {
        return "mention";
      }
      const objType = objectType(activity.object);
      if (POST_SHAPES.includes(objType)) {
        // A post that names this actor without a reply to it. The caller also
        // keeps it in the timeline when the owner follows its author.
        if (mentionsActor(object, ownId)) return "tagged";
        // The same for one that quotes a post of this actor.
        return this.#isOwnPost(quotedObjectIri(object)) ? "quote" : "timeline";
      }
      return null;
    }
    if (type === "Like" || type === "EmojiReact") return "favourite";
    // `notificationRows` checks whose post a boost or a like is for: those of
    // other people's posts arrive here too.
    if (type === "Announce") return "reblog";
    if (type === "Follow" || type === "Join") return "follow";
    return null;
  }

  /** Whether the home timeline shows this activity, from an account it may show. */
  #isHomePost(activity: ActivityObject, relayedBy: string | null): boolean {
    const classification = this.#classifyClientEntry(activity);
    return (
      classification === "timeline" ||
      ((classification === "tagged" || classification === "quote") &&
        this.#followsAny(actorIri(activity.actor), relayedBy))
    );
  }

  /**
   * Mastodon's name for the notification that a stored row is, or `null` when
   * it is none: the same rows as in the list of notifications.
   */
  #notificationType(
    seq: number,
    activity: ActivityObject,
  ): ListedNotification | null {
    const type = this.#notificationName(activity);
    if (!type) return null;
    const activityTypes = NOTIFICATION_ACTIVITIES[type];
    const { n } = this.#sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM inbox
           WHERE seq = ? AND ${notificationRows(activityTypes)}`,
        seq,
        ...notificationParams(activityTypes, this.#iris().id),
      )
      .one();
    return n > 0 ? type : null;
  }

  /** What an activity would be as a notification, whoever's post it is about. */
  #notificationName(activity: ActivityObject): ListedNotification | null {
    const classification = this.#classifyClientEntry(activity);
    if (classification === "timeline") return null;
    if (classification === "tagged") return "mention";
    if (classification === "quote") {
      // Until the owner's policy permits it, the quote does not show.
      const quote = this.#quotes.of(
        objectId(activity.object) ?? "",
        actorIri(activity.actor) ?? "",
      );
      return quote?.state === "accepted" ? "quote" : null;
    }
    return classification;
  }

  /**
   * Whether an activity in a row that `notificationRows` chose is a
   * notification, of one of these types (`activityTypesOf`). A post there names the
   * owner's address, but perhaps not as a reply, a mention or a quote.
   */
  #isNotification(activity: ActivityObject, types: string | null): boolean {
    const name = this.#notificationName(activity);
    return name !== null && (types?.split(",").includes(name) ?? true);
  }

  /**
   * Mark the inbox rows that can be a notification, of those that `where` chooses.
   * A mark stays when its reason goes away: each read also checks the row itself.
   */
  #markNotable(where: string, value: string | number): void {
    const types = activityTypesOf(null);
    this.#sql.exec(
      `UPDATE inbox SET notable = 1
         WHERE ${where} AND notable IS NULL AND ${notableRows(types)}`,
      value,
      ...notificationParams(types, this.#iris().id),
    );
  }

  /** Once for an actor, mark the rows from before the column or its address. */
  #markOlderNotable(): void {
    const { id } = this.#iris();
    if (this.#kvGet(NOTABLE_FOR) === id) return;
    this.#markNotable("seq > ?", 0);
    this.#kvPut(NOTABLE_FOR, id);
  }

  /**
   * The notifications of these types (`activityTypesOf`) that the owner's apps
   * show, as SQL for a query on `inbox`; with `actor`, only those that it caused.
   * Check each row with `#isNotification`. Those in a request of an account are
   * left out, but for `withFiltered`.
   */
  #shownNotifications(
    types: string | null,
    actor: string | null = null,
    withFiltered = false,
  ): {
    where: string;
    params: (string | number)[];
  } {
    this.#markOlderNotable();
    const activityTypes = activityTypesOf(types);
    return {
      where: `notable = 1 AND ${notHidden("notifications")}
        AND ${notificationRows(activityTypes)}
        AND inbox.filtered IS ${withFiltered ? `NOT ${HELD}` : "NULL"}
        ${actor === null ? "" : `AND ${INBOX_ACTOR} = ?`}`,
      params: [
        Date.now(),
        ...notificationParams(activityTypes, this.#iris().id),
        ...(actor === null ? [] : [actor]),
      ],
    };
  }

  /** Decide what the owner's policy does with an inbox row that just arrived. */
  #applyNotificationPolicy(seq: number, activity: ActivityObject): void {
    const policy = this.#notificationPolicy();
    if (isOpen(policy) || !this.#notificationType(seq, activity)) return;
    const decision = this.#judgeNotification(policy, activity, false);
    settle(this.#requestSource(), seq, decision, Date.now());
  }

  /**
   * Decide the notifications that waited for the profile of their account. One
   * that could not be read leaves only the time of the first contact.
   */
  #settleHeldNotifications(): void {
    const policy = this.#notificationPolicy();
    let rows = heldRows(this.#requestSource());
    while (rows.length > 0) {
      for (const { seq, json } of rows) {
        const activity = JSON.parse(json) as ActivityObject;
        const decision = this.#judgeNotification(policy, activity, true);
        settle(this.#requestSource(), seq, decision, Date.now());
        // `#streamNamed` sends the ones that it has.
        if (this.#unnamed.every((waiting) => waiting.seq !== seq)) {
          this.#tellApps(() => this.#streamNotification(seq));
        }
      }
      rows = heldRows(this.#requestSource());
    }
  }

  #notificationPolicy(): NotificationPolicy {
    return readPolicy(JSON.parse(this.#kvGet(NOTIFICATION_POLICY) ?? "null"));
  }

  #judgeNotification(
    policy: NotificationPolicy,
    activity: ActivityObject,
    isLastCall: boolean,
  ): ReturnType<typeof judge> {
    const actor = actorIri(activity.actor);
    if (!actor || isPermitted(this.#sql, actor)) return "accept";
    const [follower] = this.#sql
      .exec<{ added_at: number }>(
        `SELECT added_at FROM followers
           WHERE actor = ? AND accepted_at IS NOT NULL`,
        actor,
      )
      .toArray();
    const now = Date.now();
    return judge(
      policy,
      {
        isFollowed: this.#relationship(actor).following,
        followerSince: follower?.added_at ?? null,
        createdAt: () => {
          const [profile] = this.#sql
            .exec<{ published: SqlStorageValue }>(
              `SELECT json_extract(json, '$.published') AS published
                 FROM actor_cache WHERE actor = ?`,
              actor,
            )
            .toArray();
          if (!profile && !isLastCall && isSafeTarget(actor)) return null;
          const published = Date.parse(String(profile?.published));
          return Number.isNaN(published)
            ? (this.#firstSeenAt(actor) ?? now)
            : published;
        },
        // A like or a follow has no readers either.
        isPrivateMention: () =>
          activity.type === "Create" &&
          isDirect(activity as Record<string, JsonValue>) &&
          !this.#answersDirectPost(activity, actor),
      },
      now,
    );
  }

  /** Whether a post is in a thread below a direct post of the owner to `actor`. */
  #answersDirectPost(activity: ActivityObject, actor: string): boolean {
    let post = activity.object;
    // Peers choose every `inReplyTo`, so a thread can be a loop.
    for (let above = 0; above < MAX_CONTEXT_ANCESTORS; above += 1) {
      if (!post || typeof post !== "object" || Array.isArray(post))
        return false;
      const parent = objectId((post as Record<string, JsonValue>).inReplyTo);
      if (!parent) return false;
      const own = this.#ownPost(parent);
      if (own && isDirect(own) && addressees(own).has(actor)) return true;
      post = own ?? this.#resolveLocalObject(parent)?.object ?? undefined;
    }
    return false;
  }

  #requestSource(): RequestSource {
    return {
      sql: this.#sql,
      actor: INBOX_ACTOR,
      shown: `${READABLE_ROW} AND ${NOT_DISMISSED}
        AND ${notHidden("notifications").replace("?", String(Date.now()))}`,
    };
  }

  /**
   * `__client/notification_policy` — which notifications wait in a request or
   * are not shown, and how many wait. A `PATCH` changes what its body names.
   */
  async #clientNotificationPolicy(request: Request): Promise<Response> {
    if (request.method === "PATCH") {
      if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
        return text(403, "Publishing is not enabled");
      }
      const change = await request.json();
      // No `await` from here on, so that a change at the same time is not lost.
      const changed = readPolicy(change, this.#notificationPolicy());
      this.#kvPut(NOTIFICATION_POLICY, JSON.stringify(changed));
    }
    return json(200, {
      policy: this.#notificationPolicy(),
      ...requestTotals(this.#requestSource()),
    });
  }

  /**
   * `__client/notification_requests?limit=…` — the accounts whose notifications
   * wait, the latest request first (`#cursorPage`), or with `id=…` only that one.
   * `POST …?id=…&id=…&action=accept|dismiss` answers how many of them it found.
   */
  #clientNotificationRequests(request: Request): Response {
    const { searchParams } = new URL(request.url);
    const source = this.#requestSource();
    const ids = searchParams.getAll("id").map(Number);
    if (request.method === "POST") {
      if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
        return text(403, "Publishing is not enabled");
      }
      let found = 0;
      for (const id of ids) {
        const actor = requestActor(source, id);
        if (actor === undefined) continue;
        found += 1;
        if (searchParams.get("action") === "accept") {
          acceptRequest(source, actor);
        } else {
          dismissRequest(source, actor, Date.now());
        }
      }
      return json(200, { found });
    }
    const [id] = ids;
    const actor = id === undefined ? "" : requestActor(source, id);
    const rows =
      actor === undefined
        ? []
        : this.#cursorPage<NotificationRequest>(
            actor === ""
              ? requestRows(source)
              : `(SELECT * FROM ${requestRows(source)} WHERE actor = ?4)`,
            searchParams,
            ...(actor === "" ? [] : [actor]),
          );
    return json(200, {
      items: rows.map(({ seq, actor: from, post, ...request }) => {
        const row = post === null ? null : this.#clientRowBySeq(0, post);
        return {
          ...request,
          id: seq,
          profile: this.#actorProfile(from),
          post: row && this.#renderClientRow(row),
        };
      }),
      first: rows[0]?.seq ?? null,
      last: rows.at(-1)?.seq ?? null,
    } as unknown as JsonValue);
  }

  /** The notification that a `received_at`/`seq_low` cursor names. */
  #findNotification(
    params: URLSearchParams,
    withFiltered = true,
  ): ClientRow | null {
    const shown = this.#shownNotifications(null, null, withFiltered);
    // Without the fallback of `#findClientRow` to another row of the same
    // millisecond: a dismissal must not take the wrong one.
    const [row] = this.#sql
      .exec<Omit<ClientRow, "source">>(
        `SELECT seq, json, received_at, relayed_by FROM inbox
           WHERE received_at = ? AND seq % 32768 = ?
             AND ${READABLE_ROW} AND ${shown.where} LIMIT 1`,
        Number(params.get("received_at")),
        Number(params.get("seq_low")),
        ...shown.params,
      )
      .toArray();
    return row &&
      params.get("source") !== "1" &&
      this.#isNotification(JSON.parse(row.json) as ActivityObject, null)
      ? { ...row, source: 0 }
      : null;
  }

  /**
   * `__client/notification?received_at=…&seq_low=…` — one entry of
   * `__client/notifications`, by its id. An entry that the list does not show
   * (dismissed, or from a blocked account) is not found.
   */
  #clientNotification(request: Request): Response {
    const row = this.#findNotification(new URL(request.url).searchParams);
    return row
      ? json(200, this.#renderNotification(row))
      : json(404, { error: "not found" } as JsonValue);
  }

  /**
   * `__client/unread?limit=…` — how many entries `__client/notifications` has
   * after the `since_received_at`/`tie_seq`/`tie_source` cursor, up to `limit`. `types` and
   * `actor` leave the others out.
   */
  #clientUnread(request: Request): Response {
    const { searchParams } = new URL(request.url);
    const limit = Number(searchParams.get("limit")) || 0;
    const since = searchParams.get("since_received_at");
    const shown = this.#shownNotifications(
      searchParams.get("types"),
      searchParams.get("actor"),
    );
    const rows = this.#sql.exec<{ json: string }>(
      // The cursor first: SQLite then does the costly checks only on what is
      // newer. An app asks for this number again and again.
      `SELECT json FROM inbox WHERE ${READABLE_ROW}
         ${since === null ? "" : "AND (received_at > ? OR (received_at = ? AND seq % 32768 > ?))"}
         AND ${shown.where}`,
      ...(since === null
        ? []
        : [
            Number(since),
            Number(since),
            // The id of an outbox row is after each inbox row of its millisecond.
            searchParams.get("tie_source") === "1"
              ? 32768
              : Number(searchParams.get("tie_seq") ?? 0),
          ]),
      ...shown.params,
    );
    let count = 0;
    // Row by row, so that a long list is not in memory at once.
    for (const row of rows) {
      if (count >= limit) break;
      const activity = JSON.parse(row.json) as ActivityObject;
      if (this.#isNotification(activity, searchParams.get("types"))) {
        count += 1;
      }
    }
    return json(200, { count });
  }

  /**
   * `POST __client/dismiss?received_at=…&seq_low=…` — take one entry out of
   * `__client/notifications` for good, or with `all=1` every one that is there
   * now. The activities stay stored.
   */
  #clientDismiss(request: Request): Response {
    if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
      return text(403, "Publishing is not enabled");
    }
    const { searchParams } = new URL(request.url);
    if (searchParams.get("all") === "1") {
      const { seq } = this.#sql
        .exec<{ seq: number }>(`SELECT COALESCE(MAX(seq), 0) AS seq FROM inbox`)
        .one();
      this.#kvPut(CLEARED_SEQ, String(seq));
      return json(200, {});
    }
    const row = this.#findNotification(searchParams);
    if (!row) return json(404, { error: "not found" } as JsonValue);
    this.#sql.exec(
      `UPDATE inbox SET dismissed_at = ? WHERE seq = ?`,
      Date.now(),
      row.seq,
    );
    return json(200, {});
  }

  /**
   * `__client/notification_groups?limit=…` — one page of the groups
   * (`notification-groups.ts`), with `max_id`, `since_id` and `min_id` as the app
   * sends them, and `types`, `actor` and `grouped_types` like `__client/unread`.
   * `count=1` answers only how many there are. With `key`, one group, or a page
   * of its accounts (`accounts=1`); a `POST` dismisses it.
   */
  #clientNotificationGroups(request: Request): Response {
    const { searchParams } = new URL(request.url);
    const shown = this.#shownNotifications(
      searchParams.get("types"),
      searchParams.get("actor"),
      searchParams.get("filtered") === "1",
    );
    const source: NotificationSource = {
      ...this.#groupSource(),
      shown: { ...shown, where: `${READABLE_ROW} AND ${shown.where}` },
      actor: INBOX_ACTOR,
      isNotification: (seq) =>
        this.#isNotification(
          JSON.parse(this.#clientRowBySeq(0, seq)!.json) as ActivityObject,
          searchParams.get("types"),
        ),
    };
    const page = {
      limit: Number(searchParams.get("limit")) || 20,
      maxId: searchParams.get("max_id"),
      sinceId: searchParams.get("since_id"),
      minId: searchParams.get("min_id"),
      groupedTypes: (
        searchParams.get("grouped_types") ?? "favourite,reblog,follow"
      ).split(","),
    };
    const render = ({ latest, actors, ...group }: NotificationGroup) => ({
      ...group,
      latest: this.#renderClientRow(this.#clientRowBySeq(0, latest)!),
      accounts: actors.map((actor) => this.#actorProfile(actor)),
    });
    const key = searchParams.get("key");
    if (request.method.toUpperCase() === "POST") {
      if (request.headers.get(INTERNAL_HEADERS.publish) !== "1") {
        return text(403, "Publishing is not enabled");
      }
      dismissGroup(source, key ?? "");
      return json(200, {});
    }
    if (searchParams.get("count") === "1") {
      return json(200, { count: countGroups(source, page) });
    }
    if (key === null) {
      const { groups, first, last } = listGroups(source, page);
      return json(200, {
        items: groups.map(render),
        first,
        last,
      } as unknown as JsonValue);
    }
    if (searchParams.get("accounts") === "1") {
      const actors = listGroupActors(source, key, page);
      if (!actors) return json(404, { error: "not found" } as JsonValue);
      return json(200, {
        items: actors.map(({ actor }) => this.#actorProfile(actor)),
        first: actors[0]?.id ?? null,
        last: actors.at(-1)?.id ?? null,
      } as unknown as JsonValue);
    }
    const group = readGroup(source, key);
    return group
      ? json(200, render(group) as unknown as JsonValue)
      : json(404, { error: "not found" } as JsonValue);
  }

  #groupSource(): RowSource {
    return {
      sql: this.#sql,
      type: INBOX_TYPE,
      isDeleted: (post) => this.#ownPostDeleted(post),
    };
  }

  /** The inbox row of one notification, with the key of its group. */
  #renderNotification(row: ClientRow): JsonValue {
    const [groupKey] = groupKeys(this.#groupSource(), [row.seq]);
    return {
      ...(this.#renderClientRow(row) as Record<string, JsonValue>),
      groupKey: groupKey!,
    };
  }

  /** Whether the owner follows one of these accounts, and it accepted. */
  #followsAny(...actors: (string | null | undefined)[]): boolean {
    return actors.some(
      (actor) =>
        !!actor &&
        this.#sql
          .exec<{ n: number }>(
            `SELECT EXISTS (SELECT 1 FROM following
               WHERE actor = ? AND state = 'accepted') AS n`,
            actor,
          )
          .one().n > 0,
    );
  }

  /**
   * Shared cursor-paginated reader for `__client/timeline` and
   * `__client/notifications`. Fetches `inbox` rows in `received_at DESC,
   * seq DESC` batches (oldest-first when `min_received_at` selects the
   * opposite direction), classifies each row, keeps the ones matching
   * `kind`, and repeats until either `limit` matches are collected or the
   * table is exhausted — a single bounded `SELECT ... LIMIT ?` cannot fill
   * the page reliably once classification discards non-matching rows.
   */
  #listClientEntries(
    request: Request,
    kind: "timeline" | "notifications",
  ): Response {
    const url = new URL(request.url);
    const limit = Math.min(
      Math.max(
        1,
        Number.parseInt(url.searchParams.get("limit") ?? "20", 10) || 20,
      ),
      100,
    );
    const maxReceivedAt = url.searchParams.get("max_received_at");
    const sinceReceivedAt = url.searchParams.get("since_received_at");
    const minReceivedAt = url.searchParams.get("min_received_at");
    const tieSeq = url.searchParams.get("tie_seq");
    const tieSource: 0 | 1 = url.searchParams.get("tie_source") === "1" ? 1 : 0;
    // `source=1` restricts a timeline read to the owner's outbox posts only
    // (`GET /api/v1/accounts/:id/statuses` via the `ownStatuses` seam); the
    // inbox scan is skipped entirely.
    const ownerOnly =
      kind === "timeline" && url.searchParams.get("source") === "1";
    // `author=<iri>` restricts a timeline read to one remote actor's rows
    // (`accounts/:id/statuses` for a remote account); the outbox is skipped.
    const author = kind === "timeline" ? url.searchParams.get("author") : null;
    const passesFilter = clientStatusFilter(
      url.searchParams,
      (activity) =>
        this.#clientResolved(activity as unknown as JsonValue).replyTo
          ?.authorIri ?? null,
    );
    // `public=1` is a public or hashtag timeline: only what `#publicPost` lets
    // through, from any account, and no boosts.
    const isPublicList =
      kind === "timeline" && url.searchParams.get("public") === "1";
    // `list=<id>` is the timeline of one of the owner's lists: what the home
    // timeline has from its members, and their replies to the owner.
    const listId = kind === "timeline" ? url.searchParams.get("list") : null;
    const list = listId === null ? null : this.#lists.get(listId);
    if (listId !== null && !list) {
      return json(404, { error: "not found" } as JsonValue);
    }
    // `source=0` leaves the owner's own posts out.
    const inboxOnly = url.searchParams.get("source") === "0";

    const oldestFirst = minReceivedAt !== null;
    /**
     * Convert a combined timeline snowflake bound into a bound for one source
     * table. At the same timestamp every outbox (source 1) id sorts after
     * every inbox (source 0) id, regardless of their independent SQL seqs.
     */
    const boundedWhere = (
      timestamp: "received_at" | "published_at",
      source: 0 | 1,
      initial: string,
    ): { where: string; params: number[] } => {
      let where = initial;
      const params: number[] = [];
      const addBound = (
        value: string | null,
        direction: "before" | "after",
      ): void => {
        if (value === null) return;
        const receivedAt = Number(value);
        if (tieSeq === null) {
          where += ` AND ${timestamp} ${direction === "before" ? "<" : ">"} ?`;
          params.push(receivedAt);
          return;
        }
        const seq = Number(tieSeq);
        if (source === tieSource) {
          where +=
            direction === "before"
              ? ` AND (${timestamp} < ? OR (${timestamp} = ? AND seq < ?))`
              : ` AND (${timestamp} > ? OR (${timestamp} = ? AND seq > ?))`;
          params.push(receivedAt, receivedAt, seq);
        } else if (direction === "before") {
          where += ` AND ${timestamp} ${source < tieSource ? "<=" : "<"} ?`;
          params.push(receivedAt);
        } else {
          where += ` AND ${timestamp} ${source > tieSource ? ">=" : ">"} ?`;
          params.push(receivedAt);
        }
      };
      addBound(maxReceivedAt, "before");
      addBound(sinceReceivedAt, "after");
      addBound(minReceivedAt, "after");
      return { where, params };
    };
    const { where: boundWhere, params: boundParams } = boundedWhere(
      "received_at",
      0,
      // `removed_at IS NULL`: a moderator-tombstoned post (#376 remove-post)
      // is excluded from the owner's own client-style reads too, not just
      // from the `Undo(Announce)` fanned out to peers.
      READABLE_ROW, // defensive; see cursor-contract note
    );
    // In SQL, not in the classify loop, so that one actor's few posts are found
    // however many other rows there are (the loop stops at MAX_SCAN_BATCHES).
    // A relayed row shows as its author's own post, and on the relaying group's
    // profile as a boost. It counts only once its origin confirmed it.
    const shown = author
      ? {
          where: `(${INBOX_ACTOR} = ? OR relayed_by = ?)
             AND (verify_state IS NULL OR verify_state = 'verified')`,
          params: [author, author],
        }
      : kind === "notifications"
        ? this.#shownNotifications(
            url.searchParams.get("types"),
            url.searchParams.get("actor"),
            url.searchParams.get("filtered") === "1",
          )
        : // A blocked or muted account is out of the owner's home and
          // notifications, but its profile still shows its posts.
          list
          ? {
              where: `${notHidden(kind)}
                AND ${listedRows(INBOX_ACTOR, this.#trustedRow())}`,
              params: [Date.now(), Number(list.id), Number(list.id)],
            }
          : {
              where: isPublicList
                ? notHidden(kind)
                : `${notHidden(kind)} AND ${notExclusive(INBOX_ACTOR)}
                     AND ${HOME_ROW}`,
              params: [Date.now()],
            };
    const where = `${boundWhere} AND ${shown.where}`;
    const params = [...boundParams, ...shown.params];

    const order = oldestFirst ? "ASC" : "DESC";
    const matches: {
      seq: number;
      receivedAt: number;
      activity: JsonValue;
      relayedBy: string | null;
      source?: 0 | 1;
    }[] = [];
    // Classify-and-fill: batches of 4x the page size keep the number of
    // round-trips small for the common case (most rows are timeline-shaped)
    // while still terminating once the table is exhausted.
    const BATCH = Math.max(limit * 4, 40);
    let cursorReceivedAt =
      maxReceivedAt !== null
        ? Number(maxReceivedAt)
        : sinceReceivedAt !== null
          ? Number(sinceReceivedAt)
          : minReceivedAt !== null
            ? Number(minReceivedAt)
            : null;
    let cursorSeq = tieSeq !== null ? Number(tieSeq) : null;
    let exhausted = false;
    // Tracks whether we've issued the first internal batch query yet — the
    // cursor-continuation WHERE clause below must apply to every batch after
    // the first regardless of how many matches have been found so far.
    // Gating it on `matches.length > 0` instead (as a prior version did) lets
    // a zero-match first batch re-issue the exact same query forever.
    let isFirstBatch = true;
    // Bounded for the same reason as the outbox merge below: a notifications
    // page (favourite/reblog/mention) over an inbox dominated by plain
    // Create/Update rows would otherwise scan the whole table.
    let inboxBatches = 0;
    while (
      !ownerOnly &&
      matches.length < limit &&
      !exhausted &&
      inboxBatches < MAX_SCAN_BATCHES
    ) {
      inboxBatches++;
      const listed = isPublicList
        ? publicListRows(url.searchParams, 0, this.#trustedRow())
        : taggedRows(url.searchParams, 0);
      let batchWhere = where + listed.sql;
      const batchParams = [...params, ...listed.params];
      if (cursorReceivedAt !== null && !isFirstBatch) {
        // Subsequent internal batches page from the last row seen so far.
        batchWhere +=
          cursorSeq !== null
            ? oldestFirst
              ? " AND (received_at > ? OR (received_at = ? AND seq > ?))"
              : " AND (received_at < ? OR (received_at = ? AND seq < ?))"
            : oldestFirst
              ? " AND received_at > ?"
              : " AND received_at < ?";
        batchParams.push(cursorReceivedAt);
        if (cursorSeq !== null) batchParams.push(cursorReceivedAt, cursorSeq);
      }
      const rows = this.#sql
        .exec<{
          seq: number;
          json: string;
          received_at: number;
          relayed_by: string | null;
        }>(
          `SELECT seq, json, received_at, relayed_by FROM inbox
             WHERE ${batchWhere} ORDER BY received_at ${order}, seq ${order} LIMIT ?`,
          ...batchParams,
          BATCH,
        )
        .toArray();
      isFirstBatch = false;
      if (rows.length === 0) {
        break;
      }
      for (const row of rows) {
        const activity = JSON.parse(row.json) as ActivityObject;
        const classification = this.#classifyClientEntry(activity);
        // Whether a post that a group relayed shows as a boost by the group.
        const isRelayed =
          row.relayed_by !== null &&
          (list ? this.#lists.has(list.id, row.relayed_by) : true);
        let wanted: boolean;
        if (kind === "notifications") {
          wanted = this.#isNotification(
            activity,
            url.searchParams.get("types"),
          );
        } else if (author) {
          // On a profile, a reply to the owner and a boost are posts too.
          // A boost of a post that is not held has nothing to show. What a
          // blocked account wrote shows only on its own profile.
          const isRelayer = row.relayed_by === author;
          const showsBoost = (): boolean => {
            const { boost } = this.#clientResolved(
              activity as unknown as JsonValue,
            );
            return !!boost && !this.#isBlocked(boost.authorIri ?? "");
          };
          wanted =
            passesFilter(activity, isRelayer) &&
            (!url.searchParams.has("tagged") ||
              this.#isLastVersion(row.seq, activity)) &&
            !(isRelayer && this.#isBlocked(actorIri(activity.actor) ?? "")) &&
            (classification === "timeline" ||
              classification === "mention" ||
              classification === "tagged" ||
              classification === "quote" ||
              (activity.type === "Announce" && showsBoost()));
        } else if (isPublicList) {
          wanted =
            passesFilter(activity) &&
            this.#publicPost({ source: 0, seq: row.seq }, activity) !== null;
        } else if (list) {
          wanted =
            (classification === "timeline" ||
              classification === "mention" ||
              classification === "tagged" ||
              classification === "quote") &&
            this.#isListed(list, activity, isRelayed);
        } else {
          wanted = this.#isHomePost(activity, row.relayed_by);
        }
        if (wanted) {
          matches.push({
            seq: row.seq,
            receivedAt: row.received_at,
            activity: activity as unknown as JsonValue,
            // In a public list, a relayed post is its author's own post.
            relayedBy:
              isPublicList ||
              !isRelayed ||
              (author && row.relayed_by !== author)
                ? null
                : row.relayed_by,
          });
          if (matches.length >= limit) break;
        }
      }
      const last = rows[rows.length - 1];
      cursorReceivedAt = last!.received_at;
      cursorSeq = last!.seq;
      if (rows.length < BATCH) exhausted = true;
    }
    // Owner posts are part of the home timeline too. They receive source bit
    // 1 in their snowflake so they never collide with inbox rows, even when a
    // publish and a delivery share the same millisecond.
    let combinedNewestFirst = false;
    if (kind === "timeline" && !author && !list && !inboxOnly) {
      const initialOutbox = boundedWhere("published_at", 1, "1 = 1");
      const outboxMatches: typeof matches = [];
      let outboxCursorReceivedAt =
        maxReceivedAt !== null
          ? Number(maxReceivedAt)
          : sinceReceivedAt !== null
            ? Number(sinceReceivedAt)
            : minReceivedAt !== null
              ? Number(minReceivedAt)
              : null;
      let outboxCursorSeq = tieSeq !== null ? Number(tieSeq) : null;
      let outboxExhausted = false;
      let isFirstOutboxBatch = true;
      // An owner outbox dominated by non-post activities (Like/Announce/etc.)
      // would otherwise force a near-full-table scan per timeline request;
      // cap the number of batches so a sparse outbox degrades to "found
      // fewer than `limit` owner posts this page" instead of an unbounded scan.
      let outboxBatches = 0;
      while (
        outboxMatches.length < limit &&
        !outboxExhausted &&
        outboxBatches < MAX_SCAN_BATCHES
      ) {
        outboxBatches++;
        const listed = isPublicList
          ? publicListRows(url.searchParams, 1)
          : taggedRows(url.searchParams, 1);
        let outboxWhere = initialOutbox.where + listed.sql;
        const outboxParams: (string | number)[] = [
          ...initialOutbox.params,
          ...listed.params,
        ];
        if (outboxCursorReceivedAt !== null && !isFirstOutboxBatch) {
          outboxWhere +=
            outboxCursorSeq !== null
              ? oldestFirst
                ? " AND (published_at > ? OR (published_at = ? AND seq > ?))"
                : " AND (published_at < ? OR (published_at = ? AND seq < ?))"
              : oldestFirst
                ? " AND published_at > ?"
                : " AND published_at < ?";
          outboxParams.push(outboxCursorReceivedAt);
          if (outboxCursorSeq !== null) {
            outboxParams.push(outboxCursorReceivedAt, outboxCursorSeq);
          }
        }
        const rows = this.#sql
          .exec<{ seq: number; json: string; published_at: number }>(
            `SELECT seq, json, published_at FROM outbox WHERE ${outboxWhere}
               ORDER BY published_at ${order}, seq ${order} LIMIT ?`,
            ...outboxParams,
            BATCH,
          )
          .toArray();
        isFirstOutboxBatch = false;
        if (rows.length === 0) break;
        for (const row of rows) {
          const stored = JSON.parse(row.json) as ActivityObject;
          const activity = isPublicList
            ? this.#publicPost({ source: 1, seq: row.seq }, stored)
            : this.#ownPostOfRow(row.seq, stored);
          if (!activity) continue;
          const type = activity.type;
          const shape = objectType(activity.object);
          const isPost =
            (type === "Create" || type === "Update") &&
            POST_SHAPES.includes(shape);
          // As on every profile, a boost of a post that is not held has nothing
          // to show.
          const isBoost =
            ownerOnly &&
            type === "Announce" &&
            !!this.#clientResolved(activity as unknown as JsonValue).boost;
          if ((isPost || isBoost) && passesFilter(activity)) {
            outboxMatches.push({
              seq: row.seq,
              receivedAt: row.published_at,
              activity: activity as unknown as JsonValue,
              relayedBy: null,
              source: 1,
            });
            if (outboxMatches.length >= limit) break;
          }
        }
        const last = rows[rows.length - 1];
        outboxCursorReceivedAt = last!.published_at;
        outboxCursorSeq = last!.seq;
        if (rows.length < BATCH) outboxExhausted = true;
      }
      if (outboxMatches.length > 0) {
        matches.push(...outboxMatches);
      }
      // Retain the inbox reader's oldest-first contract for min_id requests
      // when there is nothing to merge; the adapter normalizes that ordering.
      // Once owner rows are present, normalize the combined sources here.
      if (outboxMatches.length > 0) {
        matches.sort(
          (a, b) =>
            b.receivedAt - a.receivedAt ||
            (b.source ?? 0) - (a.source ?? 0) ||
            b.seq - a.seq,
        );
        matches.splice(limit);
        combinedNewestFirst = true;
      }
    }

    const keys =
      kind === "notifications"
        ? groupKeys(
            this.#groupSource(),
            matches.map(({ seq }) => seq),
          )
        : [];
    const items = matches.map((entry, index) => ({
      ...(this.#renderClientEntry(entry) as Record<string, JsonValue>),
      ...(keys[index] === undefined ? {} : { groupKey: keys[index] }),
    }));
    return json(200, {
      items,
      combinedNewestFirst,
    } as unknown as JsonValue);
  }

  /**
   * Read-time resolution of an entry's cross-references against rows we hold
   * locally, so the Mastodon client API can thread replies and render boosts.
   * Pure SQL, never a network fetch (resolving a target we do not hold stays
   * a documented gap): a reply whose `inReplyTo` names a locally-stored post
   * carries that post's snowflake coordinates + author (`replyTo`), and an
   * `Announce` or a like of a locally-stored post carries that post's embedded
   * object (`boost`), so that the reblog and the notification show the post.
   */
  #clientResolved(activity: JsonValue): {
    replyTo?: {
      receivedAt: number;
      seq: number;
      source: 0 | 1;
      authorIri: string | null;
    };
    boost?: {
      receivedAt: number;
      seq: number;
      source: 0 | 1;
      authorIri: string | null;
      object: JsonValue;
    };
    /** The quoted post (FEP-044f / Misskey quote), hydrated like a boost. */
    quote?: {
      receivedAt: number;
      seq: number;
      source: 0 | 1;
      authorIri: string | null;
      object: JsonValue;
    };
    /** Absent when {@link quote} shows, or when nothing is quoted. */
    quoteState?: QuoteState;
  } {
    const record = activity as Record<string, JsonValue>;
    const type = record.type;
    if (type === "Create" || type === "Update") {
      const object = record.object;
      const inReplyTo =
        object && typeof object === "object" && !Array.isArray(object)
          ? (object as Record<string, JsonValue>).inReplyTo
          : undefined;
      const resolved: {
        replyTo?: {
          receivedAt: number;
          seq: number;
          source: 0 | 1;
          authorIri: string | null;
        };
        quote?: {
          receivedAt: number;
          seq: number;
          source: 0 | 1;
          authorIri: string | null;
          object: JsonValue;
        };
        quoteState?: QuoteState;
      } = {};
      if (typeof inReplyTo === "string") {
        const target = this.#resolveLocalObject(inReplyTo);
        if (target) {
          resolved.replyTo = {
            receivedAt: target.receivedAt,
            seq: target.seq,
            source: target.source,
            authorIri: target.authorIri,
          };
        }
      }
      // A quote renders only from a locally-held copy (no fetch in a client
      // request, as for boosts); an unheld one leaves `quote` absent, and the
      // post's own fallback link (`RE: <url>`) stays in its content.
      const quoted = quotedObjectIri(object);
      if (quoted) {
        const target = this.#resolveLocalObject(quoted);
        const state = this.#quoteState(
          object,
          actorIri(record.actor),
          quoted,
          target?.authorIri,
        );
        if (state !== "accepted") resolved.quoteState = state;
        else if (target && target.object !== null) {
          resolved.quote = {
            receivedAt: target.receivedAt,
            seq: target.seq,
            source: target.source,
            authorIri: target.authorIri,
            object: target.object,
          };
        }
      }
      return resolved;
    }
    if (type === "Announce" || type === "Like" || type === "EmojiReact") {
      // Also when the activity has the post in it: that copy is the sender's.
      const target = this.#resolveLocalObject(objectId(record.object) ?? "");
      if (target && target.object !== null) {
        return {
          boost: {
            receivedAt: target.receivedAt,
            seq: target.seq,
            source: target.source,
            authorIri: target.authorIri,
            object: target.object,
          },
        };
      }
    }
    return {};
  }

  /**
   * Find a locally-stored post by its AS2 object IRI — the owner's outbox
   * (source 1) first, then the inbox (source 0) — returning the row's
   * snowflake coordinates, its author IRI, and the embedded object JSON.
   * `null` when we hold no copy. Pure SQL; the caller never fetches the IRI.
   * `inboxRow` is SQL for the inbox rows that count, and with `author`, only those
   * by that actor do.
   */
  #resolveLocalObject(
    iri: string,
    inboxRow = READABLE_ROW,
    author?: string,
  ): {
    receivedAt: number;
    seq: number;
    source: 0 | 1;
    authorIri: string | null;
    object: JsonValue | null;
  } | null {
    if (!iri) return null;
    const parseObject = (json: string): JsonValue | null => {
      try {
        const activity = JSON.parse(json) as Record<string, JsonValue>;
        const object = activity.object;
        return object === undefined ? null : object;
      } catch {
        return null;
      }
    };
    // Owner outbox: the post is the owner's own, so its author is this actor.
    const outboxRow = this.#sql
      .exec<{ seq: number; published_at: number; json: string }>(
        `SELECT seq, published_at, json FROM outbox
           WHERE json_extract(json, '$.object.id') = ? ORDER BY seq LIMIT 1`,
        iri,
      )
      .toArray()[0];
    if (outboxRow) {
      if (this.#ownPostDeleted(iri)) return null;
      return {
        receivedAt: outboxRow.published_at,
        seq: outboxRow.seq,
        source: 1,
        authorIri: this.#iris().id,
        // The id is that of the first row, and the text that of the last edit.
        object: this.#lastOwnVersion(iri) ?? parseObject(outboxRow.json),
      };
    }
    // Inbox: a peer's post we have stored (and not tombstoned / failed).
    // Only a `Create`/`Update` carries the post as its author published it:
    // a `Like`/`Announce` embedding the object is someone else's copy, and a
    // reply/quote IRI is chosen by a remote peer, so trusting any row would
    // let one peer forge another's post. The newest row wins (an `Update`
    // shows the edit), but one that a group relayed only when there is no other
    // until its origin confirmed it. The object's id must share an origin with
    // the row's actor, so a peer cannot publish an object under another origin.
    const inDoubtLast =
      this.#verifyMode() === "off" ? "" : "(verify_state IS 'pending'),";
    const inboxRows = this.#sql
      .exec<{ seq: number; received_at: number; json: string }>(
        `SELECT seq, received_at, json FROM inbox
           WHERE json_extract(json, '$.object.id') = ?
             AND COALESCE(type, json_extract(json, '$.type')) IN ('Create', 'Update')
             AND ${inboxRow}
             ${author === undefined ? "" : `AND ${INBOX_ACTOR} = ?`}
           ORDER BY ${inDoubtLast} seq DESC LIMIT 5`,
        iri,
        ...(author === undefined ? [] : [author]),
      )
      .toArray();
    for (const inboxRow of inboxRows) {
      let activity: Record<string, JsonValue>;
      try {
        activity = JSON.parse(inboxRow.json) as Record<string, JsonValue>;
      } catch {
        continue;
      }
      const authorIri = actorIri(activity.actor);
      if (!authorIri || !sameOrigin(authorIri, iri)) continue;
      return {
        receivedAt: inboxRow.received_at,
        seq: inboxRow.seq,
        source: 0,
        authorIri,
        object: activity.object ?? null,
      };
    }
    return null;
  }

  /** Extract interaction counts from the stored inbox without any network I/O. */
  #clientInteractions(
    activity: JsonValue,
    own: { liked: boolean; boosted: boolean },
  ): {
    replies: number;
    favourites: number;
    reblogs: number;
    quotes: number;
  } {
    const record = activity as Record<string, JsonValue>;
    const object = record.object;
    const objectId_ = objectId(object);
    const activityId = typeof record.id === "string" ? record.id : null;
    const targets = [objectId_, activityId].filter(
      (value): value is string => !!value,
    );
    if (targets.length === 0) {
      return { replies: 0, favourites: 0, reblogs: 0, quotes: 0 };
    }
    const placeholders = targets.map(() => "?").join(", ");
    const row = this.#sql
      .exec<{ replies: number; favourites: number; reblogs: number }>(
        `SELECT COALESCE(SUM(type = 'Create'), 0) AS replies,
                COUNT(DISTINCT CASE WHEN type IN ('Like', 'EmojiReact')
                                    THEN actor END) AS favourites,
                COUNT(DISTINCT CASE WHEN type = 'Announce'
                                    THEN actor END) AS reblogs
           FROM (SELECT COALESCE(type, json_extract(json, '$.type')) AS type,
                        ${INBOX_ACTOR} AS actor
                   FROM inbox
                   WHERE target IN (${placeholders})
                     AND verify_state IS NOT 'failed')`,
        ...targets,
      )
      .one();
    const ownReplies = this.#sql
      .exec<{ id: string | null }>(
        `SELECT json_extract(json, '$.object.id') AS id FROM outbox
           WHERE json_extract(json, '$.object.inReplyTo') IN (${placeholders})
             AND json_extract(json, '$.type') = 'Create'`,
        ...targets,
      )
      .toArray()
      .filter(({ id }) => id && !this.#ownPostDeleted(id)).length;
    return {
      replies: row.replies + ownReplies,
      favourites: row.favourites + (own.liked ? 1 : 0),
      reblogs: row.reblogs + (own.boosted ? 1 : 0),
      quotes: objectId_ ? this.#quotes.count(objectId_) : 0,
    };
  }

  /**
   * Return cached AS2 actor fields for the activity's author, its relay group,
   * and any additionally-resolved actors (a hydrated boost's / reply target's
   * author, so the nested reblog account enriches). Purely cache reads — never
   * a network fetch.
   */
  #clientActorProfiles(
    activity: JsonValue,
    relayedBy: string | null,
    extraActors: ReadonlyArray<string | null | undefined> = [],
  ): Record<string, ClientActorProfile | UncachedActorProfile> {
    const actors = [
      actorIri((activity as ActivityObject).actor),
      relayedBy,
      ...extraActors,
    ].filter((value): value is string => !!value);
    const profiles: Record<string, ClientActorProfile | UncachedActorProfile> =
      {};
    for (const actor of actors) profiles[actor] ??= this.#actorProfile(actor);
    return profiles;
  }

  /** The cached profile of an actor, or what is known without one. */
  #actorProfile(actor: string): ClientActorProfile | UncachedActorProfile {
    return (
      this.#cachedActorProfile(actor) ?? {
        actor,
        firstSeenAt: this.#firstSeenAt(actor),
      }
    );
  }

  /**
   * The first contact with a remote actor that is not cached yet; a cached one
   * keeps it in `first_seen_at`.
   */
  #firstSeenAt(actor: string): number | undefined {
    const { at } = this.#sql
      .exec<{ at: number | null }>(`SELECT ${firstContact("?1")} AS at`, actor)
      .one();
    return at ?? undefined;
  }

  #cachedActorProfile(actor: string): ClientActorProfile | null {
    const row = this.#sql
      .exec<{
        json: string;
        followers_total: number | null;
        following_total: number | null;
        statuses_total: number | null;
        first_seen_at: number | null;
      }>(
        `SELECT json, followers_total, following_total, statuses_total,
                first_seen_at
           FROM actor_cache WHERE actor = ?`,
        actor,
      )
      .toArray()[0];
    if (!row) return null;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(row.json) as Record<string, unknown>;
    } catch {
      return null;
    }
    const imageUrl = (value: unknown): string | undefined => {
      if (typeof value === "string") return safeProfileUrl(value);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const url = (value as Record<string, unknown>).url;
        return typeof url === "string" ? safeProfileUrl(url) : undefined;
      }
      return undefined;
    };
    const pick = (key: string): string | undefined =>
      typeof raw[key] === "string" && raw[key] !== "" ? raw[key] : undefined;
    const url = pick("url");
    // An absent (`undefined`) field is dropped by `JSON.stringify`.
    return {
      actor,
      preferredUsername: pick("preferredUsername"),
      name: pick("name"),
      summary: pick("summary"),
      url: url && safeProfileUrl(url),
      icon: imageUrl(raw.icon),
      image: imageUrl(raw.image),
      published: pick("published"),
      firstSeenAt: row.first_seen_at ?? undefined,
      locked: raw.manuallyApprovesFollowers === true,
      bot: raw.type === "Service" || raw.type === "Application",
      group: raw.type === "Group",
      fields: profileFields(raw.attachment),
      featureApproval: readFeatureApproval(raw, () => {
        const { following, followedBy } = this.#relationship(actor);
        return {
          followsActor: following,
          followedByActor: followedBy,
          isBlocked: this.#isBlocked(actor),
        };
      }),
      counts: {
        followers: row.followers_total ?? undefined,
        following: row.following_total ?? undefined,
        statuses: row.statuses_total ?? undefined,
      },
    };
  }

  /**
   * `__client/entry?received_at=<ms>&seq_low=<0-32767>` — single-row lookup
   * for `statuses/:id`. `seq_low` disambiguates the (vanishingly rare) case
   * of two rows sharing a millisecond; the common case matches on
   * `received_at` alone.
   */
  #clientEntry(request: Request): Response {
    const row = this.#findClientRow(new URL(request.url));
    if (!row) return json(404, { error: "not found" } as JsonValue);
    return json(200, this.#renderClientRow(row));
  }

  /**
   * `__client/context?received_at=…&seq_low=…&source=…` — the held posts
   * above and below one post in its thread, for `statuses/:id/context`. The
   * parts of the thread that are not held are left out, never fetched.
   */
  #clientContext(request: Request): Response {
    const row = this.#findClientRow(new URL(request.url));
    if (!row) return json(404, { error: "not found" } as JsonValue);
    const object = (JSON.parse(row.json) as Record<string, JsonValue>).object;
    const iri = objectId(object);
    // Peers choose every `inReplyTo`, so a thread can be a loop.
    const seen = new Set<string>(iri ? [iri] : []);

    const ancestors: ClientRow[] = [];
    let parent = parentIri(object);
    // Both limits count the posts that are read, also those left out.
    let above = 0;
    while (parent && !seen.has(parent) && above < MAX_CONTEXT_ANCESTORS) {
      above += 1;
      seen.add(parent);
      const held = this.#resolveLocalObject(parent);
      const heldRow = held && this.#clientRowBySeq(held.source, held.seq);
      if (!heldRow) break;
      if (!this.#isHidden(held.authorIri)) {
        ancestors.unshift(heldRow);
      }
      parent = parentIri(held.object);
    }

    // Each reply is followed by its own replies, as in Mastodon.
    const descendants: ClientRow[] = [];
    let below = 0;
    const addReplies = (target: string): void => {
      for (const reply of this.#repliesTo(target)) {
        if (below >= MAX_CONTEXT_DESCENDANTS) return;
        if (seen.has(reply)) continue;
        below += 1;
        seen.add(reply);
        // By IRI, so an edited reply shows its newest text, once.
        const held = this.#resolveLocalObject(reply);
        const heldRow = held && this.#clientRowBySeq(held.source, held.seq);
        if (!heldRow) continue;
        if (!this.#isHidden(held.authorIri)) {
          descendants.push(heldRow);
        }
        addReplies(reply);
      }
    };
    if (iri) addReplies(iri);

    return json(200, {
      ancestors: ancestors.map((entry) => this.#renderClientRow(entry)),
      descendants: descendants.map((entry) => this.#renderClientRow(entry)),
    });
  }

  /** The IRIs of the held posts that reply to `target`, oldest first. */
  #repliesTo(target: string): string[] {
    return this.#sql
      .exec<{ iri: string | null }>(
        `SELECT iri FROM (
           SELECT json_extract(json, '$.object.id') AS iri, received_at AS at
             FROM inbox
             WHERE target = ?1
               AND COALESCE(type, json_extract(json, '$.type')) = 'Create'
               AND removed_at IS NULL AND verify_state IS NOT 'failed'
           UNION ALL
           SELECT json_extract(json, '$.object.id'), published_at FROM outbox
             WHERE json_extract(json, '$.object.inReplyTo') = ?1
               AND json_extract(json, '$.type') = 'Create'
         ) ORDER BY at LIMIT ?2`,
        target,
        MAX_CONTEXT_DESCENDANTS,
      )
      .toArray()
      .flatMap((row) => (typeof row.iri === "string" ? [row.iri] : []));
  }

  #clientRowBySeq(source: 0 | 1, seq: number): ClientRow | null {
    const row = this.#sql
      .exec<Omit<ClientRow, "source">>(
        source === 1
          ? `SELECT seq, json, published_at AS received_at, NULL AS relayed_by FROM outbox WHERE seq = ?`
          : `SELECT seq, json, received_at, relayed_by FROM inbox WHERE seq = ?`,
        seq,
      )
      .toArray()[0];
    return row ? { ...row, source } : null;
  }

  /** The row that a `received_at`/`seq_low`/`source` cursor names. */
  #findClientRow(url: URL): ClientRow | null {
    const receivedAt = Number(url.searchParams.get("received_at"));
    const seqLow = url.searchParams.get("seq_low");
    const source = url.searchParams.get("source");
    if (!Number.isFinite(receivedAt)) return null;
    const table = source === "1" ? "outbox" : "inbox";
    const timestamp = source === "1" ? "published_at" : "received_at";
    const rows = this.#sql
      .exec<{
        seq: number;
        json: string;
        received_at: number;
        relayed_by: string | null;
      }>(
        source === "1"
          ? `SELECT seq, json, published_at AS received_at, NULL AS relayed_by FROM ${table} WHERE ${timestamp} = ? ORDER BY seq`
          : // `removed_at IS NULL`: a moderator-tombstoned post (#376) 404s here
            // rather than resolving, matching its exclusion from the list reads.
            `SELECT seq, json, received_at, relayed_by FROM ${table} WHERE ${timestamp} = ? AND removed_at IS NULL ORDER BY seq`,
        receivedAt,
      )
      .toArray();
    const row =
      seqLow !== null
        ? (rows.find((r) => r.seq % 32768 === Number(seqLow)) ?? rows[0])
        : rows[0];
    if (!row) return null;
    if (source !== "1") return { ...row, source: 0 };
    const object = objectId((JSON.parse(row.json) as ActivityObject).object);
    return object && this.#ownPostDeleted(object)
      ? null
      : { ...row, source: 1 };
  }

  /**
   * One stored row in the `__client/*` wire shape. The owner's own post has the
   * text of the last edit, also under the id of the row that published it.
   */
  #renderClientRow(row: ClientRow): JsonValue {
    const activity = JSON.parse(row.json) as Record<string, JsonValue>;
    const isOwnPost =
      row.source === 1 &&
      (activity.type === "Create" || activity.type === "Update");
    const post = isOwnPost
      ? this.#lastOwnVersion(objectId(activity.object) ?? "")
      : undefined;
    return this.#renderClientEntry({
      seq: row.seq,
      receivedAt: row.received_at,
      activity: post ? { ...activity, object: post } : activity,
      relayedBy: row.relayed_by,
      source: row.source,
    });
  }

  #renderClientEntry(entry: {
    readonly seq: number;
    readonly receivedAt: number;
    readonly activity: JsonValue;
    readonly relayedBy: string | null;
    readonly source?: 0 | 1;
  }): JsonValue {
    const { replyTo, boost, quote, quoteState } = this.#clientResolved(
      entry.activity,
    );
    const stateOf = (
      activity: JsonValue,
      author: string | null | undefined,
      post = activity,
    ) => {
      const viewer = this.#clientViewer(activity);
      return {
        interactions: this.#clientInteractions(activity, viewer),
        viewer,
        quoteApproval: this.#quoteApproval(
          post as Record<string, JsonValue>,
          author,
        ),
      };
    };
    // A boost names the same post, so it has the same state.
    const state = boost
      ? stateOf(entry.activity, boost.authorIri, { object: boost.object })
      : stateOf(
          entry.activity,
          actorIri((entry.activity as ActivityObject).actor),
        );
    // An absent (`undefined`) field is dropped by `JSON.stringify`.
    return {
      ...entry,
      ...state,
      // Enrich the resolved reply/boost authors too, so a hydrated reblog's
      // `account` renders from the cached profile (a free DO-local read)
      // rather than the IRI-derived fallback.
      actorProfiles: this.#clientActorProfiles(
        entry.activity,
        entry.relayedBy,
        [boost?.authorIri, replyTo?.authorIri, quote?.authorIri],
      ),
      replyTo,
      boost: boost && { ...boost, ...state },
      quote: quote && {
        ...quote,
        ...stateOf({ object: quote.object }, quote.authorIri),
      },
      quoteState,
    } as unknown as JsonValue;
  }

  /**
   * Cached remote profile lookup for `GET /api/v1/accounts/:id`. A missing or
   * old profile is queued for the alarm, so the next look at it is right; this
   * read never waits for the remote server.
   */
  async #clientActor(request: Request): Promise<Response> {
    const actor = new URL(request.url).searchParams.get("actor");
    if (!actor) return json(404, { error: "not found" } as JsonValue);
    if (this.#countsDue(actor) && this.#knowsActor(actor)) {
      this.#queueActorProfile(actor);
      await this.#armAlarm();
    }
    const profile = this.#actorProfile(actor);
    if (!("counts" in profile) && profile.firstSeenAt === undefined) {
      return json(404, { error: "not found" } as JsonValue);
    }
    return json(200, profile as unknown as JsonValue);
  }

  /**
   * `POST __client/actor` — keep the actor document that the owner's search
   * found, so the account opens with its name and picture. The front door read
   * it from the server that owns its id. The alarm then reads the counts.
   *
   * With `listed=1`, the account was only on a page of someone's list. Its counts
   * would take three requests for each account, so they wait until the owner opens
   * it. Until then the row has `listed_at`, and goes with the lists
   * (`#keepRemoteList`).
   */
  async #cacheFoundActor(request: Request): Promise<Response> {
    const body = await request.text();
    if (body.length > ACTOR_PROFILE_MAX_BODY_BYTES) {
      return text(413, "Payload Too Large");
    }
    const document = JSON.parse(body) as { id?: unknown };
    const { id } = document;
    if (typeof id !== "string" || !isSafeTarget(id) || isTooDeep(document)) {
      return text(400, "Bad Request");
    }
    const listed = new URL(request.url).searchParams.get("listed") === "1";
    const now = Date.now();
    this.#sql.exec(
      `INSERT INTO actor_cache (actor, json, fetched_at, first_seen_at, listed_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(actor) DO UPDATE SET json = excluded.json,
           fetched_at = excluded.fetched_at,
           listed_at = CASE WHEN listed_at IS NULL THEN NULL
                            ELSE excluded.listed_at END`,
      id,
      body,
      now,
      this.#firstSeenAt(id) ?? now,
      listed ? now : null,
    );
    if (!listed && this.#countsDue(id)) {
      this.#queueActorProfile(id);
      await this.#armAlarm();
    }
    return new Response(null, { status: 204 });
  }

  /**
   * `__client/search?q=…` — the accounts and posts that this actor holds, for
   * `GET /api/v2/search`. Pure SQL, never a network fetch. The posts can be
   * followers-only or direct, so this is for the owner alone; the client API
   * checks that. Each list has its own `<kind>_limit` (absent: not wanted) and
   * `<kind>_offset`.
   */
  #clientSearch(request: Request): Response {
    const params = new URL(request.url).searchParams;
    const q = (params.get("q") ?? "").trim();
    const page = (kind: string) => {
      const limit = Number(params.get(`${kind}_limit`));
      const offset = Number(params.get(`${kind}_offset`) ?? 0);
      return Number.isSafeInteger(limit) && limit > 0
        ? { limit, offset: Number.isSafeInteger(offset) ? offset : 0 }
        : null;
    };
    const accounts = page("accounts");
    const statuses = page("statuses");
    const found = accounts
      ? this.#searchActors(q, params.get("found"), params.has("following"))
      : [];
    return json(200, {
      exact: found.some(({ rank }) => rank === 0),
      accounts: found
        .slice(
          accounts?.offset ?? 0,
          (accounts?.offset ?? 0) + (accounts?.limit ?? 0),
        )
        .map(({ actor }) => this.#actorProfile(actor)),
      statuses: statuses
        ? this.#searchPosts(q, params.get("author"))
            .slice(statuses.offset, statuses.offset + statuses.limit)
            .map((row) => this.#renderClientRow(row))
        : [],
    } as unknown as JsonValue);
  }

  /**
   * The known accounts that match, best first: followed ones, followers, and
   * any whose profile is cached, but not one that was only on someone's list. `found` is one that the caller just looked up
   * for this query, so it matches whatever its handle is.
   */
  #searchActors(
    q: string,
    found: string | null,
    followingOnly: boolean,
  ): { actor: string; rank: number }[] {
    const rows = this.#sql.exec<{
      actor: string;
      followed: number;
      username: SqlStorageValue;
      name: SqlStorageValue;
      url: SqlStorageValue;
    }>(
      `SELECT known.actor AS actor, MAX(known.followed) AS followed,
              json_extract(c.json, '$.preferredUsername') AS username,
              json_extract(c.json, '$.name') AS name,
              json_extract(c.json, '$.url') AS url
         FROM (SELECT actor, state = 'accepted' AS followed FROM following
               UNION ALL SELECT actor, 0 FROM followers
               UNION ALL SELECT actor, 0 FROM actor_cache
                 WHERE listed_at IS NULL) AS known
         LEFT JOIN actor_cache AS c ON c.actor = known.actor
         WHERE known.actor <> ?
         GROUP BY known.actor`,
      this.#config!.iris.id,
    );
    const string = (value: SqlStorageValue) =>
      typeof value === "string" && value !== "" ? value : null;
    const matches: { actor: string; rank: number; followed: number }[] = [];
    for (const row of rows) {
      if (followingOnly && !row.followed) continue;
      const rank =
        row.actor === found
          ? 0
          : rankAccount(q, {
              actor: row.actor,
              username: string(row.username),
              name: string(row.name),
              url: string(row.url),
            });
      if (rank !== null) {
        matches.push({ actor: row.actor, rank, followed: row.followed });
      }
    }
    return matches.sort(
      (a, b) =>
        a.rank - b.rank ||
        b.followed - a.followed ||
        (a.actor < b.actor ? -1 : 1),
    );
  }

  /**
   * The held posts that match, newest first: the one at an address, or those
   * that have every word. Reads the newest {@link MAX_SEARCHED_ROWS} rows of
   * each table (of the author, when there is one) and tests the newest
   * {@link MAX_SEARCH_CANDIDATES} likely posts. `author` is an actor IRI, or
   * `owner`.
   */
  #searchPosts(q: string, author: string | null): ClientRow[] {
    const isAddress = /^https?:\/\//i.test(q);
    const words = queryWords(q);
    if (words.length === 0) return [];
    const filter = isAddress
      ? {
          sql: ` AND instr(json, ?) > 0
                 AND ? IN (json_extract(json, '$.object.id'),
                           json_extract(json, '$.object.url'))`,
          params: [q, q],
        }
      : wordFilter(words);
    const parts: { sql: string; params: (string | number)[] }[] = [];
    if (author !== "owner") {
      parts.push({
        sql: `SELECT 0 AS source, seq, json, received_at, relayed_by
                FROM (SELECT * FROM inbox ${author ? `WHERE ${INBOX_ACTOR} = ?` : ""}
                        ORDER BY seq DESC LIMIT ?)
                WHERE COALESCE(type, json_extract(json, '$.type')) IN ('Create', 'Update')
                  AND removed_at IS NULL
                  AND (verify_state IS NULL OR verify_state = 'verified')${filter.sql}`,
        params: [
          ...(author ? [author] : []),
          MAX_SEARCHED_ROWS,
          ...filter.params,
        ],
      });
    }
    if (!author || author === "owner") {
      parts.push({
        sql: `SELECT 1 AS source, seq, json, published_at AS received_at, NULL AS relayed_by
                FROM (SELECT * FROM outbox ORDER BY seq DESC LIMIT ?)
                WHERE json_extract(json, '$.type') IN ('Create', 'Update')${filter.sql}`,
        params: [MAX_SEARCHED_ROWS, ...filter.params],
      });
    }
    const rows = this.#sql.exec<ClientRow & Record<string, SqlStorageValue>>(
      `SELECT * FROM (${parts.map((part) => part.sql).join(" UNION ALL ")})
           ORDER BY received_at DESC, source DESC, seq DESC LIMIT ?`,
      ...parts.flatMap((part) => part.params),
      MAX_SEARCH_CANDIDATES,
    );
    const isFound = (row: ClientRow): boolean => {
      const { actor, object } = JSON.parse(row.json) as ActivityObject;
      const shape = objectType(object);
      const id = objectId(object);
      if (!id || !shape) return false;
      if (!POST_SHAPES.includes(shape)) return false;
      if (
        !isAddress &&
        !postMatches(words, object as Record<string, unknown>)
      ) {
        return false;
      }
      if (row.source === 1) return this.#isOwnLastVersion(id, row.seq);
      // The owner who gives the address of one post wants to see it.
      if (!isAddress && this.#isBlocked(actorIri(actor) ?? "")) return false;
      // A peer can write any `url`. It counts only on the origin of the id,
      // or a post could answer for the address of someone else's.
      if (isAddress && q !== id && !sameOrigin(q, id)) return false;
      // Only the copy that the author published last: not one that an edit
      // replaced, and not a post that claims another author's id.
      const held = this.#resolveLocalObject(id);
      return held?.source === 0 && held.seq === row.seq;
    };
    // One row at a time: all of them can be too much for the memory.
    const found: ClientRow[] = [];
    for (const row of rows) if (isFound(row)) found.push(row);
    // The words are in the last edit, and the id of the post is that of the row
    // that published it.
    return found.map((row) => {
      if (row.source !== 1) return row;
      const id = objectId((JSON.parse(row.json) as ActivityObject).object);
      const post = this.#resolveLocalObject(id ?? "");
      return (post && this.#clientRowBySeq(1, post.seq)) ?? row;
    });
  }

  /**
   * What an outbox row stands for in a list: for the row that published a post,
   * the post as it is now, and `null` when it is deleted. An edit is a row of its
   * own, so that is `null` too: the post keeps its id and its place. Any other
   * activity stays as it is.
   */
  #ownPostOfRow(seq: number, activity: ActivityObject): ActivityObject | null {
    if (activity.type !== "Create" && activity.type !== "Update") {
      return activity;
    }
    const post = this.#resolveLocalObject(objectId(activity.object) ?? "");
    return post?.source === 1 && post.seq === seq && post.object !== null
      ? { ...activity, object: post.object }
      : null;
  }

  /** Whether an outbox row holds the owner's post as it is now. */
  #isOwnLastVersion(id: string, seq: number): boolean {
    const last = this.#sql
      .exec<{ seq: number | null }>(
        `SELECT MAX(seq) AS seq FROM outbox
           WHERE json_extract(json, '$.object.id') = ?
             AND json_extract(json, '$.type') IN ('Create', 'Update')`,
        id,
      )
      .one().seq;
    return last === seq && !this.#ownPostDeleted(id);
  }

  /** Whether the owner's `Delete` of this post is in the outbox. */
  #ownPostDeleted(id: string): boolean {
    return (
      this.#sql
        .exec<{ n: number }>(
          `SELECT EXISTS (
             SELECT 1 FROM outbox
               WHERE json_extract(json, '$.object') = ?1
                 AND json_extract(json, '$.type') = 'Delete'
             UNION ALL
             SELECT 1 FROM outbox
               WHERE json_extract(json, '$.object.id') = ?1
                 AND json_extract(json, '$.type') = 'Delete') AS n`,
          id,
        )
        .one().n > 0
    );
  }

  /**
   * Whether this actor already has a tie to a remote one. An account id is
   * only an encoded IRI, so without this check a client could make the alarm
   * fetch any URL.
   */
  #knowsActor(actor: string): boolean {
    return (
      this.#sql
        .exec<{ n: number }>(
          `SELECT EXISTS (SELECT 1 FROM following WHERE actor = ?1)
               OR EXISTS (SELECT 1 FROM followers WHERE actor = ?1)
               OR EXISTS (SELECT 1 FROM actor_cache WHERE actor = ?1) AS n`,
          actor,
        )
        .one().n > 0
    );
  }

  /** Whether an actor's profile counts are missing or older than their TTL. */
  #countsDue(actor: string): boolean {
    const row = this.#sql
      .exec<{ counted_at: number | null }>(
        `SELECT counted_at FROM actor_cache WHERE actor = ?`,
        actor,
      )
      .toArray()[0];
    return (row?.counted_at ?? 0) < Date.now() - ACTOR_COUNTS_TTL_MS;
  }

  /**
   * `__client/relationships?actor=…&actor=…` — the owner's follow and block
   * state for each actor, for `GET /api/v1/accounts/relationships`.
   */
  #clientRelationships(request: Request): Response {
    let queued: Set<string> | undefined;
    const queuedFollows = () => (queued ??= this.#queuedFollows());
    const items = new URL(request.url).searchParams
      .getAll("actor")
      .map((actor) => this.#relationship(actor, queuedFollows));
    return json(200, { items });
  }

  /**
   * The owner's follow and block state for one actor. When the account moved
   * and we follow its new address, the old one reads as followed too.
   */
  #relationship(actor: string, queuedFollows = () => this.#queuedFollows()) {
    const followed = this.#followedAddress(actor) ?? actor;
    const row = this.#sql
      .exec<{
        follow_state: string | null;
        delivery: string | null;
        follower: number;
        accepted_at: number | null;
        note: string | null;
      }>(
        `SELECT (SELECT state FROM following WHERE actor = ?2) AS follow_state,
                (SELECT delivery FROM following WHERE actor = ?2) AS delivery,
                (SELECT COUNT(*) FROM followers WHERE actor = ?1) AS follower,
                (SELECT accepted_at FROM followers WHERE actor = ?1) AS accepted_at,
                (SELECT note FROM account_note WHERE actor = ?1) AS note`,
        actor,
        followed,
      )
      .one();
    const mute = this.#muteOf(actor);
    return {
      actor,
      following: row.follow_state === "accepted",
      // A follow whose delivery was given up (#646) waits for nobody.
      requested:
        row.follow_state === "pending" &&
        (row.delivery !== "undelivered" || queuedFollows().has(followed)),
      followedBy: row.follower > 0 && row.accepted_at !== null,
      requestedBy: row.follower > 0 && row.accepted_at === null,
      blocking: this.#isAccountBlocked(actor),
      blockingServer: this.#serverBlocks.has(actor),
      muting: !!mute,
      mutingNotifications: mute?.notifications === 1,
      endorsed:
        row.follow_state === "accepted" && this.#featured.hasAccount(followed),
      note: row.note ?? "",
    };
  }

  // -- dedup -----------------------------------------------------------------

  #alreadySeen(id: string): boolean {
    return (
      this.#sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM seen WHERE id = ?`, id)
        .one().n > 0
    );
  }

  #recordSeen(id: string): void {
    const now = Date.now();
    this.#sql.exec(`DELETE FROM seen WHERE seen_at < ?`, now - SEEN_TTL_MS);
    this.#sql.exec(
      `INSERT OR IGNORE INTO seen (id, seen_at) VALUES (?, ?)`,
      id,
      now,
    );
  }

  // -- delivery --------------------------------------------------------------

  #enqueueDelivery(inbox: string, json: string): void {
    this.#sql.exec(
      `INSERT INTO delivery (inbox, json, attempts, next_at) VALUES (?, ?, 0, ?)`,
      inbox,
      json,
      Date.now(),
    );
  }

  /**
   * Alarm-driven delivery has no HTTP response to hang the `x-ap-outcome`
   * header off (see `log.ts`), so these events go straight to `console`
   * instead of through the front-door Logger — visible via `wrangler tail`.
   * Reproduces `@dwk/log`'s `consoleLogger` record shape (`{ level, event,
   * time, ...fields }`) and severity table (`spec/observability.md`): a
   * blocked SSRF attempt or a will-retry failure is `warn`, not `error` —
   * only a permanently-dropped delivery is. Never includes activity bodies,
   * keys, or tokens (redaction policy). The metrics half of the vocabulary
   * has no console-shaped escape hatch, so the matching counter is instead
   * accumulated via {@link #recordMetric} and drained to the front door's
   * injected `Metrics` on the next forwarded request.
   */
  #logDelivery(
    event: ActivityPubLogEvent,
    fields: Record<string, string | number | boolean>,
  ): void {
    const level: "info" | "warn" | "error" =
      event === ActivityPubLogEvent.DeliverySucceeded ||
      event === ActivityPubLogEvent.DeliveryDeferred ||
      event === ActivityPubLogEvent.CircuitClosed ||
      event === ActivityPubLogEvent.FollowerGone ||
      event === ActivityPubLogEvent.PushSent ||
      event === ActivityPubLogEvent.PushSubscriptionRemoved ||
      event === ActivityPubLogEvent.ProfileUpdate
        ? "info"
        : fields.dropped === true
          ? "error"
          : "warn";
    const line = JSON.stringify({
      level,
      event,
      time: new Date().toISOString(),
      ...fields,
    });
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.info(line);
    // Counter parity (spec/observability.md: the same `(event, fields)` goes
    // to both seams): the matching count accumulates durably here and reaches
    // the injected `Metrics` when the front door next drains it.
    this.#recordMetric(event, fields);
  }

  /**
   * Accumulate one occurrence of `(event, fields)` for the injected `Metrics`
   * seam the DO cannot call directly. Identical outcomes coalesce into one row
   * (fields serialize with sorted keys); at the table's cardinality cap a new
   * key tallies into the {@link ActivityPubLogEvent.MetricsOverflow} counter
   * instead, so the count survives even when its attribution cannot. A single
   * upsert does both the write and the was-it-a-new-row check: `RETURNING n`
   * yields `1` only for a freshly created row (an existing row increments to
   * ≥ 2), so the cap's row count runs only on that path.
   */
  #recordMetric(
    event: string,
    fields: Record<string, string | number | boolean>,
  ): void {
    const canonical: Record<string, string | number | boolean> = {};
    for (const key of Object.keys(fields).sort()) {
      canonical[key] = fields[key] as string | number | boolean;
    }
    const serialized = JSON.stringify(canonical);
    const n = this.#sql
      .exec<{ n: number }>(
        `INSERT INTO pending_metrics (event, fields, n) VALUES (?, ?, 1)
           ON CONFLICT(event, fields) DO UPDATE SET n = n + 1
           RETURNING n`,
        event,
        serialized,
      )
      .one().n;
    if (n > 1) return; // coalesced into an existing key: row count unchanged
    // The overflow tally itself is exempt from the cap, so a full table can
    // always still count (it adds at most one row beyond the cap).
    if (event === ActivityPubLogEvent.MetricsOverflow) return;
    if (this.#pendingMetricRows() > MAX_PENDING_METRIC_ROWS) {
      this.#sql.exec(
        `DELETE FROM pending_metrics WHERE event = ? AND fields = ?`,
        event,
        serialized,
      );
      this.#recordMetric(ActivityPubLogEvent.MetricsOverflow, {});
    }
  }

  #pendingMetricRows(): number {
    return this.#sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM pending_metrics`)
      .one().n;
  }

  /**
   * Drain accumulated counter deltas for the front door to replay into the
   * injected `Metrics`, bounded per response: at most {@link DRAIN_ROW_LIMIT}
   * distinct deltas (header size) totalling {@link DRAIN_COUNT_BUDGET}
   * occurrences (replay burst). A row larger than the remaining budget is
   * split — the drained part is decremented off, the rest stays queued for the
   * next drain — so a backlog is never dropped, only spread across requests.
   * Selection order (`event, fields`) is deterministic, not FIFO/fair: under
   * sustained churn with rare drains, alphabetically-later keys can be
   * delayed behind ever-reincremented earlier ones — acceptable because these
   * counters are delay-tolerant aggregates, and never lost (the cardinality
   * cap, not ordering, is the only place attribution degrades).
   */
  #drainPendingMetrics(): PendingMetric[] {
    const rows = this.#sql
      .exec<{ event: string; fields: string; n: number }>(
        `SELECT event, fields, n FROM pending_metrics
           ORDER BY event, fields LIMIT ?`,
        DRAIN_ROW_LIMIT,
      )
      .toArray();
    const drained: PendingMetric[] = [];
    let budget = DRAIN_COUNT_BUDGET;
    for (const row of rows) {
      if (budget <= 0) break;
      const take = Math.min(row.n, budget);
      budget -= take;
      let fields: Record<string, string | number | boolean>;
      try {
        fields = JSON.parse(row.fields) as Record<
          string,
          string | number | boolean
        >;
      } catch {
        // An unreadable row can never drain; delete it rather than wedge the
        // queue re-selecting it forever.
        this.#sql.exec(
          `DELETE FROM pending_metrics WHERE event = ? AND fields = ?`,
          row.event,
          row.fields,
        );
        continue;
      }
      drained.push({ event: row.event, fields, n: take });
      if (take === row.n) {
        this.#sql.exec(
          `DELETE FROM pending_metrics WHERE event = ? AND fields = ?`,
          row.event,
          row.fields,
        );
      } else {
        this.#sql.exec(
          `UPDATE pending_metrics SET n = n - ? WHERE event = ? AND fields = ?`,
          take,
          row.event,
          row.fields,
        );
      }
    }
    return drained;
  }

  /**
   * `host`'s open delivery circuit, or `null` when deliveries to it should be
   * attempted (no failure streak, below the threshold, or the cooldown has
   * elapsed — the half-open probe). `dead` marks a host failing for longer
   * than {@link CIRCUIT_DEAD_AFTER_MS}.
   */
  #openCircuit(host: string): { until: number; dead: boolean } | null {
    const now = Date.now();
    const row = this.#sql
      .exec<{ open_until: number; first_failed_at: number }>(
        `SELECT open_until, first_failed_at FROM peer_circuit
           WHERE host = ? AND open_until > ?`,
        host,
        now,
      )
      .toArray()[0];
    if (!row) return null;
    return {
      until: row.open_until,
      dead: now - row.first_failed_at >= CIRCUIT_DEAD_AFTER_MS,
    };
  }

  /**
   * Count one retryable delivery failure to `host`, opening its circuit once
   * the streak reaches {@link CIRCUIT_FAILURE_THRESHOLD}. A failed half-open
   * probe re-opens it at once with double the previous cooldown.
   */
  #recordCircuitFailure(host: string): void {
    const now = Date.now();
    const row = this.#sql
      .exec<{ failures: number; trips: number }>(
        `INSERT INTO peer_circuit (host, failures, first_failed_at) VALUES (?, 1, ?)
           ON CONFLICT (host) DO UPDATE SET failures = failures + 1
           RETURNING failures, trips`,
        host,
        now,
      )
      .toArray()[0]!;
    if (row.failures < CIRCUIT_FAILURE_THRESHOLD) return;
    const cooldownMs = Math.min(
      CIRCUIT_BASE_COOLDOWN_MS * 2 ** row.trips,
      CIRCUIT_MAX_COOLDOWN_MS,
    );
    this.#sql.exec(
      `UPDATE peer_circuit SET open_until = ?, trips = trips + 1 WHERE host = ?`,
      now + cooldownMs,
      host,
    );
    this.#logDelivery(ActivityPubLogEvent.CircuitOpened, {
      targetHost: host,
      failures: row.failures,
      cooldownMs,
    });
  }

  /** Clear `host`'s failure streak; logs when a circuit that had opened closes. */
  #closeCircuit(host: string): void {
    const closed = this.#sql
      .exec<{ trips: number }>(
        `DELETE FROM peer_circuit WHERE host = ? RETURNING trips`,
        host,
      )
      .toArray()[0];
    if (closed && closed.trips > 0) {
      this.#logDelivery(ActivityPubLogEvent.CircuitClosed, {
        targetHost: host,
      });
    }
  }

  /**
   * The signature profile `host` is known to want for deliveries, or
   * `undefined` to double-knock (draft-cavage first). Only RFC 9421 peers are
   * recorded; an expired row reads as unknown, and so does a `cavage` one,
   * which a release that knocked with RFC 9421 first wrote.
   */
  #signaturePreference(host: string): SignatureProfile | undefined {
    const row = this.#sql
      .exec<{ profile: string }>(
        `SELECT profile FROM sig_pref WHERE host = ? AND at > ?`,
        host,
        Date.now() - SIG_PREF_TTL_MS,
      )
      .toArray()[0];
    return row?.profile === "rfc9421" ? "rfc9421" : undefined;
  }

  /**
   * Process every due delivery row once: sign and `POST` it, deleting on
   * success or permanent failure and rescheduling with exponential backoff on a
   * retryable one. Returns how many rows it attempted. Re-arms the alarm for the
   * next due row, if any.
   */
  async #processDeliveries(): Promise<number> {
    const signer = this.#deliverySigner();
    const integrity = await this.#integritySigner();
    const userAgent = this.#deliveryUserAgent();
    const now = Date.now();
    const due = this.#sql
      .exec<{
        seq: number;
        inbox: string;
        json: string | null;
        attempts: number;
      }>(
        // The owner's own activities first. A forward whose activity is not
        // there any more has no text.
        `SELECT seq, inbox, attempts, CASE WHEN inbox_seq IS NULL THEN json ELSE
             (SELECT i.json FROM inbox i WHERE i.seq = inbox_seq AND i.removed_at IS NULL)
           END AS json
           FROM delivery WHERE next_at <= ?
           ORDER BY inbox_seq IS NOT NULL, next_at ASC LIMIT ?`,
        now,
        DELIVERY_BATCH,
      )
      .toArray();
    if (due.length > 0) {
      this.#sql.exec(
        `DELETE FROM sig_pref WHERE at <= ?`,
        now - SIG_PREF_TTL_MS,
      );
    }

    for (const row of due) {
      const { json } = row;
      if (!signer || json === null) {
        // No signing key configured, or no text: we can never deliver.
        this.#sql.exec(`DELETE FROM delivery WHERE seq = ?`, row.seq);
        continue;
      }
      const targetHost = hostFromUrl(row.inbox) ?? "unknown";
      const circuit = this.#openCircuit(targetHost);
      if (circuit) {
        if (circuit.dead) {
          this.#sql.exec(`DELETE FROM delivery WHERE seq = ?`, row.seq);
          this.#logDelivery(ActivityPubLogEvent.DeliveryFailed, {
            targetHost,
            status: 0,
            attempts: row.attempts,
            dropped: true,
            reason: "circuit_open",
          });
        } else {
          // Not attempted, so no retry attempt is spent.
          this.#sql.exec(
            `UPDATE delivery SET next_at = ? WHERE seq = ?`,
            circuit.until,
            row.seq,
          );
          this.#logDelivery(ActivityPubLogEvent.DeliveryDeferred, {
            targetHost,
          });
        }
        continue;
      }
      const preference = this.#signaturePreference(targetHost);
      try {
        // FEP-8b32: this actor's own activities carry an integrity proof; a
        // forwarded/relayed one is left as-is (see `signOwnActivity`).
        const body = integrity ? await signOwnActivity(json, integrity) : json;
        const result = await deliverActivity(
          row.inbox,
          body,
          signer,
          fetch,
          userAgent,
          { timeoutMs: OUTBOUND_TIMEOUT_MS, preference },
        );
        // Any answer but a retryable one proves the host is up; a retryable
        // one (network error, 5xx, 408, 429) counts toward its circuit.
        if (result.ok || !result.retryable) this.#closeCircuit(targetHost);
        else this.#recordCircuitFailure(targetHost);
        if (result.ok) {
          this.#sql.exec(`DELETE FROM delivery WHERE seq = ?`, row.seq);
          this.#recordFollowTry(json, result.status);
          if (result.profile === "rfc9421" && preference !== "rfc9421") {
            this.#sql.exec(
              `INSERT INTO sig_pref (host, profile, at) VALUES (?, 'rfc9421', ?)
                 ON CONFLICT (host) DO UPDATE SET profile = excluded.profile, at = excluded.at`,
              targetHost,
              Date.now(),
            );
          }
          this.#logDelivery(ActivityPubLogEvent.DeliverySucceeded, {
            targetHost,
            status: result.status,
          });
        } else if (!result.retryable) {
          this.#sql.exec(`DELETE FROM delivery WHERE seq = ?`, row.seq);
          this.#recordFollowTry(json, result.status);
          this.#logDelivery(ActivityPubLogEvent.DeliveryFailed, {
            targetHost,
            status: result.status,
            attempts: row.attempts + 1,
            dropped: true,
          });
        } else {
          const dropped = this.#rescheduleOrDrop(
            "delivery",
            row.seq,
            row.attempts,
          );
          this.#recordFollowTry(json, result.status);
          this.#logDelivery(ActivityPubLogEvent.DeliveryFailed, {
            targetHost,
            status: result.status,
            attempts: row.attempts + 1,
            dropped,
          });
        }
      } catch (error) {
        if (error instanceof DeliveryBlockedError) {
          // Unsafe target — never reachable; drop it.
          this.#sql.exec(`DELETE FROM delivery WHERE seq = ?`, row.seq);
          this.#logDelivery(ActivityPubLogEvent.DeliveryBlocked, {
            targetHost,
            reason: error.reason,
          });
        } else {
          const dropped = this.#rescheduleOrDrop(
            "delivery",
            row.seq,
            row.attempts,
          );
          this.#recordFollowTry(json, 0);
          this.#logDelivery(ActivityPubLogEvent.DeliveryFailed, {
            targetHost,
            status: 0,
            attempts: row.attempts + 1,
            dropped,
          });
        }
      }
    }

    await this.#armAlarm();
    return due.length;
  }

  /**
   * Process due origin verifications of group-relayed activities (§2.2): one
   * bounded fetch per row, coalesced by origin within the batch (rows for a
   * host that already failed this pass are rescheduled without a fetch).
   * Outcomes: `verified` advances the inbox row, and content takes the text
   * of the origin in place of the group's copy; a definitive refutation
   * (present-when-expected-gone, content gone-when-expected-present, or a
   * parsed AS2 document that is not the one the activity names, or not by its
   * actor) DELETES the inbox row and bumps
   * the persisted failure counter; a vote's 404 is inconclusive (queue row
   * dropped, inbox row stays pending — vote IRIs are often not public); a
   * 2xx with a non-JSON body (CDN error page) and transient errors back off
   * and — at the attempts ceiling — leave the row `pending` (unreachable is
   * not refuted).
   */
  async #processVerifications(): Promise<number> {
    const now = Date.now();
    const due = this.#sql
      .exec<{
        seq: number;
        activity_id: string;
        target: string;
        expect: string;
        attempts: number;
      }>(
        `SELECT seq, activity_id, target, expect, attempts FROM verify_queue
           WHERE next_at <= ? ORDER BY next_at ASC LIMIT ?`,
        now,
        DELIVERY_BATCH,
      )
      .toArray();

    const failedOrigins = new Set<string>();
    for (const row of due) {
      if (Date.now() - now >= LOOKUP_BUDGET_MS) break;
      if (!isSafeTarget(row.target)) {
        // Never verifiable — refuse to keep unverifiable relayed content.
        this.#dropRelayedRow(row.seq, row.activity_id);
        continue;
      }
      const origin = new URL(row.target).origin;
      if (failedOrigins.has(origin)) {
        this.#rescheduleOrDrop("verify_queue", row.seq, row.attempts);
        continue;
      }
      let response: Response | null;
      let served = row.target;
      try {
        // Routed through safeFetch (not the bare global `fetch`) so a
        // redirect on this already-validated target is re-validated hop by
        // hop, the same SSRF guard the initial `isSafeTarget` check applies
        // to `row.target` itself (#298).
        ({ response, url: served } = await safeFetch(
          fetch,
          row.target,
          { headers: await this.#signedGetHeaders(row.target) },
          { allowedSchemes: ["https:"], timeoutMs: OUTBOUND_TIMEOUT_MS },
        ));
      } catch {
        response = null;
      }
      if (response === null) {
        failedOrigins.add(origin);
        this.#rescheduleOrDrop("verify_queue", row.seq, row.attempts);
        continue;
      }
      // The author's own copy can arrive during the fetch, and settles it.
      if (!this.#relayedActivity(row.activity_id)) {
        this.#sql.exec(`DELETE FROM verify_queue WHERE seq = ?`, row.seq);
        continue;
      }
      const gone = response.status === 404 || response.status === 410;
      if (row.expect === "gone") {
        if (gone) {
          this.#markVerified(row.seq, row.activity_id);
        } else if (response.ok) {
          // The relayed Delete claims an object its origin still serves.
          this.#dropRelayedRow(row.seq, row.activity_id);
        } else {
          this.#rescheduleOrDrop("verify_queue", row.seq, row.attempts);
        }
        continue;
      }
      // expect === "present" | "vote"
      if (response.ok) {
        let doc: unknown = null;
        const body = isActivityMediaType(response.headers.get("content-type"))
          ? await readBodyCapped(response, ACTOR_PROFILE_MAX_BODY_BYTES)
          : null;
        if (body !== null) {
          try {
            doc = JSON.parse(body) as unknown;
          } catch {
            doc = null;
          }
        }
        if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
          // A 2xx whose body is not an AS2 document (a CDN/proxy error page,
          // a challenge interstitial) proves nothing either way — transient,
          // never a refutation that deletes content.
          this.#rescheduleOrDrop("verify_queue", row.seq, row.attempts);
          continue;
        }
        const relayed = this.#relayedActivity(row.activity_id);
        const confirmed =
          relayed && sameOrigin(served, row.target) && !isTooDeep(doc)
            ? confirmedActivity(
                relayed,
                row.target,
                doc as Record<string, JsonValue>,
              )
            : undefined;
        if (confirmed) {
          this.#confirmRelayed(row.activity_id, confirmed, false);
        } else {
          this.#dropRelayedRow(row.seq, row.activity_id);
        }
      } else if (gone) {
        if (row.expect === "vote") {
          // Platforms routinely 404 vote IRIs they never serve publicly —
          // inconclusive: stop verifying, keep the (provisional) row pending.
          this.#sql.exec(`DELETE FROM verify_queue WHERE seq = ?`, row.seq);
        } else {
          this.#dropRelayedRow(row.seq, row.activity_id);
        }
      } else {
        this.#rescheduleOrDrop("verify_queue", row.seq, row.attempts);
      }
    }

    await this.#armAlarm();
    return due.length;
  }

  /** Queue one actor-document hydration without duplicating work. */
  #queueActorProfile(actor: string): void {
    this.#sql.exec(
      `INSERT INTO actor_profile_queue (actor, attempts, next_at) VALUES (?, 0, ?)
         ON CONFLICT(actor) DO NOTHING`,
      actor,
      Date.now() + ACTOR_PROFILE_DEBOUNCE_MS,
    );
  }

  /**
   * Refresh a bounded batch of remote actor documents from the alarm. The
   * cache is deliberately best-effort: a missing or stale profile never hides
   * an inbox activity, it only falls back to the deterministic synthesized
   * account that phase 2 already returned.
   */
  async #processActorProfiles(): Promise<number> {
    const start = Date.now();
    const due = this.#sql
      .exec<{ actor: string; attempts: number }>(
        `SELECT actor, attempts FROM actor_profile_queue WHERE next_at <= ?
           ORDER BY next_at ASC LIMIT ?`,
        Date.now(),
        DELIVERY_BATCH,
      )
      .toArray();
    let counted = 0;
    for (const row of due) {
      if (Date.now() - start >= LOOKUP_BUDGET_MS) break;
      if (!isSafeTarget(row.actor)) {
        this.#sql.exec(
          `DELETE FROM actor_profile_queue WHERE actor = ?`,
          row.actor,
        );
        continue;
      }
      const countsDue = this.#countsDue(row.actor);
      // Counts take three more fetches. Past the budget the row stays due, so
      // the alarm fires again for it at once.
      if (countsDue && counted >= ACTOR_COUNTS_BATCH) continue;
      if (countsDue) counted += 1;
      let response: Response | null = null;
      try {
        ({ response } = await safeFetch(
          fetch,
          row.actor,
          { headers: await this.#signedGetHeaders(row.actor) },
          { allowedSchemes: ["https:"], timeoutMs: OUTBOUND_TIMEOUT_MS },
        ));
      } catch {
        // Retried below using the same bounded backoff policy as deliveries.
      }
      if (!response?.ok) {
        const next = row.attempts + 1;
        if (next >= this.#deliveryPolicy("deliveryMaxAttempts", 8)) {
          this.#sql.exec(
            `DELETE FROM actor_profile_queue WHERE actor = ?`,
            row.actor,
          );
        } else {
          const delay =
            this.#deliveryPolicy("deliveryBaseDelayMs", 60_000) *
            2 ** row.attempts;
          this.#sql.exec(
            `UPDATE actor_profile_queue SET attempts = ?, next_at = ? WHERE actor = ?`,
            next,
            Date.now() + delay,
            row.actor,
          );
        }
        continue;
      }
      const body = await readBodyCapped(response, ACTOR_PROFILE_MAX_BODY_BYTES);
      let doc: unknown = null;
      if (body !== null) {
        try {
          doc = JSON.parse(body) as unknown;
        } catch {
          // Invalid actor JSON is a terminal profile-cache miss, not a retry.
        }
      }
      if (
        !doc ||
        typeof doc !== "object" ||
        Array.isArray(doc) ||
        isTooDeep(doc)
      ) {
        this.#sql.exec(
          `DELETE FROM actor_profile_queue WHERE actor = ?`,
          row.actor,
        );
        continue;
      }
      const now = Date.now();
      const profile = JSON.stringify(doc);
      const isCached =
        this.#sql
          .exec(`SELECT 1 FROM actor_cache WHERE actor = ?`, row.actor)
          .toArray().length > 0;
      if (!isCached && !this.#isFollowed(row.actor)) {
        this.#quota.add(hostFromUrl(row.actor) ?? "unknown", profile.length);
      }
      // No longer only on a list: the owner opened it, or it was active here.
      this.#sql.exec(
        `INSERT INTO actor_cache (actor, json, fetched_at, first_seen_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(actor) DO UPDATE SET json = excluded.json,
             fetched_at = excluded.fetched_at, listed_at = NULL`,
        row.actor,
        profile,
        now,
        this.#firstSeenAt(row.actor) ?? now,
      );
      // The account cancelled its move: the owner can follow it again.
      if (!objectId((doc as Record<string, JsonValue>).movedTo)) {
        this.#forgetMove(row.actor);
      }
      if (countsDue) {
        await this.#refreshActorCounts(
          row.actor,
          doc as Record<string, unknown>,
        );
      }
      this.#sql.exec(
        `DELETE FROM actor_profile_queue WHERE actor = ?`,
        row.actor,
      );
    }
    this.#settleHeldNotifications();
    this.#streamNamed();
    await this.#armAlarm();
    return due.length;
  }

  /**
   * Read `totalItems` from a remote actor's `followers`, `following` and
   * `outbox` collections (never their pages). Best-effort: a collection that
   * does not answer keeps the last count, and all wait for the next TTL.
   */
  async #refreshActorCounts(
    actor: string,
    doc: Record<string, unknown>,
  ): Promise<void> {
    const total = async (collection: unknown): Promise<number | null> => {
      if (
        typeof collection !== "string" ||
        !isSafeTarget(collection) ||
        !sameOrigin(collection, actor)
      ) {
        return null;
      }
      try {
        const { response } = await safeFetch(
          fetch,
          collection,
          { headers: await this.#signedGetHeaders(collection) },
          { allowedSchemes: ["https:"], timeoutMs: OUTBOUND_TIMEOUT_MS },
        );
        if (!response.ok) {
          await response.body?.cancel();
          return null;
        }
        const body = await readBodyCapped(
          response,
          ACTOR_PROFILE_MAX_BODY_BYTES,
        );
        const count = (
          JSON.parse(body ?? "null") as { totalItems?: unknown } | null
        )?.totalItems;
        return Number.isSafeInteger(count) && (count as number) >= 0
          ? (count as number)
          : null;
      } catch {
        return null;
      }
    };
    const [followers, following, statuses] = await Promise.all([
      total(doc.followers),
      total(doc.following),
      total(doc.outbox),
    ]);
    this.#sql.exec(
      `UPDATE actor_cache SET
         followers_total = COALESCE(?, followers_total),
         following_total = COALESCE(?, following_total),
         statuses_total = COALESCE(?, statuses_total),
         counted_at = ?
       WHERE actor = ?`,
      followers,
      following,
      statuses,
      Date.now(),
      actor,
    );
  }

  /**
   * Hard-delete resolved `Flag` reports past their retention window (#502).
   * `Ignore`(Flag) only tombstones a report (`resolved_at`); the row itself
   * keeps occupying DO SQLite storage until this sweep runs, which is what
   * actually reclaims it, on a delay long enough for post-resolution audit.
   * Runs from the alarm like every other queue, never inline on `Ignore`, so
   * a burst of resolutions never blocks a single request.
   */
  async #pruneResolvedReports(): Promise<number> {
    const due = this.#sql
      .exec<{ id: string }>(
        `SELECT id FROM report_prune WHERE next_at <= ? ORDER BY next_at ASC LIMIT ?`,
        Date.now(),
        DELIVERY_BATCH,
      )
      .toArray();
    for (const row of due) {
      this.#sql.exec(
        `DELETE FROM inbox WHERE id = ? AND type = 'Flag' AND resolved_at IS NOT NULL`,
        row.id,
      );
      this.#sql.exec(`DELETE FROM report_prune WHERE id = ?`, row.id);
    }
    await this.#armAlarm();
    return due.length;
  }

  /**
   * Queue the push of an `inbox` row, when it is a notification. It waits as
   * long as the fetch of the actor's profile, which gives the name to show.
   */
  #queuePush(seq: number, activity: ActivityObject): void {
    // The alarm confirms relayed posts, perhaps with no config.
    if (this.#config ? !this.#config.webPush : !this.#kvGet("webPush")) return;
    const listed = this.#notificationType(seq, activity);
    if (!listed) return;
    const actor = actorIri(activity.actor);
    const type: PushNotification["type"] =
      listed === "follow" && actor && this.#relationship(actor).requestedBy
        ? "follow_request"
        : listed;
    this.#sql.exec(
      `INSERT INTO push_queue (inbox_seq, type, next_at) VALUES (?, ?, ?)`,
      seq,
      type,
      Date.now() + ACTOR_PROFILE_DEBOUNCE_MS,
    );
  }

  /** Take the due rows of one kind, so that no other pass takes them too. */
  #claimPushes(kind: "IS NULL" | "IS NOT NULL"): PushRow[] {
    const now = Date.now();
    return this.#sql
      .exec<PushRow>(
        `UPDATE push_queue SET next_at = ? WHERE seq IN (
           SELECT seq FROM push_queue
             WHERE next_at <= ? AND subscription ${kind}
             ORDER BY next_at LIMIT ?)
           RETURNING seq, inbox_seq, type, subscription, attempts`,
        now + PUSH_LEASE_MS,
        now,
        DELIVERY_BATCH,
      )
      .toArray();
  }

  /**
   * Send the due Web Push messages. `#config` can be `null` here (an alarm on a
   * cold isolate), so this reads only what is persisted.
   */
  async #processPushes(): Promise<number> {
    const stored = this.#kvGet("webPush");
    if (!stored) {
      this.#sql.exec(`DELETE FROM push_queue`);
      return 0;
    }
    let sender: PushSender | null = null;
    const processed = async (
      rows: readonly PushRow[],
      run: (row: PushRow, sender: PushSender) => Promise<void>,
    ): Promise<number> => {
      // Side by side, so that one slow push service does not hold up the rest.
      await Promise.all(
        rows.map(async (row) => {
          try {
            sender ??= createPushSender({
              webPush: JSON.parse(stored) as WebPushConfig,
              // `createMastodonStore` throws when the binding is missing.
              env: this.env as WebPushEnv,
              fetch,
              userAgent: this.#deliveryUserAgent(),
            });
            await run(row, sender);
          } catch (error) {
            this.#retryPush(row, {
              reason: "error",
              errorName: error instanceof Error ? error.name : "unknown",
            });
          }
        }),
      );
      return rows.length;
    };
    const count =
      (await processed(this.#claimPushes("IS NULL"), (row, to) =>
        this.#expandPush(row, to),
      )) +
      (await processed(this.#claimPushes("IS NOT NULL"), (row, to) =>
        this.#sendPush(row, to),
      ));
    await this.#armAlarm();
    return count;
  }

  /** Make one row for each subscription that wants this notification. */
  async #expandPush(row: PushRow, sender: PushSender): Promise<void> {
    const notification = this.#pushNotification(row);
    if (notification === "unverified") {
      this.#retryPush(row, { reason: "unverified" });
      return;
    }
    const targets = notification ? await sender.targets(row.type) : [];
    this.#sql.exec(`DELETE FROM push_queue WHERE seq = ?`, row.seq);
    if (!notification || targets.length === 0) return;
    const { following, followedBy } = this.#relationship(notification.actor);
    const isAllowed: Readonly<Record<PushPolicy, boolean>> = {
      all: true,
      followed: following,
      follower: followedBy,
      none: false,
    };
    for (const { id, policy } of targets) {
      if (!isAllowed[policy]) continue;
      this.#sql.exec(
        `INSERT INTO push_queue (inbox_seq, type, subscription, next_at)
           VALUES (?, ?, ?, ?)`,
        row.inbox_seq,
        row.type,
        id,
        Date.now(),
      );
    }
  }

  async #sendPush(row: PushRow, sender: PushSender): Promise<void> {
    const notification = this.#pushNotification(row);
    const result =
      notification && notification !== "unverified" && row.subscription !== null
        ? await sender.send(row.subscription, notification)
        : null;
    const target = {
      targetHost: result?.host ?? "unknown",
      status: result?.status ?? 0,
    };
    if (result?.outcome === "retry") {
      this.#retryPush(row, target);
      return;
    }
    this.#sql.exec(`DELETE FROM push_queue WHERE seq = ?`, row.seq);
    if (result?.outcome === "sent") {
      this.#logDelivery(ActivityPubLogEvent.PushSent, {
        ...target,
        type: row.type,
      });
    } else if (result?.outcome === "removed") {
      this.#logDelivery(ActivityPubLogEvent.PushSubscriptionRemoved, {
        ...target,
        type: row.type,
      });
    } else if (result?.outcome === "refused") {
      this.#logDelivery(ActivityPubLogEvent.PushFailed, {
        ...target,
        type: row.type,
        attempts: row.attempts + 1,
        dropped: true,
      });
    }
  }

  /** Try this push again later, or give it up at the attempts ceiling. */
  #retryPush(row: PushRow, why: Record<string, string | number>): void {
    const dropped = this.#rescheduleOrDrop("push_queue", row.seq, row.attempts);
    // To wait for a check is no failure.
    if (why.reason === "unverified" && !dropped) return;
    this.#logDelivery(ActivityPubLogEvent.PushFailed, {
      ...why,
      type: row.type,
      attempts: row.attempts + 1,
      dropped,
    });
  }

  /**
   * What a queued push says, from the row as it is now. `null` when there is
   * nothing to say any more: it was undone, removed or dismissed, it is old, it
   * waits in a request, or the owner blocked or muted the account since.
   * `"unverified"` while its origin has not confirmed a relayed activity, or the
   * notification policy waits for the profile: a push cannot be taken back.
   */
  #pushNotification(row: PushRow): PushNotification | "unverified" | null {
    const [stored] = this.#sql
      .exec<{
        json: string;
        received_at: number;
        relayed_by: string | null;
        verify_state: string | null;
        filtered: number | null;
      }>(
        `SELECT json, received_at, relayed_by, verify_state, filtered FROM inbox
           WHERE seq = ? AND removed_at IS NULL AND received_at > ?
             AND filtered IS NOT ${FILTERED}
             AND ${NOT_DISMISSED}`,
        row.inbox_seq,
        Date.now() - PUSH_TTL_MS,
      )
      .toArray();
    if (!stored || stored.verify_state === "failed") return null;
    const activity = JSON.parse(stored.json) as ActivityObject;
    const actor = actorIri(activity.actor);
    if (!actor) return null;
    const isHidden = (iri: string): boolean =>
      this.#isBlocked(iri) || this.#muteOf(iri)?.notifications === 1;
    if (isHidden(actor) || (stored.relayed_by && isHidden(stored.relayed_by))) {
      return null;
    }
    // The activity of a follow stays in the inbox when the follow ends, and when
    // the owner answers the request.
    const { followedBy, requestedBy } = this.#relationship(actor);
    // The owner took the quote back.
    if (row.type === "quote" && !this.#notificationName(activity)) return null;
    if (row.type === "follow" && !followedBy) return null;
    if (row.type === "follow_request" && !requestedBy) return null;
    if (
      stored.filtered === HELD ||
      (stored.verify_state === "pending" && this.#verifyMode() !== "off")
    ) {
      return "unverified";
    }
    return {
      id: encodeSnowflake(stored.received_at, row.inbox_seq, 0),
      type: row.type,
      actor,
      profile: this.#cachedActorProfile(actor),
      post:
        row.type === "mention" || row.type === "quote"
          ? activity.object
          : row.type === "follow" || row.type === "follow_request"
            ? undefined
            : this.#ownPost(interactionTarget(activity)),
    };
  }

  /** The owner's post with this id as it is now, unless it was deleted. */
  #ownPost(iri: string | undefined): Record<string, JsonValue> | undefined {
    return !iri || this.#ownPostDeleted(iri)
      ? undefined
      : this.#lastOwnVersion(iri);
  }

  /**
   * The object that the owner published last under this id, in a `Create` or an
   * edit. A post can have its addressing only in the activity, and an edit can
   * leave it out, or leave out the parent: then an earlier version has it.
   */
  #lastOwnVersion(iri: string): Record<string, JsonValue> | undefined {
    const versions = this.#sql
      .exec<{ json: string }>(
        `SELECT json FROM outbox
           WHERE json_extract(json, '$.object.id') = ?
             AND json_extract(json, '$.type') IN ('Create', 'Update')
           ORDER BY seq DESC`,
        iri,
      )
      .toArray()
      .map(({ json }) => JSON.parse(json) as Record<string, JsonValue>);
    const post = versions[0]?.object as Record<string, JsonValue> | undefined;
    if (!post) return undefined;
    const addressed = [post, ...versions].find(
      ({ to, cc }) => (to ?? cc) !== undefined,
    );
    const inReplyTo = versions
      .map(({ object }) => (object as Record<string, JsonValue>).inReplyTo)
      .find((parent) => parent !== undefined);
    const last = versions[0]!;
    return {
      ...post,
      // An edit that does not say when it was made.
      ...(last.type === "Update" && !post.updated && last.published
        ? { updated: last.published }
        : {}),
      ...(inReplyTo === undefined ? {} : { inReplyTo }),
      ...(addressed?.to === undefined ? {} : { to: addressed.to }),
      ...(addressed?.cc === undefined ? {} : { cc: addressed.cc }),
    };
  }

  /** The copy of an activity that a group relayed, when it is still in doubt. */
  #relayedActivity(activityId: string): ActivityObject | undefined {
    const [row] = this.#sql
      .exec<{ json: string }>(
        `SELECT json FROM inbox WHERE id = ? AND verify_state = 'pending'`,
        activityId,
      )
      .toArray();
    return row && (JSON.parse(row.json) as ActivityObject);
  }

  /**
   * Keep `activity`, which came from its author's own server, in place of the
   * copy that a group relayed. Returns whether there was such a copy. With
   * `isDelivered`, the author sent it to the owner, so it can be a direct post.
   */
  #confirmRelayed(
    activityId: string,
    activity: ActivityObject,
    isDelivered: boolean,
  ): boolean {
    const relayed = this.#relayedActivity(activityId);
    if (!relayed) return false;
    const { objectType, audience } = classifyActivity(activity);
    const target = interactionTarget(activity);
    const { seq } = this.#sql
      .exec<{ seq: number }>(`SELECT seq FROM inbox WHERE id = ?`, activityId)
      .one();
    const wasNotification = this.#notificationType(seq, relayed) !== null;
    const { received_at: receivedAt } = this.#sql
      .exec<{ received_at: number }>(
        `UPDATE inbox
            SET json = ?, object_type = ?, audience = COALESCE(?, relayed_by),
                target = ?, dismissed_at = COALESCE(dismissed_at, ?),
                verify_state = 'verified'
          WHERE seq = ?
          RETURNING received_at`,
        JSON.stringify(activity),
        objectType ?? null,
        audience ?? null,
        target ?? null,
        target && this.#isThreadMuted(target) ? Date.now() : null,
        seq,
      )
      .one();
    this.#sql.exec(
      `DELETE FROM verify_queue WHERE activity_id = ?`,
      activityId,
    );
    this.#markNotable("seq = ?", seq);
    this.#forgetHashtags(seq);
    this.#indexHashtags(0, seq, receivedAt, activity);
    if (isDelivered) this.#keepDirectPost(0, seq, receivedAt, activity);
    this.#keepQuote(activity, false);
    // The owner heard of it before when the group's copy named them too.
    if (!wasNotification) {
      this.#applyNotificationPolicy(seq, activity);
      this.#queuePush(seq, activity);
      this.#tellApps(() => this.#streamNotification(seq));
    }
    return true;
  }

  #markVerified(seq: number, activityId: string): void {
    this.#sql.exec(
      `UPDATE inbox SET verify_state = 'verified' WHERE id = ?`,
      activityId,
    );
    this.#sql.exec(`DELETE FROM verify_queue WHERE seq = ?`, seq);
  }

  /** A refuted relayed activity: remove it while in doubt, and count the failure. */
  #dropRelayedRow(seq: number, activityId: string): void {
    const dropped = this.#sql
      .exec<{ seq: number; received_at: number; type: string; actor: string }>(
        `DELETE FROM inbox WHERE id = ? AND verify_state = 'pending'
           RETURNING seq, received_at, ${INBOX_TYPE} AS type, ${INBOX_ACTOR} AS actor`,
        activityId,
      )
      .toArray();
    for (const row of dropped) this.#forgetHashtags(row.seq);
    this.#streamGone(
      dropped.filter(
        ({ type, actor }) => type === "Create" && !this.#isHidden(actor),
      ),
    );
    this.#sql.exec(`DELETE FROM verify_queue WHERE seq = ?`, seq);
    const failed = Number(this.#kvGet("verifyFailed") ?? "0");
    this.#kvPut("verifyFailed", String(failed + 1));
  }

  /** Reschedules with backoff, or deletes at the attempts ceiling. Returns whether it dropped. */
  #rescheduleOrDrop(
    table: "delivery" | "pending_accept" | "verify_queue" | "push_queue",
    seq: number,
    attempts: number,
  ): boolean {
    const next = attempts + 1;
    const max = this.#deliveryPolicy("deliveryMaxAttempts", 8);
    if (next >= max) {
      this.#sql.exec(`DELETE FROM ${table} WHERE seq = ?`, seq);
      return true;
    }
    const base = this.#deliveryPolicy("deliveryBaseDelayMs", 60_000);
    const delay = base * 2 ** attempts;
    this.#sql.exec(
      `UPDATE ${table} SET attempts = ?, next_at = ? WHERE seq = ?`,
      next,
      Date.now() + delay,
      seq,
    );
    return false;
  }

  #enqueuePendingAccept(
    kind: "follow" | "join",
    actor: string,
    json: string,
    event: string | null = null,
  ) {
    this.#sql.exec(
      `INSERT INTO pending_accept (kind, actor, event, json, attempts, next_at) VALUES (?, ?, ?, ?, 0, ?)`,
      kind,
      actor,
      event,
      json,
      Date.now(),
    );
  }

  /**
   * Whether a pending `Accept` is still worth delivering: the follower hasn't
   * `Undo`ne their `Follow`, or the participant hasn't `Leave`-withdrawn (or
   * been demoted off `accepted`) since the auto-Accept was queued. Checked
   * before resolving the inbox so an actor who retracted in the interim costs
   * neither the outbound lookup nor a stray `Accept` for something they no
   * longer requested.
   */
  #pendingAcceptStillActive(row: {
    kind: string;
    actor: string;
    event: string | null;
  }): boolean {
    // A targeted delivery ('deliver' / blind 'deliver_direct') is always
    // worth attempting; a profile resolution ('profile') only while the
    // following row still exists.
    if (row.kind === "deliver" || row.kind === "deliver_direct") return true;
    if (row.kind === "profile") {
      return (
        this.#sql
          .exec<{
            n: number;
          }>(`SELECT COUNT(*) AS n FROM following WHERE actor = ?`, row.actor)
          .one().n > 0
      );
    }
    if (row.kind === "follow" || row.kind === "gone") {
      return (
        this.#sql
          .exec<{
            n: number;
          }>(`SELECT COUNT(*) AS n FROM followers WHERE actor = ?`, row.actor)
          .one().n > 0
      );
    }
    if (row.kind === "move") {
      // Only while we still follow the mover (an owner unfollow in between
      // cancels the migration).
      return (
        row.event !== null &&
        this.#sql
          .exec<{
            n: number;
          }>(`SELECT COUNT(*) AS n FROM following WHERE actor = ?`, row.event)
          .one().n > 0
      );
    }
    if (!row.event) return false;
    return (
      this.#sql
        .exec<{
          n: number;
        }>(
          `SELECT COUNT(*) AS n FROM attendees WHERE event = ? AND actor = ? AND status = 'accepted'`,
          row.event,
          row.actor,
        )
        .one().n > 0
    );
  }

  /**
   * Resolve every due auto-`Accept`'s target inbox once: on success, record the
   * resolved inbox for a `follow` (so future fan-out reaches this follower
   * without re-resolving) and hand the `Accept` to the ordinary delivery queue;
   * on failure, reschedule with the same backoff {@link #processDeliveries}
   * uses, or drop after the max-attempts ceiling. This is what keeps the
   * outbound actor-document fetch off the inbound POST's critical path — see
   * `#onFollow` / `#onJoin`.
   */
  async #processPendingAccepts(): Promise<number> {
    // Lazily backfill follow-target typing first (§2.1): following rows that
    // predate the typing columns get a queued profile resolution, so existing
    // Group follows start qualifying for announce unwrapping — no re-follow.
    this.#backfillFollowingTypes();

    const now = Date.now();
    const due = this.#sql
      .exec<{
        seq: number;
        kind: string;
        actor: string;
        event: string | null;
        json: string;
        attempts: number;
      }>(
        `SELECT seq, kind, actor, event, json, attempts FROM pending_accept WHERE next_at <= ?
           ORDER BY next_at ASC LIMIT ?`,
        now,
        DELIVERY_BATCH,
      )
      .toArray();

    for (const row of due) {
      if (Date.now() - now >= LOOKUP_BUDGET_MS) break;
      if (!this.#pendingAcceptStillActive(row)) {
        this.#sql.exec(`DELETE FROM pending_accept WHERE seq = ?`, row.seq);
        continue;
      }
      if (row.kind === "gone") {
        await this.#processGoneRow(row);
        continue;
      }
      const resolved = await this.#resolveInbox(row.actor);
      // Replaced by a newer activity during the fetch (`#dropQueued`).
      if (!this.#isQueued(row.seq)) continue;
      const movedTo = row.kind === "deliver" ? resolved?.movedTo : null;
      const moved = movedTo
        ? await this.#followMovedAccount(row, movedTo)
        : "deliver";
      if (moved === "done") {
        this.#sql.exec(`DELETE FROM pending_accept WHERE seq = ?`, row.seq);
        continue;
      }
      if (!resolved || moved === "retry") {
        // A profile resolution that is about to hit the attempts ceiling
        // marks the following row 'Unknown' so the backfill never re-queues
        // it (and it never qualifies as a Group).
        // A `move` row's actor is the migration target, not a follow being
        // typed: an unreachable target must not mark an existing follow of it.
        if (
          row.kind !== "move" &&
          row.attempts + 1 >= this.#deliveryPolicy("deliveryMaxAttempts", 8)
        ) {
          this.#sql.exec(
            `UPDATE following SET actor_type = 'Unknown'
               WHERE actor = ? AND actor_type IS NULL`,
            row.actor,
          );
        }
        const dropped = this.#rescheduleOrDrop(
          "pending_accept",
          row.seq,
          row.attempts,
        );
        this.#recordFollowTry(row.json, 0);
        this.#logDelivery(ActivityPubLogEvent.DeliveryFailed, {
          targetHost: hostFromUrl(movedTo ?? row.actor) ?? "unknown",
          status: 0,
          attempts: row.attempts + 1,
          dropped,
          stage: "resolve",
        });
        continue;
      }
      if (row.kind === "move") {
        // Mastodon's own check: the target must list the mover as an alias,
        // or anyone could "move" an account onto an arbitrary actor. And the
        // follow must not go to an account that the owner blocks.
        const isAlias = resolved.alsoKnownAs.includes(row.event ?? "");
        if (row.event && isAlias && !this.#isBlocked(row.actor)) {
          this.#onMoveVerified(row.event, row.actor, resolved, row.json);
        } else {
          this.#logDelivery(ActivityPubLogEvent.MoveRejected, {
            fromHost: hostFromUrl(row.event ?? "") ?? "unknown",
            toHost: hostFromUrl(row.actor) ?? "unknown",
            reason: isAlias ? "target_blocked" : "alias_missing",
          });
        }
        this.#sql.exec(`DELETE FROM pending_accept WHERE seq = ?`, row.seq);
        continue;
      }
      if (row.kind === "follow") {
        // Keep the shared inbox separately so future fan-out can batch
        // deliveries per instance (spec/fediverse-interop.md storage deltas).
        this.#sql.exec(
          `UPDATE followers SET inbox = ?, shared_inbox = ? WHERE actor = ?`,
          resolved.inbox,
          resolved.sharedInbox,
          row.actor,
        );
      }
      // Any resolution doubles as follow-target typing (§2.1) when we follow
      // the resolved actor: record its AS2 type + inboxes on the row.
      this.#sql.exec(
        `UPDATE following SET actor_type = ?, inbox = ?, shared_inbox = ?
           WHERE actor = ?`,
        resolved.actorType ?? "Unknown",
        resolved.inbox,
        resolved.sharedInbox,
        row.actor,
      );
      if (row.kind === "deliver_direct") {
        // A blind delivery must land in the recipient's own inbox — the
        // payload has no `bto`/`bcc` left, so a shared-inbox copy could not
        // be attributed to anyone (see `#enqueueBlindDelivery`). An actor doc
        // with only a shared inbox therefore gets NO copy: falling back to
        // `resolved.inbox` here would silently break that invariant.
        if (resolved.personalInbox) {
          this.#enqueueDelivery(resolved.personalInbox, row.json);
        } else {
          this.#logDelivery(ActivityPubLogEvent.DeliveryFailed, {
            targetHost: hostFromUrl(row.actor) ?? "unknown",
            status: 0,
            attempts: row.attempts + 1,
            dropped: true,
            stage: "personal-inbox",
          });
        }
      } else if (row.kind !== "profile") {
        this.#enqueueDelivery(resolved.inbox, row.json);
      }
      this.#sql.exec(`DELETE FROM pending_accept WHERE seq = ?`, row.seq);
    }

    return due.length;
  }

  /** Whether a `pending_accept` row still exists. */
  #isQueued(seq: number): boolean {
    return (
      this.#sql
        .exec<{
          n: number;
        }>(`SELECT COUNT(*) AS n FROM pending_accept WHERE seq = ?`, seq)
        .one().n > 0
    );
  }

  /**
   * One due `gone` row (see {@link #onGoneReport}): remove the follower when
   * its origin still answers `410`, keep it when the document is back, and
   * otherwise retry with the delivery backoff until the attempts ceiling,
   * which drops the row and keeps the follower.
   */
  async #processGoneRow(row: {
    seq: number;
    actor: string;
    attempts: number;
  }): Promise<void> {
    const host = hostFromUrl(row.actor) ?? "unknown";
    const outcome = await this.#checkGone(row.actor);
    if (outcome === "retry") {
      const dropped = this.#rescheduleOrDrop(
        "pending_accept",
        row.seq,
        row.attempts,
      );
      this.#logDelivery(ActivityPubLogEvent.DeliveryFailed, {
        targetHost: host,
        status: 0,
        attempts: row.attempts + 1,
        dropped,
        stage: "gone",
      });
      return;
    }
    let purged = 0;
    if (outcome === "gone") {
      const follower = this.#sql
        .exec<{
          inbox: string | null;
          shared_inbox: string | null;
        }>(
          `SELECT inbox, shared_inbox FROM followers WHERE actor = ?`,
          row.actor,
        )
        .toArray()[0];
      this.#sql.exec(`DELETE FROM followers WHERE actor = ?`, row.actor);
      if (follower) purged = this.#purgeDeadInbox(follower);
    }
    this.#sql.exec(`DELETE FROM pending_accept WHERE seq = ?`, row.seq);
    this.#logDelivery(ActivityPubLogEvent.FollowerGone, {
      host,
      outcome: outcome === "gone" ? "removed" : "kept",
      ...(outcome === "gone" ? { purged } : {}),
    });
  }

  /**
   * Delete the queued deliveries to a removed follower's own inbox, so they
   * stop retrying it until the attempts ceiling. Only a personal inbox is
   * purged: a shared inbox (stored in `inbox` when the actor has one) serves
   * the whole instance, which is still live, and its queued rows can carry
   * activities for other actors there. A personal inbox that another
   * follower or followed row still names is kept too. Returns the rows
   * deleted.
   */
  #purgeDeadInbox(follower: {
    inbox: string | null;
    shared_inbox: string | null;
  }): number {
    const inbox = follower.inbox;
    if (!inbox || inbox === follower.shared_inbox) return 0;
    const shared =
      this.#sql
        .exec<{ n: number }>(
          `SELECT (SELECT COUNT(*) FROM followers WHERE inbox = ?1 OR shared_inbox = ?1)
                + (SELECT COUNT(*) FROM following WHERE inbox = ?1 OR shared_inbox = ?1) AS n`,
          inbox,
        )
        .one().n > 0;
    if (shared) return 0;
    return this.#sql.exec(`DELETE FROM delivery WHERE inbox = ?`, inbox)
      .rowsWritten;
  }

  /**
   * Queue a profile resolution for following rows whose `actor_type` is still
   * NULL (pre-#275 rows, or rows whose Follow predates typing) — at most a
   * small batch per pass, and never while a resolution for that actor is
   * already queued. Terminal failures mark the row 'Unknown' (see above), so
   * this converges instead of churning.
   */
  #backfillFollowingTypes(): void {
    const rows = this.#sql
      .exec<{ actor: string }>(
        `SELECT actor FROM following
           WHERE actor_type IS NULL
             AND actor NOT IN (
               SELECT actor FROM pending_accept
                 WHERE kind IN ('profile', 'deliver', 'deliver_direct')
             )
           LIMIT 5`,
      )
      .toArray();
    for (const row of rows) {
      this.#sql.exec(
        `INSERT INTO pending_accept (kind, actor, event, json, attempts, next_at)
           VALUES ('profile', ?, NULL, '{}', 0, ?)`,
        row.actor,
        Date.now(),
      );
    }
  }

  /** Schedule the alarm for the earliest pending delivery or accept, if any. */
  async #armAlarm(): Promise<void> {
    // One query per table: Durable Object SQLite refuses a `UNION` of more
    // than five terms.
    const due = ALARM_QUEUES.flatMap(
      (table) =>
        this.#sql
          .exec<{
            next_at: number | null;
          }>(`SELECT MIN(next_at) AS next_at FROM ${table}`)
          .one().next_at ?? [],
    );
    if (due.length === 0) return;
    await this.ctx.storage.setAlarm(Math.min(...due));
  }

  override async alarm(): Promise<void> {
    for (const table of ["rejected_follow", "client_report"]) {
      this.#sql.exec(`DELETE FROM ${table} WHERE next_at <= ?`, Date.now());
    }
    // First, so that a post goes out in this same pass.
    await this.#publishScheduled();
    // Before the deliveries too, because the inbox of a voter can be unknown.
    this.#processPollResults();
    // Also before them, so that the answer to a curator goes out in this pass.
    await this.#processCollections();
    // Resolve any due auto-Accepts first so a newly-resolved inbox is attempted
    // in this same pass, not deferred to the next wake.
    await this.#processPendingAccepts();
    this.#processProfileUpdate();
    await this.#processDeliveries();
    await this.#processVerifications();
    await this.#processQuoteChecks();
    await this.#processActorProfiles();
    // After the profiles, so that a push can name an account that is new here.
    await this.#processPushes();
    await this.#pruneResolvedReports();
  }

  // -- live updates ----------------------------------------------------------

  /**
   * `__client/streams` — the connections for live updates: `POST` stores what
   * the events need from the client API ({@link StreamSettings}), a `GET` with
   * `Upgrade: websocket` opens a connection, and `DELETE ?token=<hash>` closes
   * those of a token.
   */
  async #clientStreams(request: Request): Promise<Response> {
    const { searchParams } = new URL(request.url);
    if (request.method === "POST") {
      // Without it no event can go out, and an app with an open connection may
      // stop asking for new posts. So no connection opens (composition contract).
      if (!(this.env as Partial<WebPushEnv>).AUTH_DB) {
        return text(500, "live updates need the D1 binding AUTH_DB");
      }
      this.#kvPut("streams", await request.text());
      return json(200, {});
    }
    if (request.method === "DELETE") {
      this.#streams.closeToken(searchParams.get("token") ?? "");
      return json(200, {});
    }
    return this.#streams.open(
      JSON.parse(searchParams.get("connection")!) as StreamConnection,
      searchParams.get("greeting") ?? undefined,
    );
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    this.#streams.receive(ws, message);
  }

  override webSocketClose(ws: WebSocket, code: number, reason: string) {
    this.#streams.closed(ws, code, reason);
  }

  #stream(event: StreamEvent): void {
    const stored = this.#kvGet("streams");
    if (!stored) return;
    const { actor, settings, ...config } = JSON.parse(stored) as StreamSettings;
    this.#streams.emit(
      event,
      {
        // `createMastodonStore` throws when the binding is missing.
        env: this.env as WebPushEnv,
        config,
        account: () => ({
          counts: {
            followers: this.#count("followers"),
            following: this.#count("following"),
            statuses: this.#countPosts(),
          },
          ...(settings ? { settings } : {}),
          // `actor` is there only with `editableProfile`. The config is not, when
          // the alarm publishes a scheduled post.
          ...(actor
            ? {
                profile: ownerProfile(
                  actor,
                  this.#profileEdit({ editableProfile: true }),
                ),
              }
            : {}),
        }),
      },
      (error) => this.#logStreamFailure(event.event, error),
    );
  }

  #logStreamFailure(type: string, error: unknown): void {
    this.#logDelivery(ActivityPubLogEvent.StreamFailed, {
      type,
      errorName: error instanceof Error ? error.name : "unknown",
    });
  }

  /**
   * Prepare the events of something that is stored. A fault here loses them, and
   * MUST NOT fail the request or the transaction that stored it.
   */
  #tellApps(prepare: () => void): void {
    if (!this.#streams.isOpen) return;
    try {
      prepare();
    } catch (error) {
      this.#logStreamFailure("unknown", error);
    }
  }

  #streamEntry(row: JsonValue): BackendEntry {
    return toBackendEntry(row as unknown as ClientEntryRow);
  }

  /**
   * Tell the open apps about a new `inbox` row. When an actor is new here, that
   * waits for the first try to get their profile, about one second: an app keeps
   * the name and the picture that the event has.
   */
  #streamReceived(
    seq: number,
    from: readonly (string | null | undefined)[],
  ): void {
    const actors = from.filter((actor) => typeof actor === "string");
    this.#tellApps(() => {
      if (actors.some((actor) => this.#isProfileComing(actor))) {
        this.#unnamed.push({ seq, actors });
      } else this.#streamRow(seq);
    });
  }

  /** Send the events that waited for a profile that is there now, or failed. */
  #streamNamed(): void {
    const waiting = this.#unnamed;
    this.#unnamed = [];
    for (const { seq, actors } of waiting) this.#streamReceived(seq, actors);
  }

  #isProfileComing(actor: string): boolean {
    return (
      this.#cachedActorProfile(actor) === null &&
      this.#sql
        .exec(
          `SELECT 1 FROM actor_profile_queue WHERE actor = ? AND attempts = 0`,
          actor,
        )
        .toArray().length > 0
    );
  }

  /** The events of an `inbox` row: what the lists of the app have new with it. */
  #streamRow(seq: number): void {
    const row = this.#clientRowBySeq(0, seq);
    // Deleted while it waited.
    if (!row) return;
    const activity = JSON.parse(row.json) as ActivityObject;
    const first = activity.type === "Update" && this.#editedRow(row, activity);
    if (first) {
      this.#streamEdit(first, activity);
      return;
    }
    if (this.#isInHome(row)) {
      this.#stream({
        event: "update",
        entry: this.#streamEntry(this.#renderClientRow(row)),
      });
    }
    this.#streamNotification(seq);
  }

  /** Nothing goes out for one that the notification policy filters or holds. */
  #streamNotification(seq: number): void {
    const row = this.#clientRowBySeq(0, seq);
    if (row && this.#isListedNotification(row)) {
      this.#stream({
        event: "notification",
        entry: this.#streamEntry(this.#renderNotification(row)),
      });
    }
  }

  /** The row that has the post which this row edits, when it is held. */
  #editedRow(
    row: Pick<ClientRow, "seq">,
    activity: ActivityObject,
  ): ClientRow | null {
    const [first] = this.#sql
      .exec<{ seq: number }>(
        `SELECT seq FROM inbox
           WHERE json_extract(json, '$.object.id') = ? AND seq < ?
             AND ${INBOX_TYPE} IN ('Create', 'Update')
             AND ${INBOX_ACTOR} = ? AND ${READABLE_ROW}
           ORDER BY seq LIMIT 1`,
        objectId(activity.object) ?? "",
        row.seq,
        actorIri(activity.actor) ?? "",
      )
      .toArray();
    return first ? this.#clientRowBySeq(0, first.seq) : null;
  }

  /** The post in `first` has the text of `activity` now, under the same id. */
  #streamEdit(first: ClientRow, activity: ActivityObject): void {
    const object = activity.object as Record<string, JsonValue>;
    // Only the version that counts everywhere: not one that a group relayed and
    // that its origin has not confirmed.
    const held = this.#resolveLocalObject(
      object.id as string,
      this.#trustedRow(),
      actorIri(activity.actor),
    );
    if (
      !held?.object ||
      JSON.stringify(held.object) !== JSON.stringify(object)
    ) {
      return;
    }
    const list = this.#isInHome(first)
      ? "home"
      : this.#isListedNotification(first)
        ? "notifications"
        : null;
    if (!list) return;
    this.#stream({
      event: "status.update",
      list,
      entry: this.#streamEntry(
        this.#renderClientEntry({
          seq: first.seq,
          receivedAt: first.received_at,
          activity: activity as unknown as JsonValue,
          relayedBy: first.relayed_by,
          source: 0,
        }),
      ),
    });
  }

  /** Tell the open apps about new results in the poll of someone else. */
  #streamResults(
    poll: JsonValue | undefined,
    author: string | null | undefined,
  ): void {
    const id = objectId(poll);
    if (!id || !author) return;
    this.#tellApps(() => {
      const held = this.#resolveLocalObject(id, this.#trustedRow(), author);
      const first = this.#editedRow({ seq: Number.MAX_SAFE_INTEGER }, {
        actor: author,
        object: id,
      } as unknown as ActivityObject);
      if (!held?.object || !first) return;
      this.#streamEdit(first, {
        ...(JSON.parse(first.json) as ActivityObject),
        object: held.object,
      } as ActivityObject);
    });
  }

  /** Whether the home timeline has this `inbox` row. */
  #isInHome({ seq, json: stored, relayed_by: relayedBy }: ClientRow): boolean {
    return (
      this.#sql
        .exec(
          `SELECT 1 FROM inbox WHERE seq = ? AND ${READABLE_ROW}
             AND ${notHidden("timeline")} AND ${notExclusive(INBOX_ACTOR)}
             AND ${HOME_ROW}`,
          seq,
          Date.now(),
        )
        .toArray().length > 0 &&
      this.#isHomePost(JSON.parse(stored) as ActivityObject, relayedBy)
    );
  }

  /** Whether the list of notifications has this `inbox` row. */
  #isListedNotification({ seq, received_at: receivedAt }: ClientRow): boolean {
    return (
      this.#findNotification(
        new URLSearchParams({
          received_at: String(receivedAt),
          seq_low: String(seq % 32768),
        }),
        false,
      ) !== null
    );
  }

  /** Tell the open apps that these `inbox` rows are gone. */
  #streamGone(
    rows: readonly { readonly seq: number; readonly received_at: number }[],
  ): void {
    this.#tellApps(() => {
      for (const { seq, received_at: receivedAt } of rows) {
        this.#stream({
          event: "delete",
          id: encodeSnowflake(receivedAt, seq, 0),
        });
      }
    });
  }

  /** Tell the open apps about a post of the owner, an edit of one or a delete. */
  #streamPublished(activity: Readonly<Record<string, JsonValue>>): void {
    if (!CONTENT_TYPES.has(activity.type)) return;
    this.#tellApps(() => this.#streamOwnPost(activity));
  }

  #streamOwnPost(activity: Readonly<Record<string, JsonValue>>): void {
    const [first] = this.#sql
      .exec<{ seq: number }>(
        `SELECT seq FROM outbox
           WHERE json_extract(json, '$.object.id') = ?
             AND json_extract(json, '$.type') IN ('Create', 'Update')
           ORDER BY seq LIMIT 1`,
        objectId(activity.object) ?? "",
      )
      .toArray();
    const row = first && this.#clientRowBySeq(1, first.seq);
    if (!row) return;
    if (activity.type === "Delete") {
      this.#stream({
        event: "delete",
        id: encodeSnowflake(row.received_at, row.seq, 1),
      });
      return;
    }
    // Not the profile, say, which is an `Update` too.
    if (!POST_SHAPES.includes(objectType(activity.object))) return;
    const entry = this.#streamEntry(this.#renderClientRow(row));
    this.#stream(
      activity.type === "Update"
        ? { event: "status.update", list: "home", entry }
        : { event: "update", entry },
    );
  }

  // -- helpers ---------------------------------------------------------------

  #stats(): Response {
    const localPosts = this.#countPosts();
    return json(200, {
      users: 1,
      localPosts,
      followers: this.#count("followers"),
      following: this.#count("following"),
      statuses: localPosts,
    } as JsonValue);
  }

  /**
   * Resolve a remote actor's delivery inbox (sharedInbox preferred, unchanged
   * behavior) plus the raw `endpoints.sharedInbox` so callers can persist it
   * for per-instance fan-out batching. `null` when the actor is unreachable or
   * carries no usable inbox.
   */
  async #resolveInbox(actor: string): Promise<{
    inbox: string;
    sharedInbox: string | null;
    /** The actor's own `inbox`, for blind deliveries that must not batch. */
    personalInbox: string | null;
    actorType: string | null;
    /** The actor's `alsoKnownAs` IRIs (Move target validation). */
    alsoKnownAs: readonly string[];
    /** Where the actor says it moved to (`movedTo`), or `null`. */
    movedTo: string | null;
  } | null> {
    try {
      assertPublicHttpsTarget(actor);
    } catch {
      return null;
    }
    let response: Response;
    try {
      // Routed through safeFetch (not the bare global `fetch`) so a redirect
      // off this already-validated actor IRI is re-validated hop by hop
      // rather than trusting the initial `assertPublicHttpsTarget` check
      // alone (#298).
      ({ response } = await safeFetch(
        fetch,
        actor,
        { headers: await this.#signedGetHeaders(actor) },
        { allowedSchemes: ["https:"], timeoutMs: OUTBOUND_TIMEOUT_MS },
      ));
    } catch {
      return null;
    }
    if (!response.ok) return null;
    const body = await readBodyCapped(response, ACTOR_PROFILE_MAX_BODY_BYTES);
    if (body === null) return null;
    let doc: unknown;
    try {
      doc = JSON.parse(body) as unknown;
    } catch {
      return null;
    }
    if (!doc || typeof doc !== "object") return null;
    const record = doc as Record<string, unknown>;
    let sharedInbox: string | null = null;
    const endpoints = record.endpoints;
    if (endpoints && typeof endpoints === "object") {
      const shared = (endpoints as Record<string, unknown>).sharedInbox;
      if (typeof shared === "string") sharedInbox = shared;
    }
    const personal = typeof record.inbox === "string" ? record.inbox : null;
    const inbox = sharedInbox ?? personal;
    const actorType = typeof record.type === "string" ? record.type : null;
    const aliases = record.alsoKnownAs;
    const alsoKnownAs = (Array.isArray(aliases) ? aliases : [aliases]).filter(
      (alias): alias is string => typeof alias === "string",
    );
    const moved = objectId(record.movedTo as JsonValue | undefined);
    const movedTo = moved && moved !== actor ? moved : null;
    if (!movedTo) this.#forgetMove(actor);
    return inbox === null
      ? null
      : {
          inbox,
          sharedInbox,
          personalInbox: personal,
          actorType,
          alsoKnownAs,
          movedTo,
        };
  }

  /**
   * Headers for an outbound AS2 `GET` (actor, inbox, or relayed-object
   * fetch), signed as this actor when it has a key: peers in Mastodon's
   * authorized-fetch mode answer an unsigned `GET` with `401`.
   */
  async #signedGetHeaders(url: string): Promise<Record<string, string>> {
    const signer = this.#deliverySigner();
    return {
      ...(signer ? await signGetRequest(url, signer) : {}),
      accept: "application/activity+json",
    };
  }

  /**
   * The FEP-8b32 integrity signer for this actor's deliveries, or `null` when
   * no integrity key is configured. Read from the persisted copy (the alarm
   * can wake on a cold isolate) and imported once per distinct key.
   */
  async #integritySigner(): Promise<IntegritySigner | null> {
    const raw = this.#kvGet("integrityKey");
    const actorId = this.#kvGet("integrityActor");
    if (!raw || !actorId) return null;
    const cacheKey = `${actorId}\n${raw}`;
    if (this.#integrityCache?.key !== cacheKey) {
      let signer: IntegritySigner | null = null;
      try {
        signer = await importIntegritySigner(
          actorId,
          JSON.parse(raw) as JsonWebKey,
        );
      } catch (error) {
        // `resolveConfig` checks the key's shape, but a key Web Crypto still
        // refuses (or a corrupt stored copy) must not stall every delivery,
        // forwarded ones included: deliver unsigned and say why, once per
        // distinct key (the failure is cached below).
        this.#logDelivery(ActivityPubLogEvent.IntegrityKeyInvalid, {
          errorName: error instanceof Error ? error.name : "unknown",
        });
      }
      this.#integrityCache = { key: cacheKey, signer };
    }
    return this.#integrityCache.signer;
  }

  #deliverySigner(): { keyId: string; privateKeyPem: string } | null {
    const keyId = this.#kvGet("keyId");
    const privateKeyPem = this.#kvGet("privateKeyPem");
    if (keyId && privateKeyPem) return { keyId, privateKeyPem };
    return null;
  }

  /**
   * The `User-Agent` for deliveries the alarm sends: live config first, then
   * the persisted copy (an alarm can wake on a cold isolate where `#config`
   * is null — same reasoning as `#verifyMode`). `DEFAULT_USER_AGENT` is only
   * a last-resort fallback; `resolveConfig` always resolves one, so a
   * forwarded request should always have persisted it by the time an alarm
   * fires.
   */
  #deliveryUserAgent(): string {
    return (
      this.#config?.userAgent ?? this.#kvGet("userAgent") ?? DEFAULT_USER_AGENT
    );
  }

  #persistDeliveryConfig(config: ForwardedConfig): void {
    if (config.privateKeyPem) {
      this.#kvPut("privateKeyPem", config.privateKeyPem);
      this.#kvPut("keyId", config.keyId);
    }
    this.#kvPut("userAgent", config.userAgent);
    // The addresses of the actor, for `#iris` in the alarm. Written only when
    // they changed, for example when a new version adds one.
    const iris = JSON.stringify(config.iris);
    if (this.#kvGet("iris") !== iris) this.#kvPut("iris", iris);
    // The FEP-8b32 integrity key signs from the alarm too. Cleared when the
    // config drops it, so a retired key stops signing (its public half is no
    // longer published, so its proofs could no longer verify anyway).
    if (config.integrityKey) {
      this.#kvPut("integrityKey", JSON.stringify(config.integrityKey));
      this.#kvPut("integrityActor", config.iris.id);
    } else {
      this.#sql.exec(
        `DELETE FROM kv WHERE k IN ('integrityKey', 'integrityActor')`,
      );
    }
    // The Web Push key also signs from the alarm, and goes with the config.
    if (config.webPush) {
      this.#kvPut("webPush", JSON.stringify(config.webPush));
    } else this.#sql.exec(`DELETE FROM kv WHERE k = 'webPush'`);
    // Persist the retry policy too: an alarm can wake on a cold isolate where
    // `#config` is null, and the backoff must still honor the configured policy
    // rather than silently fall back to defaults.
    this.#kvPut("deliveryMaxAttempts", String(config.deliveryMaxAttempts));
    this.#kvPut("deliveryBaseDelayMs", String(config.deliveryBaseDelayMs));
    // Same for the report-retention window: `#pruneResolvedReports` runs
    // from the alarm and must honor the configured window on a cold isolate.
    this.#kvPut("reportRetentionMs", String(config.reportRetentionMs));
    // Same for the relay-verification mode: the verify sweep runs from the
    // alarm and must honor the configured mode on a cold isolate.
    if (config.verifyRelayedObjects) {
      this.#kvPut("verifyRelayedObjects", config.verifyRelayedObjects);
    }
  }

  /** The relay-verification mode: live config first, then the persisted copy. */
  #verifyMode(config?: ForwardedConfig): "tiered" | "immediate" | "off" {
    const live =
      config?.verifyRelayedObjects ?? this.#config?.verifyRelayedObjects;
    if (live === "tiered" || live === "immediate" || live === "off")
      return live;
    const stored = this.#kvGet("verifyRelayedObjects");
    if (stored === "tiered" || stored === "immediate" || stored === "off") {
      return stored;
    }
    return "tiered";
  }

  /** A numeric alarm-driven policy value: live config first, then the persisted copy. */
  #deliveryPolicy(
    key: "deliveryMaxAttempts" | "deliveryBaseDelayMs" | "reportRetentionMs",
    fallback: number,
  ): number {
    const live = this.#config?.[key];
    if (typeof live === "number") return live;
    const stored = this.#kvGet(key);
    const parsed = stored === null ? NaN : Number(stored);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  #kvGet(key: string): string | null {
    const row = this.#sql
      .exec<{ v: string }>(`SELECT v FROM kv WHERE k = ?`, key)
      .toArray();
    return row.length > 0 ? (row[0] as { v: string }).v : null;
  }

  /**
   * Set a value. A value that did not change is not written: the config of each
   * request comes here, and a written row costs more than a read one.
   */
  #kvPut(key: string, value: string): void {
    this.#sql.exec(
      `INSERT INTO kv (k, v) VALUES (?, ?)
         ON CONFLICT(k) DO UPDATE SET v = excluded.v WHERE kv.v IS NOT excluded.v`,
      key,
      value,
    );
  }

  #readConfig(request: Request): ForwardedConfig | null {
    const raw = request.headers.get(INTERNAL_HEADERS.config);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as ForwardedConfig;
    } catch {
      return null;
    }
  }
}

/** One `push_queue` row that this pass took. */
type PushRow = {
  readonly seq: number;
  readonly inbox_seq: number;
  readonly type: PushNotification["type"];
  readonly subscription: number | null;
  readonly attempts: number;
};

/** The path portion (with query) of an IRI, for routing comparisons. */
function pathOf(iri: string): string {
  return new URL(iri).pathname;
}

/** One `inbox` (source 0) or `outbox` (source 1) row for a `__client/*` read. */
type ClientRow = {
  seq: number;
  json: string;
  received_at: number;
  relayed_by: string | null;
  source: 0 | 1;
};

/** What `__client/*` serves for a remote actor without a cached document. */
type UncachedActorProfile = Pick<ClientActorProfile, "actor" | "firstSeenAt">;

/** A cached remote actor's fields, as `__client/*` serves them. */
interface ClientActorProfile {
  readonly actor: string;
  readonly preferredUsername?: string;
  readonly name?: string;
  readonly summary?: string;
  readonly url?: string;
  readonly icon?: string;
  readonly image?: string;
  readonly published?: string;
  readonly firstSeenAt?: number;
  readonly locked: boolean;
  readonly bot: boolean;
  readonly group: boolean;
  readonly fields: readonly { readonly name: string; readonly value: string }[];
  readonly featureApproval?: BackendFeatureApproval;
  readonly counts: {
    readonly followers?: number;
    readonly following?: number;
    readonly statuses?: number;
  };
}

/** The `PropertyValue` attachments of an actor document (profile fields). */
function profileFields(
  attachment: unknown,
): { readonly name: string; readonly value: string }[] {
  const items: unknown[] = Array.isArray(attachment)
    ? attachment
    : [attachment];
  return items
    .flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const { type, name, value } = item as Record<string, unknown>;
      return type === "PropertyValue" &&
        typeof name === "string" &&
        typeof value === "string"
        ? [{ name, value }]
        : [];
    })
    .slice(0, MAX_PROFILE_FIELDS);
}

/**
 * The `accounts/:id/statuses` filters (`exclude_replies`, `exclude_reblogs`,
 * `only_media`), and `link` of the link timeline, as a predicate over a stored
 * activity; `isBoost` marks a row that a group relayed. {@link taggedRows} selects
 * by the hashtag in `tagged`; as in Mastodon, no boost has it, and a reply to the
 * author's own post is not a reply here, so threads stay whole. It is recognized by an `inReplyTo` under
 * the actor's own IRI (Mastodon), or by the author of the held parent, since
 * other servers keep posts under another path (`/notes/...`, `/objects/...`).
 */
function clientStatusFilter(
  params: URLSearchParams,
  heldParentAuthor: (activity: ActivityObject) => string | null,
): (activity: ActivityObject, isBoost?: boolean) => boolean {
  const excludeReplies = params.get("exclude_replies") === "1";
  const excludeReblogs = params.get("exclude_reblogs") === "1";
  const onlyMedia = params.get("only_media") === "1";
  const link = params.get("link");
  const isTagged = params.has("tagged");
  return (activity, isBoost = false) => {
    if (isBoost || activity.type === "Announce") {
      return !excludeReblogs && !onlyMedia && !isTagged;
    }
    const object = (activity.object ?? {}) as Record<string, JsonValue>;
    if (link !== null && !hasLink(object, link)) return false;
    if (excludeReplies && object.inReplyTo) {
      const author = actorIri(activity.actor);
      const isSelfReply =
        !!author &&
        (objectId(object.inReplyTo)?.startsWith(`${author}/`) ||
          heldParentAuthor(activity) === author);
      if (!isSelfReply) return false;
    }
    if (!onlyMedia) return true;
    const attachments = Array.isArray(object.attachment)
      ? object.attachment
      : [object.attachment];
    return attachments.some((item) =>
      ["Document", "Image", "Video", "Audio"].includes(objectType(item) ?? ""),
    );
  };
}

/** The page that `__client/conversations` and `__client/direct` are asked for. */
function directQuery(params: URLSearchParams): DirectQuery {
  return {
    limit: Number(params.get("limit")) || 20,
    before: params.get("before"),
    after: params.get("after"),
    nextAfter: params.get("next_after"),
  };
}

/** Only surface safe absolute HTTPS asset/profile URLs from remote actor docs. */
function safeProfileUrl(value: string): string | undefined {
  try {
    return new URL(value).protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a `Create`/`Update`'s embedded object(s) are attributed to the
 * activity's own actor. Liberal: an absent object, a string-IRI object, or an
 * object with no `attributedTo` all pass (nothing to contradict). Both `object`
 * and `attributedTo` may be arrays in ActivityStreams, so *every* embedded
 * object and *every* named attribution is checked — a present `attributedTo`
 * that names a different actor fails even when wrapped in an array (closing an
 * impersonation bypass).
 */
function attributionMatches(activity: ActivityObject): boolean {
  const author = actorIri(activity.actor);
  if (!author) return false;
  for (const object of asArray(activity.object)) {
    if (!object || typeof object !== "object" || Array.isArray(object)) {
      continue;
    }
    const attributedTo = (object as Record<string, JsonValue>).attributedTo;
    for (const attribution of asArray(attributedTo)) {
      const iri = actorIri(attribution);
      if (iri !== undefined && iri !== author) return false;
    }
  }
  return true;
}

/**
 * The first of these addresses that is on the server of `actor`, or else
 * `fallback`. A consumer publishes it as the source of the interaction, so a peer
 * cannot name a page of someone else.
 */
function ownAddress(
  actor: string,
  addresses: readonly (JsonValue | undefined)[],
  fallback: string,
): string {
  return (
    addresses.find(
      (address): address is string =>
        typeof address === "string" && sameOrigin(address, actor),
    ) ?? fallback
  );
}

/** Whether each embedded object with an `id` is on the server of the actor. */
function ownsObjects(activity: ActivityObject): boolean {
  const author = actorIri(activity.actor);
  return asArray(activity.object).every((object) => {
    if (!object || typeof object !== "object" || Array.isArray(object)) {
      return true;
    }
    const { id } = object as Record<string, JsonValue>;
    return typeof id !== "string" || sameOrigin(id, author ?? "");
  });
}

/** Wrap a value as an array: empty for nullish, itself when already an array. */
function asArray(value: JsonValue | undefined): readonly JsonValue[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** What the owner typed in an app; each one absent when that was not kept. */
interface AppText {
  readonly text?: string;
  readonly spoilerText?: string;
}

/** Why an app cannot change or delete a post. The owner reads this. */
const NOT_FROM_APP =
  "This post did not come from an app. Change or delete it where you published it";

/** What a reader sees of a post. */
const VISIBLE = [
  "name",
  "content",
  "summary",
  "sensitive",
  "attachment",
  "tag",
] as const;

/** Whether two versions of a post say the same. */
function sameVersion(
  a: Readonly<Record<string, JsonValue>>,
  b: Readonly<Record<string, JsonValue>>,
): boolean {
  return VISIBLE.every((field) => {
    const [before, after] = [a[field], b[field]].map((value) =>
      // Absent, `null`, `false` and an empty list all stand for "none".
      !value || (Array.isArray(value) && value.length === 0)
        ? null
        : JSON.stringify(value),
    );
    return before === after;
  });
}

/** The fields that say who gets an activity. `audience` names a community. */
const ADDRESSING = ["to", "cc", "bto", "bcc"] as const;

/** The activities that show a post, or tell about it. */
const CONTENT_TYPES: ReadonlySet<unknown> = new Set([
  "Create",
  "Update",
  "Delete",
  "Announce",
]);

/**
 * Flatten an addressing field (`to`/`cc`/…) to the IRIs it names, each a string
 * or an object with an `id`. The short names that AP §5.6 allows for the Public
 * collection become its IRI.
 */
function audienceValues(value: JsonValue | undefined): string[] {
  return asArray(value).flatMap((entry) => {
    const iri = objectId(entry);
    if (!iri) return [];
    return iri === "as:Public" || iri === "Public" ? [PUBLIC_AUDIENCE] : [iri];
  });
}

/** Whether an addressing field has an entry that names nobody we can read. */
function hasUnreadableAddressing(activity: Record<string, JsonValue>): boolean {
  return addressingSources(activity).some((source) =>
    ADDRESSING.some(
      (field) =>
        audienceValues(source[field]).length < asArray(source[field]).length,
    ),
  );
}

/**
 * The activity plus every embedded (non-IRI) `object` entry — the places AS2
 * lets addressing properties live. Addressing on the nested object of a raw
 * `Create` is as authoritative as the activity's own (Activity extends Object,
 * and C2S servers merge the two), so every addressing read checks both levels;
 * reading only the top level would let a nested-only `bto` post fan out
 * publicly with its "blind" list intact.
 */
function addressingSources(
  activity: Record<string, JsonValue>,
): Record<string, JsonValue>[] {
  const sources = [activity];
  for (const object of asArray(activity.object)) {
    if (object && typeof object === "object" && !Array.isArray(object)) {
      sources.push(object as Record<string, JsonValue>);
    }
  }
  return sources;
}

/** Everyone the visible addressing (`to`/`cc`) names, collections included. */
export function addressees(activity: Record<string, JsonValue>): Set<string> {
  return new Set(
    addressingSources(activity).flatMap((source) => [
      ...audienceValues(source.to),
      ...audienceValues(source.cc),
    ]),
  );
}

/** Whether the visible addressing names the Public collection. */
function isForEveryone(activity: Record<string, JsonValue>): boolean {
  return addressingSources(activity).some(namesPublic);
}

const READER_FIELDS = ["to", "cc", "audience"] as const;

/** Whether this one level (an activity or its object) names the Public. */
function namesPublic(source: Record<string, JsonValue>): boolean {
  return READER_FIELDS.some((field) =>
    audienceValues(source[field]).includes(PUBLIC_AUDIENCE),
  );
}

/** Whether this one level says who its readers are, also when it is nobody. */
function hasAddressing(source: Record<string, JsonValue>): boolean {
  return READER_FIELDS.some((field) => source[field] !== undefined);
}

/**
 * Whether every level that has addressing names the Public collection, and at
 * least one does: the strict check, for what gets published somewhere else.
 */
function isOpenlyAddressed(activity: Record<string, JsonValue>): boolean {
  const addressed = addressingSources(activity).filter(hasAddressing);
  return addressed.length > 0 && addressed.every(namesPublic);
}

/** Whether a post, or news about one, names its readers but not the public. */
function isForNamedReaders(activity: Record<string, JsonValue>): boolean {
  return (
    CONTENT_TYPES.has(activity.type) &&
    addressees(activity).size > 0 &&
    !isForEveryone(activity)
  );
}

/** Whether a post names only accounts, as Mastodon's direct posts do. */
function isDirect(activity: Record<string, JsonValue>): boolean {
  return (
    !isForEveryone(activity) &&
    ![...addressees(activity)].some((iri) => /\/followers\/?$/.test(iri))
  );
}

/**
 * Whether a post is `public` and not `unlisted`: it names the Public collection
 * in `to`, and no level of its addressing leaves it out.
 */
function isListedPublicly(activity: Record<string, JsonValue>): boolean {
  return (
    isOpenlyAddressed(activity) &&
    addressingSources(activity).some(({ to }) =>
      audienceValues(to).includes(PUBLIC_AUDIENCE),
    )
  );
}

/** SQL for the rows of a post with one of `count` hashtags, which it takes. */
const hasTag = (source: 0 | 1, count: number): string =>
  `seq IN (SELECT seq FROM post_tag WHERE source = ${source}
     AND tag IN (${Array.from({ length: count }, () => "?").join(", ")}))`;

/**
 * SQL to add to the `WHERE` of `inbox` or `outbox` for `tagged`, the hashtag of
 * `accounts/:id/statuses`. Nothing without one.
 */
function taggedRows(
  query: URLSearchParams,
  source: 0 | 1,
): { sql: string; params: string[] } {
  const name = query.get("tagged");
  return name === null
    ? { sql: "", params: [] }
    : { sql: ` AND ${hasTag(source, 1)}`, params: [hashtagKey(name)] };
}

/**
 * SQL to add to the `WHERE` of `inbox` (source 0) or `outbox` (source 1), for
 * the rows that can be in a public or hashtag timeline, so that the others do
 * not use up the scan. `#publicPost` decides. `tag` are hashtags of which a post
 * has one, `all` those that it has too, and `none` those that it does not have.
 * `link` is an address that the post links to.
 * `trustedRow` is `#trustedRow`, for `inbox`.
 */
function publicListRows(
  query: URLSearchParams,
  source: 0 | 1,
  trustedRow = "",
): { sql: string; params: string[] } {
  const keys = (name: string) => query.getAll(name).map(hashtagKey);
  const tagged = (tags: readonly string[]) => hasTag(source, tags.length);
  const [any, all, none] = [keys("tag"), keys("all"), keys("none")];
  const link = query.get("link");
  return {
    sql: [
      "",
      `json_extract(json, '$.type') IN ('Create', 'Update')`,
      ...(trustedRow ? [trustedRow] : []),
      ...(any.length > 0 ? [tagged(any)] : []),
      ...all.map((tag) => tagged([tag])),
      ...(none.length > 0 ? [`NOT ${tagged(none)}`] : []),
      ...(link === null ? [] : [`instr(lower(json), ?) > 0`]),
    ].join(" AND "),
    params: [
      ...any,
      ...all,
      ...none,
      ...(link === null ? [] : [linkText(link)]),
    ],
  };
}

/**
 * The deduplicated blind recipients (`bto`/`bcc`) of an owner-published
 * activity (#496) — each an actor to deliver to individually, gathered from
 * the activity AND its embedded object(s). The Public collection and this
 * actor itself are not deliverable recipients.
 */
function blindRecipients(
  activity: Record<string, JsonValue>,
  iris: ActorIris,
): string[] {
  const recipients = new Set<string>();
  for (const source of addressingSources(activity)) {
    for (const field of ["bto", "bcc"] as const) {
      for (const value of audienceValues(source[field])) {
        if (value === PUBLIC_AUDIENCE || value === iris.id) continue;
        recipients.add(value);
      }
    }
  }
  return [...recipients];
}

/**
 * Whether the activity's VISIBLE addressing (`to`/`cc`/`audience` — not the
 * blind fields), on the activity or its embedded object(s), names the Public
 * collection or our followers collection. An owner activity with blind
 * recipients and no such visible addressing is restricted (#496).
 */
function isPubliclyAddressed(
  activity: Record<string, JsonValue>,
  iris: ActorIris,
): boolean {
  for (const source of addressingSources(activity)) {
    for (const field of ["to", "cc", "audience"] as const) {
      for (const value of audienceValues(source[field])) {
        if (value === PUBLIC_AUDIENCE || value === iris.followers) return true;
      }
    }
  }
  return false;
}

/**
 * A copy of the activity with `bto`/`bcc` removed from it and its embedded
 * object — the shape every delivered or publicly-served copy takes (AP §6.1):
 * a recipient learns only that IT was addressed, never the rest of the list.
 */
function withoutBlindAddressing(
  activity: Record<string, JsonValue>,
): Record<string, JsonValue> {
  const { bto: _bto, bcc: _bcc, ...rest } = activity;
  const strip = (value: JsonValue): JsonValue => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return value;
    }
    const {
      bto: _objectBto,
      bcc: _objectBcc,
      ...objectRest
    } = value as Record<string, JsonValue>;
    return objectRest;
  };
  const object = rest.object;
  if (Array.isArray(object)) {
    rest.object = object.map(strip);
  } else if (object !== undefined) {
    rest.object = strip(object);
  }
  return rest;
}

/**
 * Flatten a reference field (`object`/`target`/`inReplyTo`/`tag`) to the IRI
 * strings it points at, whether it is a string, an embedded object (its `id`),
 * or an array of either.
 */
function referenceIris(value: JsonValue | undefined): string[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    return value.flatMap((v) => referenceIris(v));
  }
  const id = objectId(value);
  return id ? [id] : [];
}

/** The actor a queued activity asks to follow, or `undefined` for any other. */
function followTarget(body: string): string | undefined {
  // Most queued rows are posts for a whole follower set: don't parse those.
  if (!body.includes('"Follow"')) return undefined;
  const activity = JSON.parse(body) as Record<string, JsonValue>;
  return activity.type === "Follow" ? objectId(activity.object) : undefined;
}

/** Whether a queued activity undoes our `type` of `target`. */
function undoes(
  queued: ActivityObject,
  type: "Follow" | "Block" | "Like",
  target: string,
): boolean {
  return (
    queued.type === "Undo" &&
    objectType(queued.object) === type &&
    objectId((queued.object as ActivityObject).object) === target
  );
}

/**
 * Whether an IRI names a resource this actor owns: same origin as the actor IRI
 * and a path under the actor's path prefix. Conservative on purpose — only an
 * IRI clearly within our resource space counts as ours.
 */
function isLocalResource(iri: string, iris: ActorIris): boolean {
  let url: URL;
  let actor: URL;
  try {
    url = new URL(iri);
    actor = new URL(iris.id);
  } catch {
    return false;
  }
  if (url.origin !== actor.origin) return false;
  // The actor IRI itself, or any path beneath it (e.g. `<actor>/outbox/<uuid>`,
  // `<actor>/statuses/1`) is ours. Normalize the trailing slash so a
  // root-hosted actor (pathname `/`) doesn't produce a `//` prefix that never
  // matches — every same-origin resource is then correctly under it.
  const prefix = actor.pathname.endsWith("/")
    ? actor.pathname
    : `${actor.pathname}/`;
  return url.pathname === actor.pathname || url.pathname.startsWith(prefix);
}

/**
 * A relayed activity with what its origin says, or `undefined` when `doc`, the
 * document at `target`, is not what the activity names or not by its actor.
 * Nothing that only the group said stays, apart from the activity's own address.
 */
function confirmedActivity(
  relayed: ActivityObject,
  target: string,
  doc: Record<string, JsonValue>,
): ActivityObject | undefined {
  const { id, type, actor } = relayed;
  const author = actorIri(actor);
  if (doc.id !== target || !author) return undefined;
  if (type !== "Create" && type !== "Update") {
    return doc.type === type &&
      actorIri(doc.actor) === author &&
      objectId(doc.object) === objectId(relayed.object)
      ? relayed
      : undefined;
  }
  const authors = asArray(doc.attributedTo).map((value) => actorIri(value));
  if (!authors.includes(author)) return undefined;
  const { to, cc, audience, published } = doc;
  return {
    id,
    type,
    actor: author,
    ...(to === undefined ? {} : { to }),
    ...(cc === undefined ? {} : { cc }),
    ...(audience === undefined ? {} : { audience }),
    ...(published === undefined ? {} : { published }),
    object: doc,
  } as ActivityObject;
}

/**
 * What origin fetch verifies a relayed activity (§2.2), or `null` when the
 * shape gives us nothing verifiable. `Create`/`Update` verify the created
 * object at its id (expect present); `Delete` verifies the object is GONE
 * (404/410); votes verify the vote activity itself at the author's origin.
 */
function relayedVerificationTarget(
  inner: ActivityObject,
): { target: string; expect: "present" | "gone" | "vote" } | null {
  const type = typeof inner.type === "string" ? inner.type : "";
  if (type === "Create" || type === "Update") {
    const target = objectId(inner.object) ?? inner.id;
    return typeof target === "string" ? { target, expect: "present" } : null;
  }
  if (type === "Delete") {
    const target = objectId(inner.object);
    return typeof target === "string" ? { target, expect: "gone" } : null;
  }
  if (type === "Like" || type === "Dislike") {
    // Votes verify at the activity id, but many platforms never serve vote
    // IRIs publicly — so a vote gets its own expectation kind whose 404 is
    // INCONCLUSIVE (row stays pending) rather than a refutation.
    return typeof inner.id === "string"
      ? { target: inner.id, expect: "vote" }
      : null;
  }
  return null;
}

/**
 * Reduce an inbound activity to the object form embedded in an `Accept`: the
 * full activity minus our internal/context noise, so the follower can match it
 * to the `Follow` they sent.
 */
function activityAsObject(activity: ActivityObject): JsonValue {
  const copy: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(activity)) {
    if (value !== undefined) copy[key] = value;
  }
  return copy;
}

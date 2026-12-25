/**
 * The plain-data backend seam `@dwk/activitypub`'s adapter implements in
 * phase 2 (spec/mastodon-client-api.md, Decision 1). Defined here so the
 * protocol core stays free of Durable Object knowledge.
 */

import type { BackendCollections } from "./backend-collections.js";
import type { BackendConversations } from "./backend-conversations.js";
import type { BackendFeatured } from "./backend-featured.js";
import type { BackendLists } from "./backend-lists.js";
import type { BackendStreams } from "./streaming.js";
import type { BackendScheduled } from "./backend-scheduled.js";
import type { BackendServerBlocks } from "./backend-server-blocks.js";

/** Why the owner reports an account; `violation` is of a rule of this site. */
export const REPORT_CATEGORIES = [
  "other",
  "spam",
  "legal",
  "violation",
] as const;

export interface BackendReportInput {
  /** The actor IRI of the reported account. */
  readonly actor: string;
  /** Posts of that account, as status ids. */
  readonly statusIds: readonly string[];
  /** Plain text, for the moderators of the other server. */
  readonly comment: string;
  readonly category: (typeof REPORT_CATEGORIES)[number];
  /** Send the report to the server of the account. */
  readonly forward: boolean;
}

/** Live collection counts for the owner actor. */
export interface BackendAccountCounts {
  readonly followers: number;
  readonly following: number;
  readonly statuses: number;
}

/** One labelled value of the owner's profile. */
export interface BackendProfileField {
  readonly name: string;
  readonly value: string;
}

/**
 * The owner's profile as the backend publishes it. Each part has the HTML that
 * other servers show, and under `source` the text that the owner edits.
 */
export interface BackendOwnerProfile {
  readonly displayName: string;
  /** Bio, as HTML. */
  readonly note: string;
  /** `value` is HTML. */
  readonly fields: readonly BackendProfileField[];
  /** Image addresses; absent while the configured ones apply. */
  readonly avatar?: string;
  readonly header?: string;
  readonly source: {
    /** Bio, as Markdown. */
    readonly note: string;
    /** `value` is plain text; a URL becomes a link when it is published. */
    readonly fields: readonly BackendProfileField[];
  };
}

/**
 * What the owner changed with `PATCH /api/v1/accounts/update_credentials` or the
 * calls under `/api/v1/profile`, as typed. An absent member stays as it is;
 * `fields` replaces all of them.
 */
export interface BackendProfileUpdate {
  /** Empty for none, which shows the username. */
  readonly displayName?: string;
  /** Markdown. */
  readonly note?: string;
  readonly fields?: readonly BackendProfileField[];
  /** `null` takes the uploaded one away, so that the configured one shows. */
  readonly avatar?: BackendPicture | null;
  /** As {@link avatar}. */
  readonly header?: BackendPicture | null;
}

/** What the account publishes about itself. An app cannot change it here. */
export interface BackendAccountSettings {
  /** Whether the owner approves each follower. Default: no. */
  readonly locked?: boolean;
  /** Whether the account wants to be found. Default: yes. */
  readonly discoverable?: boolean;
  /** Which tabs the profile has. Default: all, with replies. */
  readonly showFeatured?: boolean;
  readonly showMedia?: boolean;
  readonly showMediaReplies?: boolean;
  /** Who can put the owner in a collection. Default: nobody. */
  readonly featureApproval?: BackendFeatureApproval;
}

/**
 * Who can put an account in a collection: Mastodon's `FeatureApproval`. An account
 * agrees at once (`automatic`), or decides on each request (`manual`).
 */
export interface BackendFeatureApproval {
  readonly automatic: readonly BackendFeatureGroup[];
  readonly manual: readonly BackendFeatureGroup[];
  /** What this is for the owner. `missing` when the account says nothing. */
  readonly currentUser:
    "automatic" | "manual" | "denied" | "missing" | "unknown";
}

export type BackendFeatureGroup =
  "public" | "followers" | "following" | "unsupported_policy" | "disabled";

/** Actor profile + live counts. */
export interface BackendAccount {
  readonly counts: BackendAccountCounts;
  /**
   * The published profile. It wins over the configured `account`; absent when
   * the backend has none of its own.
   */
  readonly profile?: BackendOwnerProfile;
  readonly settings?: BackendAccountSettings;
}

export interface BackendPageQuery {
  /** Page size; clamped by the backend. */
  readonly limit: number;
  /** Exclusive upper bound (snowflake id). */
  readonly maxId?: string;
  /** Exclusive lower bound. */
  readonly sinceId?: string;
  /** Exclusive lower bound, oldest-first window. */
  readonly minId?: string;
}

/** The notification types that `notificationEntity` renders. */
export const NOTIFICATION_TYPES = [
  "favourite",
  "reblog",
  "mention",
  "quote",
  "follow",
] as const;

export interface BackendNotificationQuery extends BackendPageQuery {
  /**
   * Only these types. A backend that can, fills the page with them; the routes
   * leave the others out in any case. Absent: all types.
   */
  readonly types?: readonly (typeof NOTIFICATION_TYPES)[number][];
  /**
   * Only those that this actor IRI caused. A backend that can, fills the page
   * with them, as with `types`.
   */
  readonly actor?: string;
  /** Also those that wait in a {@link BackendNotificationRequest}. */
  readonly includeFiltered?: boolean;
}

/** What to do with a notification: show it, put it in a request, or neither. */
export type BackendPolicyValue = "accept" | "filter" | "drop";

/**
 * What to do with the notifications of each kind of account, when they arrive.
 * More than one kind can fit; then `drop` wins over `filter`. An account that the
 * owner follows is only ever a `notFollowers`.
 */
export interface BackendNotificationPolicy {
  readonly notFollowing: BackendPolicyValue;
  /** Accounts that do not follow the owner, or for less than 3 days. */
  readonly notFollowers: BackendPolicyValue;
  /** Accounts that are less than 30 days old. */
  readonly newAccounts: BackendPolicyValue;
  /** Direct mentions that answer no direct post of the owner to the account. */
  readonly privateMentions: BackendPolicyValue;
  /** Accounts that a moderator limited. */
  readonly limitedAccounts: BackendPolicyValue;
}

export interface BackendPolicyState {
  readonly policy: BackendNotificationPolicy;
  readonly pendingRequests: number;
  /** The notifications in all of the requests. */
  readonly pendingNotifications: number;
}

/** The notifications of one account that the policy keeps out of the list. */
export interface BackendNotificationRequest {
  /** Digits, larger for a later request. */
  readonly id: string;
  readonly profile: BackendActorProfile;
  readonly count: number;
  /** When its first and its last notification arrived, in ms since the epoch. */
  readonly firstAt: number;
  readonly lastAt: number;
  /** Its last mention, when it has one. */
  readonly post?: BackendEntry;
}

/** The notification policy of the owner, and what it keeps out of the list. */
export interface BackendNotificationFilter {
  policy(): Promise<BackendPolicyState>;
  /** Change what is given, for the notifications that arrive from now on. */
  setPolicy(
    change: Partial<BackendNotificationPolicy>,
  ): Promise<BackendPolicyState>;
  /** The latest first. */
  requests(
    query: BackendPageQuery,
  ): Promise<BackendCursorPage<BackendNotificationRequest>>;
  request(id: string): Promise<BackendNotificationRequest | null>;
  /**
   * `accept` puts the notifications in the list, and also each later one of the
   * account, whatever the policy says. `dismiss` takes them away for good. Both
   * are done when this resolves with the number of the requests that it found.
   */
  answer(ids: readonly string[], answer: "accept" | "dismiss"): Promise<number>;
}

/** Which notifications `GET /api/v1/notifications/unread_count` counts. */
export interface BackendUnreadQuery {
  /** Stop here: a larger number is not wanted. */
  readonly limit: number;
  /** The last one that the owner read (snowflake id). Absent: none yet. */
  readonly sinceId?: string;
  /** As in {@link BackendNotificationQuery}. */
  readonly types?: BackendNotificationQuery["types"];
  /** Only those that this actor IRI caused. */
  readonly actor?: string;
}

/** The notification types that Mastodon puts in groups. */
export const GROUPED_TYPES = ["favourite", "reblog", "follow"] as const;

/** One page of groups, or what `v2/notifications/unread_count` counts. */
export interface BackendGroupQuery extends BackendNotificationQuery {
  /** Make groups of these types alone. Absent: of all {@link GROUPED_TYPES}. */
  readonly groupedTypes?: readonly (typeof GROUPED_TYPES)[number][];
}

/** Notifications of one type, about one post or none, of about the same time. */
export interface BackendNotificationGroup {
  /**
   * The same for each request, safe in a path, and with a hyphen in it:
   * `ungrouped-<id>` for a notification that is in no group.
   */
  readonly key: string;
  /** All its notifications, also those that no page shows. */
  readonly count: number;
  /** The newest one. */
  readonly latest: BackendEntry;
  /** The id of the oldest one that is not older than the page it is on. */
  readonly pageMinId: string;
  /** Some of those who caused it, the latest first. */
  readonly accounts: readonly BackendActorProfile[];
}

/** What the owner did with a post. */
export interface BackendViewer {
  readonly favourited: boolean;
  readonly reblogged: boolean;
  readonly bookmarked: boolean;
  /** The thread of the post gives no notifications. */
  readonly muted?: boolean;
  /** Only for the owner's own post. */
  readonly pinned?: boolean;
  /** The titles of the options that the owner chose in the poll of the post. */
  readonly pollVotes?: readonly string[];
}

/** Most posts that the owner can pin to the profile, as in Mastodon. */
export const MAX_PINNED_STATUSES = 5;

/** What the owner can do with a post, by the name Mastodon has for it. */
export type BackendInteraction = "favourite" | "reblog" | "bookmark";

/** A held post inside another entry. */
export interface BackendHeldPost {
  /** Snowflake id. */
  readonly id: string;
  readonly authorIri: string | null;
  readonly authorIsOwner: boolean;
  /** The embedded AS2 object. */
  readonly object: Record<string, unknown>;
  readonly interactions?: BackendEntry["interactions"];
  readonly quoteApproval?: BackendQuoteApproval;
  readonly viewer?: BackendViewer;
}

/** Who can quote a new post of the owner, by the name Mastodon has for it. */
export type QuotePolicy = "public" | "followers" | "nobody";

/**
 * What Mastodon calls the state of a quote. Only an `accepted` one shows the quoted
 * post; `pending` waits for its author.
 *
 * @see https://docs.joinmastodon.org/entities/Quote/#state
 */
export type QuoteState =
  | "accepted"
  | "pending"
  | "rejected"
  | "revoked"
  | "deleted"
  | "blocked_account"
  | "blocked_domain"
  | "muted_account";

/**
 * Who can quote a post, as its author says.
 *
 * @see https://docs.joinmastodon.org/entities/QuoteApproval/
 */
export interface BackendQuoteApproval {
  /** Those who can quote it at once: `public`, `followers`, `following`. */
  readonly automatic: readonly string[];
  /** Those whose quote the author looks at first. */
  readonly manual: readonly string[];
  /** The owner. `unknown`: the author's server does not say. */
  readonly currentUser: "automatic" | "manual" | "denied" | "unknown";
}

/** A stored inbox row, AS2 JSON verbatim. */
export interface BackendEntry {
  /** Snowflake id (spec/mastodon-client-api.md, Decision 3). */
  readonly id: string;
  readonly activity: Record<string, unknown>;
  readonly receivedAt: number;
  readonly objectType: string | null;
  readonly relayedBy: string | null;
  /**
   * On a notification, the `key` of its {@link BackendNotificationGroup}. An app
   * puts a live one in the group of the list with the same key.
   */
  readonly groupKey?: string;
  /** `0` inbox or `1` owner outbox; encoded into the snowflake id. */
  readonly source?: 0 | 1;
  /** Counts cheaply derived by the DO from stored inbound interactions. */
  readonly interactions?: {
    readonly replies: number;
    readonly favourites: number;
    readonly reblogs: number;
    readonly quotes?: number;
  };
  /** Cached actor documents keyed by IRI, never fetched in a request path. */
  readonly actorProfiles?: Readonly<Record<string, BackendActorProfile>>;
  /**
   * Reply target, resolved by the backend when this entry replies to a
   * locally-held post: the target's snowflake id and its author. A reply
   * whose `inReplyTo` names a post the backend does not hold stays absent
   * (the status renders with `in_reply_to_id: null`). `authorIsOwner`
   * selects the owner account over a synthesized remote one for
   * `in_reply_to_account_id`.
   */
  readonly inReplyTo?: {
    readonly id: string;
    readonly authorIri: string | null;
    readonly authorIsOwner: boolean;
  };
  /**
   * The post that an `Announce` (boost) or a `Like` is for: its embedded AS2
   * object, its snowflake id, and its author, resolved by the backend from a
   * locally-held copy, never from one inside the activity. Absent when the post
   * is not held: a boost then renders content-less, and the notification has no
   * `status`.
   */
  readonly boost?: BackendHeldPost;
  /**
   * The post this entry quotes (FEP-044f `quote`, or a Misskey/Pleroma
   * quote), hydrated like {@link boost} from a locally-held copy. Absent when
   * the entry quotes nothing or the quoted post is not held; the status then
   * renders `quote: null`.
   */
  readonly quote?: BackendHeldPost;
  /**
   * Absent when the entry quotes nothing, and for an `accepted` {@link quote}. With
   * any other state the quoted post does not show, and {@link quote} is absent.
   */
  readonly quoteState?: QuoteState;
  /** Who can quote this post; for a boost, the boosted one. Absent: nobody. */
  readonly quoteApproval?: BackendQuoteApproval;
  /** What the owner did with this post; for a boost, with the boosted one. */
  readonly viewer?: BackendViewer;
}

/** Safe, best-effort fields retained from a cached remote AS2 actor document. */
export interface BackendActorProfile {
  readonly actor: string;
  readonly preferredUsername?: string;
  readonly name?: string;
  readonly summary?: string;
  readonly url?: string;
  readonly icon?: string;
  readonly image?: string;
  /** AS2 `published`: when the account was created. */
  readonly published?: string;
  /**
   * When the backend first saw the account (epoch ms): the join date of one
   * whose server sends no usable `published`, as Mastodon does.
   */
  readonly firstSeenAt?: number;
  /** `manuallyApprovesFollowers`. */
  readonly locked?: boolean;
  /** The actor is a `Service` or an `Application`. */
  readonly bot?: boolean;
  /** The actor is a `Group`. */
  readonly group?: boolean;
  /** `PropertyValue` attachments; `value` is unsanitized remote HTML. */
  readonly fields?: readonly {
    readonly name: string;
    readonly value: string;
  }[];
  /** `totalItems` of the actor's own collections, when it publishes them. */
  readonly counts?: Partial<BackendAccountCounts>;
  /** Who can put the account in a collection. Absent when it does not say. */
  readonly featureApproval?: BackendFeatureApproval;
}

/** How the owner and one remote actor relate, from the stored follow rows. */
export interface BackendRelationship {
  readonly actor: string;
  /** The owner follows the actor, and the actor accepted it. */
  readonly following: boolean;
  /** The owner's follow still waits for the actor's `Accept`. */
  readonly requested: boolean;
  readonly followedBy: boolean;
  /** The actor's follow waits for the owner's `Accept`. */
  readonly requestedBy: boolean;
  readonly blocking: boolean;
  /** The owner blocks the whole server of the actor. */
  readonly blockingServer?: boolean;
  /** The owner does not see the actor's posts. The actor does not know. */
  readonly muting?: boolean;
  /** Nor the actor's notifications. */
  readonly mutingNotifications?: boolean;
  /** The owner shows the actor on the profile ({@link BackendFeatured}). */
  readonly endorsed?: boolean;
  /** What the owner wrote about the actor, for the owner alone. */
  readonly note?: string;
}

/** One account in a list of followers or of followed accounts. */
export interface BackendListedAccount {
  /** Only `actor` for one whose profile is not known. */
  readonly profile: BackendActorProfile;
  /** The account is the owner, who can follow the account of the list. */
  readonly isOwner?: boolean;
}

/** An account that the owner blocked or muted. */
export interface BackendHiddenAccount {
  readonly profile: BackendActorProfile;
  /** When the mute ends, in ms since the epoch. Absent when it has no end. */
  readonly until?: number;
}

/** The `accounts/:id/statuses` filters, applied by the backend before paging. */
export interface BackendStatusFilter {
  readonly excludeReplies?: boolean;
  readonly excludeReblogs?: boolean;
  readonly onlyMedia?: boolean;
  /** Only posts with this hashtag, without `#`, and no boosts. */
  readonly hashtag?: string;
}

/** The filters of a public or hashtag timeline, applied before paging. */
export interface BackendPublicFilter {
  /** Only the owner's own posts, or only those of others. Absent: both. */
  readonly origin?: "local" | "remote";
  readonly onlyMedia?: boolean;
  /** Leave out a reply, unless it is to the author's own post. */
  readonly excludeReplies?: boolean;
  /**
   * Only posts with one of `any`, all of `all` and none of `none`. The names
   * have no `#`. The backend compares them without case. Absent: every post.
   */
  readonly hashtags?: {
    readonly any: readonly string[];
    readonly all: readonly string[];
    readonly none: readonly string[];
  };
  /** Only posts with a link to this address. */
  readonly link?: string;
}

/** A hashtag, as the owner sees it. */
export interface BackendHashtag {
  /** Without `#`; as the owner wrote it when they followed it. */
  readonly name: string;
  readonly following: boolean;
  /** The owner shows it on the profile ({@link BackendFeatured}). */
  readonly featuring?: boolean;
  /** Its use in the public posts that the backend holds, today first. */
  readonly history: readonly {
    /** The start of the day (UTC), in seconds since the epoch. */
    readonly day: number;
    readonly uses: number;
    readonly accounts: number;
  }[];
}

/** One search over what the backend knows. A list that is absent is not wanted. */
export interface BackendSearchQuery {
  /** As typed: words, a handle or a web address. Trimmed, never empty. */
  readonly q: string;
  readonly accounts?: {
    /** Can be `0`: then only {@link statuses} matter. */
    readonly limit: number;
    readonly offset: number;
    /** Only accounts that the owner follows. */
    readonly following: boolean;
    /**
     * The backend may look an account up on its own server, when `q` is a full
     * handle or a web address and names no account that is already known.
     */
    readonly resolve: boolean;
  };
  readonly statuses?: {
    readonly limit: number;
    readonly offset: number;
    /** Only posts by this actor IRI, or by the `owner`. */
    readonly author?: string;
  };
}

export interface BackendSearchResults {
  /** Best match first; only `actor` for one whose profile is not cached. */
  readonly accounts: readonly BackendActorProfile[];
  /** Newest first. */
  readonly statuses: readonly BackendEntry[];
}

export interface BackendPage<T> {
  readonly entries: readonly T[];
}

/**
 * A page whose cursors are not the ids of its entries: a list in the order in
 * which the owner added to it. They go back as `maxId`, `sinceId` and `minId`.
 */
export interface BackendCursorPage<T> extends BackendPage<T> {
  readonly firstCursor?: string;
  readonly lastCursor?: string;
}

/** A picture that the owner uploaded, at its public address. */
export interface BackendPicture {
  readonly url: string;
  /** e.g. `image/jpeg`. */
  readonly mediaType: string;
  /** In pixels. */
  readonly width: number;
  readonly height: number;
  /** Alternative text. */
  readonly description?: string;
  /**
   * The point that a cropped preview must show, from -1 to 1 on each axis, with
   * `[0, 0]` in the center and `[1, 1]` at the top right.
   */
  readonly focus?: readonly [x: number, y: number];
}

/**
 * What an owner's status has after an edit (`PUT /api/v1/statuses/:id`). Each
 * absent member is then gone from the status, as in Mastodon. `status` is the
 * plain-text body the client typed; the backend renders it to the HTML an AS2
 * `Note` carries.
 */
export interface BackendEditInput {
  /** Empty only when there are {@link pictures}, or a quote. */
  readonly status: string;
  readonly pictures?: readonly BackendPicture[];
  /** Content warning (Mastodon `spoiler_text` → AS2 `summary`). */
  readonly spoilerText?: string;
  /** Mark the status sensitive (`as:sensitive`). */
  readonly sensitive?: boolean;
}

/** The poll of a new status. */
export interface BackendPollInput {
  /** At least two, each one different. */
  readonly options: readonly string[];
  /** In seconds from when the status goes out, also for a scheduled one. */
  readonly expiresIn: number;
  /** Whether one person can choose more than one option. */
  readonly multiple: boolean;
  /** Nobody sees the votes for each option before the end. */
  readonly hideTotals: boolean;
}

/** What the owner typed in the app, for an app that edits the status. */
export interface BackendStatusSource {
  readonly text: string;
  /** Empty for none. */
  readonly spoilerText: string;
}

/** An owner-authored status to publish (`POST /api/v1/statuses`). */
export interface BackendPublishInput extends BackendEditInput {
  /** Who can see the status. Defaults to `"public"`. */
  readonly visibility?: Visibility;
  /** The snowflake id of the status this one replies to. */
  readonly inReplyToId?: string;
  /** Without {@link pictures}, and with a {@link status}. */
  readonly poll?: BackendPollInput;
  /** The snowflake id of the status this one quotes. */
  readonly quotedStatusId?: string;
  /**
   * Who can quote the new status. Defaults to `"public"`. It counts only for a
   * public or unlisted one: nobody can quote the others.
   */
  readonly quotePolicy?: QuotePolicy;
  /**
   * The app's `Idempotency-Key`: a repeat of it MUST NOT post again. For how
   * long is in {@link repeatSeconds}.
   */
  readonly idempotencyKey?: string;
}

/**
 * For how long the same request is a repeat of the first one, and must answer
 * the first post. An app that sends no `Idempotency-Key` (Ice Cubes) can still
 * send one post twice; the same post again within seconds is such a repeat.
 */
export function repeatSeconds(
  input: Pick<BackendPublishInput, "idempotencyKey">,
): number {
  return input.idempotencyKey ? 60 * 60 : 10;
}

/** Mastodon's `Status.visibility`. */
export type Visibility = "public" | "unlisted" | "private" | "direct";

/** Why the backend did not do what the app asked, for the app to show. */
export interface BackendRefusal {
  readonly refused: 403 | 404 | 422;
  readonly message: string;
}

/** A pending follow request (#473) — a `followers` row awaiting the owner's `Accept`. */
export interface BackendFollowRequest {
  readonly actor: string;
  readonly addedAt: number;
}

/** The locally held posts around one post in its thread. */
export interface BackendContext {
  /** From the start of the thread down to the post's parent. */
  readonly ancestors: readonly BackendEntry[];
  /** Each reply is followed by its own replies. */
  readonly descendants: readonly BackendEntry[];
}

export interface MastodonBackend {
  /** Actor profile + live counts (followers/following/statuses). */
  account(): Promise<BackendAccount>;
  /**
   * How many public and unlisted posts the owner published in each week (7 days)
   * from `since`, in milliseconds. The first number is the week that starts at
   * `since`; weeks after the last number have none. The answer is public, so it
   * MUST NOT count a post that is not. Optional: without it
   * `GET /api/v1/instance/activity` answers `404`.
   */
  weeklyPosts?(since: number): Promise<readonly number[]>;
  /**
   * Store the owner's changes to the profile that {@link account} returns, and
   * publish it. Optional, and its presence is the opt-in: a backend provides it
   * only where the deployment lets the owner edit the profile, and without it
   * the route answers `404`. The route enforces the owner bearer and the
   * `write:accounts` scope before this is called. Throw a `RetryLaterError`
   * when nothing was stored and the owner can try again.
   */
  updateProfile?(update: BackendProfileUpdate): Promise<void>;
  /** Newest-first page of timeline entries (Create/Announce rows). */
  timeline(query: BackendPageQuery): Promise<BackendPage<BackendEntry>>;
  /**
   * Newest-first page of the owner's own posts only (outbox/source-1 rows),
   * backing `GET /api/v1/accounts/:id/statuses` for the owner account.
   * Optional: absent backends degrade that route to a valid-but-empty page.
   */
  ownStatuses?(
    query: BackendPageQuery,
    filter?: BackendStatusFilter,
  ): Promise<BackendPage<BackendEntry>>;
  /**
   * Newest-first page of the posts by one remote actor that the backend holds
   * locally, backing `GET /api/v1/accounts/:id/statuses` for a remote account.
   * Never a remote fetch. Optional: absent backends answer an empty page.
   */
  accountStatuses?(
    actor: string,
    query: BackendPageQuery,
    filter?: BackendStatusFilter,
  ): Promise<BackendPage<BackendEntry>>;
  /**
   * Newest-first page of the public posts that the backend holds, the owner's
   * own included, for the public and hashtag timelines. It MUST leave out every
   * unlisted, followers-only and direct post, and boosts. Never a remote fetch.
   * Optional: without it both routes answer `[]`.
   */
  publicTimeline?(
    query: BackendPageQuery,
    filter?: BackendPublicFilter,
  ): Promise<BackendPage<BackendEntry>>;
  /**
   * What the owner has with a hashtag, also one that no post uses. Optional:
   * without it the owner follows none.
   */
  hashtag?(name: string): Promise<BackendHashtag>;
  /**
   * Follow a hashtag or end that, and answer its new state. It MUST NOT be sent
   * to anyone. Optional and `allowWrites`-gated.
   */
  setHashtagFollowing?(
    name: string,
    following: boolean,
  ): Promise<BackendHashtag>;
  /**
   * The hashtags that the owner follows, the latest first. Optional: without it
   * `GET /api/v1/followed_tags` answers `[]`.
   */
  followedHashtags?(
    query: BackendPageQuery,
  ): Promise<BackendCursorPage<BackendHashtag>>;
  /**
   * The owner's relationship with each of `actors`, in the same order.
   * Optional: without it `GET /api/v1/accounts/relationships` answers `[]`.
   */
  relationships?(
    actors: readonly string[],
  ): Promise<readonly BackendRelationship[]>;
  /**
   * Follow or unfollow an account, and answer the new relationship. When there
   * is nothing to change (a second press, a blocked account), nothing is sent.
   * Optional and `allowWrites`-gated like `publishStatus`.
   */
  setFollowing?(
    actor: string,
    following: boolean,
  ): Promise<BackendRelationship>;
  /**
   * The accounts that follow `actor` (`followers`), or that it follows
   * (`following`), the latest first; without `actor`, those of the owner. The
   * route calls this for the owner alone, because for another account the
   * backend may ask its server for the list. That server can refuse: then the
   * list is empty, and not an error. Cursors MUST be decimal digits, because Ice
   * Cubes reads nothing else. Optional: without it the lists are empty.
   */
  accountFollows?(
    kind: "followers" | "following",
    query: BackendPageQuery,
    actor?: string,
  ): Promise<BackendCursorPage<BackendListedAccount>>;
  /**
   * Make an account stop following the owner, tell its server, and answer the
   * new relationship. Sends nothing when the account is not a follower. Optional
   * and `allowWrites`-gated.
   */
  removeFollower?(actor: string): Promise<BackendRelationship>;
  /**
   * Keep the owner's note about an account (empty: delete it), and answer the
   * new relationship; `null` for an id that names no remote account. It MUST NOT
   * be sent to anyone. Optional and `allowWrites`-gated.
   */
  setNote?(actor: string, note: string): Promise<BackendRelationship | null>;
  /**
   * Known accounts and held posts that match. The route calls this for the
   * owner alone. Optional: without it the search routes answer `404`.
   */
  search?(query: BackendSearchQuery): Promise<BackendSearchResults>;
  /**
   * Block or unblock an account, and answer the new relationship. A block ends
   * the follows in both directions, and tells the account's server. When there
   * is nothing to change, nothing is sent. Optional and `allowWrites`-gated.
   */
  setBlocking?(actor: string, blocking: boolean): Promise<BackendRelationship>;
  /**
   * Mute or unmute an account, and answer the new relationship; `null` for an
   * id that names no remote account. Its posts, and unless `notifications` is
   * false its notifications, stay out of the owner's lists, for `duration`
   * seconds (0: without an end). It MUST NOT be sent to anyone. Optional and
   * `allowWrites`-gated.
   */
  setMuting?(
    actor: string,
    muting: boolean,
    options?: { readonly notifications?: boolean; readonly duration?: number },
  ): Promise<BackendRelationship | null>;
  /**
   * The accounts that the owner blocked or muted, the latest first. Optional:
   * without it `GET /api/v1/blocks` and `/mutes` answer `[]`.
   */
  hiddenAccounts?(
    kind: "blocked" | "muted",
    query: BackendPageQuery,
  ): Promise<BackendCursorPage<BackendHiddenAccount>>;
  /**
   * Keep the owner's report about an account, and with `forward`, send it to the
   * server of that account and to no other. Without `forward`, it MUST NOT be sent
   * to anyone. A report MUST NOT be public. Answers `null`, and does nothing, when
   * the IRI names no remote account, or when a post is not held or is not one of
   * that account. Optional and `allowWrites`-gated.
   */
  report?(input: BackendReportInput): Promise<{
    /** Decimal digits. */
    readonly id: string;
    /** Epoch milliseconds. */
    readonly createdAt: number;
  } | null>;
  /**
   * The owner's lists of accounts. Optional: without it `GET /api/v1/lists`
   * answers `[]`, and the other routes for lists answer `404`.
   */
  readonly lists?: BackendLists;
  /**
   * The accounts and hashtags on the owner's profile. Optional: without it their
   * lists are empty, and the writes answer `404`.
   */
  readonly featured?: BackendFeatured;
  /**
   * The connections for live updates. Optional: without it the routes answer
   * `404` and the instance documents give no address, so apps ask again at
   * intervals.
   */
  readonly streams?: BackendStreams;
  /**
   * The owner's direct posts and their conversations. Optional: without it
   * `GET /api/v1/conversations` and `GET /api/v1/timelines/direct` answer `[]`,
   * and the writes answer `404`.
   */
  readonly conversations?: BackendConversations;
  /**
   * The servers that the owner blocked. Optional: without it
   * `GET /api/v1/domain_blocks` answers `[]`, and the writes answer `404`.
   */
  readonly serverBlocks?: BackendServerBlocks;
  /**
   * Collections of accounts. Optional: without it the two lists of them have
   * none, and the other routes answer `404`.
   */
  readonly collections?: BackendCollections;
  /** Newest-first page of notification entries. */
  notifications(
    query: BackendNotificationQuery,
  ): Promise<BackendPage<BackendEntry>>;
  /**
   * One entry of {@link notifications} by its id, or `null` when that list does
   * not have it. An app asks for it when the owner taps a push alert. Optional:
   * without it the route answers `404`.
   */
  notification?(id: string): Promise<BackendEntry | null>;
  /**
   * How many entries {@link notifications} has that are newer than `sinceId`, up
   * to `limit`. Optional: without it the route answers `404`.
   */
  unreadNotifications?(query: BackendUnreadQuery): Promise<number>;
  /**
   * Take one entry out of {@link notifications} for good; `false` when it is not
   * there. The activity itself MUST stay, because a thread and the counts of a
   * post read it. Optional and `allowWrites`-gated like {@link publishStatus}.
   */
  dismissNotification?(id: string): Promise<boolean>;
  /** The same for every entry that is there now. */
  clearNotifications?(): Promise<void>;
  /**
   * The notification policy. Optional: without it the policy shows everything
   * and cannot be changed. What it writes is `allowWrites`-gated.
   */
  readonly notificationFilter?: BackendNotificationFilter;
  /**
   * Newest-first page of the {@link notifications} in groups. A group is in the
   * list once, where its newest entry is, with the count of all its entries.
   * Optional: without it each notification is a group of its own.
   */
  notificationGroups?(
    query: BackendGroupQuery,
  ): Promise<BackendCursorPage<BackendNotificationGroup>>;
  /** One group by its key. Optional: without it the route answers `404`. */
  notificationGroup?(key: string): Promise<BackendNotificationGroup | null>;
  /**
   * Everyone who caused a group, the latest first, each of them once; `null` for
   * a key that names none. Optional: without it the route answers `404`.
   */
  notificationGroupAccounts?(
    key: string,
    query: BackendPageQuery,
  ): Promise<BackendCursorPage<BackendActorProfile> | null>;
  /**
   * How many groups have an entry that is newer than `sinceId`, up to `limit`.
   * Optional: without it the route answers `404`.
   */
  unreadNotificationGroups?(
    query: BackendUnreadQuery & Pick<BackendGroupQuery, "groupedTypes">,
  ): Promise<number>;
  /**
   * {@link dismissNotification} for each entry that is in the group now. A key
   * that names none is no error. Optional and `allowWrites`-gated.
   */
  dismissNotificationGroup?(key: string): Promise<void>;
  /** Single stored entry by snowflake id. */
  entry(id: string): Promise<BackendEntry | null>;
  /**
   * The held posts around one stored entry, or null for an unknown id.
   * Optional: without it a known status answers an empty context.
   */
  context?(id: string): Promise<BackendContext | null>;
  /** Cached remote actor profile, or null when it has not resolved yet. */
  actorProfile?(actor: string): Promise<BackendActorProfile | null>;
  /**
   * Publish an owner status and return the stored entry (source-1). The same
   * status sent twice at the same time MUST be published once. Optional:
   * a backend without it leaves the write route unsupported even where the
   * deployment opted into writes. The owner bearer + `write` scope are
   * enforced by the route before this is called.
   */
  publishStatus?(
    input: BackendPublishInput,
  ): Promise<BackendEntry | BackendRefusal>;
  /**
   * The owner's posts that go out later. Optional: without it
   * `GET /api/v1/scheduled_statuses` answers `[]`, and a new post with a time is
   * refused.
   */
  readonly scheduled?: BackendScheduled;
  /**
   * Change one of the owner's own statuses, here and on the servers that got
   * it, and return it with the same id. It MUST reach the same people as before;
   * an open status can also go to accounts that it names now. A poll stays as it
   * is, and so does a quote. `null` for an id
   * that is not the owner's status, and a refusal for one that did not come from
   * an app. Sends nothing when that changes nothing. Optional and
   * `allowWrites`-gated like {@link publishStatus}.
   */
  editStatus?(
    id: string,
    input: BackendEditInput,
  ): Promise<BackendEntry | BackendRefusal | null>;
  /**
   * What the owner typed for a status that {@link editStatus} can change; for
   * any other id the same answer as there. Optional: without it the route
   * answers `404`.
   */
  statusSource?(
    id: string,
  ): Promise<BackendStatusSource | BackendRefusal | null>;
  /**
   * The versions of a held status, oldest first: as it was published, and after
   * each edit that is held. `null` for an unknown id. Optional: without it the
   * route answers `404`.
   */
  statusHistory?(id: string): Promise<readonly BackendEntry[] | null>;
  /**
   * Delete one of the owner's own statuses, here and on the servers that got
   * it, and return it as it was. `null` for any other id, and a refusal for a
   * status that did not come from an app. Optional and `allowWrites`-gated like
   * {@link publishStatus}.
   */
  deleteStatus?(id: string): Promise<BackendEntry | BackendRefusal | null>;
  /**
   * Like, boost or bookmark a status (`active`), or take it back. A bookmark is
   * the owner's own, and MUST NOT be sent to anyone. Returns the status, or
   * for a boost the boost of it; `null` when the status is not held or cannot
   * be boosted. Sends nothing when that changes nothing, also when two presses
   * arrive together. Optional and `allowWrites`-gated like
   * {@link publishStatus}.
   */
  setInteraction?(
    id: string,
    kind: BackendInteraction,
    active: boolean,
    options?: { readonly visibility?: Visibility },
  ): Promise<BackendEntry | null>;
  /**
   * Vote in the poll of a held status: `choices` are the positions of the
   * options, from 0, each one once. Returns the status with the vote in it;
   * `null` when it is not held or has no poll, and a refusal for a poll that
   * ended, an option that is not there, the owner's own poll, and a second vote.
   * Only the author can learn of the vote. Optional and `allowWrites`-gated like
   * {@link publishStatus}.
   */
  vote?(
    id: string,
    choices: readonly number[],
  ): Promise<BackendEntry | BackendRefusal | null>;
  /**
   * Say who can quote one of the owner's own statuses from now on, and return it;
   * `null` for any other id. A status that not everyone can read stays as it is.
   * Optional and `allowWrites`-gated like {@link publishStatus}.
   */
  setQuotePolicy?(
    id: string,
    policy: QuotePolicy,
  ): Promise<BackendEntry | null>;
  /**
   * The held statuses that quote a held one with permission, the latest first;
   * `null` when that is not held. Optional: without it the route answers `404`.
   */
  quotes?(
    id: string,
    query: BackendPageQuery,
  ): Promise<BackendCursorPage<BackendEntry> | null>;
  /**
   * Take back the permission of `quotingId` to quote `id`, a status of the owner,
   * tell the other servers, and return the status that has the quote. `null` when
   * it does not quote that status now, and a refusal when its server knows no
   * permissions. Optional and `allowWrites`-gated like {@link publishStatus}.
   */
  revokeQuote?(
    id: string,
    quotingId: string,
  ): Promise<BackendEntry | BackendRefusal | null>;
  /**
   * The held statuses that the owner did this with, the latest first. Optional:
   * without it `GET /api/v1/favourites` and `/bookmarks` answer `[]`.
   */
  interactedWith?(
    kind: BackendInteraction,
    query: BackendPageQuery,
  ): Promise<BackendCursorPage<BackendEntry>>;
  /**
   * The accounts that did this with a held status, as far as the backend knows,
   * the latest first; none for a status that is not held. Never a remote fetch.
   * Optional: without it `GET /api/v1/statuses/:id/favourited_by` and
   * `/reblogged_by` answer `[]`.
   */
  interactedBy?(
    id: string,
    kind: Exclude<BackendInteraction, "bookmark">,
    query: BackendPageQuery,
  ): Promise<BackendCursorPage<BackendListedAccount>>;
  /**
   * Pin one of the owner's own statuses to the profile, or take it off, and
   * return it. It MUST refuse to pin a status that not everyone can read, and
   * more than {@link MAX_PINNED_STATUSES}. Everyone can see what is pinned.
   * Optional and `allowWrites`-gated.
   */
  setPinned?(
    id: string,
    pinned: boolean,
  ): Promise<BackendEntry | BackendRefusal>;
  /**
   * All the pinned statuses, the latest pin first. Optional: without it
   * `GET /api/v1/accounts/:id/statuses?pinned=true` answers `[]`.
   */
  pinnedStatuses?(): Promise<readonly BackendEntry[]>;
  /**
   * Mute the thread of a held status, or end that, and return the status;
   * `null` when it is not held. While it is muted, nothing new in it becomes one
   * of the {@link notifications}, also not later. It MUST NOT be sent to anyone.
   * Optional and `allowWrites`-gated.
   */
  setThreadMuted?(id: string, muted: boolean): Promise<BackendEntry | null>;
  /**
   * Pending follow requests, oldest first (#473). Optional: absent backend ⇒
   * `GET /api/v1/follow_requests` answers `200 []`, matching every other
   * degrade-gracefully optional member here.
   */
  followRequests?(): Promise<readonly BackendFollowRequest[]>;
  /**
   * Authorize or reject a pending follow request (#473). Optional and
   * `allowWrites`-gated like `publishStatus` — absent backend or
   * `allowWrites` off ⇒ both write routes answer `404`.
   */
  respondToFollowRequest?(
    actor: string,
    action: "authorize" | "reject",
  ): Promise<void>;
}

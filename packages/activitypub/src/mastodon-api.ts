/**
 * `createActivitypubMastodonApi` — composes `@dwk/mastodon-api`'s
 * `createMastodonApi` over this package's internal `__stats`/`__client/*` DO
 * seam (the `mcp-tools.ts`/`syndication.ts` internal-fetch pattern: a plain
 * `stub.fetch` carrying the forwarded config + internal marker, not
 * solid-pod's in-DO closures). This file is a thin translation layer only —
 * it moves rows and cursors between the two packages' shapes and carries no
 * Mastodon REST vocabulary of its own; all entity shaping lives in
 * `@dwk/mastodon-api`.
 *
 * @see spec/mastodon-client-api.md
 */

import {
  createMastodonApi,
  decodeSnowflake,
  encodeSnowflake,
  repeatSeconds,
  RetryLaterError,
  MAX_PINNED_STATUSES,
  visibility as visibilityOf,
  type BackendAccount,
  type BackendAccountSettings,
  type BackendActorProfile,
  type BackendContext,
  type BackendEditInput,
  type BackendEntry,
  type BackendCursorPage,
  type BackendGroupQuery,
  type BackendHashtag,
  type BackendHiddenAccount,
  type BackendInteraction,
  type BackendListedAccount,
  type BackendNotificationFilter,
  type BackendNotificationPolicy,
  type BackendNotificationRequest,
  type BackendNotificationGroup,
  type BackendPage,
  type BackendPageQuery,
  type BackendPolicyState,
  type BackendProfileUpdate,
  type BackendPublicFilter,
  type BackendPublishInput,
  type BackendRefusal,
  type BackendRelationship,
  type BackendReportInput,
  type BackendSearchQuery,
  type BackendSearchResults,
  type BackendStatusFilter,
  type BackendStatusSource,
  type BackendStreams,
  type MastodonApiConfig,
  type MastodonHandlerEnv,
  type MastodonBackend,
  type Visibility,
} from "@dwk/mastodon-api";
import { parseHandle } from "@dwk/webfinger";

import {
  actorIri,
  objectId,
  objectType,
  quotedObjectIri,
  type ActivityObject,
  type ActorProfile,
  type JsonValue,
} from "./as2.js";
import {
  escapeHtml,
  hashtags,
  mentionedHandles,
  quoteLink,
  textToHtml,
  withQuoteLink,
  type Mention,
} from "./compose.js";
import {
  INTERNAL_HEADERS,
  type ActivityPubEnv,
  type ResolvedConfig,
} from "./config.js";
import { lookupHandle } from "./discovery.js";
import { currentProfile, forwardedConfig, readProfileEdit } from "./handler.js";
import { createCollections } from "./mastodon-collections.js";
import { createConversations } from "./mastodon-conversations.js";
import { createFeatured } from "./mastodon-featured.js";
import { createLists } from "./mastodon-lists.js";
import { createScheduled } from "./mastodon-scheduled.js";
import { createServerBlocks } from "./mastodon-server-blocks.js";
import type { ActivityPubObject } from "./object.js";
import { classifyActivity, type PostQuote } from "./objects.js";
import {
  accountSettings,
  ownerProfile,
  profileEditChange,
  type ProfileEditRequest,
} from "./profile.js";
import { readActors, readRemoteList, type RemoteList } from "./remote-list.js";
import { isActorDocument, resolveObject } from "./remote-object.js";

/**
 * Most accounts of another account's list on one page. Each can need a request
 * for its profile, and a Worker has a limit on the requests that it sends.
 */
const REMOTE_LIST_PAGE = 20;

/** Most accounts and hashtags that one post from an app can name. */
const MAX_MENTIONS = 20;
const MAX_TAGS = 32;

/** The activity that stands for each Mastodon action. */
const INTERACTIONS = {
  favourite: "Like",
  reblog: "Announce",
  bookmark: "Bookmark",
} as const;

/** Why a post cannot be pinned (`#clientPin`), for the app to show. */
const PIN_REFUSALS: Readonly<Record<string, string>> = {
  boost: "A boost cannot be pinned",
  not_own: "Someone else's post cannot be pinned",
  not_public: "Only a public or unlisted post can be pinned",
  limit: `You have already pinned the maximum number of posts (${MAX_PINNED_STATUSES})`,
};

/** Options for {@link createActivitypubMastodonApi}. */
export interface ActivitypubMastodonApiOptions {
  readonly config: ResolvedConfig;
  readonly actor: DurableObjectNamespace<ActivityPubObject>;
  /**
   * Everything `MastodonApiConfig` needs except `backend`, which this
   * adapter supplies, and `webPush`, which it takes from {@link config}. With
   * `editableProfile` in {@link config}, the name and the bio come from its
   * `actor` and not from `account` here.
   */
  readonly mastodonConfig: Omit<MastodonApiConfig, "backend" | "webPush">;
}

/**
 * What the Durable Object needs to render a live event, because the client API
 * has its own config. It keeps this, so it must be plain JSON.
 */
export interface StreamSettings extends Pick<
  MastodonApiConfig,
  "account" | "baseUrl"
> {
  /** Set while the owner can edit the profile: it then comes from here. */
  readonly actor?: ActorProfile;
  /** Absent only when an earlier version stored this. */
  readonly settings?: BackendAccountSettings;
}

/** What the owner did with a post (`#clientViewer`). */
export interface ClientViewer {
  readonly liked: boolean;
  readonly boosted: boolean;
  readonly bookmarked: boolean;
  readonly pinned: boolean;
  /** The thread of the post is muted. */
  readonly muted: boolean;
  /** The titles of the options that the owner chose in the poll of the post. */
  readonly pollVotes: readonly string[];
}

interface ClientHeldPost {
  readonly receivedAt: number;
  readonly seq: number;
  readonly source: 0 | 1;
  readonly authorIri: string | null;
  readonly object: Record<string, unknown>;
  readonly interactions?: BackendEntry["interactions"];
  readonly quoteApproval?: BackendEntry["quoteApproval"];
  readonly viewer?: ClientViewer;
}

/**
 * Wire shape of one row from `__client/timeline`, `__client/notifications`
 * (an `items` array member), and `__client/entry` (the bare object) —
 * `object.ts`'s `#listClientEntries`/`#clientEntry`. `activity` arrives
 * already `JSON.parse`d, not a raw string.
 */
export interface ClientEntryRow {
  readonly seq: number;
  readonly receivedAt: number;
  readonly activity: Record<string, unknown>;
  readonly relayedBy: string | null;
  readonly source?: 0 | 1;
  readonly interactions?: BackendEntry["interactions"];
  readonly actorProfiles?: BackendEntry["actorProfiles"];
  /** Reply target resolved to a local row by the DO (`#resolveLocalObject`). */
  readonly replyTo?: {
    readonly receivedAt: number;
    readonly seq: number;
    readonly source: 0 | 1;
    readonly authorIri: string | null;
  };
  /** Boosted or liked object, hydrated from a local row by the DO. */
  readonly boost?: ClientHeldPost;
  /** Quoted post hydrated from a local row by the DO, like `boost`. */
  readonly quote?: ClientHeldPost;
  readonly quoteState?: BackendEntry["quoteState"];
  readonly quoteApproval?: BackendEntry["quoteApproval"];
  readonly viewer?: ClientViewer;
  /** Only on a notification: the key of its group. */
  readonly groupKey?: string;
}

/** One item of `__client/notification_requests`. */
interface ClientNotificationRequest extends Omit<
  BackendNotificationRequest,
  "id" | "post"
> {
  readonly id: number;
  readonly post: ClientEntryRow | null;
}

function toViewer(viewer: ClientViewer | undefined): {
  viewer?: BackendEntry["viewer"];
} {
  return viewer
    ? {
        viewer: {
          favourited: viewer.liked,
          reblogged: viewer.boosted,
          bookmarked: viewer.bookmarked,
          pinned: viewer.pinned,
          muted: viewer.muted,
          pollVotes: viewer.pollVotes,
        },
      }
    : {};
}

function toHeldPost(row: ClientHeldPost): NonNullable<BackendEntry["boost"]> {
  return {
    id: encodeSnowflake(row.receivedAt, row.seq, row.source),
    authorIri: row.authorIri,
    authorIsOwner: row.source === 1,
    object: row.object,
    interactions: row.interactions,
    quoteApproval: row.quoteApproval,
    ...toViewer(row.viewer),
  };
}

/**
 * A DO row → `BackendEntry`. `objectType` reads the *embedded AS2 object's*
 * type (e.g. `"Note"`), not the activity's own type (e.g. `"Create"`) —
 * matching how `object.ts`'s `#classifyClientEntry` and
 * `@dwk/mastodon-api`'s entity mappers read it.
 */
export function toBackendEntry(row: ClientEntryRow): BackendEntry {
  return {
    id: encodeSnowflake(row.receivedAt, row.seq, row.source ?? 0),
    activity: row.activity,
    receivedAt: row.receivedAt,
    objectType:
      objectType(row.activity.object as JsonValue | undefined) ?? null,
    relayedBy: row.relayedBy,
    ...(row.groupKey === undefined ? {} : { groupKey: row.groupKey }),
    source: row.source ?? 0,
    interactions: row.interactions,
    actorProfiles: row.actorProfiles,
    // Encode the DO's raw snowflake coordinates here (the DO stays codec-free,
    // like the top-level `id`); `authorIsOwner` is the source-1 (outbox) bit.
    ...(row.replyTo
      ? {
          inReplyTo: {
            id: encodeSnowflake(
              row.replyTo.receivedAt,
              row.replyTo.seq,
              row.replyTo.source,
            ),
            authorIri: row.replyTo.authorIri,
            authorIsOwner: row.replyTo.source === 1,
          },
        }
      : {}),
    ...(row.boost ? { boost: toHeldPost(row.boost) } : {}),
    ...(row.quote ? { quote: toHeldPost(row.quote) } : {}),
    ...(row.quoteState ? { quoteState: row.quoteState } : {}),
    quoteApproval: row.quoteApproval,
    ...toViewer(row.viewer),
  };
}

/** Wire shape of one group from `__client/notification_groups`. */
interface ClientGroupRow {
  readonly key: string;
  readonly count: number;
  readonly pageMinId: string;
  readonly latest: ClientEntryRow;
  readonly accounts: readonly BackendActorProfile[];
}

const toBackendGroup = (row: ClientGroupRow): BackendNotificationGroup => ({
  ...row,
  latest: toBackendEntry(row.latest),
});

/**
 * Translate a Mastodon-shaped page query (snowflake cursors) into the DO's
 * `__client/*` query params: each of `maxId`/`sinceId`/`minId` decodes to
 * `{receivedAtMs, seqLow}`, which becomes `<prefix>_received_at` + the
 * shared source-aware same-millisecond tiebreak the DO route expects.
 */
function cursorParams(query: BackendPageQuery): URLSearchParams {
  const params = new URLSearchParams();
  params.set("limit", String(query.limit));
  const bound = (
    snowflake: string | undefined,
    prefix: "max" | "since" | "min",
  ): void => {
    if (!snowflake) return;
    const decoded = decodeSnowflake(snowflake);
    if (!decoded) return;
    params.set(`${prefix}_received_at`, String(decoded.receivedAtMs));
    params.set("tie_seq", String(decoded.seqLow));
    params.set("tie_source", String(decoded.source));
  };
  bound(query.maxId, "max");
  bound(query.sinceId, "since");
  bound(query.minId, "min");
  return params;
}

/** A status filter as the `__client/timeline` query params the DO reads. */
function filterParams(
  filter: BackendStatusFilter = {},
): Record<string, string> {
  return {
    ...(filter.excludeReplies ? { exclude_replies: "1" } : {}),
    ...(filter.excludeReblogs ? { exclude_reblogs: "1" } : {}),
    ...(filter.onlyMedia ? { only_media: "1" } : {}),
    ...(filter.hashtag === undefined ? {} : { tagged: filter.hashtag }),
  };
}

/** The filters of a public or hashtag timeline, as query params for the DO. */
function publicParams({
  origin,
  onlyMedia,
  excludeReplies,
  hashtags: tags,
  link,
}: BackendPublicFilter): Record<string, string | readonly string[]> {
  return {
    public: "1",
    ...(origin ? { source: origin === "local" ? "1" : "0" } : {}),
    ...filterParams({ onlyMedia, excludeReplies }),
    ...(tags ? { tag: tags.any, all: tags.all, none: tags.none } : {}),
    ...(link === undefined ? {} : { link }),
  };
}

/** The post that a reply answers. */
export interface ReplyTarget {
  readonly object: string;
  /** Absent for the owner's own post. */
  readonly author?: string;
  /** The community that the post is in. */
  readonly audience?: string;
}

/** The post that a new post quotes. */
interface QuoteTarget extends PostQuote {
  /** Where a reader of the post goes. */
  readonly url: string;
  /** Not everyone can read it. */
  readonly isPrivate: boolean;
}

const isWebAddress = (value: unknown): value is string =>
  typeof value === "string" && /^https?:\/\//.test(value);

/** A post as its own server describes it. The actor need not hold it. */
export interface NamedPost extends ReplyTarget {
  readonly author: string;
  /** The author's handle, `user@host` in lower case, and profile page. */
  readonly handle: string;
  readonly page: string;
  /** Whether it is public or unlisted, so that it can be boosted. */
  readonly open: boolean;
}

/**
 * The same actions for a post that is named by its address and not by a status
 * id, for the remote-interaction page.
 */
export interface NamedPostBackend {
  /** The owner's own post at this address, as it is now; `null` for none. */
  own(address: string): Promise<Record<string, unknown> | null>;
  /** What the owner did with the post. */
  viewer(object: string): Promise<ClientViewer>;
  /** `false` when the post cannot be boosted. */
  interact(
    post: NamedPost,
    kind: BackendInteraction,
    active: boolean,
  ): Promise<boolean>;
  reply(
    post: NamedPost,
    input: BackendPublishInput,
  ): Promise<BackendEntry | BackendRefusal>;
}

/**
 * Publish an owner's `Follow` or `Block`, or an `Undo` of one, unless it would
 * change nothing ({@link INTERNAL_HEADERS.once}). `true` when it was published,
 * `false` when there was nothing to do; throws when it failed. The caller has already made
 * sure that the owner asked for it.
 */
export async function publishOnce(
  config: ResolvedConfig,
  actor: DurableObjectNamespace<ActivityPubObject>,
  activity: Readonly<Record<string, unknown>>,
): Promise<boolean> {
  const response = await actor.get(actor.idFromName(config.iris.id)).fetch(
    new Request(config.iris.outbox, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [INTERNAL_HEADERS.config]: JSON.stringify(forwardedConfig(config)),
        [INTERNAL_HEADERS.publish]: "1",
        [INTERNAL_HEADERS.once]: "1",
      },
      body: JSON.stringify(activity),
    }),
  );
  if (!response.ok) {
    throw new Error(
      `publishOnce failed (${response.status}): ${await response.text()}`,
    );
  }
  await response.body?.cancel();
  // `202` for a `Block`, which has no address of its own.
  return response.status !== 200;
}

/**
 * Build the {@link MastodonBackend} implementation over this package's
 * internal DO seam. Exported (but not re-exported from `index.ts`, which
 * keeps only {@link createActivitypubMastodonApi} as the public surface) so
 * this translation layer can be exercised directly against a real DO in
 * tests, independent of which `@dwk/mastodon-api` HTTP routes have been
 * wired to consume it (timelines/notifications land in later phases).
 */
export function buildMastodonBackend(options: {
  readonly config: ResolvedConfig;
  readonly actor: DurableObjectNamespace<ActivityPubObject>;
}): MastodonBackend & { readonly named: NamedPostBackend } {
  const { config, actor } = options;

  const internalHeaders = (): Headers => {
    const headers = new Headers();
    headers.set(
      INTERNAL_HEADERS.config,
      JSON.stringify(forwardedConfig(config)),
    );
    headers.set(INTERNAL_HEADERS.internal, "1");
    return headers;
  };
  const stub = () => actor.get(actor.idFromName(config.iris.id));

  async function listEntries(
    kind: "timeline" | "notifications",
    query: BackendPageQuery,
    extraParams?: Readonly<Record<string, string | readonly string[]>>,
  ): Promise<BackendPage<BackendEntry>> {
    const url = new URL(`${config.iris.id}/__client/${kind}`);
    for (const [key, value] of cursorParams(query)) {
      url.searchParams.set(key, value);
    }
    for (const [key, value] of Object.entries(extraParams ?? {})) {
      for (const each of [value].flat()) url.searchParams.append(key, each);
    }
    const response = await stub().fetch(
      new Request(url.toString(), { headers: internalHeaders() }),
    );
    if (!response.ok) return { entries: [] };
    const body = (await response.json()) as {
      items: ClientEntryRow[];
      combinedNewestFirst?: boolean;
    };
    const entries = body.items.map(toBackendEntry);
    // `#listClientEntries` returns rows oldest-first when the query is
    // `minId`-style (it walks forward from the lower bound), but every
    // `BackendPage.entries` consumer — `@dwk/mastodon-api`'s
    // `buildLinkHeader`, `timelines.ts`, `notifications.ts` — has a fixed
    // "always newest-first" contract regardless of which cursor selected the
    // page. Normalize here, at the DO-response boundary, so that contract
    // holds unconditionally. Key this off whether `min_received_at` actually
    // landed on the outgoing request URL, not the raw `query.minId`
    // presence: `cursorParams`'s `bound()` helper silently no-ops when
    // `decodeSnowflake` rejects the cursor (non-numeric or an
    // unsafe-integer-decoded value), in which case `#listClientEntries`
    // never took the oldest-first branch and the page arrives already
    // newest-first — reversing it would reintroduce the bug this guard
    // exists to prevent.
    if (url.searchParams.has("min_received_at") && !body.combinedNewestFirst) {
      entries.reverse();
    }
    return { entries };
  }

  const publishHeaders = (): Headers => {
    const headers = internalHeaders();
    headers.set(INTERNAL_HEADERS.publish, "1");
    headers.set("content-type", "application/json");
    return headers;
  };

  /** A `__client/<route>` address for one stored entry, or `null` for a bad id. */
  const entryUrl = (route: string, id: string): URL | null => {
    const decoded = decodeSnowflake(id);
    if (!decoded) return null;
    const url = new URL(`${config.iris.id}/__client/${route}`);
    url.searchParams.set("received_at", String(decoded.receivedAtMs));
    url.searchParams.set("seq_low", String(decoded.seqLow));
    url.searchParams.set("source", String(decoded.source));
    return url;
  };

  const readEntry = async (
    route: "entry" | "notification",
    id: string,
  ): Promise<BackendEntry | null> => {
    const url = entryUrl(route, id);
    if (!url) return null;
    const response = await stub().fetch(
      new Request(url.toString(), { headers: internalHeaders() }),
    );
    if (!response.ok) return null;
    return toBackendEntry((await response.json()) as ClientEntryRow);
  };
  const entry = (id: string): Promise<BackendEntry | null> =>
    readEntry("entry", id);

  /** `false` when there is no such notification. */
  const dismiss = async (url: URL): Promise<boolean> => {
    const response = await stub().fetch(
      new Request(url.toString(), {
        method: "POST",
        headers: publishHeaders(),
      }),
    );
    await response.body?.cancel();
    if (!response.ok && response.status !== 404) {
      throw new Error(`__client/dismiss failed (${response.status})`);
    }
    return response.ok;
  };

  /**
   * Ask `__client/notification_groups`; `null` when there is no such group. The
   * ids go as they are: only that route compares them.
   */
  const askGroups = async <T>(
    query: Partial<BackendGroupQuery>,
    extraParams: Readonly<Record<string, string>> = {},
    init: RequestInit = { headers: internalHeaders() },
  ): Promise<T | null> => {
    const url = new URL(`${config.iris.id}/__client/notification_groups`);
    const params = {
      limit: query.limit,
      max_id: query.maxId,
      since_id: query.sinceId,
      min_id: query.minId,
      types: query.types?.join(","),
      grouped_types: query.groupedTypes?.join(","),
      actor: query.actor,
      filtered: query.includeFiltered ? 1 : undefined,
      ...extraParams,
    };
    for (const [name, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const response = await stub().fetch(new Request(url.toString(), init));
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      throw new Error(
        `__client/notification_groups failed (${response.status})`,
      );
    }
    return (await response.json()) as T;
  };

  /** The post that a reply answers, or `null` when it is not a held post. */
  const replyTarget = async (id: string): Promise<ReplyTarget | null> => {
    const activity = (await entry(id))?.activity as ActivityObject | undefined;
    if (activity?.type !== "Create" && activity?.type !== "Update") return null;
    const object = objectId(activity.object);
    if (!object) return null;
    const author = actorIri(activity.actor);
    const { audience } = classifyActivity(activity);
    return {
      object,
      author: author === config.iris.id ? undefined : author,
      audience,
    };
  };

  /** The post that a new one quotes, or why the owner cannot quote it. */
  const quoteTarget = async (
    id: string,
  ): Promise<QuoteTarget | BackendRefusal> => {
    const found = await entry(id);
    // As in Mastodon, the quote of a boost is one of the boosted post.
    const post =
      found?.activity.type === "Announce"
        ? found.boost
        : found && {
            ...found,
            authorIri: actorIri(found.activity.actor as JsonValue),
            object: found.activity.object,
          };
    const object = post?.object as Record<string, JsonValue> | undefined;
    const iri = objectId(object);
    // The object of a `Follow`, say, is an address and no post.
    if (!post?.authorIri || !object || !iri || !objectType(object)) {
      return {
        refused: 404,
        message: "The post you are trying to quote does not appear to exist.",
      };
    }
    if ((post.quoteApproval?.currentUser ?? "denied") === "denied") {
      return {
        refused: 404,
        message: "The post you are trying to quote does not allow quoting.",
      };
    }
    return {
      object: iri,
      author: post.authorIri,
      url: isWebAddress(object.url) ? object.url : iri,
      isPrivate: visibilityOf(found?.activity ?? {}, object) === "private",
    };
  };

  const isOwnHandle = (handle: string): boolean =>
    handle ===
    `${config.actor.username}@${new URL(config.baseUrl).host}`.toLowerCase();

  /**
   * Who each handle stands for: from the profiles that the actor already has,
   * or else from the handle's own server. One that cannot be found is left out.
   */
  const resolveMentions = async (
    named: readonly string[],
    given: ReadonlyMap<string, Mention> = new Map(),
  ): Promise<ReadonlyMap<string, Mention>> => {
    const found = new Map([...given].filter(([h]) => named.includes(h)));
    const handles = named
      .filter((h) => !isOwnHandle(h) && !found.has(h))
      .slice(0, MAX_MENTIONS - found.size);
    if (handles.length === 0) return found;
    const url = new URL(`${config.iris.id}/__client/handles`);
    for (const handle of handles) url.searchParams.append("handle", handle);
    const response = await stub().fetch(
      new Request(url.toString(), { headers: internalHeaders() }),
    );
    const { items } = response.ok
      ? ((await response.json()) as { items: (Mention & { handle: string })[] })
      : { items: [] };
    const known = new Map(items.map((item) => [item.handle, item]));
    await Promise.all(
      handles
        .filter((handle) => !known.has(handle))
        .map(async (handle) => {
          const iri = await lookupHandle(handle, config);
          if (iri) known.set(handle, { handle, actor: iri, url: iri });
        }),
    );
    for (const handle of handles) {
      const mention = known.get(handle);
      if (mention) found.set(handle, mention);
    }
    return found;
  };

  const relationships = async (
    actors: readonly string[],
  ): Promise<readonly BackendRelationship[]> => {
    const url = new URL(`${config.iris.id}/__client/relationships`);
    for (const actorIri of actors) url.searchParams.append("actor", actorIri);
    const response = await stub().fetch(
      new Request(url.toString(), { headers: internalHeaders() }),
    );
    if (!response.ok) return [];
    return ((await response.json()) as { items: BackendRelationship[] }).items;
  };

  const relationship = async (
    actorIri: string,
  ): Promise<BackendRelationship> => {
    const [state] = await relationships([actorIri]);
    if (!state) throw new Error("no relationship to answer");
    return state;
  };

  /** One page of a `__client/<route>` list that has cursors of its own. */
  async function cursorPage<Item, T>(
    route: string,
    kind: string,
    query: BackendPageQuery,
    render: (item: Item) => T,
    url = new URL(`${config.iris.id}/__client/${route}`),
  ): Promise<BackendCursorPage<T>> {
    url.searchParams.set("kind", kind);
    url.searchParams.set("limit", String(query.limit));
    for (const [name, cursor] of [
      ["before", query.maxId],
      ["after", query.sinceId],
      ["next_after", query.minId],
    ] as const) {
      if (cursor && /^\d+$/.test(cursor)) url.searchParams.set(name, cursor);
    }
    const response = await stub().fetch(
      new Request(url.toString(), { headers: internalHeaders() }),
    );
    if (!response.ok) {
      throw new Error(`__client/${route} failed (${response.status})`);
    }
    const { items, first, last } = (await response.json()) as {
      items: Item[];
      // A string where the number is too large for JavaScript.
      first: number | string | null;
      last: number | string | null;
    };
    return {
      entries: items.map(render),
      ...(first === null ? {} : { firstCursor: String(first) }),
      ...(last === null ? {} : { lastCursor: String(last) }),
    };
  }

  /** Send to `__client/<route>`; a `method` makes it a write. */
  const call = (
    route: string,
    params: Readonly<Record<string, string>>,
    write?: { readonly method: string; readonly body?: unknown },
  ): Promise<Response> => {
    const url = new URL(`${config.iris.id}/__client/${route}`);
    for (const [name, value] of Object.entries(params)) {
      url.searchParams.set(name, value);
    }
    return stub().fetch(
      new Request(
        url.toString(),
        write
          ? {
              method: write.method,
              headers: publishHeaders(),
              body: JSON.stringify(write.body ?? null),
            }
          : { headers: internalHeaders() },
      ),
    );
  };

  /** The notification policy, after `change` when that is given. */
  const notificationPolicy = async (
    change?: Partial<BackendNotificationPolicy>,
  ): Promise<BackendPolicyState> => {
    const response = await stub().fetch(
      new Request(`${config.iris.id}/__client/notification_policy`, {
        ...(change ? { method: "PATCH", body: JSON.stringify(change) } : {}),
        headers: change ? publishHeaders() : internalHeaders(),
      }),
    );
    if (!response.ok) {
      throw new Error(
        `__client/notification_policy failed (${response.status})`,
      );
    }
    const { policy, requests, notifications } = (await response.json()) as {
      policy: BackendNotificationPolicy;
      requests: number;
      notifications: number;
    };
    return {
      policy,
      pendingRequests: requests,
      pendingNotifications: notifications,
    };
  };

  const notificationRequests = (
    query: BackendPageQuery,
    id?: string,
  ): Promise<BackendCursorPage<BackendNotificationRequest>> => {
    const url = new URL(`${config.iris.id}/__client/notification_requests`);
    if (id !== undefined) url.searchParams.set("id", id);
    return cursorPage(
      "notification_requests",
      "",
      query,
      ({ id: seq, post, ...request }: ClientNotificationRequest) => ({
        ...request,
        id: String(seq),
        ...(post ? { post: toBackendEntry(post) } : {}),
      }),
      url,
    );
  };

  const notificationFilter: BackendNotificationFilter = {
    policy: () => notificationPolicy(),
    setPolicy: (change) => notificationPolicy(change),
    requests: (query) => notificationRequests(query),
    async request(id) {
      if (!/^\d+$/.test(id)) return null;
      const { entries } = await notificationRequests({ limit: 1 }, id);
      return entries[0] ?? null;
    },
    async answer(ids, answer) {
      const url = new URL(`${config.iris.id}/__client/notification_requests`);
      url.searchParams.set("action", answer);
      for (const id of ids) {
        if (/^\d+$/.test(id)) url.searchParams.append("id", id);
      }
      const response = await stub().fetch(
        new Request(url.toString(), {
          method: "POST",
          headers: publishHeaders(),
        }),
      );
      if (!response.ok) {
        throw new Error(
          `__client/notification_requests failed (${response.status})`,
        );
      }
      return ((await response.json()) as { found: number }).found;
    },
  };

  const lists = createLists({
    call,
    members: (id, query, render) =>
      cursorPage(
        "list_members",
        id,
        // For SQLite, a negative limit is none.
        query.limit === Infinity ? { ...query, limit: -1 } : query,
        render,
      ),
    timeline: (id, query) => listEntries("timeline", query, { list: id }),
  });

  const featured = createFeatured({
    call,
    accounts: (query) =>
      cursorPage(
        "featured_accounts",
        "",
        query.limit === Infinity ? { ...query, limit: -1 } : query,
        (profile: BackendActorProfile) => profile,
      ),
  });

  const conversations = createConversations({
    write: (id, method) => {
      const url = new URL(`${config.iris.id}/__client/conversations`);
      url.searchParams.set("id", id);
      return stub().fetch(
        new Request(url.toString(), { method, headers: publishHeaders() }),
      );
    },
    page: (route, query, render) => cursorPage(route, "", query, render),
    toEntry: toBackendEntry,
  });

  /** Read a hashtag, or first follow it or end that. */
  const hashtag = async (
    name: string,
    following?: boolean,
  ): Promise<BackendHashtag> => {
    const url = new URL(`${config.iris.id}/__client/hashtag`);
    url.searchParams.set("name", name);
    if (following === false) url.searchParams.set("undo", "1");
    const response = await stub().fetch(
      new Request(
        url.toString(),
        following === undefined
          ? { headers: internalHeaders() }
          : { method: "POST", headers: publishHeaders() },
      ),
    );
    if (!response.ok) {
      throw new Error(`__client/hashtag failed (${response.status})`);
    }
    return (await response.json()) as BackendHashtag;
  };

  /**
   * Keep an actor document that the front door read from its own server; one that
   * was only `listed` goes again after a while.
   */
  const keepActor = async (
    doc: Readonly<Record<string, unknown>>,
    { listed = false } = {},
  ): Promise<boolean> => {
    const headers = internalHeaders();
    headers.set("content-type", "application/json");
    const url = new URL(`${config.iris.id}/__client/actor`);
    if (listed) url.searchParams.set("listed", "1");
    const response = await stub().fetch(
      new Request(url.toString(), {
        method: "POST",
        headers,
        body: JSON.stringify(doc),
      }),
    );
    await response.body?.cancel();
    return response.ok;
  };

  /** The cached profile of each account, or `null`. */
  const cachedProfiles = async (
    actors: readonly string[],
  ): Promise<readonly (BackendActorProfile | null)[]> => {
    if (actors.length === 0) return [];
    const url = new URL(`${config.iris.id}/__client/profiles`);
    for (const iri of actors) url.searchParams.append("actor", iri);
    const response = await stub().fetch(
      new Request(url.toString(), { headers: internalHeaders() }),
    );
    if (!response.ok) {
      throw new Error(`__client/profiles failed (${response.status})`);
    }
    return (
      (await response.json()) as { items: (BackendActorProfile | null)[] }
    ).items;
  };

  /**
   * One page of another account's followers or followed accounts, from the list
   * that its own server gives to anyone. The cursor is a position in the list.
   */
  const remoteFollows = async (
    kind: "followers" | "following",
    query: BackendPageQuery,
    account: string,
  ): Promise<BackendCursorPage<BackendListedAccount>> => {
    // Nobody gets a cursor to look for newer ones.
    if (query.sinceId || query.minId) return { entries: [] };
    const start = Number(query.maxId ?? 0);
    if (!Number.isSafeInteger(start) || start < 0) return { entries: [] };
    const end = start + Math.min(query.limit, REMOTE_LIST_PAGE);

    const url = new URL(`${config.iris.id}/__client/remote_list`);
    url.searchParams.set("actor", account);
    url.searchParams.set("kind", kind);
    const stored = await stub().fetch(
      new Request(url.toString(), { headers: internalHeaders() }),
    );
    if (!stored.ok) {
      throw new Error(`__client/remote_list failed (${stored.status})`);
    }
    const { list, isFresh, address } = (await stored.json()) as {
      list: RemoteList | null;
      isFresh: boolean;
      address: string | null;
    };

    // From the start when there is no list, or an old one that the app opens
    // again. An old one stays as it is while the app goes through its pages.
    const restarts = !list || (start === 0 && !isFresh);
    const reads = restarts || (list.next !== null && list.members.length < end);
    let from = restarts ? address : list.next;
    if (restarts && from === null) {
      const [doc] = await readActors([account], config);
      if (doc) await keepActor(doc);
      from = typeof doc?.[kind] === "string" ? doc[kind] : null;
    }
    let read =
      reads && from !== null
        ? await readRemoteList(
            account,
            from,
            restarts ? null : list,
            end,
            config,
          )
        : null;
    // The collection answered, but not its first page. That is no empty list.
    if (restarts && read?.members.length === 0 && read.next !== null) {
      read = null;
    }
    let current = read ?? list;
    if (!current) return { entries: [] };

    const page = current.members.slice(start, end);
    let profiles = await cachedProfiles(page);
    // Once for each account: one that does not answer must not slow down the
    // list each time that the owner opens it.
    const { lookedUp } = current;
    if (page.length > 0 && lookedUp < start + page.length) {
      const docs = await readActors(
        page.filter((_iri, i) => !profiles[i] && start + i >= lookedUp),
        config,
      );
      await Promise.all(docs.map((doc) => keepActor(doc, { listed: true })));
      if (docs.length > 0) profiles = await cachedProfiles(page);
      // An app can open a later page first. The accounts before it still wait.
      if (start <= lookedUp) {
        current = { ...current, lookedUp: start + page.length };
      }
    }
    if (current !== list) {
      if (read && restarts) url.searchParams.set("restarted", "1");
      const kept = await stub().fetch(
        new Request(url.toString(), {
          method: "POST",
          headers: internalHeaders(),
          body: JSON.stringify(current),
        }),
      );
      await kept.body?.cancel();
    }
    // When the server stopped answering, the list ends here for now.
    const isMore =
      page.length > 0 &&
      (current.members.length > end ||
        (current.next !== null && (!reads || read !== null)));
    return {
      entries: page.map((iri, i) => ({
        profile: profiles[i] ?? { actor: iri },
        isOwner: iri === config.iris.id,
      })),
      ...(isMore ? { lastCursor: String(start + page.length) } : {}),
    };
  };

  const collections = createCollections({
    config,
    call,
    async kept(account, kind) {
      const response = await call("remote_list", { actor: account, kind });
      if (!response.ok) {
        throw new Error(`__client/remote_list failed (${response.status})`);
      }
      return response.json();
    },
    async keep(account, kind, value) {
      const url = new URL(`${config.iris.id}/__client/remote_list`);
      url.searchParams.set("actor", account);
      url.searchParams.set("kind", kind);
      url.searchParams.set("restarted", "1");
      const response = await stub().fetch(
        new Request(url.toString(), {
          method: "POST",
          headers: internalHeaders(),
          body: JSON.stringify(value),
        }),
      );
      await response.body?.cancel();
    },
    keepActor,
    profiles: cachedProfiles,
    relationships,
    report: () => currentProfile(config, actor),
    ownerAgrees:
      accountSettings(config.actor).featureApproval?.currentUser ===
      "automatic",
  });

  /** What the owner typed, as the body of `__client/publish` or `/edit`. */
  const postBody = (
    input: BackendEditInput,
    mentions: ReadonlyMap<string, Mention>,
    quotedUrl?: string,
  ): Record<string, unknown> => ({
    kind: "note",
    content: withQuoteLink(
      input.status ? textToHtml(input.status, mentions) : "",
      quotedUrl,
    ),
    ...(input.pictures
      ? {
          attachments: input.pictures.map(
            ({ description, focus, ...picture }) => ({
              type: "Image",
              ...picture,
              ...(description ? { name: description } : {}),
              ...(focus ? { focalPoint: focus } : {}),
            }),
          ),
        }
      : {}),
    mentions: [...mentions].map(([handle, { actor: iri }]) => ({
      actor: iri,
      name: `@${handle}`,
    })),
    tags: hashtags(input.status).slice(0, MAX_TAGS),
    // The content warning federates as the Note's `summary`, which AP peers
    // treat as HTML on the wire — escape it like `content` so a `<`/`&` typed
    // into a CW never becomes literal markup on a receiving instance.
    ...(input.spoilerText ? { summary: escapeHtml(input.spoilerText) } : {}),
    ...(input.sensitive === undefined ? {} : { sensitive: input.sensitive }),
    typed: { text: input.status, spoilerText: input.spoilerText ?? "" },
  });

  /** The answer of a route that can refuse, with its own words for the app. */
  const refusalOf = async (
    route: string,
    response: Response,
  ): Promise<BackendRefusal | null> => {
    if (response.status === 404) return null;
    if (response.status !== 422) {
      throw new Error(
        `__client/${route} failed (${response.status}): ${await response.text()}`,
      );
    }
    const { error } = (await response.json()) as { error: string };
    return { refused: 422, message: error };
  };

  /** What the owner typed in the app, or why an app cannot change the post. */
  const typedText = async (
    id: string,
  ): Promise<
    | (BackendStatusSource & { readonly quotedUrl?: unknown })
    | BackendRefusal
    | null
  > => {
    const url = entryUrl("typed", id);
    if (!url) return null;
    const response = await stub().fetch(
      new Request(url.toString(), { headers: internalHeaders() }),
    );
    return response.ok
      ? ((await response.json()) as BackendStatusSource & {
          readonly quotedUrl?: unknown;
        })
      : refusalOf("typed", response);
  };

  /**
   * The body of `__client/publish` for a new post, or why it is refused. `known`
   * are handles that need no lookup.
   */
  const compose = async (
    input: BackendPublishInput,
    parent?: ReplyTarget,
    known?: ReadonlyMap<string, Mention>,
    quote?: QuoteTarget,
  ): Promise<{ readonly body: unknown } | BackendRefusal> => {
    const { visibility: asked = "public", quotePolicy = "public" } = input;
    // As in Mastodon, not more people than could read the quoted post.
    const visibility =
      quote?.isPrivate && asked !== "direct" ? "private" : asked;
    // Whether anyone who has the address can read the post.
    const isOpen = visibility === "public" || visibility === "unlisted";
    const mentions = await resolveMentions(
      mentionedHandles(input.status),
      known,
    );
    if (!isOpen) {
      // Otherwise the owner would think that this account got the post.
      const lost = mentionedHandles(input.status).find(
        (handle) => !mentions.has(handle) && !isOwnHandle(handle),
      );
      if (lost) {
        return {
          refused: 422,
          message: `Validation failed: @${lost} was not found`,
        };
      }
    }
    if (visibility === "direct" && mentions.size === 0) {
      return {
        refused: 422,
        message: "Validation failed: Mention who gets this direct post",
      };
    }
    if (
      visibility === "direct" &&
      quote &&
      quote.author !== config.iris.id &&
      ![...mentions.values()].some(({ actor: iri }) => iri === quote.author)
    ) {
      return {
        refused: 422,
        message:
          "Validation failed: Cannot quote a non-mentioned user in a Private Mention post.",
      };
    }
    // As in Mastodon, the author gets a reply or a quote that does not name them.
    const authors = [parent?.author, quote?.author].filter(
      (iri) => iri !== undefined && iri !== config.iris.id,
    );
    return {
      body: {
        ...postBody(input, mentions, quote?.url),
        ...(input.poll ? { poll: input.poll } : {}),
        ...(quote
          ? { quote: { object: quote.object, author: quote.author } }
          : {}),
        quotePolicy: isOpen ? quotePolicy : "nobody",
        visibility,
        ...(parent ? { inReplyTo: parent.object } : {}),
        ...(authors.length > 0 && isOpen ? { cc: authors } : {}),
        ...(parent?.audience && isOpen ? { audience: parent.audience } : {}),
      },
    };
  };

  /** The same, with the posts that `in_reply_to_id` and `quoted_status_id` name. */
  const composeStatus = async (
    input: BackendPublishInput,
  ): Promise<{ readonly body: unknown } | BackendRefusal> => {
    const parent = input.inReplyToId
      ? await replyTarget(input.inReplyToId)
      : undefined;
    if (parent === null) {
      return {
        refused: 404,
        message:
          "The post you are trying to reply to does not appear to exist.",
      };
    }
    const quote = input.quotedStatusId
      ? await quoteTarget(input.quotedStatusId)
      : undefined;
    return quote && "refused" in quote
      ? quote
      : compose(input, parent, undefined, quote);
  };

  /** What names a request, so that a repeat of it posts nothing. */
  const requestKey = async (
    input: unknown,
    idempotencyKey?: string,
  ): Promise<string> =>
    idempotencyKey
      ? `app:${idempotencyKey}`
      : `post:${await sha256Hex(JSON.stringify(input))}`;

  /** Publish a composed post. */
  const publish = async (
    input: BackendPublishInput,
    composed: { readonly body: unknown } | BackendRefusal,
  ): Promise<BackendEntry | BackendRefusal> => {
    if ("refused" in composed) return composed;
    const url = new URL(`${config.iris.id}/__client/publish`);
    url.searchParams.set("key", await requestKey(input, input.idempotencyKey));
    url.searchParams.set("key_ttl", String(repeatSeconds(input) * 1000));
    const response = await stub().fetch(
      new Request(url.toString(), {
        method: "POST",
        headers: publishHeaders(),
        body: JSON.stringify(composed.body),
      }),
    );
    if (!response.ok) {
      throw new Error(
        `__client/publish failed (${response.status}): ${await response.text()}`,
      );
    }
    const row = (await response.json()) as ClientEntryRow;
    return toBackendEntry(row);
  };

  return {
    async account(): Promise<BackendAccount> {
      const [response, edit] = await Promise.all([
        stub().fetch(
          new Request(`${config.iris.id}/__stats`, {
            headers: internalHeaders(),
          }),
        ),
        readProfileEdit(config, actor),
      ]);
      const stats = response.ok
        ? ((await response.json()) as Record<string, number>)
        : {};
      return {
        counts: {
          followers: stats.followers ?? 0,
          following: stats.following ?? 0,
          statuses: stats.statuses ?? 0,
        },
        settings: accountSettings(config.actor),
        // While the owner cannot edit it here, the profile stays the one that
        // `mastodonConfig.account` gives.
        ...(config.editableProfile
          ? { profile: ownerProfile(config.actor, edit) }
          : {}),
      };
    },

    async weeklyPosts(since: number): Promise<readonly number[]> {
      const response = await stub().fetch(
        new Request(`${config.iris.id}/__client/weekly_posts?since=${since}`, {
          headers: internalHeaders(),
        }),
      );
      if (!response.ok) {
        throw new Error(`__client/weekly_posts failed (${response.status})`);
      }
      return (await response.json()) as number[];
    },

    ...(config.editableProfile
      ? {
          async updateProfile(update: BackendProfileUpdate): Promise<void> {
            const headers = internalHeaders();
            headers.set("content-type", "application/json");
            const body: ProfileEditRequest = {
              change: profileEditChange(config.actor, update),
              report: currentProfile(config, actor),
            };
            const response = await stub().fetch(
              new Request(`${config.iris.id}/__client/profile`, {
                method: "POST",
                headers,
                body: JSON.stringify(body),
              }),
            );
            if (response.status === 409) {
              throw new RetryLaterError(await response.text());
            }
            if (!response.ok) {
              throw new Error(
                `__client/profile failed (${response.status}): ${await response.text()}`,
              );
            }
          },
        }
      : {}),

    timeline: (query) => listEntries("timeline", query),
    // Owner posts only (`source=1` skips the DO's inbox scan) — backs
    // `GET /api/v1/accounts/:id/statuses` for the owner account.
    ownStatuses: (query, filter) =>
      listEntries("timeline", query, { source: "1", ...filterParams(filter) }),
    // One remote actor's held posts (`author=` skips the outbox scan).
    accountStatuses: (author, query, filter) =>
      listEntries("timeline", query, { author, ...filterParams(filter) }),
    publicTimeline: (query, filter = {}) =>
      listEntries("timeline", query, publicParams(filter)),
    hashtag: (name) => hashtag(name),
    setHashtagFollowing: (name, following) => hashtag(name, following),
    followedHashtags: (query) =>
      cursorPage("followed_tags", "", query, (item: BackendHashtag) => item),
    lists,
    collections,
    featured,
    conversations,
    serverBlocks: createServerBlocks({
      list: (query) =>
        cursorPage("server_blocks", "", query, (host: string) => host),
      write: (host, method) => {
        const url = new URL(`${config.iris.id}/__client/server_blocks`);
        url.searchParams.set("host", host);
        return stub().fetch(
          new Request(url.toString(), { method, headers: publishHeaders() }),
        );
      },
    }),
    notifications: ({ types, actor: from, includeFiltered, ...query }) =>
      listEntries("notifications", query, {
        ...(types ? { types: types.join(",") } : {}),
        ...(from === undefined ? {} : { actor: from }),
        ...(includeFiltered ? { filtered: "1" } : {}),
      }),
    notification: (id) => readEntry("notification", id),
    notificationFilter,

    async unreadNotifications({ sinceId, limit, types, actor: from }) {
      const url = new URL(`${config.iris.id}/__client/unread`);
      for (const [key, value] of cursorParams({ limit, sinceId })) {
        url.searchParams.set(key, value);
      }
      if (types) url.searchParams.set("types", types.join(","));
      if (from !== undefined) url.searchParams.set("actor", from);
      const response = await stub().fetch(
        new Request(url.toString(), { headers: internalHeaders() }),
      );
      if (!response.ok) {
        throw new Error(`__client/unread failed (${response.status})`);
      }
      return ((await response.json()) as { count: number }).count;
    },

    async dismissNotification(id: string): Promise<boolean> {
      const url = entryUrl("dismiss", id);
      return url !== null && dismiss(url);
    },

    async clearNotifications(): Promise<void> {
      await dismiss(new URL(`${config.iris.id}/__client/dismiss?all=1`));
    },

    async notificationGroups(query) {
      const page = await askGroups<{
        items: ClientGroupRow[];
        first: string | null;
        last: string | null;
      }>(query);
      return {
        entries: page!.items.map(toBackendGroup),
        firstCursor: page!.first ?? undefined,
        lastCursor: page!.last ?? undefined,
      };
    },

    async notificationGroup(key) {
      const group = await askGroups<ClientGroupRow>({}, { key });
      return group && toBackendGroup(group);
    },

    async notificationGroupAccounts(key, query) {
      const page = await askGroups<{
        items: BackendActorProfile[];
        first: string | null;
        last: string | null;
      }>(query, { key, accounts: "1" });
      return (
        page && {
          entries: page.items,
          firstCursor: page.first ?? undefined,
          lastCursor: page.last ?? undefined,
        }
      );
    },

    async unreadNotificationGroups(query) {
      const answer = await askGroups<{ count: number }>(query, { count: "1" });
      return answer!.count;
    },

    async dismissNotificationGroup(key) {
      await askGroups(
        {},
        { key },
        { method: "POST", headers: publishHeaders() },
      );
    },

    entry,

    async context(id: string): Promise<BackendContext | null> {
      const url = entryUrl("context", id);
      if (!url) return null;
      const response = await stub().fetch(
        new Request(url.toString(), { headers: internalHeaders() }),
      );
      if (!response.ok) return null;
      const body = (await response.json()) as {
        ancestors: ClientEntryRow[];
        descendants: ClientEntryRow[];
      };
      return {
        ancestors: body.ancestors.map(toBackendEntry),
        descendants: body.descendants.map(toBackendEntry),
      };
    },

    async actorProfile(actorIri: string): Promise<BackendActorProfile | null> {
      const url = new URL(`${config.iris.id}/__client/actor`);
      url.searchParams.set("actor", actorIri);
      const response = await stub().fetch(
        new Request(url.toString(), { headers: internalHeaders() }),
      );
      if (!response.ok) return null;
      return (await response.json()) as BackendActorProfile;
    },

    async search(query: BackendSearchQuery): Promise<BackendSearchResults> {
      const { q, accounts, statuses } = query;
      const run = async (
        text: string,
        lists: Pick<BackendSearchQuery, "accounts" | "statuses">,
        found?: string,
      ) => {
        const url = new URL(`${config.iris.id}/__client/search`);
        url.searchParams.set("q", text);
        for (const [kind, page] of Object.entries(lists)) {
          if (!page) continue;
          url.searchParams.set(`${kind}_limit`, String(page.limit));
          url.searchParams.set(`${kind}_offset`, String(page.offset));
        }
        if (lists.accounts?.following) url.searchParams.set("following", "1");
        if (lists.statuses?.author) {
          url.searchParams.set("author", lists.statuses.author);
        }
        if (found) url.searchParams.set("found", found);
        const response = await stub().fetch(
          new Request(url.toString(), { headers: internalHeaders() }),
        );
        if (!response.ok) {
          throw new Error(`__client/search failed (${response.status})`);
        }
        const body = (await response.json()) as {
          exact: boolean;
          accounts: BackendActorProfile[];
          statuses: ClientEntryRow[];
        };
        return { ...body, statuses: body.statuses.map(toBackendEntry) };
      };

      const known = await run(q, { accounts, statuses });
      const isAddress = /^https:\/\//i.test(q);
      if (
        !accounts?.resolve ||
        accounts.following ||
        known.exact ||
        (isAddress
          ? known.statuses.length > 0
          : // A half-typed handle has no dot in its host yet.
            !parseHandle(q)?.host.includes("."))
      ) {
        return known;
      }
      const doc = await resolveObject(q, config);
      if (!doc || doc === "self") return known;
      if (!isActorDocument(doc)) {
        // The web address of a post. Show it when it is held under its id.
        const post = statuses && (await run(doc.id, { statuses }));
        return post ? { ...known, statuses: post.statuses } : known;
      }
      if (!(await keepActor(doc))) return known;
      const { accounts: found } = await run(q, { accounts }, doc.id);
      return { ...known, accounts: found };
    },

    relationships,

    accountFollows: (kind, query, actorIri) =>
      actorIri === undefined || actorIri === config.iris.id
        ? cursorPage(
            "follows",
            kind,
            query,
            (profile: BackendActorProfile) => ({
              profile,
            }),
          )
        : remoteFollows(kind, query, actorIri),

    async removeFollower(actorIri: string): Promise<BackendRelationship> {
      await publishOnce(config, actor, { type: "Reject", object: actorIri });
      return relationship(actorIri);
    },

    async report({
      actor: reported,
      statusIds,
      ...report
    }: BackendReportInput) {
      const found = await Promise.all(statusIds.map(entry));
      const posts = found.flatMap((post) => {
        const { activity, relayedBy } = post ?? {};
        if (
          !activity ||
          (actorIri(activity.actor as JsonValue) !== reported &&
            relayedBy !== reported)
        ) {
          return [];
        }
        // A boost has only the address of the activity.
        const iri =
          activity.type === "Announce"
            ? activity.id
            : objectId(activity.object as JsonValue);
        return typeof iri === "string" ? [iri] : [];
      });
      if (posts.length < statusIds.length) return null;
      const response = await stub().fetch(
        new Request(`${config.iris.id}/__client/report`, {
          method: "POST",
          headers: publishHeaders(),
          body: JSON.stringify({ ...report, actor: reported, posts }),
        }),
      );
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new Error(`__client/report failed (${response.status})`);
      }
      return (await response.json()) as { id: string; createdAt: number };
    },

    async setNote(
      actorIri: string,
      note: string,
    ): Promise<BackendRelationship | null> {
      const url = new URL(`${config.iris.id}/__client/note`);
      url.searchParams.set("actor", actorIri);
      const response = await stub().fetch(
        new Request(url.toString(), {
          method: "POST",
          headers: publishHeaders(),
          body: note,
        }),
      );
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new Error(`__client/note failed (${response.status})`);
      }
      return (await response.json()) as BackendRelationship;
    },

    async setFollowing(
      actorIri: string,
      following: boolean,
    ): Promise<BackendRelationship> {
      const follow = { type: "Follow", object: actorIri };
      await publishOnce(
        config,
        actor,
        following ? follow : { type: "Undo", object: follow },
      );
      return relationship(actorIri);
    },

    publishStatus: async (input) => publish(input, await composeStatus(input)),

    scheduled: createScheduled({
      call: (params, write) => call("scheduled", params, write),
      page: (query, render) => cursorPage("scheduled", "", query, render),
      compose: composeStatus,
      requestKey,
    }),

    async editStatus(
      id: string,
      input: BackendEditInput,
    ): Promise<BackendEntry | BackendRefusal | null> {
      const url = entryUrl("edit", id);
      if (!url) return null;
      // First, because the lookup of a handle asks another server.
      const typed = await typedText(id);
      if (!typed || "refused" in typed) return typed;
      const named = mentionedHandles(input.status);
      const mentions = new Map(await resolveMentions(named));
      // Someone that the post names already can be on a server that is down now.
      const { object } = (await entry(id))?.activity ?? {};
      const { tag, content } = (object ?? {}) as Record<string, unknown>;
      const quoted = quotedObjectIri(object as JsonValue | undefined);
      for (const item of Array.isArray(tag) ? (tag as unknown[]) : []) {
        const { type, href, name } = (item ?? {}) as Record<string, unknown>;
        const handle = typeof name === "string" ? name.slice(1) : "";
        if (
          type === "Mention" &&
          typeof href === "string" &&
          named.includes(handle) &&
          !mentions.has(handle)
        ) {
          mentions.set(handle, { actor: href, url: href });
        }
      }
      const response = await stub().fetch(
        new Request(url.toString(), {
          method: "POST",
          headers: publishHeaders(),
          body: JSON.stringify({
            ...postBody(
              input,
              mentions,
              // The post has no link of its own when the text had the address.
              quoted &&
                (quoteLink(content) ??
                  (isWebAddress(typed.quotedUrl) ? typed.quotedUrl : quoted)),
            ),
            lost: named.filter((h) => !mentions.has(h) && !isOwnHandle(h)),
          }),
        }),
      );
      return response.ok
        ? toBackendEntry((await response.json()) as ClientEntryRow)
        : refusalOf("edit", response);
    },

    async statusSource(id: string) {
      const typed = await typedText(id);
      if (!typed || "refused" in typed) return typed;
      const { text, spoilerText } = typed;
      return { text, spoilerText };
    },

    async statusHistory(id: string): Promise<readonly BackendEntry[] | null> {
      const url = entryUrl("versions", id);
      if (!url) return null;
      const response = await stub().fetch(
        new Request(url.toString(), { headers: internalHeaders() }),
      );
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new Error(`__client/versions failed (${response.status})`);
      }
      const { items } = (await response.json()) as { items: ClientEntryRow[] };
      return items.map(toBackendEntry);
    },

    async deleteStatus(
      id: string,
    ): Promise<BackendEntry | BackendRefusal | null> {
      const url = entryUrl("delete", id);
      if (!url) return null;
      const response = await stub().fetch(
        new Request(url.toString(), {
          method: "POST",
          headers: publishHeaders(),
        }),
      );
      return response.ok
        ? toBackendEntry((await response.json()) as ClientEntryRow)
        : refusalOf("delete", response);
    },

    named: {
      async own(address) {
        const url = new URL(`${config.iris.id}/__client/own_post`);
        url.searchParams.set("object", address);
        const response = await stub().fetch(
          new Request(url.toString(), { headers: internalHeaders() }),
        );
        if (!response.ok) {
          throw new Error(`__client/own_post failed (${response.status})`);
        }
        return (await response.json()) as Record<string, unknown> | null;
      },

      async viewer(object) {
        const url = new URL(`${config.iris.id}/__client/interact`);
        url.searchParams.set("object", object);
        const response = await stub().fetch(
          new Request(url.toString(), { headers: internalHeaders() }),
        );
        if (!response.ok) {
          throw new Error(`__client/interact failed (${response.status})`);
        }
        return (await response.json()) as ClientViewer;
      },

      async interact(post, kind, active) {
        const url = new URL(`${config.iris.id}/__client/interact`);
        url.searchParams.set("object", post.object);
        url.searchParams.set("author", post.author);
        if (post.audience) url.searchParams.set("audience", post.audience);
        if (post.open) url.searchParams.set("open", "1");
        url.searchParams.set("kind", INTERACTIONS[kind]);
        if (!active) url.searchParams.set("undo", "1");
        const response = await stub().fetch(
          new Request(url.toString(), {
            method: "POST",
            headers: publishHeaders(),
          }),
        );
        await response.body?.cancel();
        if (!response.ok && response.status !== 404) {
          throw new Error(`__client/interact failed (${response.status})`);
        }
        return response.ok;
      },

      reply: async ({ author, ...post }, input) =>
        publish(
          input,
          author === config.iris.id
            ? await compose(input, post)
            : await compose(
                input,
                { ...post, author },
                new Map([[post.handle, { actor: author, url: post.page }]]),
              ),
        ),
    },

    async setInteraction(
      id: string,
      kind: BackendInteraction,
      active: boolean,
      options: { visibility?: Visibility } = {},
    ): Promise<BackendEntry | null> {
      const url = entryUrl("interact", id);
      if (!url) return null;
      url.searchParams.set("kind", INTERACTIONS[kind]);
      if (!active) url.searchParams.set("undo", "1");
      if (options.visibility) {
        url.searchParams.set("visibility", options.visibility);
      }
      const response = await stub().fetch(
        new Request(url.toString(), {
          method: "POST",
          headers: publishHeaders(),
        }),
      );
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new Error(
          `__client/interact failed (${response.status}): ${await response.text()}`,
        );
      }
      return toBackendEntry((await response.json()) as ClientEntryRow);
    },

    async vote(
      id: string,
      choices: readonly number[],
    ): Promise<BackendEntry | BackendRefusal | null> {
      const url = entryUrl("vote", id);
      if (!url) return null;
      for (const choice of choices) {
        url.searchParams.append("choice", String(choice));
      }
      const response = await stub().fetch(
        new Request(url.toString(), {
          method: "POST",
          headers: publishHeaders(),
        }),
      );
      return response.ok
        ? toBackendEntry((await response.json()) as ClientEntryRow)
        : refusalOf("vote", response);
    },

    async setQuotePolicy(id, policy): Promise<BackendEntry | null> {
      const url = entryUrl("quote_policy", id);
      if (!url) return null;
      url.searchParams.set("policy", policy);
      const response = await stub().fetch(
        new Request(url.toString(), {
          method: "POST",
          headers: publishHeaders(),
        }),
      );
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new Error(`__client/quote_policy failed (${response.status})`);
      }
      return toBackendEntry((await response.json()) as ClientEntryRow);
    },

    async quotes(id, query) {
      const url = entryUrl("quotes", id);
      return url && (await entry(id))
        ? cursorPage("quotes", "", query, toBackendEntry, url)
        : null;
    },

    async revokeQuote(
      id,
      quotingId,
    ): Promise<BackendEntry | BackendRefusal | null> {
      const url = entryUrl("quote_revoke", quotingId);
      const quoted = objectId((await entry(id))?.activity.object as JsonValue);
      if (!url || !quoted) return null;
      url.searchParams.set("quoted", quoted);
      const response = await stub().fetch(
        new Request(url.toString(), {
          method: "POST",
          headers: publishHeaders(),
        }),
      );
      return response.ok
        ? toBackendEntry((await response.json()) as ClientEntryRow)
        : refusalOf("quote_revoke", response);
    },

    async interactedWith(
      kind: BackendInteraction,
      query: BackendPageQuery,
    ): Promise<BackendCursorPage<BackendEntry>> {
      return cursorPage(
        "interacted",
        INTERACTIONS[kind],
        query,
        toBackendEntry,
      );
    },

    async interactedBy(
      id: string,
      kind: "favourite" | "reblog",
      query: BackendPageQuery,
    ): Promise<BackendCursorPage<BackendListedAccount>> {
      const route = "interacted_by";
      const url = entryUrl(route, id);
      if (!url) return { entries: [] };
      return cursorPage(
        route,
        INTERACTIONS[kind],
        query,
        (profile: BackendActorProfile) => ({
          profile,
          isOwner: profile.actor === config.iris.id,
        }),
        url,
      );
    },

    async setPinned(
      id: string,
      pinned: boolean,
    ): Promise<BackendEntry | BackendRefusal> {
      const notFound = { refused: 404, message: "Record not found" } as const;
      const url = entryUrl("pin", id);
      if (!url) return notFound;
      if (!pinned) url.searchParams.set("undo", "1");
      const response = await stub().fetch(
        new Request(url.toString(), {
          method: "POST",
          headers: publishHeaders(),
          body: JSON.stringify(currentProfile(config, actor)),
        }),
      );
      if (response.status === 404) return notFound;
      if (response.status === 422) {
        const { reason } = (await response.json()) as { reason: string };
        return {
          refused: 422,
          message: `Validation failed: ${PIN_REFUSALS[reason]}`,
        };
      }
      if (!response.ok) {
        throw new Error(`__client/pin failed (${response.status})`);
      }
      return toBackendEntry((await response.json()) as ClientEntryRow);
    },

    async pinnedStatuses(): Promise<readonly BackendEntry[]> {
      const query = { limit: MAX_PINNED_STATUSES };
      return (await cursorPage("interacted", "Pin", query, toBackendEntry))
        .entries;
    },

    async setThreadMuted(
      id: string,
      muted: boolean,
    ): Promise<BackendEntry | null> {
      const url = entryUrl("mute_thread", id);
      if (!url) return null;
      if (!muted) url.searchParams.set("undo", "1");
      const response = await stub().fetch(
        new Request(url.toString(), {
          method: "POST",
          headers: publishHeaders(),
        }),
      );
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new Error(`__client/mute_thread failed (${response.status})`);
      }
      return toBackendEntry((await response.json()) as ClientEntryRow);
    },

    async setBlocking(
      actorIri: string,
      blocking: boolean,
    ): Promise<BackendRelationship> {
      const block = { type: "Block", object: actorIri };
      await publishOnce(
        config,
        actor,
        blocking ? block : { type: "Undo", object: block },
      );
      return relationship(actorIri);
    },

    async setMuting(
      actorIri: string,
      muting: boolean,
      options: { notifications?: boolean; duration?: number } = {},
    ): Promise<BackendRelationship | null> {
      const url = new URL(`${config.iris.id}/__client/mute`);
      url.searchParams.set("actor", actorIri);
      if (!muting) url.searchParams.set("undo", "1");
      if (options.notifications === false) {
        url.searchParams.set("notifications", "0");
      }
      url.searchParams.set("duration", String(options.duration ?? 0));
      const response = await stub().fetch(
        new Request(url.toString(), {
          method: "POST",
          headers: publishHeaders(),
        }),
      );
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new Error(`__client/mute failed (${response.status})`);
      }
      return (await response.json()) as BackendRelationship;
    },

    async hiddenAccounts(
      kind: "blocked" | "muted",
      query: BackendPageQuery,
    ): Promise<BackendCursorPage<BackendHiddenAccount>> {
      return cursorPage(
        "hidden",
        kind,
        query,
        (item: { profile: BackendActorProfile; until: number | null }) => ({
          profile: item.profile,
          ...(item.until === null ? {} : { until: item.until }),
        }),
      );
    },

    async followRequests() {
      const response = await stub().fetch(
        new Request(`${config.iris.id}/__client/follow_requests`, {
          headers: internalHeaders(),
        }),
      );
      if (!response.ok) return [];
      const body = (await response.json()) as {
        items: { actor: string; added_at: number }[];
      };
      return body.items.map((row) => ({
        actor: row.actor,
        addedAt: row.added_at,
      }));
    },

    async respondToFollowRequest(
      actor: string,
      action: "authorize" | "reject",
    ): Promise<void> {
      // POSTs directly to the DO's #publish route (config.iris.outbox),
      // internal fetch — the same "trusted-caller-sets-the-internal-header-
      // directly" pattern mcp-tools.ts's activitypub_publish already uses for
      // /publish. "reject" lands on the existing #447 Reject branch verbatim
      // (zero new DO logic); "authorize" lands on the new (#473) Accept
      // branch. One DO code path, two front doors.
      const headers = internalHeaders();
      headers.set(INTERNAL_HEADERS.publish, "1");
      headers.set("content-type", "application/json");
      const response = await stub().fetch(
        new Request(config.iris.outbox, {
          method: "POST",
          headers,
          body: JSON.stringify({
            type: action === "authorize" ? "Accept" : "Reject",
            object: actor,
          }),
        }),
      );
      if (!response.ok) {
        throw new Error(
          `respondToFollowRequest failed (${response.status}): ${await response.text()}`,
        );
      }
    },
  };
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** The connections for live updates, which the Durable Object holds. */
function createStreams({
  config,
  actor,
  mastodonConfig: { account, baseUrl },
}: ActivitypubMastodonApiOptions): BackendStreams {
  const settings: StreamSettings = {
    account,
    baseUrl,
    settings: accountSettings(config.actor),
    ...(config.editableProfile ? { actor: config.actor } : {}),
  };
  const call = async (
    init: { readonly method: string; readonly body?: string },
    params: Readonly<Record<string, string>> = {},
    upgrade = false,
  ): Promise<Response> => {
    const response = await actor.get(actor.idFromName(config.iris.id)).fetch(
      new Request(
        `${config.iris.id}/__client/streams?${new URLSearchParams(params)}`,
        {
          ...init,
          headers: {
            [INTERNAL_HEADERS.config]: JSON.stringify(forwardedConfig(config)),
            [INTERNAL_HEADERS.internal]: "1",
            ...(upgrade ? { upgrade: "websocket" } : {}),
          },
        },
      ),
    );
    if (response.status !== (upgrade ? 101 : 200)) {
      throw new Error(
        `__client/streams failed (${response.status}): ${await response.text()}`,
      );
    }
    // The object cannot sleep while an answer of it is not read.
    if (!upgrade) await response.body?.cancel();
    return response;
  };
  return {
    async open(connection, greeting) {
      // At each connection, so that a new version of the site has its own.
      await call({ method: "POST", body: JSON.stringify(settings) });
      return call(
        { method: "GET" },
        {
          connection: JSON.stringify(connection),
          ...(greeting ? { greeting } : {}),
        },
        true,
      );
    },
    async close(tokenHash) {
      await call({ method: "DELETE" }, { token: tokenHash });
    },
  };
}

/**
 * Compose `@dwk/mastodon-api`'s router over this package's internal DO seam
 * (mirrors `createSolidPodWebdav`'s *export* shape — a factory returning a
 * mountable `fetch`-compatible handler — though the data-fetch mechanism
 * itself follows `mcp-tools.ts`/`syndication.ts`, not solid-pod's in-DO
 * closures).
 */
export function createActivitypubMastodonApi(
  options: ActivitypubMastodonApiOptions,
): (
  request: Request,
  env: MastodonHandlerEnv & ActivityPubEnv,
  ctx: ExecutionContext,
) => Promise<Response> {
  const { config, actor, mastodonConfig } = options;
  const backend = buildMastodonBackend({ config, actor });
  return createMastodonApi({
    ...mastodonConfig,
    backend: {
      ...backend,
      streams: createStreams(options),
    },
    ...(config.webPush ? { webPush: config.webPush } : {}),
  });
}

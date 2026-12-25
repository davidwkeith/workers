/**
 * The requests that the Mastodon schema check sends to `@dwk/mastodon-api`, and
 * the fixed data behind them. One sample per supported call is enough; each one
 * must answer 2xx for the signed-in owner.
 *
 * To add a call: remove its line from conformance/mastodon-client-api/calls.json
 * and add a sample here. When the call needs a new `MastodonBackend` method, add
 * that method to `backend` with data that fills as many fields as possible.
 */

import { createECDH, generateKeyPairSync, randomBytes } from "node:crypto";

/** The origin of the site under test. */
export const ORIGIN = "https://owner.example";
const REMOTE = "https://remote.example/users/alice";
const GROUP = "https://group.example/c/cats";
const AT = Date.UTC(2026, 11, 24, 16, 0, 0);

/** The id of the remote account, as `@dwk/mastodon-api` encodes it. */
export const REMOTE_ACCOUNT_ID = `r_${Buffer.from(REMOTE).toString("base64url")}`;

const actorProfiles = {
  [REMOTE]: {
    actor: REMOTE,
    preferredUsername: "alice",
    name: "Alice",
    summary: "<p>Hello</p>",
    url: "https://remote.example/@alice",
    icon: "https://remote.example/avatar.png",
    image: "https://remote.example/header.png",
    published: "2020-01-02T00:00:00Z",
    locked: true,
    bot: false,
    group: false,
    fields: [{ name: "Site", value: '<a href="https://a.example">a</a>' }],
    counts: { followers: 3, following: 2, statuses: 1 },
    featureApproval: {
      automatic: ["followers"],
      manual: ["public"],
      currentUser: "manual",
    },
  },
};

function note(id, fields = {}) {
  return {
    id: `https://remote.example/notes/${id}`,
    type: "Note",
    content: `<p>Post ${id}</p>`,
    published: "2026-12-24T15:00:00Z",
    ...fields,
  };
}

function entry(id, activity, fields = {}) {
  return {
    id,
    activity: {
      id: `https://remote.example/activities/${id}`,
      type: "Create",
      actor: REMOTE,
      ...activity,
    },
    receivedAt: AT,
    objectType: "Note",
    relayedBy: null,
    source: 0,
    actorProfiles,
    ...fields,
  };
}

const ownerPost = entry(
  "100",
  {
    actor: `${ORIGIN}/users/owner`,
    object: note("100", { id: `${ORIGIN}/notes/100` }),
  },
  { source: 1, interactions: { replies: 1, favourites: 2, reblogs: 3 } },
);

/** One entry for each way that a status can look. */
const timeline = [
  ownerPost,
  entry("101", {
    object: note("101", {
      summary: "Content warning",
      sensitive: true,
      attachment: [
        {
          type: "Document",
          mediaType: "image/png",
          url: "https://remote.example/a.png",
          name: "Alternative text",
          blurhash: "LEHV6nWB2yk8pyo0adR*.7kCMdnj",
        },
        { type: "Video", url: "https://remote.example/b.mp4" },
        { type: "Audio", url: "https://remote.example/c.mp3" },
        { type: "Document", url: "https://remote.example/d.bin" },
        { type: "Link", href: "https://a.example/preview" },
      ],
    }),
  }),
  // A reply to the owner's post.
  entry(
    "102",
    { object: note("102", { inReplyTo: `${ORIGIN}/notes/100` }) },
    { inReplyTo: { id: "100", authorIri: null, authorIsOwner: true } },
  ),
  // A boost of a held post, and a boost of a post that is not held.
  entry(
    "103",
    { type: "Announce", object: `${ORIGIN}/notes/100` },
    {
      objectType: null,
      boost: {
        id: "100",
        authorIri: null,
        authorIsOwner: true,
        object: ownerPost.activity.object,
      },
    },
  ),
  entry(
    "104",
    { type: "Announce", object: "https://other.example/notes/1" },
    { objectType: null },
  ),
  // A quote of a held post.
  entry(
    "105",
    { object: note("105") },
    {
      quote: {
        id: "101",
        authorIri: REMOTE,
        authorIsOwner: false,
        object: note("101"),
      },
    },
  ),
  // One that waits for its author, with the policy of the post itself.
  entry(
    "110",
    { object: note("110") },
    {
      quoteState: "pending",
      quoteApproval: {
        automatic: ["followers"],
        manual: ["public"],
        currentUser: "manual",
      },
    },
  ),
  // A post that a group relayed.
  entry("106", { object: note("106") }, { relayedBy: GROUP }),
  // A poll that the owner voted in, and one that hides its results.
  entry(
    "108",
    {
      object: note("108", {
        type: "Question",
        anyOf: [
          { name: "Yes", replies: { totalItems: 3 } },
          { name: "No", replies: { totalItems: 1 } },
        ],
        votersCount: 3,
        endTime: "2026-12-25T15:00:00Z",
      }),
    },
    {
      viewer: {
        favourited: false,
        reblogged: false,
        bookmarked: false,
        pollVotes: ["Yes"],
      },
    },
  ),
  entry("109", {
    object: note("109", {
      type: "Question",
      oneOf: [{ name: "Yes" }, { name: "No" }],
    }),
  }),
  // An author with no cached profile.
  entry("107", { object: note("107") }, { actorProfiles: {} }),
];

/** The owner's post, inside a boost or a like of it. */
const boost = timeline[3].boost;

const notifications = [
  entry("201", { type: "Like", object: `${ORIGIN}/notes/100` }, { boost }),
  entry("202", { type: "Announce", object: `${ORIGIN}/notes/100` }, { boost }),
  entry("203", { type: "Follow", object: `${ORIGIN}/users/owner` }),
  timeline[2],
];

const notificationGroups = [
  {
    key: "favourite-100-1",
    count: 12,
    latest: notifications[0],
    pageMinId: "201",
    accounts: Object.values(actorProfiles),
  },
  {
    key: "follow-1",
    count: 1,
    latest: notifications[2],
    pageMinId: "203",
    accounts: [actorProfiles[REMOTE]],
  },
];

const relationship = (actor) => ({
  actor,
  following: true,
  requested: false,
  followedBy: true,
  requestedBy: false,
  blocking: false,
  muting: false,
  mutingNotifications: false,
  endorsed: true,
});

const hashtag = (name, following) => ({
  name,
  following,
  featuring: true,
  history: [
    { day: AT / 1000, uses: 3, accounts: 2 },
    { day: AT / 1000 - 86_400, uses: 0, accounts: 0 },
  ],
});

const featuredHashtag = {
  id: "1",
  name: "web",
  posts: 12,
  lastPostAt: AT,
};

const policyState = {
  policy: {
    notFollowing: "filter",
    notFollowers: "accept",
    newAccounts: "drop",
    privateMentions: "filter",
    limitedAccounts: "accept",
  },
  pendingRequests: 2,
  pendingNotifications: 4,
};

/** One account that sent a mention, and one that did not. */
const notificationRequests = [
  {
    id: "7",
    profile: actorProfiles[REMOTE],
    count: 3,
    firstAt: Date.parse("2026-07-01T00:00:00Z"),
    lastAt: Date.parse("2026-07-02T00:00:00Z"),
    post: timeline[2],
  },
  {
    id: "4",
    profile: { actor: "https://other.example/users/new" },
    count: 1,
    firstAt: Date.parse("2026-07-01T00:00:00Z"),
    lastAt: Date.parse("2026-07-01T00:00:00Z"),
  },
];

const list = {
  id: "1",
  title: "Friends",
  repliesPolicy: "list",
  exclusive: false,
};

const directPost = entry("120", {
  to: [`${ORIGIN}/users/owner`],
  object: note("120"),
});

const conversation = {
  id: "1",
  unread: true,
  participants: [actorProfiles[REMOTE]],
  lastPost: directPost,
};

const scheduledStatus = {
  id: "1",
  scheduledAt: AT,
  input: {
    status: "Later",
    visibility: "private",
    inReplyToId: "100",
    spoilerText: "Content warning",
    sensitive: true,
    pictures: [
      {
        url: `${ORIGIN}/api/v1/media/files/${"0".repeat(32)}.png`,
        mediaType: "image/png",
        width: 4,
        height: 2,
        description: "Alternative text",
        focus: [0, 0.5],
      },
    ],
  },
};

const scheduledPoll = {
  id: "2",
  scheduledAt: AT,
  input: {
    status: "Tea later?",
    poll: {
      options: ["Yes", "No"],
      expiresIn: 3600,
      multiple: false,
      hideTotals: true,
    },
  },
};

const page = (entries) => async () => ({ entries });

const collection = {
  id: "1",
  uri: `${ORIGIN}/users/owner/featured_collections/1`,
  curator: null,
  name: "Bakers",
  description: "They bake bread",
  language: "en",
  tag: "Bread",
  sensitive: false,
  discoverable: true,
  items: ["accepted", "pending", "rejected"].map((state) => ({
    profile: actorProfiles[REMOTE],
    state,
    createdAt: AT,
  })),
  createdAt: AT,
  updatedAt: AT,
};

const remoteCollection = {
  ...collection,
  id: "c_1",
  uri: "https://remote.example/collections/1",
  url: "https://remote.example/@alice/collections/1",
  curator: actorProfiles[REMOTE],
  description: "<p>They bake bread</p>",
  language: null,
  tag: null,
  items: [{ profile: null, state: "accepted", createdAt: AT }],
};

const collectionPage = async () => ({
  collections: [collection, remoteCollection],
  hasMore: true,
});

/** @type {import("../../packages/mastodon-api/src/backend.js").MastodonBackend} */
const backend = {
  weeklyPosts: async () => [2, 0, 1],
  account: async () => ({
    counts: { followers: 5, following: 4, statuses: 3 },
    profile: {
      displayName: "Owner",
      note: "<p>About <strong>me</strong></p>",
      fields: [{ name: "Site", value: '<a href="https://a.example">a</a>' }],
      source: {
        note: "About **me**",
        fields: [{ name: "Site", value: "https://a.example" }],
      },
    },
    settings: {
      locked: false,
      discoverable: true,
      showMedia: true,
      featureApproval: {
        automatic: ["public"],
        manual: [],
        currentUser: "automatic",
      },
    },
  }),
  updateProfile: async () => {},
  timeline: page(timeline),
  ownStatuses: page([ownerPost]),
  accountStatuses: page([timeline[1]]),
  publicTimeline: page([ownerPost, timeline[1]]),
  notificationFilter: {
    policy: async () => policyState,
    setPolicy: async () => policyState,
    requests: page(notificationRequests),
    request: async (id) =>
      notificationRequests.find((request) => request.id === id) ?? null,
    answer: async (ids) => ids.length,
  },
  hashtag: async (name) => hashtag(name, true),
  setHashtagFollowing: async (name, following) => hashtag(name, following),
  followedHashtags: page([hashtag("web", true)]),
  lists: {
    all: async () => [list],
    get: async () => list,
    create: async (settings) => ({ id: "1", ...settings }),
    update: async (_id, change) => ({ ...list, ...change }),
    delete: async () => {},
    members: page([{ profile: actorProfiles[REMOTE] }]),
    add: async () => null,
    remove: async () => {},
    timeline: page([timeline[1]]),
  },
  collections: {
    own: collectionPage,
    of: collectionPage,
    withOwner: collectionPage,
    get: async () => collection,
    create: async () => collection,
    update: async () => collection,
    delete: async () => true,
    add: async () => collection.items[1],
    remove: async () => true,
    leave: async () => true,
  },
  featured: {
    accounts: page([
      actorProfiles[REMOTE],
      { actor: "https://remote.example/users/bob" },
    ]),
    setAccount: async (actor, endorsed) => ({
      ...relationship(actor),
      endorsed,
    }),
    hashtags: async () => [featuredHashtag, { id: "2", name: "fig", posts: 0 }],
    addHashtag: async () => featuredHashtag,
    removeHashtag: async () => true,
    suggestedHashtags: async () => [hashtag("jam", false)],
  },
  conversations: {
    all: page([conversation]),
    markRead: async () => ({ ...conversation, unread: false }),
    remove: async () => true,
    posts: page([directPost]),
  },
  scheduled: {
    create: async (input, scheduledAt) => ({ id: "1", scheduledAt, input }),
    page: page([scheduledStatus, scheduledPoll]),
    get: async () => scheduledStatus,
    reschedule: async (_id, scheduledAt) => ({
      ...scheduledStatus,
      scheduledAt,
    }),
    cancel: async () => scheduledStatus,
  },
  notifications: page(notifications),
  notification: async (id) =>
    notifications.find((item) => item.id === id) ?? null,
  unreadNotifications: async () => 2,
  dismissNotification: async () => true,
  clearNotifications: async () => {},
  notificationGroups: page(notificationGroups),
  notificationGroup: async (key) =>
    notificationGroups.find((group) => group.key === key) ?? null,
  notificationGroupAccounts: page(Object.values(actorProfiles)),
  unreadNotificationGroups: async () => 2,
  dismissNotificationGroup: async () => {},
  entry: async (id) => timeline.find((item) => item.id === id) ?? null,
  context: async () => ({
    ancestors: [ownerPost],
    descendants: [timeline[1]],
  }),
  actorProfile: async (actor) => actorProfiles[actor] ?? null,
  relationships: async (actors) => actors.map((actor) => relationship(actor)),
  setFollowing: async (actor, following) => ({
    ...relationship(actor),
    following,
  }),
  accountFollows: page([
    { profile: actorProfiles[REMOTE] },
    { profile: { actor: `${ORIGIN}/users/owner` }, isOwner: true },
    { profile: { actor: "https://remote.example/users/bob" } },
  ]),
  removeFollower: async (actor) => ({
    ...relationship(actor),
    followedBy: false,
  }),
  setNote: async (actor, note) => ({ ...relationship(actor), note }),
  report: async () => ({ id: "1", createdAt: AT }),
  search: async () => ({
    accounts: [actorProfiles[REMOTE]],
    statuses: [ownerPost, timeline[1]],
  }),
  followRequests: async () => [{ actor: REMOTE, addedAt: AT }],
  respondToFollowRequest: async () => {},
  publishStatus: async () => ownerPost,
  editStatus: async () => ownerPost,
  statusSource: async () => ({ text: "Hello", spoilerText: "A greeting" }),
  statusHistory: async () => [
    ownerPost,
    timeline.find(({ id }) => id === "108"),
  ],
  deleteStatus: async () => ownerPost,
  setInteraction: async (id, kind, active) => ({
    ...timeline.find((item) => item.id === id),
    viewer: {
      favourited: kind === "favourite" && active,
      reblogged: kind === "reblog" && active,
      bookmarked: kind === "bookmark" && active,
    },
  }),
  interactedWith: page([
    {
      ...timeline[1],
      viewer: { favourited: true, reblogged: false, bookmarked: true },
    },
  ]),
  interactedBy: page([
    { profile: actorProfiles[REMOTE] },
    { profile: { actor: `${ORIGIN}/users/owner` }, isOwner: true },
  ]),
  setPinned: async (id, pinned) => ({
    ...ownerPost,
    viewer: { favourited: false, reblogged: false, bookmarked: false, pinned },
  }),
  pinnedStatuses: async () => [ownerPost],
  setThreadMuted: async (id, muted) => ({
    ...ownerPost,
    viewer: { favourited: false, reblogged: false, bookmarked: false, muted },
  }),
  setQuotePolicy: async () => ({
    ...ownerPost,
    quoteApproval: {
      automatic: ["public"],
      manual: [],
      currentUser: "automatic",
    },
  }),
  quotes: page([timeline.find(({ id }) => id === "105")]),
  revokeQuote: async () => ({
    ...timeline.find(({ id }) => id === "105"),
    quote: undefined,
    quoteState: "revoked",
  }),
  vote: async (id) => timeline.find((item) => item.id === id) ?? null,
  setBlocking: async (actor, blocking) => ({
    ...relationship(actor),
    following: false,
    blocking,
  }),
  setMuting: async (actor, muting) => ({
    ...relationship(actor),
    muting,
    mutingNotifications: muting,
  }),
  hiddenAccounts: page([
    { profile: actorProfiles[REMOTE], until: AT },
    { profile: { actor: "https://remote.example/users/bob" } },
  ]),
  serverBlocks: {
    list: page(["spam.example", "ads.example"]),
    block: async () => null,
    unblock: async () => {},
  },
  // `check.mjs` opens no connection.
  streams: { open: async () => new Response(), close: async () => {} },
};

const base = {
  baseUrl: ORIGIN,
  approveAuthorization: async () => ({ approved: true }),
  allowWrites: true,
  backend,
  // A new key for each run. No push message is sent.
  webPush: {
    privateKey: generateKeyPairSync("ec", {
      namedCurve: "P-256",
    }).privateKey.export({ format: "jwk" }),
    contact: `${ORIGIN}/`,
  },
};

/**
 * Every sample runs once per configuration: a site that fills in each optional
 * setting, and a site that gives only the required ones.
 */
export const CONFIGS = {
  full: {
    ...base,
    softwareVersion: "1.2.3",
    instance: {
      title: "Owner's site",
      description: "A site",
      contactEmail: "owner@owner.example",
      languages: ["en"],
      thumbnail: `${ORIGIN}/thumbnail.png`,
      rules: [{ text: "Be kind", hint: "To everyone." }, { text: "No spam" }],
      privacyPolicy: {
        content: "<p>Nothing is sold.</p>",
        updatedAt: "2026-12-24",
      },
      extendedDescription: {
        content: "<p>About this site</p>",
        updatedAt: "2026-12-24T10:00:00Z",
      },
    },
    account: {
      username: "owner",
      displayName: "Owner",
      note: "<p>About</p>",
      url: `${ORIGIN}/`,
      avatar: `${ORIGIN}/avatar.png`,
      header: `${ORIGIN}/header.png`,
      createdAt: "2020-01-02T00:00:00Z",
    },
  },
  minimal: {
    ...base,
    instance: { title: "Owner's site" },
    account: { username: "owner" },
  },
};

const REDIRECT_URI = "app://oauth-callback";

const json = (body) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const form = (fields) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});

/**
 * The login flow. Its answers are checked like all others, and it gives the
 * tokens for the other samples.
 *
 * @param {(call: string, path: string, init?: RequestInit) => Promise<Response>} send
 */
export async function signIn(send) {
  const app = await (
    await send(
      "POST /api/v1/apps",
      "/api/v1/apps",
      json({
        client_name: "Schema check",
        redirect_uris: REDIRECT_URI,
        scopes: "read write follow push profile",
        website: "https://app.example",
      }),
    )
  ).json();
  const query = new URLSearchParams({
    client_id: app.client_id,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: "read write follow push profile",
  });
  const redirect = await send(
    "GET /oauth/authorize",
    `/oauth/authorize?${query}`,
  );
  const client = {
    client_id: app.client_id,
    client_secret: app.client_secret,
  };
  const code = new URL(redirect.headers.get("location")).searchParams.get(
    "code",
  );
  const token = async (fields) =>
    (
      await (
        await send(
          "POST /oauth/token",
          "/oauth/token",
          form({ ...client, ...fields }),
        )
      ).json()
    ).access_token;
  const owner = await token({
    grant_type: "authorization_code",
    redirect_uri: REDIRECT_URI,
    code,
  });
  const application = await token({ grant_type: "client_credentials" });
  await send(
    "POST /oauth/revoke",
    "/oauth/revoke",
    form({
      ...client,
      token: await token({ grant_type: "client_credentials" }),
    }),
  );
  return { owner, application };
}

/** The keys that an app makes for its push subscription. */
const pushKeys = {
  p256dh: createECDH("prime256v1").generateKeys("base64url"),
  auth: randomBytes(16).toString("base64url"),
};

const get = (call, path = call.slice("GET ".length)) => ({ call, path });

/**
 * @typedef {object} Sample
 * @property {string} call `METHOD /path/{parameter}`, as the schema has it.
 * @property {string | ((answers: Record<string, any>) => string)} path The path
 *   and query to request. A function gets the answers so far, by their call.
 * @property {RequestInit} [init]
 * @property {boolean} [fixed] The answer is a constant, and so a stub.
 * @property {boolean} [needsConfig] It is a 404 in the `minimal` configuration.
 */

/** An upload of one transparent pixel, with all that an app can say about it. */
function upload() {
  const body = new FormData();
  const pixel = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
  );
  body.set("file", new File([pixel], "pixel.png", { type: "image/png" }));
  body.set("description", "Nothing");
  body.set("focus", "0.5,-0.5");
  return { method: "POST", body };
}

/** The picture that the last upload stored. */
const uploaded = (answers) =>
  `/api/v1/media/${answers["POST /api/v2/media"].id}`;

/** The filter that the first sample of them made, and what was added to it. */
const FILTER = "/api/v2/filters";
const filterPath = (answers) => `${FILTER}/${answers[`POST ${FILTER}`].id}`;
const filterPartPath = (part) => (answers) =>
  `${FILTER}/${part}/${answers[`POST ${FILTER}/{filter_id}/${part}`].id}`;
const olderFilterPath = (answers) =>
  `/api/v1/filters/${answers["POST /api/v1/filters"].id}`;

/** @type {Sample[]} */
export const SAMPLES = [
  // First, so that the posts in the later answers have a `filtered` result.
  {
    call: `POST ${FILTER}`,
    path: FILTER,
    init: json({
      title: "Posts",
      context: ["home", "notifications", "public", "thread", "account"],
      filter_action: "warn",
      expires_in: 3600,
      keywords_attributes: [{ keyword: "post", whole_word: true }],
    }),
  },
  ...[
    ["keywords", { keyword: "hello", whole_word: false }],
    ["statuses", { status_id: "101" }],
  ].map(([part, body]) => ({
    call: `POST ${FILTER}/{filter_id}/${part}`,
    path: (answers) => `${filterPath(answers)}/${part}`,
    init: json(body),
  })),
  get("GET /api/v1/apps/verify_credentials"),
  get("GET /api/v1/instance"),
  get("GET /api/v2/instance"),
  get("GET /api/v1/instance/activity"),
  get("GET /api/v1/instance/extended_description"),
  { ...get("GET /api/v1/instance/privacy_policy"), needsConfig: true },
  get("GET /api/v1/instance/rules"),
  // Always empty.
  get("GET /api/v1/instance/peers"),
  get("GET /api/v1/instance/domain_blocks"),
  { ...get("GET /api/v1/instance/translation_languages"), fixed: true },
  get("GET /api/v1/directory"),
  get("GET /oauth/userinfo"),
  get("GET /api/v1/streaming/health"),
  get("GET /api/v1/accounts/verify_credentials"),
  {
    call: "PATCH /api/v1/accounts/update_credentials",
    path: "/api/v1/accounts/update_credentials",
    init: { ...json({ display_name: "Owner" }), method: "PATCH" },
  },
  get("GET /api/v1/profile"),
  {
    call: "PATCH /api/v1/profile",
    path: "/api/v1/profile",
    init: { ...json({ display_name: "Owner" }), method: "PATCH" },
  },
  ...["avatar", "header"].map((name) => ({
    call: `DELETE /api/v1/profile/${name}`,
    path: `/api/v1/profile/${name}`,
    init: { method: "DELETE" },
  })),
  get(
    "GET /api/v1/accounts/relationships",
    `/api/v1/accounts/relationships?id[]=${REMOTE_ACCOUNT_ID}`,
  ),
  get("GET /api/v1/accounts/search", "/api/v1/accounts/search?q=e"),
  get(
    "GET /api/v1/accounts",
    `/api/v1/accounts?id[]=1&id[]=${REMOTE_ACCOUNT_ID}`,
  ),
  get("GET /api/v1/accounts/lookup", "/api/v1/accounts/lookup?acct=owner"),
  {
    ...get(
      "GET /api/v1/accounts/familiar_followers",
      `/api/v1/accounts/familiar_followers?id[]=${REMOTE_ACCOUNT_ID}`,
    ),
    fixed: true,
  },
  get("GET /api/v2/search", "/api/v2/search?q=e"),
  get("GET /api/v1/accounts/{id}", "/api/v1/accounts/1"),
  get("GET /api/v1/accounts/{id}", `/api/v1/accounts/${REMOTE_ACCOUNT_ID}`),
  get("GET /api/v1/accounts/{id}/statuses", "/api/v1/accounts/1/statuses"),
  get(
    "GET /api/v1/accounts/{id}/statuses",
    `/api/v1/accounts/${REMOTE_ACCOUNT_ID}/statuses`,
  ),
  get(
    "GET /api/v1/accounts/{id}/statuses",
    "/api/v1/accounts/1/statuses?pinned=true",
  ),
  get("GET /api/v1/accounts/{id}/followers", "/api/v1/accounts/1/followers"),
  get("GET /api/v1/accounts/{id}/following", "/api/v1/accounts/1/following"),
  {
    call: "POST /api/v1/accounts/{id}/remove_from_followers",
    path: `/api/v1/accounts/${REMOTE_ACCOUNT_ID}/remove_from_followers`,
    init: { method: "POST" },
  },
  {
    call: "POST /api/v1/accounts/{id}/note",
    path: `/api/v1/accounts/${REMOTE_ACCOUNT_ID}/note`,
    init: json({ comment: "Met in Lisbon" }),
  },
  {
    call: "POST /api/v1/reports",
    path: "/api/v1/reports",
    init: json({
      account_id: REMOTE_ACCOUNT_ID,
      status_ids: ["101"],
      comment: "Sells pills",
      category: "spam",
      forward: true,
    }),
  },
  get(
    "GET /api/v1/accounts/{id}/featured_tags",
    "/api/v1/accounts/1/featured_tags",
  ),
  get("GET /api/v1/timelines/home"),
  get("GET /api/v1/timelines/public"),
  get("GET /api/v1/timelines/tag/{hashtag}", "/api/v1/timelines/tag/web"),
  get(
    "GET /api/v1/timelines/link",
    "/api/v1/timelines/link?url=https://a.example/preview",
  ),
  get("GET /api/v1/tags/{name}", "/api/v1/tags/web"),
  ...["follow", "unfollow"].map((action) => ({
    call: `POST /api/v1/tags/{name}/${action}`,
    path: `/api/v1/tags/web/${action}`,
    init: { method: "POST" },
  })),
  get("GET /api/v1/followed_tags"),
  ...["endorse", "unendorse", "pin", "unpin"].map((action) => ({
    call: `POST /api/v1/accounts/{id}/${action}`,
    path: `/api/v1/accounts/${REMOTE_ACCOUNT_ID}/${action}`,
    init: { method: "POST" },
  })),
  get("GET /api/v1/endorsements"),
  get(
    "GET /api/v1/accounts/{id}/endorsements",
    "/api/v1/accounts/1/endorsements",
  ),
  get("GET /api/v1/featured_tags"),
  {
    call: "POST /api/v1/featured_tags",
    path: "/api/v1/featured_tags",
    init: json({ name: "web" }),
  },
  {
    call: "DELETE /api/v1/featured_tags/{id}",
    path: "/api/v1/featured_tags/1",
    init: { method: "DELETE" },
  },
  get("GET /api/v1/featured_tags/suggestions"),
  ...["feature", "unfeature"].map((action) => ({
    call: `POST /api/v1/tags/{id}/${action}`,
    path: `/api/v1/tags/web/${action}`,
    init: { method: "POST" },
  })),
  get("GET /api/v1/notifications"),
  get("GET /api/v2/notifications"),
  ...["201", "202", "203", "102"].map((id) =>
    get("GET /api/v1/notifications/{id}", `/api/v1/notifications/${id}`),
  ),
  get("GET /api/v1/notifications/unread_count"),
  {
    call: "POST /api/v1/notifications/{id}/dismiss",
    path: "/api/v1/notifications/201/dismiss",
    init: { method: "POST" },
  },
  {
    call: "POST /api/v1/notifications/clear",
    path: "/api/v1/notifications/clear",
    init: { method: "POST" },
  },
  get("GET /api/v2/notifications/policy"),
  {
    call: "PATCH /api/v2/notifications/policy",
    path: "/api/v2/notifications/policy",
    init: {
      method: "PATCH",
      body: new URLSearchParams({ for_not_following: "filter" }),
    },
  },
  get("GET /api/v1/notifications/requests"),
  ...notificationRequests.map(({ id }) =>
    get(
      "GET /api/v1/notifications/requests/{id}",
      `/api/v1/notifications/requests/${id}`,
    ),
  ),
  get("GET /api/v1/notifications/requests/merged"),
  ...["accept", "dismiss"].flatMap((answer) => [
    {
      call: `POST /api/v1/notifications/requests/{id}/${answer}`,
      path: `/api/v1/notifications/requests/7/${answer}`,
      init: { method: "POST" },
    },
    {
      call: `POST /api/v1/notifications/requests/${answer}`,
      path: `/api/v1/notifications/requests/${answer}`,
      init: { method: "POST", body: new URLSearchParams({ "id[]": "7" }) },
    },
  ]),
  ...notificationGroups.map(({ key }) =>
    get(
      "GET /api/v2/notifications/{group_key}",
      `/api/v2/notifications/${key}`,
    ),
  ),
  get(
    "GET /api/v2/notifications/{group_key}/accounts",
    "/api/v2/notifications/follow-1/accounts",
  ),
  get("GET /api/v2/notifications/unread_count"),
  {
    call: "POST /api/v2/notifications/{group_key}/dismiss",
    path: "/api/v2/notifications/follow-1/dismiss",
    init: { method: "POST" },
  },
  get("GET /api/v1/statuses", "/api/v1/statuses?id[]=100&id[]=101"),
  get("GET /api/v1/statuses/{id}", "/api/v1/statuses/101"),
  ...["favourited_by", "reblogged_by"].map((list) =>
    get(`GET /api/v1/statuses/{id}/${list}`, `/api/v1/statuses/100/${list}`),
  ),
  ...["pin", "unpin", "mute", "unmute"].map((action) => ({
    call: `POST /api/v1/statuses/{id}/${action}`,
    path: `/api/v1/statuses/100/${action}`,
    init: { method: "POST" },
  })),
  get("GET /api/v1/polls/{id}", "/api/v1/polls/108"),
  get("GET /api/v1/polls/{id}", "/api/v1/polls/109"),
  {
    call: "POST /api/v1/polls/{id}/votes",
    path: "/api/v1/polls/108/votes",
    init: json({ choices: [0] }),
  },
  get("GET /api/v1/statuses/{id}/context", "/api/v1/statuses/101/context"),
  get("GET /api/v1/statuses/{id}/quotes", "/api/v1/statuses/100/quotes"),
  {
    call: "PUT /api/v1/statuses/{id}/interaction_policy",
    path: "/api/v1/statuses/100/interaction_policy",
    init: { ...json({ quote_approval_policy: "public" }), method: "PUT" },
  },
  {
    call: "POST /api/v1/statuses/{id}/quotes/{quoting_status_id}/revoke",
    path: "/api/v1/statuses/100/quotes/105/revoke",
    init: { method: "POST" },
  },
  get("GET /api/v1/statuses/{id}/source", "/api/v1/statuses/100/source"),
  get("GET /api/v1/statuses/{id}/history", "/api/v1/statuses/100/history"),
  { call: "POST /api/v1/media", path: "/api/v1/media", init: upload() },
  { call: "POST /api/v2/media", path: "/api/v2/media", init: upload() },
  { call: "GET /api/v1/media/{id}", path: uploaded },
  {
    call: "PUT /api/v1/media/{id}",
    path: uploaded,
    init: { ...json({ description: "Still nothing" }), method: "PUT" },
  },
  {
    call: "DELETE /api/v1/media/{id}",
    path: uploaded,
    init: { method: "DELETE" },
  },
  {
    call: "POST /api/v1/statuses",
    path: "/api/v1/statuses",
    init: json({ status: "Hello" }),
  },
  {
    call: "PUT /api/v1/statuses/{id}",
    path: "/api/v1/statuses/100",
    init: { ...json({ status: "Hello again" }), method: "PUT" },
  },
  {
    call: "DELETE /api/v1/statuses/{id}",
    path: "/api/v1/statuses/100",
    init: { method: "DELETE" },
  },
  ...[
    "favourite",
    "unfavourite",
    "reblog",
    "unreblog",
    "bookmark",
    "unbookmark",
  ].map((action) => ({
    call: `POST /api/v1/statuses/{id}/${action}`,
    path: `/api/v1/statuses/101/${action}`,
    init: { method: "POST" },
  })),
  {
    call: "POST /api/v1/markers",
    path: "/api/v1/markers",
    init: json({ home: { last_read_id: "100" } }),
  },
  get("GET /api/v1/markers", "/api/v1/markers?timeline[]=home"),
  {
    call: "POST /api/v1/accounts/{id}/follow",
    path: `/api/v1/accounts/${REMOTE_ACCOUNT_ID}/follow`,
    init: { method: "POST" },
  },
  {
    call: "POST /api/v1/accounts/{id}/unfollow",
    path: `/api/v1/accounts/${REMOTE_ACCOUNT_ID}/unfollow`,
    init: { method: "POST" },
  },
  ...["block", "unblock", "mute", "unmute"].map((action) => ({
    call: `POST /api/v1/accounts/{id}/${action}`,
    path: `/api/v1/accounts/${REMOTE_ACCOUNT_ID}/${action}`,
    init: { method: "POST" },
  })),
  get("GET /api/v1/blocks"),
  get("GET /api/v1/mutes"),
  get("GET /api/v1/domain_blocks"),
  ...["POST", "DELETE"].map((method) => ({
    call: `${method} /api/v1/domain_blocks`,
    path: "/api/v1/domain_blocks",
    init: { ...json({ domain: "spam.example" }), method },
  })),
  get("GET /api/v1/follow_requests"),
  {
    call: "POST /api/v1/follow_requests/{account_id}/authorize",
    path: `/api/v1/follow_requests/${REMOTE_ACCOUNT_ID}/authorize`,
    init: { method: "POST" },
  },
  {
    call: "POST /api/v1/follow_requests/{account_id}/reject",
    path: `/api/v1/follow_requests/${REMOTE_ACCOUNT_ID}/reject`,
    init: { method: "POST" },
  },
  // One keyword of the filter is one filter here.
  get("GET /api/v1/filters"),
  {
    call: "POST /api/v1/filters",
    path: "/api/v1/filters",
    init: json({ phrase: "old", context: ["home"], expires_in: 3600 }),
  },
  { call: "GET /api/v1/filters/{id}", path: olderFilterPath },
  {
    call: "PUT /api/v1/filters/{id}",
    path: olderFilterPath,
    init: {
      ...json({ phrase: "older", context: ["home"], irreversible: true }),
      method: "PUT",
    },
  },
  {
    call: "DELETE /api/v1/filters/{id}",
    path: olderFilterPath,
    init: { method: "DELETE" },
  },
  get("GET /api/v2/filters"),
  { call: `GET ${FILTER}/{id}`, path: filterPath },
  ...["keywords", "statuses"].flatMap((part) => [
    {
      call: `GET ${FILTER}/{filter_id}/${part}`,
      path: (answers) => `${filterPath(answers)}/${part}`,
    },
    { call: `GET ${FILTER}/${part}/{id}`, path: filterPartPath(part) },
  ]),
  {
    call: `PUT ${FILTER}/keywords/{id}`,
    path: filterPartPath("keywords"),
    init: { ...json({ keyword: "hi" }), method: "PUT" },
  },
  {
    call: `PUT ${FILTER}/{id}`,
    path: filterPath,
    init: { ...json({ title: "Some posts" }), method: "PUT" },
  },
  ...["keywords", "statuses"].map((part) => ({
    call: `DELETE ${FILTER}/${part}/{id}`,
    path: filterPartPath(part),
    init: { method: "DELETE" },
  })),
  {
    call: `DELETE ${FILTER}/{id}`,
    path: filterPath,
    init: { method: "DELETE" },
  },
  get("GET /api/v1/scheduled_statuses"),
  get("GET /api/v1/scheduled_statuses/{id}", "/api/v1/scheduled_statuses/1"),
  {
    call: "PUT /api/v1/scheduled_statuses/{id}",
    path: "/api/v1/scheduled_statuses/1",
    init: {
      ...json({ scheduled_at: "2030-01-01T00:00:00.000Z" }),
      method: "PUT",
    },
  },
  {
    call: "DELETE /api/v1/scheduled_statuses/{id}",
    path: "/api/v1/scheduled_statuses/1",
    init: { method: "DELETE" },
  },
  get("GET /api/v1/lists"),
  { call: "POST /api/v1/lists", path: "/api/v1/lists", init: json(list) },
  get("GET /api/v1/lists/{id}", "/api/v1/lists/1"),
  {
    call: "PUT /api/v1/lists/{id}",
    path: "/api/v1/lists/1",
    init: { ...json({ title: "Family" }), method: "PUT" },
  },
  {
    call: "DELETE /api/v1/lists/{id}",
    path: "/api/v1/lists/1",
    init: { method: "DELETE" },
  },
  get("GET /api/v1/lists/{id}/accounts", "/api/v1/lists/1/accounts"),
  ...["POST", "DELETE"].map((method) => ({
    call: `${method} /api/v1/lists/{id}/accounts`,
    path: "/api/v1/lists/1/accounts",
    init: { ...json({ account_ids: [REMOTE_ACCOUNT_ID] }), method },
  })),
  get("GET /api/v1/timelines/list/{list_id}", "/api/v1/timelines/list/1"),
  get(
    "GET /api/v1/accounts/{id}/lists",
    `/api/v1/accounts/${REMOTE_ACCOUNT_ID}/lists`,
  ),
  get(
    "GET /api/v1/accounts/{account_id}/collections",
    "/api/v1/accounts/1/collections",
  ),
  get(
    "GET /api/v1/accounts/{account_id}/in_collections",
    "/api/v1/accounts/1/in_collections",
  ),
  get("GET /api/v1/collections/{id}", "/api/v1/collections/1"),
  {
    call: "POST /api/v1/collections",
    path: "/api/v1/collections",
    init: json({ name: "Bakers", account_ids: [REMOTE_ACCOUNT_ID] }),
  },
  {
    call: "PATCH /api/v1/collections/{id}",
    path: "/api/v1/collections/1",
    init: { ...json({ name: "Bakers" }), method: "PATCH" },
  },
  {
    call: "DELETE /api/v1/collections/{id}",
    path: "/api/v1/collections/1",
    init: { method: "DELETE" },
  },
  {
    call: "POST /api/v1/collections/{collection_id}/items",
    path: "/api/v1/collections/1/items",
    init: json({ account_id: REMOTE_ACCOUNT_ID }),
  },
  {
    call: "DELETE /api/v1/collections/{collection_id}/items/{id}",
    path: `/api/v1/collections/1/items/${REMOTE_ACCOUNT_ID}`,
    init: { method: "DELETE" },
  },
  {
    call: "POST /api/v1/collections/{collection_id}/items/{id}/revoke",
    path: "/api/v1/collections/c_1/items/1/revoke",
    init: { method: "POST" },
  },
  get("GET /api/v1/custom_emojis"),
  get("GET /api/v1/announcements"),
  get("GET /api/v1/conversations"),
  {
    call: "POST /api/v1/conversations/{id}/read",
    path: "/api/v1/conversations/1/read",
    init: { method: "POST" },
  },
  {
    call: "DELETE /api/v1/conversations/{id}",
    path: "/api/v1/conversations/1",
    init: { method: "DELETE" },
  },
  get("GET /api/v1/timelines/direct"),
  get("GET /api/v1/favourites"),
  get("GET /api/v1/bookmarks"),
  { ...get("GET /api/v1/preferences"), fixed: true },
  get("GET /api/v1/suggestions"),
  get("GET /api/v2/suggestions"),
  get("GET /api/v1/trends/links"),
  get("GET /api/v1/trends/statuses"),
  get("GET /api/v1/trends/tags"),
  // In this order: a token has one subscription, and DELETE removes it.
  {
    call: "POST /api/v1/push/subscription",
    path: "/api/v1/push/subscription",
    init: json({
      subscription: { endpoint: "https://push.example/1", keys: pushKeys },
      data: { alerts: { mention: true }, policy: "all" },
    }),
  },
  get("GET /api/v1/push/subscription"),
  {
    call: "PUT /api/v1/push/subscription",
    path: "/api/v1/push/subscription",
    init: { ...json({ data: { alerts: { follow: true } } }), method: "PUT" },
  },
  {
    call: "DELETE /api/v1/push/subscription",
    path: "/api/v1/push/subscription",
    init: { method: "DELETE" },
  },
];

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });

/** Answers that are text, not JSON. The schema gives no shape for them. */
export const TEXT_ANSWERS = { "GET /api/v1/streaming/health": "OK" };

/** Shapes that the schema leaves out, or has wrong. */
export const ANSWER_SCHEMAS = {
  // The schema gives no shape, although it has the entity.
  "GET /api/v1/preferences": ref("Preferences"),
  // The schema says one V1::Filter; the documentation says a list of them.
  "GET /api/v1/filters": { type: "array", items: ref("V1Filter") },
  // The schema gives no shape; the documentation gives an example of each.
  "GET /api/v1/instance/translation_languages": {
    type: "object",
    additionalProperties: { type: "array", items: { type: "string" } },
  },
  "GET /oauth/userinfo": {
    type: "object",
    required: ["iss", "sub", "name", "preferred_username", "profile"],
    additionalProperties: { type: "string", format: "uri" },
    properties: {
      name: { type: "string" },
      preferred_username: { type: "string" },
    },
  },
  // The schema gives no shape. Mastodon answers an empty object.
  "DELETE /api/v1/media/{id}": { type: "object" },
  "DELETE /api/v1/conversations/{id}": { type: "object", maxProperties: 0 },
  "DELETE /api/v1/lists/{id}": { type: "object", maxProperties: 0 },
  "DELETE /api/v1/collections/{id}": { type: "object", maxProperties: 0 },
  "DELETE /api/v1/collections/{collection_id}/items/{id}": {
    type: "object",
    maxProperties: 0,
  },
  "POST /api/v1/collections/{collection_id}/items/{id}/revoke": {
    type: "object",
    maxProperties: 0,
  },
  "POST /api/v1/domain_blocks": { type: "object", maxProperties: 0 },
  "DELETE /api/v1/domain_blocks": { type: "object", maxProperties: 0 },
  "POST /api/v1/lists/{id}/accounts": { type: "object", maxProperties: 0 },
  "DELETE /api/v1/lists/{id}/accounts": { type: "object", maxProperties: 0 },
  "DELETE /api/v1/featured_tags/{id}": { type: "object", maxProperties: 0 },
  "DELETE /api/v1/scheduled_statuses/{id}": {
    type: "object",
    maxProperties: 0,
  },
  // The schema also permits a ScheduledStatus, which no sample asks for here:
  // the samples of `scheduled_statuses` have its shape.
  "POST /api/v1/statuses": ref("Status"),
  // The schema gives no shape; the documentation says an empty object.
  "DELETE /api/v1/push/subscription": { type: "object", maxProperties: 0 },
  "POST /api/v1/notifications/{id}/dismiss": {
    type: "object",
    maxProperties: 0,
  },
  "POST /api/v1/notifications/clear": { type: "object", maxProperties: 0 },
  ...Object.fromEntries(
    ["accept", "dismiss", "{id}/accept", "{id}/dismiss"].map((call) => [
      `POST /api/v1/notifications/requests/${call}`,
      { type: "object", maxProperties: 0 },
    ]),
  ),
  "POST /api/v2/notifications/{group_key}/dismiss": {
    type: "object",
    maxProperties: 0,
  },
  "DELETE /api/v1/filters/{id}": { type: "object", maxProperties: 0 },
  [`DELETE ${FILTER}/{id}`]: { type: "object", maxProperties: 0 },
  [`DELETE ${FILTER}/keywords/{id}`]: { type: "object", maxProperties: 0 },
  [`DELETE ${FILTER}/statuses/{id}`]: { type: "object", maxProperties: 0 },
};

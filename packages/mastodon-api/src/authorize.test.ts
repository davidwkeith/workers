import { beforeEach, describe, expect, it } from "vitest";

import type { BackendEntry, MastodonBackend } from "./backend.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

/** Each route that needs a scope, and the granular scope in Mastodon's docs. */
const SCOPED: readonly (readonly [string, string])[] = [
  ["/api/v1/accounts/verify_credentials", "read:accounts"],
  ["/api/v1/profile", "read:accounts"],
  ["/api/v1/accounts/1", "read:accounts"],
  ["/api/v1/accounts/1/statuses", "read:statuses"],
  ["/api/v1/accounts/1/followers", "read:accounts"],
  ["/api/v1/accounts/1/following", "read:accounts"],
  ["/api/v1/accounts/relationships", "read:follows"],
  ["/api/v1/accounts/search?q=a", "read:accounts"],
  ["/api/v1/accounts/lookup?acct=owner", "read:accounts"],
  ["/api/v1/accounts/familiar_followers", "read:follows"],
  ["/api/v2/search?q=a", "read:search"],
  ["/api/v1/timelines/home", "read:statuses"],
  ["/api/v1/timelines/public", "read:statuses"],
  ["/api/v1/timelines/tag/web", "read:statuses"],
  ["/api/v1/timelines/link?url=https://a.example/", "read:statuses"],
  ["/api/v1/followed_tags", "read:follows"],
  ["/api/v1/endorsements", "read:accounts"],
  ["/api/v1/featured_tags", "read:accounts"],
  ["/api/v1/featured_tags/suggestions", "read:accounts"],
  ["/api/v1/statuses?id[]=1", "read:statuses"],
  ["/api/v1/statuses/1", "read:statuses"],
  ["/api/v1/statuses/1/favourited_by", "read:statuses"],
  ["/api/v1/statuses/1/reblogged_by", "read:statuses"],
  ["/api/v1/statuses/1/context", "read:statuses"],
  ["/api/v1/statuses/1/source", "read:statuses"],
  ["/api/v1/statuses/1/history", "read:statuses"],
  ["/api/v1/statuses/1/quotes", "read:statuses"],
  ["/api/v1/polls/1", "read:statuses"],
  ["/api/v1/scheduled_statuses", "read:statuses"],
  ["/api/v1/scheduled_statuses/1", "read:statuses"],
  ["/api/v1/notifications", "read:notifications"],
  ["/api/v2/notifications", "read:notifications"],
  ["/api/v1/notifications/1", "read:notifications"],
  ["/api/v1/notifications/unread_count", "read:notifications"],
  ["/api/v2/notifications/policy", "read:notifications"],
  ["/api/v1/notifications/requests", "read:notifications"],
  ["/api/v1/notifications/requests/1", "read:notifications"],
  ["/api/v1/notifications/requests/merged", "read:notifications"],
  ["/api/v2/notifications/unread_count", "read:notifications"],
  ["/api/v2/notifications/follow-1", "read:notifications"],
  ["/api/v1/markers", "read:statuses"],
  ["/api/v1/follow_requests", "read:follows"],
  ["/api/v1/favourites", "read:favourites"],
  ["/api/v1/bookmarks", "read:bookmarks"],
  ["/api/v1/blocks", "read:blocks"],
  ["/api/v1/mutes", "read:mutes"],
  ["/api/v1/domain_blocks", "read:blocks"],
  ["/api/v1/filters", "read:filters"],
  ["/api/v2/filters", "read:filters"],
  ["/api/v1/lists", "read:lists"],
  ["/api/v1/lists/1", "read:lists"],
  ["/api/v1/lists/1/accounts", "read:lists"],
  ["/api/v1/timelines/list/1", "read:lists"],
  ["/api/v1/accounts/1/lists", "read:lists"],
  ["/api/v1/accounts/1/in_collections", "read:collections"],
  ["/api/v1/conversations", "read:statuses"],
  ["/api/v1/timelines/direct", "read:statuses"],
  ["/api/v1/preferences", "read:accounts"],
  ["/api/v1/suggestions", "read:accounts"],
  ["/api/v2/suggestions", "read:accounts"],
];

const noPolicy = async () => ({
  policy: {
    notFollowing: "accept",
    notFollowers: "accept",
    newAccounts: "accept",
    privateMentions: "accept",
    limitedAccounts: "accept",
  } as const,
  pendingRequests: 0,
  pendingNotifications: 0,
});

const like = (id: string): BackendEntry => ({
  id,
  activity: { type: "Like", actor: "https://remote.example/users/alice" },
  receivedAt: 0,
  objectType: null,
  relayedBy: null,
});

/** Holds one post with a poll and one like, and finds nothing. */
const backend: MastodonBackend = {
  account: async () => ({
    counts: { followers: 0, following: 0, statuses: 0 },
  }),
  timeline: async () => ({ entries: [] }),
  notifications: async () => ({ entries: [] }),
  notification: async (id) => like(id),
  unreadNotifications: async () => 1,
  notificationFilter: {
    policy: noPolicy,
    setPolicy: noPolicy,
    requests: async () => ({ entries: [] }),
    request: async (id) => ({
      id,
      profile: { actor: "https://remote.example/users/alice" },
      count: 1,
      firstAt: 0,
      lastAt: 0,
    }),
    answer: async () => 0,
  },
  notificationGroup: async (key) => ({
    key,
    count: 1,
    latest: like("1"),
    pageMinId: "1",
    accounts: [],
  }),
  unreadNotificationGroups: async () => 1,
  entry: async (id) => ({
    id,
    activity: {
      type: "Create",
      actor: "https://remote.example/users/alice",
      object: {
        type: "Question",
        content: "<p>for followers</p>",
        oneOf: [{ type: "Note", name: "a" }],
      },
    },
    receivedAt: 0,
    objectType: "Note",
    relayedBy: null,
  }),
  statusSource: async () => ({ text: "", spoilerText: "" }),
  statusHistory: async () => [],
  quotes: async () => ({ entries: [] }),
  search: async () => ({ accounts: [], statuses: [] }),
  lists: {
    all: async () => [],
    get: async (id) => ({
      id,
      title: "Friends",
      repliesPolicy: "list",
      exclusive: false,
    }),
    members: async () => ({ entries: [] }),
    timeline: async () => ({ entries: [] }),
    create: async (settings) => ({ id: "1", ...settings }),
    update: async () => null,
    delete: async () => {},
    add: async () => null,
    remove: async () => {},
  },
  scheduled: {
    create: async () => ({ refused: 422, message: "" }),
    page: async () => ({ entries: [] }),
    get: async (id) => ({ id, scheduledAt: 0, input: { status: "later" } }),
    reschedule: async () => null,
    cancel: async () => null,
  },
};

function send(
  path: string,
  token: string | null,
  init: RequestInit = {},
): Promise<Response> {
  return api({ ...testConfig, backend })(
    new Request(`https://owner.example${path}`, {
      ...init,
      headers: token === null ? {} : { authorization: `Bearer ${token}` },
    }),
  );
}

const ownerToken = (scopes: string): Promise<string> =>
  obtainAccessToken("authorization_code", scopes);

describe("the scope of a read route", () => {
  beforeEach(resetDb);

  it.each(SCOPED)("GET %s needs %s", async (path, scope) => {
    // All that the owner approved, except this one scope.
    const others = [...new Set(SCOPED.map(([, other]) => other))].filter(
      (other) => other !== scope,
    );
    for (const missing of ["push", "write", others.join(" ")]) {
      const refused = await send(path, await ownerToken(missing));
      expect(refused.status, missing).toBe(403);
      expect(await refused.json()).toEqual({
        error: "This action is outside the authorized scopes",
      });
    }
    for (const granted of [scope, "read", "read write follow push"]) {
      const res = await send(path, await ownerToken(granted));
      expect(res.status, granted).toBe(200);
    }
    expect((await send(path, null)).status).toBe(401);
  });

  it.each([
    "/api/v1/accounts/relationships",
    "/api/v1/accounts/familiar_followers",
    "/api/v1/follow_requests",
    "/api/v1/blocks",
    "/api/v1/mutes",
    "/api/v1/domain_blocks",
  ])("GET %s accepts Mastodon's older follow scope", async (path) => {
    expect((await send(path, await ownerToken("follow"))).status).toBe(200);
  });

  it("opens only who the owner is to the profile scope", async () => {
    const token = await ownerToken("profile");
    for (const [path] of SCOPED) {
      expect((await send(path, token)).status, path).toBe(
        ["/api/v1/accounts/verify_credentials", "/api/v1/profile"].includes(
          path,
        )
          ? 200
          : 403,
      );
    }
    // Not in `SCOPED`, because `read` does not cover `profile`.
    expect((await send("/oauth/userinfo", token)).status).toBe(200);
    const others = await ownerToken("read write follow push");
    expect((await send("/oauth/userinfo", others)).status).toBe(403);
  });

  it.each([
    "/api/v1/apps/verify_credentials",
    "/api/v1/accounts/1/featured_tags",
    "/api/v1/announcements",
  ])("GET %s needs a token but no scope, as in Mastodon", async (path) => {
    expect((await send(path, await ownerToken("push"))).status).toBe(200);
    expect((await send(path, null)).status).toBe(401);
  });

  it("checks the scope before the owner, as Mastodon does", async () => {
    const path = "/api/v1/timelines/home";
    const appToken = (scopes: string) =>
      obtainAccessToken("client_credentials", scopes);
    expect((await send(path, await appToken("push"))).status).toBe(403);
    expect((await send(path, await appToken("read"))).status).toBe(422);
  });

  it("needs write:statuses to save a read position", async () => {
    const save = async (scopes: string): Promise<number> =>
      (
        await send("/api/v1/markers", await ownerToken(scopes), {
          method: "POST",
          body: new URLSearchParams({ "home[last_read_id]": "101" }),
        })
      ).status;
    expect(await save("read push")).toBe(403);
    expect(await save("write:favourites")).toBe(403);
    expect(await save("write:statuses")).toBe(200);
    expect(await save("write")).toBe(200);
  });
});

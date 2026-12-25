import { describe, expect, it } from "vitest";

import type {
  BackendActorProfile,
  BackendEntry,
  BackendNotificationGroup,
  MastodonBackend,
} from "./backend.js";
import { encodeRemoteAccountId } from "./entities.js";
import { encodeSnowflake } from "./snowflake.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

/**
 * The routes for grouped notifications, with a backend that makes the groups.
 * What a backend without them gives is in `notifications.test.ts`.
 */

const AT = 1_753_000_000_000;
const ALICE = "https://remote.example/users/alice";
const BOB = "https://remote.example/users/bob";
const post = "https://owner.example/users/owner/outbox/1";
const postId = encodeSnowflake(AT, 1, 1);
const alice: BackendActorProfile = { actor: ALICE, name: "Alice" };
const bob: BackendActorProfile = { actor: BOB };

const entry = (seq: number, type: string, actor: string): BackendEntry => ({
  id: encodeSnowflake(AT + seq, seq),
  receivedAt: AT + seq,
  objectType: null,
  relayedBy: null,
  activity: { type, actor, object: post },
  actorProfiles: { [ALICE]: alice },
  ...(type === "Follow"
    ? {}
    : {
        boost: {
          id: postId,
          authorIri: "https://owner.example/users/owner",
          authorIsOwner: true,
          object: { id: post, type: "Note", content: "<p>My post</p>" },
        },
      }),
});

const likes: BackendNotificationGroup = {
  key: `favourite-${postId}-40578`,
  count: 12,
  latest: entry(9, "Like", BOB),
  pageMinId: encodeSnowflake(AT + 5, 5),
  accounts: [bob, alice],
};
const boosts: BackendNotificationGroup = {
  key: `reblog-${postId}-40578`,
  count: 1,
  latest: entry(4, "Announce", ALICE),
  pageMinId: encodeSnowflake(AT + 4, 4),
  accounts: [alice],
};

/** A site with two groups, which records what the routes ask. */
async function site(
  scopes?: string,
  overrides: Partial<Parameters<typeof api>[0]> = {},
) {
  await resetDb();
  const token = await obtainAccessToken("authorization_code", scopes);
  const calls: unknown[][] = [];
  const record =
    <A extends unknown[], R>(name: string, answer: (...args: A) => R) =>
    async (...args: A) => {
      calls.push([name, ...args]);
      return answer(...args);
    };
  const byKey = (key: string) =>
    [likes, boosts].find((group) => group.key === key) ?? null;
  const backend: MastodonBackend = {
    account: async () => ({
      counts: { followers: 0, following: 0, statuses: 0 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async () => null,
    notificationGroups: record("list", () => ({
      entries: [likes, boosts],
      firstCursor: likes.latest.id,
      lastCursor: "77",
    })),
    notificationGroup: record("one", byKey),
    notificationGroupAccounts: record("accounts", (key: string) =>
      byKey(key)
        ? { entries: [bob, alice], firstCursor: "9", lastCursor: "5" }
        : null,
    ),
    unreadNotificationGroups: record("count", () => 2),
    dismissNotificationGroup: record("dismiss", () => undefined),
  };
  const send = (method: string, path: string, body?: BodyInit) =>
    api({ ...testConfig, allowWrites: true, backend, ...overrides })(
      new Request(`https://owner.example/api/${path}`, {
        method,
        headers: { authorization: `Bearer ${token}` },
        body,
      }),
    );
  return { calls, send };
}

describe("GET /api/v2/notifications, with groups", () => {
  it("gives the groups, and each account and status once", async () => {
    const { send } = await site();
    const response = await send("GET", "v2/notifications");
    expect(response.status).toBe(200);
    const text = await response.text();
    // A number with every digit: JSON.parse would round it.
    expect(text).toContain(`"most_recent_notification_id":${likes.latest.id},`);
    const body = JSON.parse(text) as Record<string, Record<string, unknown>[]>;
    expect(body["notification_groups"]).toMatchObject([
      {
        group_key: likes.key,
        notifications_count: 12,
        type: "favourite",
        page_min_id: likes.pageMinId,
        page_max_id: likes.latest.id,
        latest_page_notification_at: new Date(AT + 9).toISOString(),
        sample_account_ids: [BOB, ALICE].map(encodeRemoteAccountId),
        status_id: postId,
      },
      {
        group_key: boosts.key,
        notifications_count: 1,
        type: "reblog",
        sample_account_ids: [encodeRemoteAccountId(ALICE)],
        status_id: postId,
      },
    ]);
    expect(body["accounts"]).toMatchObject([
      { acct: "bob@remote.example" },
      { acct: "alice@remote.example", display_name: "Alice" },
    ]);
    expect(body["statuses"]).toMatchObject([{ id: postId }]);
    // The cursors are the backend's: it can read further than it shows.
    const link = response.headers.get("link");
    expect(link).toContain("max_id=77>");
    expect(link).toContain(`min_id=${likes.latest.id}>`);
  });

  it("marks the posts that match a filter", async () => {
    const { send } = await site();
    const filter = new URLSearchParams({
      title: "Mine",
      "context[]": "notifications",
      "keywords_attributes[][keyword]": "post",
    });
    expect((await send("POST", "v2/filters", filter)).status).toBe(200);
    const response = await send("GET", "v2/notifications");
    const { statuses } = (await response.json()) as { statuses: unknown[] };
    expect(statuses).toMatchObject([
      { id: postId, filtered: [{ keyword_matches: ["post"] }] },
    ]);
  });

  it("passes on what the app asks for", async () => {
    const { send, calls } = await site();
    await send("GET", "v2/notifications");
    await send(
      "GET",
      `v2/notifications?limit=500&max_id=9&since_id=1&types[]=follow&types[]=reblog&exclude_types[]=follow&account_id=${encodeRemoteAccountId(BOB)}&grouped_types[]=mention&grouped_types[]=reblog`,
    );
    await send("GET", "v2/notifications?grouped_types[]=mention&min_id=3");
    expect(calls).toEqual([
      ["list", { limit: 40 }],
      [
        "list",
        {
          limit: 80,
          maxId: "9",
          sinceId: "1",
          types: ["reblog"],
          actor: BOB,
          includeFiltered: true,
          groupedTypes: ["reblog"],
        },
      ],
      ["list", { limit: 40, minId: "3", groupedTypes: [] }],
    ]);
  });

  it("asks for nothing when no notification can match", async () => {
    const { send, calls } = await site();
    for (const query of ["types[]=poll", "account_id=1", "account_id=x"]) {
      const response = await send("GET", `v2/notifications?${query}`);
      expect(await response.json(), query).toEqual({
        accounts: [],
        statuses: [],
        notification_groups: [],
      });
    }
    expect(calls).toEqual([]);
  });
});

describe("one group", () => {
  it("has the same shape as the list", async () => {
    const { send, calls } = await site();
    const response = await send("GET", `v2/notifications/${likes.key}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      accounts: [{}, {}],
      statuses: [{ id: postId }],
      notification_groups: [{ group_key: likes.key, notifications_count: 12 }],
    });
    expect(calls).toEqual([["one", likes.key]]);
    expect((await send("GET", "v2/notifications/no-such")).status).toBe(404);
  });

  it("lists its accounts, page by page", async () => {
    const { send, calls } = await site();
    const path = `v2/notifications/${likes.key}/accounts`;
    const response = await send("GET", `${path}?limit=2&max_id=20`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject([
      { acct: "bob@remote.example" },
      { acct: "alice@remote.example" },
    ]);
    expect(response.headers.get("link")).toContain("max_id=5>");
    expect(calls).toEqual([["accounts", likes.key, { limit: 2, maxId: "20" }]]);
    const missing = await send("GET", "v2/notifications/no-such/accounts");
    expect(missing.status).toBe(404);
  });

  it("is dismissed without an error for a key that is gone", async () => {
    const { send, calls } = await site();
    for (const key of [likes.key, "no-such"]) {
      const response = await send("POST", `v2/notifications/${key}/dismiss`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({});
    }
    expect(calls).toEqual([
      ["dismiss", likes.key],
      ["dismiss", "no-such"],
    ]);
  });
});

describe("GET /api/v2/notifications/unread_count", () => {
  it("counts the groups after the saved read position", async () => {
    const { send, calls } = await site();
    const count = async (query = "") =>
      (await send("GET", `v2/notifications/unread_count${query}`)).json();
    expect(await count()).toEqual({ count: 2 });
    await send(
      "POST",
      "v1/markers",
      new URLSearchParams({ "notifications[last_read_id]": "9" }),
    );
    await count("?limit=5000&types[]=follow&grouped_types[]=follow");
    expect(await count("?types[]=poll")).toEqual({ count: 0 });
    expect(calls).toEqual([
      ["count", { limit: 100 }],
      [
        "count",
        {
          limit: 1000,
          sinceId: "9",
          types: ["follow"],
          groupedTypes: ["follow"],
        },
      ],
    ]);
  });
});

describe("who can use these routes", () => {
  const accounts = `v2/notifications/${likes.key}/accounts`;
  const dismiss = `v2/notifications/${likes.key}/dismiss`;

  it("checks the scope", async () => {
    for (const [scopes, read, write] of [
      ["read:notifications", 200, 403],
      // Mastodon's documentation has this one for the accounts.
      ["write:notifications", 200, 200],
      ["read:statuses write:statuses follow push", 403, 403],
    ] as const) {
      const { send } = await site(scopes);
      expect((await send("GET", accounts)).status, scopes).toBe(read);
      expect((await send("POST", dismiss)).status, scopes).toBe(write);
    }
  });

  it("has no route to dismiss without allowWrites", async () => {
    const { send, calls } = await site(undefined, { allowWrites: false });
    expect((await send("POST", dismiss)).status).toBe(404);
    expect((await send("GET", accounts)).status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it("answers 404 when the backend has no groups", async () => {
    const { send } = await site(undefined, {
      backend: {
        account: async () => ({
          counts: { followers: 0, following: 0, statuses: 0 },
        }),
        timeline: async () => ({ entries: [] }),
        notifications: async () => ({ entries: [] }),
        entry: async () => null,
      },
    });
    for (const [method, path] of [
      ["GET", `v2/notifications/${likes.key}`],
      ["GET", accounts],
      ["GET", "v2/notifications/unread_count"],
      ["POST", dismiss],
    ] as const) {
      expect((await send(method, path)).status, path).toBe(404);
    }
    expect((await send("GET", "v2/notifications")).status).toBe(200);
  });
});

import { describe, expect, it } from "vitest";

import type {
  BackendEntry,
  BackendNotificationFilter,
  BackendNotificationPolicy,
  BackendNotificationRequest,
  MastodonBackend,
} from "./backend.js";
import { encodeRemoteAccountId } from "./entities.js";
import { encodeSnowflake } from "./snowflake.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

const AT = 1_753_000_000_000;
const ALICE = "https://remote.example/users/alice";
const BOB = "https://remote.example/users/bob";
const POLICY = "v2/notifications/policy";
const REQUESTS = "v1/notifications/requests";

const mention: BackendEntry = {
  id: encodeSnowflake(AT, 2),
  receivedAt: AT,
  objectType: "Note",
  relayedBy: null,
  activity: {
    type: "Create",
    actor: ALICE,
    object: {
      id: `${ALICE}/1`,
      type: "Note",
      content: "<p>Hello</p>",
      inReplyTo: "https://owner.example/users/owner/outbox/1",
    },
  },
};
const waiting: readonly BackendNotificationRequest[] = [
  {
    id: "7",
    profile: { actor: ALICE, name: "Alice" },
    count: 3,
    firstAt: AT,
    lastAt: AT + 1000,
    post: mention,
  },
  { id: "4", profile: { actor: BOB }, count: 1, firstAt: AT, lastAt: AT },
];
const start: BackendNotificationPolicy = {
  notFollowing: "filter",
  notFollowers: "accept",
  newAccounts: "accept",
  privateMentions: "drop",
  limitedAccounts: "accept",
};

/** A site with two requests, which records what the routes ask. */
async function site(
  overrides: Partial<Parameters<typeof api>[0]> = {},
  scopes?: string,
) {
  await resetDb();
  const token = await obtainAccessToken("authorization_code", scopes);
  const calls: unknown[][] = [];
  let policy = start;
  const state = () => ({ policy, pendingRequests: 2, pendingNotifications: 4 });
  const notificationFilter: BackendNotificationFilter = {
    policy: async () => state(),
    setPolicy: async (change) => {
      calls.push(["setPolicy", change]);
      policy = { ...policy, ...change };
      return state();
    },
    requests: async (query) => {
      calls.push(["requests", query]);
      return { entries: waiting, firstCursor: "7", lastCursor: "4" };
    },
    request: async (id) => waiting.find((each) => each.id === id) ?? null,
    answer: async (ids, answer) => {
      calls.push([answer, ...ids]);
      return waiting.filter(({ id }) => ids.includes(id)).length;
    },
  };
  const backend: MastodonBackend = {
    account: async () => ({
      counts: { followers: 0, following: 0, statuses: 0 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async (query) => {
      calls.push(["list", query]);
      return { entries: [mention] };
    },
    entry: async () => null,
    notificationFilter,
  };
  const send = (method: string, path: string, body?: unknown) =>
    api({ ...testConfig, allowWrites: true, backend, ...overrides })(
      new Request(`https://owner.example/api/${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body && !(body instanceof URLSearchParams)
            ? { "content-type": "application/json" }
            : {}),
        },
        body:
          body === undefined || body instanceof URLSearchParams
            ? body
            : JSON.stringify(body),
      }),
    );
  return { calls, send, backend };
}

describe("the notification policy", () => {
  it("is read, and changed with what the app names", async () => {
    const { calls, send } = await site();
    const before = {
      for_not_following: "filter",
      for_not_followers: "accept",
      for_new_accounts: "accept",
      for_private_mentions: "drop",
      for_limited_accounts: "accept",
      summary: { pending_requests_count: 2, pending_notifications_count: 4 },
    };
    expect(await (await send("GET", POLICY)).json()).toEqual(before);

    const form = new URLSearchParams({ for_new_accounts: "drop" });
    const changed = await send("PATCH", POLICY, form);
    expect(await changed.json()).toEqual({
      ...before,
      for_new_accounts: "drop",
    });
    // Ice Cubes sends the whole entity.
    const put = await send("PUT", POLICY, {
      ...before,
      for_not_followers: "filter",
    });
    expect(await put.json()).toEqual({
      ...before,
      for_not_followers: "filter",
    });
    expect(calls[0]).toEqual(["setPolicy", { newAccounts: "drop" }]);
  });

  it("refuses an unknown value, and changes nothing", async () => {
    const { calls, send } = await site();
    const response = await send("PATCH", POLICY, {
      for_new_accounts: "drop",
      for_not_following: "maybe",
    });
    expect(response.status).toBe(422);
    expect(calls).toEqual([]);
  });

  it("shows everything for a backend that has none", async () => {
    const { backend } = await site();
    const { send } = await site({
      backend: { ...backend, notificationFilter: undefined },
    });
    expect(await (await send("GET", POLICY)).json()).toMatchObject({
      for_not_following: "accept",
      summary: { pending_requests_count: 0 },
    });
    expect(await (await send("GET", REQUESTS)).json()).toEqual([]);
    for (const [method, path] of [
      ["GET", `${REQUESTS}/7`],
      ["PATCH", POLICY],
      ["POST", `${REQUESTS}/accept`],
    ] as const) {
      expect((await send(method, path)).status).toBe(404);
    }
  });
});

describe("the requests of accounts", () => {
  it("lists them, with the count as a text", async () => {
    const { calls, send } = await site();
    const response = await send("GET", `${REQUESTS}?limit=2&max_id=9`);
    expect(await response.json()).toMatchObject([
      {
        id: "7",
        created_at: new Date(AT).toISOString(),
        updated_at: new Date(AT + 1000).toISOString(),
        notifications_count: "3",
        account: { id: encodeRemoteAccountId(ALICE), display_name: "Alice" },
        last_status: { id: mention.id, content: "<p>Hello</p>" },
      },
      { id: "4", notifications_count: "1", last_status: null },
    ]);
    expect(calls).toMatchObject([["requests", { limit: 2, maxId: "9" }]]);
    const link = response.headers.get("link");
    expect(link).toContain("max_id=4");
    expect(link).toContain("min_id=7");
  });

  it("gives one of them, and says that nothing is still to merge", async () => {
    const { send } = await site();
    const one = await send("GET", `${REQUESTS}/7`);
    expect(await one.json()).toMatchObject({ id: "7" });
    expect((await send("GET", `${REQUESTS}/8`)).status).toBe(404);
    const merged = await send("GET", `${REQUESTS}/merged`);
    expect(await merged.json()).toEqual({ merged: true });
  });

  it("answers one, or all that the app names", async () => {
    const { calls, send } = await site();
    const one = await send("POST", `${REQUESTS}/7/accept`);
    expect([one.status, await one.json()]).toEqual([200, {}]);
    expect((await send("POST", `${REQUESTS}/8/dismiss`)).status).toBe(404);

    // Ice Cubes sends the ids in the query, others in the body.
    const inQuery = `${REQUESTS}/accept?id[]=7&id[]=8&id[]=7`;
    const form = new URLSearchParams([
      ["id[]", "4"],
      ["id[]", "7"],
    ]);
    for (const [path, body] of [
      [inQuery, undefined],
      [`${REQUESTS}/dismiss`, form],
      [`${REQUESTS}/dismiss`, { id: ["4"] }],
      [`${REQUESTS}/dismiss`, undefined],
    ] as const) {
      const response = await send("POST", path, body);
      expect([response.status, await response.json()]).toEqual([200, {}]);
    }
    expect(calls).toEqual([
      ["accept", "7"],
      ["dismiss", "8"],
      ["accept", "7", "8"],
      ["dismiss", "4", "7"],
      ["dismiss", "4"],
    ]);
  });

  it("needs writes that are on, and the scope for them", async () => {
    const writes = [
      ["PATCH", POLICY],
      ["PUT", POLICY],
      ["POST", `${REQUESTS}/accept`],
      ["POST", `${REQUESTS}/7/dismiss`],
    ] as const;
    const closed = await site({ allowWrites: false });
    for (const [method, path] of writes) {
      expect((await closed.send(method, path)).status).toBe(404);
    }
    const reader = await site({}, "read");
    for (const [method, path] of writes) {
      expect((await reader.send(method, path)).status).toBe(403);
    }
    expect([...closed.calls, ...reader.calls]).toEqual([]);
  });
});

describe("the list of notifications", () => {
  it("has what waits, for include_filtered and for one account", async () => {
    const { calls, send } = await site();
    const alice = encodeRemoteAccountId(ALICE);
    await send("GET", "v1/notifications");
    await send("GET", "v1/notifications?include_filtered=true");
    await send("GET", "v2/notifications?include_filtered=1");
    const one = await send("GET", `v1/notifications?account_id=${alice}`);
    expect(await one.json()).toHaveLength(1);
    const asked = calls.map(([, query]) => {
      const { includeFiltered = false, actor } = query as {
        includeFiltered?: boolean;
        actor?: string;
      };
      return [includeFiltered, actor];
    });
    expect(asked).toEqual([
      [false, undefined],
      [true, undefined],
      [true, undefined],
      [true, ALICE],
    ]);
  });
});

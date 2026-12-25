import { describe, expect, it } from "vitest";

import { api, resetDb, obtainAccessToken, testConfig } from "./test-harness.js";
import type {
  BackendEntry,
  BackendNotificationQuery,
  BackendPageQuery,
  BackendUnreadQuery,
  MastodonBackend,
} from "./backend.js";
import { encodeRemoteAccountId } from "./entities.js";
import { newerThan } from "./notifications.js";
import { encodeSnowflake } from "./snowflake.js";

function fakeBackend(entries: unknown[]): MastodonBackend {
  return {
    account: async () => ({
      counts: { followers: 0, following: 0, statuses: 0 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: entries as never }),
    entry: async () => null,
  };
}

describe("GET /api/v1/notifications", () => {
  it("401s without a bearer token", async () => {
    await resetDb();
    const response = await api()(
      new Request("https://owner.example/api/v1/notifications"),
    );
    expect(response.status).toBe(401);
  });

  it("422s for an app-level (client_credentials) token", async () => {
    await resetDb();
    const token = await obtainAccessToken("client_credentials");
    const response = await api()(
      new Request("https://owner.example/api/v1/notifications", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(422);
  });

  it("maps Like and Follow rows to notifications, dropping unmapped rows", async () => {
    await resetDb();
    const token = await obtainAccessToken();
    const like = {
      id: encodeSnowflake(1_753_000_000_010, 1),
      receivedAt: 1_753_000_000_010,
      objectType: null,
      relayedBy: null,
      activity: {
        type: "Like",
        actor: "https://remote.example/users/carol",
        object: "https://owner.example/users/owner/outbox/1",
      },
    };
    const follow = {
      id: encodeSnowflake(1_753_000_000_011, 1),
      receivedAt: 1_753_000_000_011,
      objectType: null,
      relayedBy: null,
      activity: {
        type: "Follow",
        actor: "https://remote.example/users/dave",
        object: "https://owner.example/users/owner",
      },
    };
    // A row that notificationEntity maps to null (an activity type with no
    // notification shape) must not leak a `null` entry into the response.
    const unmapped = {
      id: encodeSnowflake(1_753_000_000_012, 1),
      receivedAt: 1_753_000_000_012,
      objectType: null,
      relayedBy: null,
      activity: {
        type: "Block",
        actor: "https://remote.example/users/eve",
        object: "https://owner.example/users/owner",
      },
    };
    const cfg = {
      ...testConfig,
      backend: fakeBackend([like, follow, unmapped]),
    };
    const response = await api(cfg)(
      new Request("https://owner.example/api/v1/notifications", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      type: string;
      status: unknown;
      account: { acct: string };
    }[];
    expect(body.map((n) => n.type)).toEqual(["favourite", "follow"]);
    expect(body[1]?.status).toBeNull();
    expect(body[1]?.account.acct).toBe("dave@remote.example");
    expect(body.every((n) => n !== null)).toBe(true);
  });

  it("resolves in_reply_to_account_id to the real owner id for a reply to the owner's post (handler wires ownerAccount)", async () => {
    await resetDb();
    const token = await obtainAccessToken();
    // A mention notification: a remote reply whose inReplyTo targets the
    // owner's own post, resolved by the backend to a local (source-1) row.
    const reply = {
      id: encodeSnowflake(1_753_000_000_030, 1),
      receivedAt: 1_753_000_000_030,
      objectType: "Note",
      relayedBy: null,
      activity: {
        type: "Create",
        actor: "https://remote.example/users/carol",
        object: {
          id: "https://remote.example/objects/reply",
          type: "Note",
          content: "<p>nice</p>",
          // Must start with baseUrl to classify as a mention.
          inReplyTo: "https://owner.example/users/owner/posts/1",
        },
      },
      inReplyTo: {
        id: encodeSnowflake(1_753_000_000_001, 1, 1),
        authorIri: "https://owner.example/users/owner",
        authorIsOwner: true,
      },
    };
    const cfg = { ...testConfig, backend: fakeBackend([reply]) };
    const response = await api(cfg)(
      new Request("https://owner.example/api/v1/notifications", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      type: string;
      status: { in_reply_to_id: string; in_reply_to_account_id: string };
    }[];
    expect(body).toHaveLength(1);
    expect(body[0]?.type).toBe("mention");
    // The regression the review flagged: without the handler wiring
    // ownerAccount, this fell through to a synthesized `r_...` id.
    expect(body[0]?.status.in_reply_to_account_id).toBe("1");
    expect(body[0]?.status.in_reply_to_id).toBe(
      encodeSnowflake(1_753_000_000_001, 1, 1),
    );
  });

  it("maps a FEP-1b12 Join row to a follow notification", async () => {
    await resetDb();
    const token = await obtainAccessToken();
    const join = {
      id: encodeSnowflake(1_753_000_000_013, 1),
      receivedAt: 1_753_000_000_013,
      objectType: null,
      relayedBy: null,
      activity: {
        type: "Join",
        actor: "https://remote.example/users/erin",
        object: "https://owner.example/users/owner",
      },
    };
    const cfg = { ...testConfig, backend: fakeBackend([join]) };
    const response = await api(cfg)(
      new Request("https://owner.example/api/v1/notifications", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { type: string }[];
    expect(body.map((n) => n.type)).toEqual(["follow"]);
  });

  it("returns a Link header when the page has real entries", async () => {
    await resetDb();
    const token = await obtainAccessToken();
    const like = {
      id: encodeSnowflake(1_753_000_000_020, 1),
      receivedAt: 1_753_000_000_020,
      objectType: null,
      relayedBy: null,
      activity: {
        type: "Like",
        actor: "https://remote.example/users/carol",
        object: "https://owner.example/users/owner/outbox/1",
      },
    };
    const cfg = { ...testConfig, backend: fakeBackend([like]) };
    const response = await api(cfg)(
      new Request("https://owner.example/api/v1/notifications", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("link")).toContain('rel="next"');
  });

  it("returns an empty array with no Link header when there are no entries", async () => {
    await resetDb();
    const token = await obtainAccessToken();
    const cfg = { ...testConfig, backend: fakeBackend([]) };
    const response = await api(cfg)(
      new Request("https://owner.example/api/v1/notifications", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as unknown[];
    expect(body).toHaveLength(0);
    expect(response.headers.get("link")).toBeNull();
  });

  it("shows only mentions for the exclude_types[] that the Mentions list of Ice Cubes sends", async () => {
    await resetDb();
    const token = await obtainAccessToken();
    const row = (n: number, activity: Record<string, unknown>) => ({
      id: encodeSnowflake(1_753_000_000_000 + n, n),
      receivedAt: 1_753_000_000_000 + n,
      objectType: null,
      relayedBy: null,
      activity: { actor: `https://remote.example/users/u${n}`, ...activity },
    });
    const owner = "https://owner.example/users/owner";
    const all = [
      row(4, { type: "Follow", object: owner }),
      row(3, {
        type: "Create",
        object: {
          id: "https://remote.example/objects/3",
          type: "Note",
          content: "<p>@owner hello</p>",
          tag: [{ type: "Mention", href: owner, name: "@owner@owner.example" }],
        },
      }),
      row(2, { type: "Like", object: `${owner}/outbox/1` }),
      row(1, {
        type: "Create",
        object: {
          id: "https://remote.example/objects/1",
          type: "Note",
          tag: [
            {
              type: "Mention",
              href: "https://remote.example/users/dana",
              name: "@dana",
            },
          ],
        },
      }),
    ];
    const queries: BackendNotificationQuery[] = [];
    const cfg = {
      ...testConfig,
      backend: {
        ...fakeBackend([]),
        // Pays no attention to `types`, as an older backend.
        notifications: async (query: BackendNotificationQuery) => {
          queries.push(query);
          return { entries: all };
        },
      },
    };
    const list = async (query: string) => {
      const response = await api(cfg)(
        new Request(`https://owner.example/api/v1/notifications?${query}`, {
          headers: { authorization: `Bearer ${token}` },
        }),
      );
      expect(response.status).toBe(200);
      return (await response.json()) as {
        type: string;
        account: { id: string };
        status: { uri: string } | null;
      }[];
    };
    const excluded = ["follow", "follow_request", "reblog", "status"]
      .concat(["favourite", "poll", "update", "quote", "quoted_update"])
      .map((type) => `exclude_types[]=${type}`)
      .join("&");
    const mentions = await list(`limit=30&${excluded}`);
    expect(mentions.map((n) => [n.type, n.status?.uri])).toEqual([
      ["mention", "https://remote.example/objects/3"],
    ]);
    expect(queries[0]?.types).toEqual(["mention"]);

    expect((await list("types[]=follow")).map((n) => n.type)).toEqual([
      "follow",
    ]);
    const { id } = mentions[0]!.account;
    expect(await list(`account_id=${id}`)).toHaveLength(1);
    // No type is left, so the backend is not asked.
    const asked = queries.length;
    expect(await list("types[]=poll")).toEqual([]);
    expect(queries).toHaveLength(asked);
    expect(await list("")).toHaveLength(3);
  });

  it("clamps limit to the configured max", async () => {
    await resetDb();
    const token = await obtainAccessToken();
    let capturedLimit: number | undefined;
    const backend: MastodonBackend = {
      account: async () => ({
        counts: { followers: 0, following: 0, statuses: 0 },
      }),
      timeline: async () => ({ entries: [] }),
      notifications: async (query) => {
        capturedLimit = query.limit;
        return { entries: [] };
      },
      entry: async () => null,
    };
    const cfg = {
      ...testConfig,
      backend,
      pageSize: { default: 15, max: 5 },
    };
    const response = await api(cfg)(
      new Request("https://owner.example/api/v1/notifications?limit=1000", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(200);
    expect(capturedLimit).toBe(5);
  });
});

describe("a since_id that JavaScript rounded", () => {
  it("covers the id that it comes from, and no later millisecond", () => {
    const at = 1_790_000_000_123;
    // The last ones go past the numbers of an inbox row, to those of an outbox row.
    const seqs = Array.from({ length: 200 }, (_, n) =>
      n < 100 ? n : 32_568 + n,
    );
    for (const seq of seqs) {
      const id = encodeSnowflake(at, seq);
      const rounded = String(JSON.parse(id));
      const bound = BigInt(newerThan(rounded)!);
      expect(bound, id).toBeGreaterThanOrEqual(BigInt(id));
      expect(bound - BigInt(id), id).toBeLessThan(32n);
    }
    expect(
      BigInt(newerThan(String(Number(encodeSnowflake(at, 9))))!),
    ).toBeLessThan(BigInt(encodeSnowflake(at + 1, 0)));
  });

  it("changes no other bound", () => {
    for (const id of [
      undefined,
      "",
      "9",
      "9007199254740991",
      // More digits than a rounded number has.
      encodeSnowflake(1_790_000_000_123, 5),
      "x1790000000123000",
      "9".repeat(400),
    ]) {
      expect(newerThan(id)).toBe(id);
    }
  });
});

describe("GET /api/v2/notifications", () => {
  const OWNER = "https://owner.example/users/owner";
  const T0 = 1_753_000_000_000;

  /** Rows `count`..1, newest first; row `n` arrives `n` ms after T0. */
  function rows(
    count: number,
    activity: (n: number) => Record<string, unknown>,
  ): BackendEntry[] {
    return Array.from({ length: count }, (_, i) => {
      const n = count - i;
      return {
        id: encodeSnowflake(T0 + n, n),
        receivedAt: T0 + n,
        objectType: null,
        relayedBy: null,
        activity: activity(n),
      };
    });
  }

  const follow = (n: number) => ({
    type: "Follow",
    actor: `https://remote.example/users/u${n}`,
    object: OWNER,
  });
  const like = (n: number) => ({ ...follow(n), type: "Like" });
  const reply = (n: number) => ({
    ...follow(n),
    type: "Create",
    object: {
      id: `https://remote.example/objects/${n}`,
      type: "Note",
      content: "<p>nice</p>",
      inReplyTo: `${OWNER}/posts/1`,
    },
  });

  /** A backend that pages like the real one: newest first, one bound. */
  function pagingBackend(all: readonly BackendEntry[]): {
    backend: MastodonBackend;
    queries: BackendPageQuery[];
  } {
    const queries: BackendPageQuery[] = [];
    const backend: MastodonBackend = {
      ...fakeBackend([]),
      notifications: async (query) => {
        queries.push(query);
        const { limit, maxId, minId } = query;
        if (minId !== undefined) {
          const newer = all.filter((e) => BigInt(e.id) > BigInt(minId));
          return { entries: newer.slice(-limit) };
        }
        const older = all.filter(
          (e) => maxId === undefined || BigInt(e.id) < BigInt(maxId),
        );
        return { entries: older.slice(0, limit) };
      },
    };
    return { backend, queries };
  }

  interface Group {
    group_key: string;
    notifications_count: number;
    type: string;
    page_min_id: string;
    page_max_id: string;
    latest_page_notification_at: string;
    sample_account_ids: string[];
    status_id?: string;
  }
  interface Grouped {
    accounts: { id: string; acct: string }[];
    statuses: { id: string }[];
    notification_groups: Group[];
  }

  async function get(
    query: string,
    backend?: MastodonBackend,
    pageSize?: { default: number; max: number },
  ) {
    await resetDb();
    const token = await obtainAccessToken();
    const response = await api({ ...testConfig, backend, pageSize })(
      new Request(`https://owner.example/api/v2/notifications${query}`, {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    const body = JSON.parse(text) as Grouped;
    return {
      response,
      text,
      body,
      ids: body.notification_groups.map((g) => g.page_max_id),
    };
  }

  it("401s without a token and 422s for an app-level one", async () => {
    await resetDb();
    const url = "https://owner.example/api/v2/notifications";
    expect((await api()(new Request(url))).status).toBe(401);
    const token = await obtainAccessToken("client_credentials");
    const response = await api()(
      new Request(url, { headers: { authorization: `Bearer ${token}` } }),
    );
    expect(response.status).toBe(422);
  });

  it("answers an empty result, not a bare array, without a backend", async () => {
    const { body, response } = await get("");
    expect(body).toEqual({
      accounts: [],
      statuses: [],
      notification_groups: [],
    });
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("link")).toBeNull();
  });

  it("gives each notification its own group, with accounts and statuses at the root", async () => {
    const all = [...rows(3, reply).slice(0, 1), ...rows(2, follow)];
    const { body } = await get("", pagingBackend(all).backend);
    expect(body.notification_groups.map((g) => g.type)).toEqual([
      "mention",
      "follow",
      "follow",
    ]);
    const [mention, second] = body.notification_groups;
    expect(mention).toMatchObject({
      group_key: `ungrouped-${all[0]!.id}`,
      notifications_count: 1,
      page_min_id: all[0]!.id,
      page_max_id: all[0]!.id,
      latest_page_notification_at: new Date(T0 + 3).toISOString(),
      status_id: all[0]!.id,
    });
    expect(second).not.toHaveProperty("status_id");
    expect(body.statuses.map((s) => s.id)).toEqual([all[0]!.id]);
    expect(body.accounts.map((a) => a.acct)).toEqual([
      "u3@remote.example",
      "u2@remote.example",
      "u1@remote.example",
    ]);
    expect(
      body.notification_groups.flatMap((g) => g.sample_account_ids),
    ).toEqual(body.accounts.map((a) => a.id));
  });

  it("lists an account once when it caused more than one notification", async () => {
    const same = () => follow(1);
    const { body } = await get("", pagingBackend(rows(3, same)).backend);
    expect(body.notification_groups).toHaveLength(3);
    expect(body.accounts).toHaveLength(1);
  });

  it("writes most_recent_notification_id as a number with every digit", async () => {
    const all = rows(1, follow);
    const { text } = await get("", pagingBackend(all).backend);
    // Ice Cubes decodes an integer here, and sends it back as `since_id`.
    // JSON.parse would round it, so look at the text.
    expect(Number.isSafeInteger(Number(all[0]!.id))).toBe(false);
    expect(text).toContain(`"most_recent_notification_id":${all[0]!.id},`);
  });

  it("applies types[] and exclude_types[], and reads on until the page is full", async () => {
    // Only each tenth row is a favourite.
    const all = rows(100, (n) => (n % 10 === 0 ? like(n) : follow(n)));
    const { backend, queries } = pagingBackend(all);
    const { body } = await get("?limit=5&types[]=favourite", backend);
    expect(body.notification_groups.map((g) => g.type)).toEqual(
      body.notification_groups.map(() => "favourite"),
    );
    // Five backend pages of five rows hold rows 100..76.
    expect(queries).toHaveLength(5);
    expect(body.notification_groups).toHaveLength(3);

    const full = await get("?limit=40&types[]=favourite", backend);
    expect(full.body.notification_groups).toHaveLength(10);

    const excluded = await get("?limit=40&exclude_types[]=follow", backend);
    expect(excluded.ids).toEqual(full.ids);
  });

  it("applies account_id", async () => {
    const { backend } = pagingBackend(rows(3, follow));
    const id = (await get("", backend)).body.accounts[1]!.id;
    const { body } = await get(`?account_id=${id}`, backend);
    expect(body.accounts.map((a) => a.id)).toEqual([id]);
    expect(body.notification_groups).toHaveLength(1);
  });

  it("walks every notification once with max_id, as the Metrics view does", async () => {
    const all = rows(95, follow);
    const { backend } = pagingBackend(all);
    const walked: string[] = [];
    let page = await get("", backend);
    while (page.ids.length > 0) {
      walked.push(...page.ids);
      page = await get(`?max_id=${page.ids[page.ids.length - 1]}`, backend);
    }
    expect(walked).toEqual(all.map((e) => e.id));
  });

  it("returns only what is newer for since_id, also over more than one page", async () => {
    const all = rows(100, (n) => (n % 2 === 0 ? like(n) : follow(n)));
    const { backend } = pagingBackend(all);
    const since = all[29]!.id;
    const { ids } = await get(`?since_id=${since}`, backend);
    expect(ids).toEqual(all.slice(0, 29).map((e) => e.id));

    const likes = await get(
      `?limit=20&types[]=favourite&since_id=${since}`,
      backend,
    );
    expect(likes.ids).toEqual(
      all
        .slice(0, 29)
        .filter((e) => e.activity["type"] === "Like")
        .map((e) => e.id),
    );
    expect((await get(`?since_id=${all[0]!.id}`, backend)).ids).toEqual([]);
    // An app in JavaScript has read this one, but cannot hold its id exactly.
    const [newest, second] = all.map(({ id }) => String(Number(id)));
    expect((await get(`?since_id=${newest}`, backend)).ids).toEqual([]);
    expect((await get(`?since_id=${second}`, backend)).ids).toEqual([
      all[0]!.id,
    ]);
  });

  it("pages forward from min_id and still answers newest first", async () => {
    const all = rows(100, (n) => (n % 2 === 0 ? like(n) : follow(n)));
    const { backend } = pagingBackend(all);
    const min = all[99]!.id; // row 1
    const { ids } = await get(
      `?limit=5&types[]=favourite&min_id=${min}`,
      backend,
    );
    // The five likes right above the bound: rows 10, 8, 6, 4, 2.
    expect(ids).toEqual([90, 92, 94, 96, 98].map((i) => all[i]!.id));
  });

  it("applies the bound at both ends when the client sends two", async () => {
    const all = rows(100, follow);
    const { backend } = pagingBackend(all);
    const between = all.slice(90, 99).map((e) => e.id); // rows 10..2
    const min = all[99]!.id;
    const max = all[89]!.id; // row 11
    expect((await get(`?min_id=${min}&max_id=${max}`, backend)).ids).toEqual(
      between,
    );
    expect((await get(`?since_id=${min}&max_id=${max}`, backend)).ids).toEqual(
      between,
    );
  });

  it("links to the next page after the last row it looked at", async () => {
    const all = rows(100, follow);
    const { response } = await get(
      "?limit=5&types[]=favourite",
      pagingBackend(all).backend,
    );
    // No favourite in the 25 rows read; the next page starts below them.
    expect(response.headers.get("link")).toContain(`max_id=${all[24]!.id}`);
  });

  it("clamps limit to 80, or to the configured max", async () => {
    const { backend, queries } = pagingBackend([]);
    await get("?limit=1000", backend);
    await get("?limit=1000", backend, { default: 15, max: 5 });
    await get("", backend);
    expect(queries.map((q) => q.limit)).toEqual([80, 5, 40]);
  });
});

describe("one notification, and the calls that change the list", () => {
  const AT = 1_753_000_000_000;
  const CAROL = "https://remote.example/users/carol";
  const likeId = encodeSnowflake(AT + 1, 1);
  const postId = encodeSnowflake(AT, 1, 1);
  const post = "https://owner.example/users/owner/outbox/1";
  const like: BackendEntry = {
    id: likeId,
    receivedAt: AT + 1,
    objectType: null,
    relayedBy: null,
    activity: { type: "Like", actor: CAROL, object: post },
    boost: {
      id: postId,
      authorIri: "https://owner.example/users/owner",
      authorIsOwner: true,
      object: { id: post, type: "Note", content: "<p>My post</p>" },
      interactions: { replies: 0, favourites: 1, reblogs: 0 },
    },
  };

  /** A site that holds the like, and records what the routes ask. */
  async function site(
    scopes?: string,
    overrides: Partial<Parameters<typeof api>[0]> = {},
  ) {
    await resetDb();
    const token = await obtainAccessToken("authorization_code", scopes);
    const calls: unknown[] = [];
    const backend: MastodonBackend = {
      ...fakeBackend([like]),
      notification: async (id) => {
        calls.push(id);
        return id === likeId ? like : null;
      },
      unreadNotifications: async (query) => {
        calls.push(query);
        return 3;
      },
      dismissNotification: async (id) => {
        calls.push(id);
        return id === likeId;
      },
      clearNotifications: async () => {
        calls.push("clear");
      },
    };
    const send = (method: string, path: string, body?: BodyInit) =>
      api({ ...testConfig, allowWrites: true, backend, ...overrides })(
        new Request(`https://owner.example/api/v1/${path}`, {
          method,
          headers: { authorization: `Bearer ${token}` },
          body,
        }),
      );
    return { calls, send };
  }

  it("shows one notification with the post that was liked", async () => {
    const { send } = await site();
    const response = await send("GET", `notifications/${likeId}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: likeId,
      type: "favourite",
      account: { acct: "carol@remote.example" },
      status: {
        id: postId,
        content: "<p>My post</p>",
        favourites_count: 1,
        // The owner's real account, and not one made from the address.
        account: { id: "1", acct: "owner" },
      },
    });
  });

  it("answers 404 for a notification that is not there", async () => {
    const { send, calls } = await site();
    expect((await send("GET", "notifications/123")).status).toBe(404);
    expect((await send("POST", "notifications/123/dismiss")).status).toBe(404);
    expect(calls).toEqual(["123", "123"]);
    // Not ids.
    for (const path of ["policy", "-1", "1.5"]) {
      const response = await send("GET", `notifications/${path}`);
      expect(response.status, path).toBe(404);
    }
    expect(calls).toHaveLength(2);
  });

  it("counts what is newer than the saved read position", async () => {
    const { send, calls } = await site();
    const count = async (query = "") => {
      const response = await send("GET", `notifications/unread_count${query}`);
      expect(response.status).toBe(200);
      return ((await response.json()) as { count: number }).count;
    };
    const last = () => calls.at(-1) as BackendUnreadQuery;
    expect(await count()).toBe(3);
    expect(last()).toEqual({ limit: 100 });

    await send(
      "POST",
      "markers",
      new URLSearchParams({ "notifications[last_read_id]": likeId }),
    );
    await count();
    expect(last()).toEqual({ limit: 100, sinceId: likeId });
    await count(
      `?limit=5000&types[]=mention&types[]=follow&exclude_types[]=follow&account_id=${encodeRemoteAccountId(CAROL)}`,
    );
    expect(last()).toEqual({
      limit: 1000,
      sinceId: likeId,
      types: ["mention"],
      actor: CAROL,
    });

    // Phanpy saves the id as JavaScript rounds it, here to one that is less.
    const readId = encodeSnowflake(AT + 1, 6);
    const rounded = String(Number(readId));
    expect(BigInt(rounded)).toBeLessThan(BigInt(readId));
    await send(
      "POST",
      "markers",
      new URLSearchParams({ "notifications[last_read_id]": rounded }),
    );
    await count();
    expect(BigInt(last().sinceId!)).toBeGreaterThanOrEqual(BigInt(readId));

    // Nothing can match, so there is nothing to ask.
    const asked = calls.length;
    expect(await count("?types[]=poll")).toBe(0);
    expect(await count("?account_id=1")).toBe(0);
    expect(calls).toHaveLength(asked);
  });

  it("dismisses one, or all", async () => {
    const { send, calls } = await site();
    for (const path of [`${likeId}/dismiss`, "clear"]) {
      const response = await send("POST", `notifications/${path}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({});
    }
    expect(calls).toEqual([likeId, "clear"]);
  });

  it("needs write:notifications to dismiss", async () => {
    const paths = [`${likeId}/dismiss`, "clear"];
    const others = "read push follow write:statuses write:favourites";
    const refused = await site(others);
    for (const path of paths) {
      const response = await refused.send("POST", `notifications/${path}`);
      expect(response.status, path).toBe(403);
    }
    expect(refused.calls).toEqual([]);
    const granted = await site("write:notifications");
    for (const path of paths) {
      const response = await granted.send("POST", `notifications/${path}`);
      expect(response.status, path).toBe(200);
    }
  });

  it("has no route to dismiss without allowWrites", async () => {
    const { send, calls } = await site(undefined, { allowWrites: false });
    for (const path of [`${likeId}/dismiss`, "clear"]) {
      const response = await send("POST", `notifications/${path}`);
      expect(response.status, path).toBe(404);
    }
    expect(calls).toEqual([]);
    expect((await send("GET", `notifications/${likeId}`)).status).toBe(200);
  });

  it("answers 404 when the backend has none of these", async () => {
    const { send } = await site(undefined, { backend: fakeBackend([like]) });
    for (const [method, path] of [
      ["GET", likeId],
      ["GET", "unread_count"],
      ["POST", `${likeId}/dismiss`],
      ["POST", "clear"],
    ] as const) {
      const response = await send(method, `notifications/${path}`);
      expect(response.status, path).toBe(404);
    }
  });
});

import { beforeEach, describe, expect, it } from "vitest";

import type {
  BackendConversation,
  BackendConversations,
} from "./backend-conversations.js";
import type { BackendEntry, MastodonBackend } from "./backend.js";
import { encodeRemoteAccountId } from "./entities.js";
import { encodeSnowflake } from "./snowflake.js";
import {
  api,
  obtainAccessToken,
  registerApp,
  resetDb,
  testConfig,
} from "./test-harness.js";

const ALICE = "https://remote.example/users/alice";
const BOB = "https://remote.example/users/bob";
const ME = "https://owner.example/users/owner";

const post = (seq: number, source: 0 | 1 = 0): BackendEntry => ({
  id: encodeSnowflake(1_753_000_000_000, seq, source),
  receivedAt: 1_753_000_000_000,
  objectType: "Note",
  relayedBy: null,
  source,
  activity: {
    type: "Create",
    actor: source === 1 ? ME : ALICE,
    to: [source === 1 ? ALICE : ME],
    object: { type: "Note", content: "<p>hi</p>" },
  },
});
const withTwo: BackendConversation = {
  id: "7",
  unread: true,
  participants: [{ actor: ALICE }, { actor: BOB }],
  lastPost: post(1),
};
/** What the owner wrote to nobody else. */
const alone: BackendConversation = {
  id: "3",
  unread: false,
  participants: [],
  lastPost: post(1, 1),
};

/** A backend with two conversations, that keeps what it was asked. */
function makeBackend() {
  const calls: unknown[][] = [];
  const conversations: BackendConversations = {
    all: async (query) => {
      calls.push(["all", query]);
      return {
        entries: [withTwo, alone],
        firstCursor: withTwo.lastPost.id,
        lastCursor: alone.lastPost.id,
      };
    },
    markRead: async (id) => {
      calls.push(["markRead", id]);
      return id === "7" ? { ...withTwo, unread: false } : null;
    },
    remove: async (id) => {
      calls.push(["remove", id]);
      return id === "7";
    },
    posts: async (query) => {
      calls.push(["posts", query]);
      return { entries: [post(2), post(1)] };
    },
  };
  const backend: MastodonBackend = {
    account: async () => ({
      counts: { followers: 0, following: 0, statuses: 0 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async () => null,
    conversations,
  };
  return { backend, calls };
}

let token: string;

beforeEach(async () => {
  await resetDb();
  token = await obtainAccessToken();
});

async function send(
  config: Partial<typeof testConfig>,
  method: string,
  path: string,
  bearer: string | null = token,
) {
  const res = await api({ ...testConfig, ...config })(
    new Request(`https://owner.example/api/v1/${path}`, {
      method,
      headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` },
    }),
  );
  return {
    status: res.status,
    link: res.headers.get("link"),
    body: (await res.json()) as unknown,
  };
}

const notFound = { status: 404, body: { error: "Record not found" } };
const accountIds = [ALICE, BOB].map((actor) => ({
  id: encodeRemoteAccountId(actor),
}));

describe("GET /api/v1/conversations", () => {
  it("gives each conversation with its accounts and its last post", async () => {
    const { backend, calls } = makeBackend();
    const { status, body, link } = await send(
      { backend },
      "GET",
      "conversations?limit=2&max_id=99",
    );
    expect(status).toBe(200);
    expect(body).toEqual([
      {
        id: "7",
        unread: true,
        accounts: accountIds.map(
          (id) => expect.objectContaining(id) as unknown,
        ),
        last_status: expect.objectContaining({
          id: withTwo.lastPost.id,
          visibility: "direct",
          content: "<p>hi</p>",
        }) as unknown,
      },
      {
        id: "3",
        unread: false,
        // As in Mastodon, the owner is there when nobody else is.
        accounts: [expect.objectContaining({ id: "1" })],
        last_status: expect.objectContaining({
          account: expect.objectContaining({ id: "1" }) as unknown,
        }) as unknown,
      },
    ]);
    expect(calls).toEqual([
      ["all", expect.objectContaining({ limit: 2, maxId: "99" })],
    ]);
    expect(link).toContain(`max_id=${alone.lastPost.id}>; rel="next"`);
    expect(link).toContain(`min_id=${withTwo.lastPost.id}>; rel="prev"`);
  });

  it("has 20 in a page, and 40 at most", async () => {
    const { backend, calls } = makeBackend();
    await send({ backend }, "GET", "conversations");
    await send({ backend }, "GET", "conversations?limit=100");
    expect(calls).toMatchObject([
      ["all", { limit: 20 }],
      ["all", { limit: 40 }],
    ]);
  });

  it("is empty without a backend", async () => {
    for (const path of ["conversations", "timelines/direct"]) {
      expect(await send({}, "GET", path), path).toMatchObject({
        status: 200,
        body: [],
        link: null,
      });
    }
  });
});

describe("GET /api/v1/timelines/direct", () => {
  it("gives the direct posts one by one", async () => {
    const { backend } = makeBackend();
    const { body, link } = await send({ backend }, "GET", "timelines/direct");
    expect(body).toMatchObject([
      { id: post(2).id, visibility: "direct" },
      { id: post(1).id, visibility: "direct" },
    ]);
    expect(link).toContain(`max_id=${post(1).id}>; rel="next"`);
  });
});

describe("changing a conversation", () => {
  const writes = [
    ["POST", "conversations/7/read"],
    ["DELETE", "conversations/7"],
  ] as const;

  it("marks one as read, and removes one", async () => {
    const { backend, calls } = makeBackend();
    const config = { backend, allowWrites: true };
    expect(await send(config, "POST", "conversations/7/read")).toMatchObject({
      status: 200,
      body: { id: "7", unread: false, accounts: accountIds },
    });
    expect(await send(config, "DELETE", "conversations/7")).toMatchObject({
      status: 200,
      body: {},
    });
    expect(calls).toEqual([
      ["markRead", "7"],
      ["remove", "7"],
    ]);
    for (const [method, path] of writes) {
      const other = path.replace("7", "8");
      expect(await send(config, method, other), other).toMatchObject(notFound);
    }
  });

  it.each(writes)("%s %s needs its scope and allowWrites", async (...call) => {
    const { backend, calls } = makeBackend();
    const config = { backend, allowWrites: true };
    const scoped = (scope: string) =>
      obtainAccessToken("authorization_code", scope);
    for (const scope of ["read", "write:statuses", "read:statuses push"]) {
      expect(
        (await send(config, ...call, await scoped(scope))).status,
        scope,
      ).toBe(403);
    }
    expect((await send(config, ...call, null)).status).toBe(401);
    expect(await send({ backend }, ...call)).toMatchObject(notFound);
    expect(await send({ allowWrites: true }, ...call)).toMatchObject(notFound);
    expect(calls).toEqual([]);
    expect(
      (await send(config, ...call, await scoped("write:conversations"))).status,
    ).toBe(200);
  });
});

describe("a token that the owner did not approve", () => {
  it("gets no direct post", async () => {
    const { backend, calls } = makeBackend();
    const config = { backend, allowWrites: true };
    const app = await registerApp();
    const res = await api(testConfig)(
      new Request("https://owner.example/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: app.client_id,
          client_secret: app.client_secret,
          scope: "read write",
        }),
      }),
    );
    const { access_token: appToken } = (await res.json()) as {
      access_token: string;
    };
    for (const [method, path] of [
      ["GET", "conversations"],
      ["GET", "timelines/direct"],
      ["POST", "conversations/7/read"],
      ["DELETE", "conversations/7"],
    ] as const) {
      expect((await send(config, method, path, null)).status, path).toBe(401);
      expect((await send(config, method, path, appToken)).status, path).toBe(
        422,
      );
    }
    expect(calls).toEqual([]);
  });
});

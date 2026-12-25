import { beforeEach, describe, expect, it } from "vitest";

import type { BackendRelationship, MastodonBackend } from "./backend.js";
import type { MastodonApiConfig } from "./config.js";
import { sha256Hex } from "./encoding.js";
import { TRANSPARENT_PIXEL, encodeRemoteAccountId } from "./entities.js";
import { encodeSnowflake } from "./snowflake.js";
import { createMastodonStore } from "./store.js";
import {
  api,
  obtainAccessToken,
  resetDb,
  testConfig,
  testEnv,
} from "./test-harness.js";

function get(path: string, token?: string): Request {
  return new Request(`https://owner.example${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

describe("bearer authentication", () => {
  beforeEach(resetDb);

  it("401s a missing bearer with Mastodon's error shape", async () => {
    const res = await api()(get("/api/v1/accounts/verify_credentials"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: "The access token is invalid",
    });
  });

  it("401s a garbage bearer", async () => {
    const res = await api()(
      get("/api/v1/accounts/verify_credentials", "not-a-real-token"),
    );
    expect(res.status).toBe(401);
  });

  it("401s a revoked bearer", async () => {
    const token = await obtainAccessToken();
    expect(
      (await api()(get("/api/v1/accounts/verify_credentials", token))).status,
    ).toBe(200);
    await createMastodonStore(testEnv).revokeToken(await sha256Hex(token));
    const res = await api()(get("/api/v1/accounts/verify_credentials", token));
    expect(res.status).toBe(401);
  });
});

describe("GET /api/v1/accounts/verify_credentials", () => {
  beforeEach(resetDb);

  it("422s a client_credentials token (account required)", async () => {
    const token = await obtainAccessToken("client_credentials");
    const res = await api()(get("/api/v1/accounts/verify_credentials", token));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: "This method requires an authenticated user.",
    });
  });

  it("renders the owner CredentialAccount with zero counts", async () => {
    const token = await obtainAccessToken();
    const res = await api()(get("/api/v1/accounts/verify_credentials", token));
    expect(res.status).toBe(200);
    const account = (await res.json()) as Record<string, unknown>;
    expect(account["id"]).toBe("1");
    expect(account["username"]).toBe("owner");
    expect(account["acct"]).toBe("owner");
    expect(account["display_name"]).toBe("owner");
    expect(account["url"]).toBe("https://owner.example/users/owner");
    expect(account["avatar"]).toBe(TRANSPARENT_PIXEL);
    expect(account["followers_count"]).toBe(0);
    expect(account["following_count"]).toBe(0);
    expect(account["statuses_count"]).toBe(0);
    expect(account["source"]).toMatchObject({ privacy: "public" });
  });

  it("uses live backend counts when a backend is configured", async () => {
    const token = await obtainAccessToken();
    const withBackend: MastodonApiConfig = {
      ...testConfig,
      backend: {
        account: async () => ({
          counts: { followers: 2, following: 3, statuses: 5 },
        }),
        timeline: async () => ({ entries: [] }),
        notifications: async () => ({ entries: [] }),
        entry: async () => null,
      },
    };
    const res = await api(withBackend)(
      get("/api/v1/accounts/verify_credentials", token),
    );
    const account = (await res.json()) as Record<string, unknown>;
    expect(account["followers_count"]).toBe(2);
    expect(account["following_count"]).toBe(3);
    expect(account["statuses_count"]).toBe(5);
  });
});

describe("GET /api/v1/accounts/:id", () => {
  beforeEach(resetDb);

  it("returns the owner account for the owner id", async () => {
    const token = await obtainAccessToken();
    const response = await api()(
      new Request("https://owner.example/api/v1/accounts/1", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(200);
    expect(((await response.json()) as { username: string }).username).toBe(
      "owner",
    );
  });

  it("re-synthesizes a remote account from its encoded id, no backend call", async () => {
    const token = await obtainAccessToken();
    const { encodeRemoteAccountId } = await import("./entities.js");
    const id = encodeRemoteAccountId("https://remote.example/users/alice");
    const response = await api()(
      new Request(`https://owner.example/api/v1/accounts/${id}`, {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(200);
    expect(((await response.json()) as { username: string }).username).toBe(
      "alice",
    );
  });

  it("404s for an id that decodes to neither the owner nor a valid remote IRI", async () => {
    const token = await obtainAccessToken();
    const response = await api()(
      new Request("https://owner.example/api/v1/accounts/not-a-real-id", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(404);
  });

  it("401s without a token", async () => {
    const response = await api()(
      new Request("https://owner.example/api/v1/accounts/1"),
    );
    expect(response.status).toBe(401);
  });
});

describe("GET /api/v1/apps/verify_credentials", () => {
  beforeEach(resetDb);

  it("accepts a client_credentials token and returns the app sans secrets", async () => {
    const token = await obtainAccessToken("client_credentials");
    const res = await api()(get("/api/v1/apps/verify_credentials", token));
    expect(res.status).toBe(200);
    const app = (await res.json()) as Record<string, unknown>;
    expect(app["name"]).toBe("Tusky");
    expect(app).not.toHaveProperty("client_secret");
    expect(app).not.toHaveProperty("vapid_key");
  });

  it("401s without a token", async () => {
    const res = await api()(get("/api/v1/apps/verify_credentials"));
    expect(res.status).toBe(401);
  });
});

describe("GET /api/v1/accounts/:id/statuses", () => {
  beforeEach(resetDb);

  const ownEntry = {
    id: encodeSnowflake(1_753_000_000_000, 1, 1),
    receivedAt: 1_753_000_000_000,
    objectType: "Note",
    relayedBy: null,
    source: 1 as const,
    activity: {
      type: "Create",
      actor: "https://owner.example/users/owner",
      object: { type: "Note", content: "<p>my own post</p>" },
    },
  };

  function backendWithOwnStatuses(entries: unknown[]): MastodonBackend {
    return {
      account: async () => ({
        counts: { followers: 2, following: 1, statuses: 16 },
      }),
      timeline: async () => ({ entries: [] }),
      notifications: async () => ({ entries: [] }),
      entry: async () => null,
      ownStatuses: async () => ({ entries: entries as never }),
    };
  }

  it("401s without a bearer token", async () => {
    const res = await api()(get("/api/v1/accounts/1/statuses"));
    expect(res.status).toBe(401);
  });

  it("returns the owner's own posts with the owner account and a Link header", async () => {
    const token = await obtainAccessToken();
    const res = await api({
      ...testConfig,
      backend: backendWithOwnStatuses([ownEntry]),
    })(get("/api/v1/accounts/1/statuses", token));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      id: string;
      content: string;
      account: { username: string };
    }[];
    expect(body).toHaveLength(1);
    expect(body[0]?.id).toBe(ownEntry.id);
    expect(body[0]?.content).toBe("<p>my own post</p>");
    expect(body[0]?.account.username).toBe("owner");
    expect(res.headers.get("link")).toContain('rel="next"');
  });

  it("refuses an app-level token: the owner's posts can be private", async () => {
    const token = await obtainAccessToken("client_credentials");
    let read = false;
    const res = await api({
      ...testConfig,
      backend: {
        ...backendWithOwnStatuses([ownEntry]),
        ownStatuses: async () => {
          read = true;
          return { entries: [ownEntry] };
        },
      },
    })(get("/api/v1/accounts/1/statuses", token));
    expect(res.status).toBe(422);
    expect(await res.text()).not.toContain("my own post");
    expect(read).toBe(false);
  });

  it("returns [] for the owner when the backend lacks ownStatuses", async () => {
    const token = await obtainAccessToken();
    const backend = backendWithOwnStatuses([]);
    const res = await api({
      ...testConfig,
      backend: { ...backend, ownStatuses: undefined },
    })(get("/api/v1/accounts/1/statuses", token));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it("answers no pinned posts without a backend that has them, not every post", async () => {
    const token = await obtainAccessToken();
    const res = await api({
      ...testConfig,
      backend: backendWithOwnStatuses([ownEntry]),
    })(get("/api/v1/accounts/1/statuses?pinned=true", token));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  describe("for a remote account", () => {
    const alice = "https://remote.example/users/alice";
    const path = `/api/v1/accounts/${encodeRemoteAccountId(alice)}/statuses`;
    const aliceEntry = {
      id: encodeSnowflake(1_753_000_000_000, 7, 0),
      receivedAt: 1_753_000_000_000,
      objectType: "Note",
      relayedBy: null,
      source: 0 as const,
      activity: {
        type: "Create",
        actor: alice,
        object: { type: "Note", content: "<p>from alice</p>" },
      },
    };

    it("returns the posts that the backend holds, with a Link header", async () => {
      const token = await obtainAccessToken();
      const calls: unknown[] = [];
      const res = await api({
        ...testConfig,
        backend: {
          ...backendWithOwnStatuses([ownEntry]),
          accountStatuses: async (...args) => {
            calls.push(args);
            return { entries: [aliceEntry] };
          },
        },
      })(
        get(
          `${path}?only_media=false&exclude_replies=true&exclude_reblogs=1`,
          token,
        ),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        content: string;
        account: { acct: string };
      }[];
      expect(body.map((status) => status.content)).toEqual([
        "<p>from alice</p>",
      ]);
      expect(body[0]?.account.acct).toBe("alice@remote.example");
      expect(res.headers.get("link")).toContain('rel="next"');
      expect(calls).toEqual([
        [
          alice,
          expect.objectContaining({ limit: 20 }),
          { excludeReplies: true, excludeReblogs: true, onlyMedia: false },
        ],
      ]);
    });

    it("asks for the posts with one hashtag", async () => {
      const token = await obtainAccessToken();
      const hashtags: unknown[] = [];
      const backend: MastodonBackend = {
        ...backendWithOwnStatuses([ownEntry]),
        accountStatuses: async (_actor, _query, filter) => {
          hashtags.push(filter?.hashtag);
          return { entries: [aliceEntry] };
        },
      };
      for (const [query, count] of [
        ["tagged=%23Web", 1],
        ["tagged=", 1],
        // Not all posts for what is no hashtag.
        ["tagged=two%20words", 0],
      ] as const) {
        const res = await api({ ...testConfig, backend })(
          get(`${path}?${query}`, token),
        );
        expect(await res.json(), query).toHaveLength(count);
      }
      expect(hashtags).toEqual(["Web", undefined]);
    });

    it("returns [] when the backend holds none or lacks accountStatuses", async () => {
      const token = await obtainAccessToken();
      const res = await api({
        ...testConfig,
        backend: backendWithOwnStatuses([ownEntry]),
      })(get(path, token));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([]);
    });

    it("refuses an app-level token: held posts can be private", async () => {
      const token = await obtainAccessToken("client_credentials");
      const res = await api({
        ...testConfig,
        backend: {
          ...backendWithOwnStatuses([]),
          accountStatuses: async () => ({ entries: [aliceEntry] }),
        },
      })(get(path, token));
      expect(res.status).toBe(422);
    });
  });

  it("404s an undecodable account id", async () => {
    const token = await obtainAccessToken();
    const res = await api()(get("/api/v1/accounts/nonsense/statuses", token));
    expect(res.status).toBe(404);
  });
});

describe("profile companion endpoints are valid-but-empty", () => {
  beforeEach(resetDb);

  for (const suffix of ["followers", "following", "featured_tags"]) {
    it(`returns [] for /api/v1/accounts/:id/${suffix} with auth`, async () => {
      const token = await obtainAccessToken();
      const res = await api()(get(`/api/v1/accounts/1/${suffix}`, token));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([]);
    });

    it(`401s /api/v1/accounts/:id/${suffix} without auth`, async () => {
      const res = await api()(get(`/api/v1/accounts/1/${suffix}`));
      expect(res.status).toBe(401);
    });
  }
});

describe("GET /api/v1/accounts/relationships", () => {
  beforeEach(resetDb);

  const alice = "https://remote.example/users/alice";
  const bob = "https://remote.example/users/bob";
  const path = `/api/v1/accounts/relationships?id[]=${encodeRemoteAccountId(alice)}&id[]=nonsense&id[]=${encodeRemoteAccountId(bob)}`;
  const withBackend: MastodonApiConfig = {
    ...testConfig,
    backend: {
      account: async () => ({
        counts: { followers: 0, following: 0, statuses: 0 },
      }),
      timeline: async () => ({ entries: [] }),
      notifications: async () => ({ entries: [] }),
      entry: async () => null,
      relationships: async (actors) =>
        actors.map((actor) => ({
          actor,
          following: actor === alice,
          requested: actor === bob,
          followedBy: actor === alice,
          requestedBy: false,
          blocking: false,
        })),
    },
  };

  it("returns one Relationship for each account id it can decode", async () => {
    const token = await obtainAccessToken();
    const res = await api(withBackend)(get(path, token));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject([
      {
        id: encodeRemoteAccountId(alice),
        following: true,
        followed_by: true,
        requested: false,
      },
      {
        id: encodeRemoteAccountId(bob),
        following: false,
        followed_by: false,
        requested: true,
      },
    ]);
  });

  it("answers the owner's own id too, with every state false", async () => {
    const token = await obtainAccessToken();
    const res = await api(withBackend)(get(`${path}&id[]=1`, token));
    const body = (await res.json()) as Record<string, unknown>[];
    expect(body).toHaveLength(3);
    expect(body.find(({ id }) => id === "1")).toMatchObject({
      following: false,
      followed_by: false,
      requested: false,
      blocking: false,
    });
  });

  it("returns [] without a backend (not a 404 account id)", async () => {
    const token = await obtainAccessToken();
    const res = await api()(get(path, token));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it("401s without a token and 422s for an app-level token", async () => {
    expect((await api(withBackend)(get(path))).status).toBe(401);
    const token = await obtainAccessToken("client_credentials");
    expect((await api(withBackend)(get(path, token))).status).toBe(422);
  });
});

describe("POST /api/v1/accounts/:id/follow|unfollow", () => {
  beforeEach(resetDb);

  const alice = "https://remote.example/users/alice";
  const aliceId = encodeRemoteAccountId(alice);
  const none = {
    following: false,
    requested: false,
    followedBy: false,
    requestedBy: false,
    blocking: false,
  };

  function setup(
    answer: Partial<BackendRelationship> = {},
    locked?: boolean,
    config: Partial<MastodonApiConfig> = { allowWrites: true },
  ) {
    const calls: [string, boolean][] = [];
    const send = api({
      ...testConfig,
      ...config,
      backend: {
        account: async () => ({
          counts: { followers: 0, following: 0, statuses: 0 },
        }),
        timeline: async () => ({ entries: [] }),
        notifications: async () => ({ entries: [] }),
        entry: async () => null,
        actorProfile: async (actor) =>
          locked === undefined ? null : { actor, locked },
        setFollowing: async (actor, following) => {
          calls.push([actor, following]);
          return { actor, ...none, ...answer };
        },
      },
    });
    const post = async (path: string, token?: string) => {
      const response = await send(
        new Request(`https://owner.example/api/v1/accounts/${path}`, {
          method: "POST",
          headers: token ? { authorization: `Bearer ${token}` } : {},
        }),
      );
      return {
        status: response.status,
        body: (await response.json()) as Record<string, unknown>,
      };
    };
    return { calls, post };
  }

  it("answers the new relationship", async () => {
    const token = await obtainAccessToken();
    const { calls, post } = setup({ following: true, followedBy: true });
    // The options that Ice Cubes sends.
    expect(
      await post(`${aliceId}/follow?notify=false&reblogs=true`, token),
    ).toMatchObject({
      status: 200,
      body: { id: aliceId, following: true, followed_by: true },
    });

    const after = setup();
    expect(await after.post(`${aliceId}/unfollow`, token)).toMatchObject({
      status: 200,
      body: { id: aliceId, following: false, requested: false },
    });
    expect([...calls, ...after.calls]).toEqual([
      [alice, true],
      [alice, false],
    ]);
  });

  it.each([
    ["an account that approves its followers", true, false],
    ["an account that is not known yet", undefined, false],
    ["an account that approves everyone", false, true],
  ])("shows a waiting follow of %s", async (_label, locked, following) => {
    const { post } = setup({ requested: true }, locked);
    expect(
      (await post(`${aliceId}/follow`, await obtainAccessToken())).body,
    ).toMatchObject({ following, requested: !following });
  });

  it("refuses to follow a blocked account or the owner", async () => {
    const token = await obtainAccessToken();
    const { calls, post } = setup({ blocking: true });
    expect((await post(`${aliceId}/follow`, token)).status).toBe(403);
    expect((await post(`${aliceId}/unfollow`, token)).status).toBe(200);
    expect(calls).toHaveLength(2);
    expect((await post("1/follow", token)).status).toBe(403);
    expect(calls).toHaveLength(2);
  });

  it("404s an id that names no account that can be followed", async () => {
    const token = await obtainAccessToken();
    const { post } = setup();
    expect((await post("nonsense/follow", token)).status).toBe(404);
    expect((await post(`${aliceId}/follow`, token)).status).toBe(404);
  });

  it("needs writes to be on, and the owner's token with a write scope", async () => {
    const token = await obtainAccessToken();
    const off = setup({}, undefined, {});
    expect((await off.post(`${aliceId}/follow`, token)).status).toBe(404);

    const { calls, post } = setup({ following: true });
    const status = async (token?: string) =>
      (await post(`${aliceId}/follow`, token)).status;
    expect(await status()).toBe(401);
    expect(await status(await obtainAccessToken("client_credentials"))).toBe(
      422,
    );
    const scoped = (scopes: string) =>
      obtainAccessToken("authorization_code", scopes);
    expect(await status(await scoped("read write:statuses"))).toBe(403);
    expect([...off.calls, ...calls]).toEqual([]);
    for (const scopes of ["write", "write:follows", "read follow"]) {
      expect(await status(await scoped(scopes)), scopes).toBe(200);
    }
  });
});

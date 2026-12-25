import { beforeEach, describe, expect, it } from "vitest";

import type {
  BackendHashtag,
  BackendPageQuery,
  BackendPublicFilter,
  MastodonBackend,
} from "./backend.js";
import { encodeSnowflake } from "./snowflake.js";
import { hashtagName } from "./tags.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

const post = {
  id: encodeSnowflake(1_753_000_000_000, 1),
  receivedAt: 1_753_000_000_000,
  objectType: "Note",
  relayedBy: null,
  activity: {
    type: "Create",
    actor: "https://remote.example/users/alice",
    object: { type: "Note", content: "<p>hi</p>" },
  },
};

/** A backend that keeps what it was asked. */
function makeBackend() {
  const asked: { query: BackendPageQuery; filter?: BackendPublicFilter }[] = [];
  const follows: [string, boolean][] = [];
  const hashtag = (name: string, following: boolean): BackendHashtag => ({
    name,
    following,
    history: [{ day: 1_798_070_400, uses: 3, accounts: 2 }],
  });
  const backend: MastodonBackend = {
    account: async () => ({
      counts: { followers: 0, following: 0, statuses: 0 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async () => null,
    publicTimeline: async (query, filter) => {
      asked.push({ query, filter });
      return { entries: [post] };
    },
    hashtag: async (name) => hashtag(name, true),
    setHashtagFollowing: async (name, following) => {
      follows.push([name, following]);
      return hashtag(name, following);
    },
    followedHashtags: async (query) => {
      asked.push({ query });
      return {
        entries: [hashtag("Web", true)],
        firstCursor: "9",
        lastCursor: "7",
      };
    },
  };
  return { backend, asked, follows };
}

let token: string;

beforeEach(async () => {
  await resetDb();
  token = await obtainAccessToken();
});

const send = (
  path: string,
  config: Partial<typeof testConfig>,
  init: RequestInit = {},
  bearer: string | null = token,
) =>
  api({ ...testConfig, ...config })(
    new Request(`https://owner.example${path}`, {
      ...init,
      headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` },
    }),
  );

describe("hashtagName", () => {
  it.each([
    ["web", "web"],
    ["#Web", "Web"],
    ["日本", "日本"],
    ["#", null],
    ["", null],
    ["..", null],
    ["two words", null],
    ["a#b", null],
    ["x".repeat(201), null],
  ])("reads %j as %j", (value, name) => {
    expect(hashtagName(value)).toBe(name);
  });
});

describe("GET /api/v1/timelines/tag/:hashtag", () => {
  it("asks for the posts with the hashtag, and gives their pages", async () => {
    const { backend, asked } = makeBackend();
    const res = await send(
      "/api/v1/timelines/tag/%E6%97%A5%E6%9C%AC?limit=5&max_id=99",
      { backend },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject([
      { id: post.id, content: "<p>hi</p>" },
    ]);
    expect(res.headers.get("link")).toContain(`max_id=${post.id}`);
    expect(asked).toEqual([
      {
        query: {
          limit: 5,
          maxId: "99",
          sinceId: undefined,
          minId: undefined,
        },
        filter: {
          onlyMedia: false,
          hashtags: { any: ["日本"], all: [], none: [] },
        },
      },
    ]);
  });

  it("passes on more hashtags, four of each kind at most", async () => {
    const { backend, asked } = makeBackend();
    await send(
      "/api/v1/timelines/tag/web?any[]=a&any[]=%23b&any[]=no%20tag&any[]=c&any[]=d&any[]=e&all[]=f&none[]=g",
      { backend },
    );
    expect(asked[0]?.filter?.hashtags).toEqual({
      any: ["web", "a", "b", "c", "d"],
      all: ["f"],
      none: ["g"],
    });
  });

  it.each([
    ["local=true", "local"],
    ["remote=1", "remote"],
    ["local=true&remote=true", undefined],
    ["local=false", undefined],
  ])("reads %s as the origin %s", async (query, origin) => {
    const { backend, asked } = makeBackend();
    await send(`/api/v1/timelines/tag/web?${query}`, { backend });
    expect(asked[0]?.filter?.origin).toBe(origin);
  });

  it("answers 404 for what is no hashtag", async () => {
    const { backend } = makeBackend();
    const res = await send("/api/v1/timelines/tag/two%20words", { backend });
    expect(res.status).toBe(404);
  });
});

describe("GET /api/v1/timelines/public", () => {
  it("asks for all public posts without replies", async () => {
    const { backend, asked } = makeBackend();
    const res = await send(
      "/api/v1/timelines/public?local=true&only_media=true",
      { backend },
    );
    expect(await res.json()).toHaveLength(1);
    expect(asked[0]?.filter).toEqual({
      origin: "local",
      onlyMedia: true,
      excludeReplies: true,
    });
  });
});

describe("GET /api/v1/timelines/link", () => {
  it("asks for the public posts with that link, and keeps it in the pages", async () => {
    const { backend, asked } = makeBackend();
    const link = "https://news.example/a?id=1&page=2";
    const path = `/api/v1/timelines/link?url=${encodeURIComponent(link)}`;
    const res = await send(`${path}&limit=5`, { backend });
    expect(await res.json()).toHaveLength(1);
    expect(asked).toMatchObject([{ query: { limit: 5 }, filter: { link } }]);
    const next = /<([^>]+)>; rel="next"/.exec(res.headers.get("link") ?? "");
    expect(new URL(next![1]!).searchParams.get("url")).toBe(link);
  });

  it.each(["", "?url=", "?url=news", "?url=javascript:alert(1)"])(
    "finds nothing for %j",
    async (query) => {
      const { backend, asked } = makeBackend();
      const res = await send(`/api/v1/timelines/link${query}`, { backend });
      expect(res.status).toBe(404);
      expect(asked).toEqual([]);
    },
  );
});

describe("the public, hashtag and link timelines", () => {
  const paths = [
    "/api/v1/timelines/public",
    "/api/v1/timelines/tag/web",
    "/api/v1/timelines/link?url=https://news.example/a",
  ];

  it.each(paths)("GET %s is for the owner alone", async (path) => {
    const { backend, asked } = makeBackend();
    const appToken = await obtainAccessToken("client_credentials");
    expect((await send(path, { backend }, {}, null)).status).toBe(401);
    expect((await send(path, { backend }, {}, appToken)).status).toBe(422);
    expect(asked).toEqual([]);
  });

  it.each(paths)("GET %s is empty without a backend for it", async (path) => {
    const { backend } = makeBackend();
    for (const config of [
      {},
      { backend: { ...backend, publicTimeline: undefined } },
    ]) {
      const res = await send(path, config);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([]);
    }
  });
});

describe("GET /api/v1/tags/:name", () => {
  // Ice Cubes ends the address with a slash.
  it.each(["/api/v1/tags/Web", "/api/v1/tags/Web/"])(
    "answers %s to the owner",
    async (path) => {
      const { backend } = makeBackend();
      const res = await send(path, { backend });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        id: "web",
        name: "Web",
        url: "https://owner.example/tags/Web",
        history: [{ day: "1798070400", uses: "3", accounts: "2" }],
        following: true,
        featuring: false,
      });
    },
  );

  it("is public, and then says nothing about the owner", async () => {
    const { backend } = makeBackend();
    for (const bearer of [
      null,
      "wrong",
      await obtainAccessToken("client_credentials"),
      await obtainAccessToken("authorization_code", "read:statuses"),
    ]) {
      const res = await send("/api/v1/tags/a%2Fb", { backend }, {}, bearer);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        id: "a/b",
        name: "a/b",
        url: "https://owner.example/tags/a%2Fb",
        history: [],
      });
    }
  });

  it("shows a hashtag that is not followed without a backend for it", async () => {
    const res = await send("/api/v1/tags/web", {});
    expect(await res.json()).toMatchObject({ history: [], following: false });
  });

  it("answers 404 for what is no hashtag", async () => {
    expect((await send("/api/v1/tags/%23", {})).status).toBe(404);
  });
});

describe("POST /api/v1/tags/:name/follow and /unfollow", () => {
  const init = { method: "POST" };

  it("follows a hashtag, and ends that", async () => {
    const { backend, follows } = makeBackend();
    for (const [action, following] of [
      ["follow", true],
      ["unfollow", false],
    ] as const) {
      const res = await send(
        `/api/v1/tags/web/${action}`,
        { backend, allowWrites: true },
        init,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ name: "web", following });
    }
    expect(follows).toEqual([
      ["web", true],
      ["web", false],
    ]);
  });

  it("needs the opt-in, the owner and write:follows", async () => {
    const { backend, follows } = makeBackend();
    const status = async (
      bearer: string | null,
      config: Partial<typeof testConfig> = { backend, allowWrites: true },
      name = "web",
    ) =>
      (await send(`/api/v1/tags/${name}/follow`, config, init, bearer)).status;
    expect(await status(token, { backend })).toBe(404);
    expect(await status(token, { allowWrites: true })).toBe(404);
    expect(await status(null)).toBe(401);
    expect(await status(await obtainAccessToken("client_credentials"))).toBe(
      422,
    );
    const scoped = (scopes: string) =>
      obtainAccessToken("authorization_code", scopes);
    expect(await status(await scoped("read write:statuses"))).toBe(403);
    expect(await status(token, undefined, "no%20tag")).toBe(404);
    expect(follows).toEqual([]);
    expect(await status(await scoped("write:follows"))).toBe(200);
  });
});

describe("GET /api/v1/followed_tags", () => {
  it("lists them, with the cursors of the backend", async () => {
    const { backend, asked } = makeBackend();
    const res = await send("/api/v1/followed_tags?limit=900", { backend });
    expect(await res.json()).toMatchObject([{ name: "Web", following: true }]);
    expect(asked[0]?.query.limit).toBe(200);
    const link = res.headers.get("link");
    expect(link).toContain("max_id=7");
    expect(link).toContain("min_id=9");
  });

  it("is empty without a backend for it", async () => {
    const res = await send("/api/v1/followed_tags", {});
    expect(await res.json()).toEqual([]);
  });
});

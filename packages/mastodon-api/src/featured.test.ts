import { beforeEach, describe, expect, it } from "vitest";

import type { BackendFeaturedHashtag } from "./backend-featured.js";
import type { BackendPageQuery, MastodonBackend } from "./backend.js";
import { encodeRemoteAccountId } from "./entities.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

const ALICE = "https://remote.example/users/alice";
const BOB = "https://remote.example/users/bob";
const alice = encodeRemoteAccountId(ALICE);
const bob = encodeRemoteAccountId(BOB);
const ACCOUNTS = "/api/v1/accounts";
const TAGS = "/api/v1/featured_tags";

/** The owner follows Alice and not Bob, and can feature two hashtags. */
function makeBackend() {
  const accounts = new Set<string>();
  const hashtags = new Map<string, BackendFeaturedHashtag>();
  const queries: BackendPageQuery[] = [];
  const relationship = (actor: string) => ({
    actor,
    following: actor === ALICE,
    requested: false,
    followedBy: false,
    requestedBy: false,
    blocking: false,
    endorsed: accounts.has(actor),
  });
  const tag = (name: string) => ({
    name,
    following: true,
    featuring: hashtags.has(name.toLowerCase()),
    history: [{ day: 1_798_070_400, uses: 3, accounts: 2 }],
  });
  const backend: MastodonBackend = {
    account: async () => ({
      counts: { followers: 0, following: 1, statuses: 0 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async () => null,
    relationships: async (actors) => actors.map(relationship),
    hashtag: async (name) => tag(name),
    featured: {
      accounts: async (query) => {
        queries.push(query);
        return {
          entries: [...accounts].map((actor) => ({ actor, name: "Alice" })),
          ...(accounts.size > 0 ? { firstCursor: "9", lastCursor: "7" } : {}),
        };
      },
      setAccount: async (actor, featured) => {
        if (featured && actor !== ALICE) return null;
        if (featured) accounts.add(actor);
        else accounts.delete(actor);
        return relationship(actor);
      },
      hashtags: async () => [...hashtags.values()],
      addHashtag: async (name) => {
        const key = name.toLowerCase();
        const known = hashtags.get(key);
        if (known) return known;
        if (hashtags.size === 2) return { refused: 422, message: "Too many" };
        const hashtag = {
          id: String(hashtags.size + 1),
          name,
          posts: 4,
          lastPostAt: Date.UTC(2026, 11, 24, 23, 59),
        };
        hashtags.set(key, hashtag);
        return hashtag;
      },
      removeHashtag: async (by) => {
        const found = [...hashtags].find(([key, { id }]) =>
          "id" in by ? id === by.id : key === by.name.toLowerCase(),
        );
        return !!found && hashtags.delete(found[0]);
      },
      suggestedHashtags: async () => [tag("fig")],
    },
  };
  return { backend, accounts, hashtags, queries };
}

let token: string;

beforeEach(async () => {
  await resetDb();
  token = await obtainAccessToken();
});

const send = (
  path: string,
  config: Partial<typeof testConfig>,
  method = "GET",
  bearer: string | null = token,
  body?: BodyInit,
) =>
  api({ ...testConfig, allowWrites: true, ...config })(
    new Request(`https://owner.example${path}`, {
      method,
      body,
      headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` },
    }),
  );

describe("featured accounts", () => {
  it.each([
    ["endorse", "unendorse"],
    ["pin", "unpin"],
  ])("POST .../%s and /%s give the same result", async (on, off) => {
    const { backend, accounts } = makeBackend();
    const press = async (action: string) => {
      const res = await send(
        `${ACCOUNTS}/${alice}/${action}`,
        { backend },
        "POST",
      );
      expect(res.status).toBe(200);
      return res.json();
    };
    const featured = { id: alice, following: true, endorsed: true };
    expect(await press(on)).toMatchObject(featured);
    expect(await press(on)).toMatchObject(featured);
    expect([...accounts]).toEqual([ALICE]);
    const relationships = await send(
      `${ACCOUNTS}/relationships?id[]=${alice}`,
      { backend },
    );
    expect(await relationships.json()).toMatchObject([featured]);
    expect(await press(off)).toMatchObject({ ...featured, endorsed: false });
    expect(await press(off)).toMatchObject({ ...featured, endorsed: false });
    expect(accounts.size).toBe(0);
  });

  it("refuses an account that the owner does not follow, and the owner", async () => {
    const { backend, accounts } = makeBackend();
    for (const id of [bob, "1"]) {
      const res = await send(`${ACCOUNTS}/${id}/endorse`, { backend }, "POST");
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({
        error:
          "Validation failed: You must be already following the person you want to endorse",
      });
    }
    const unknown = await send(`${ACCOUNTS}/x/endorse`, { backend }, "POST");
    expect(unknown.status).toBe(404);
    expect(accounts.size).toBe(0);
  });

  it("shows the owner's list to everyone, and none for another account", async () => {
    const { backend, accounts, queries } = makeBackend();
    accounts.add(ALICE);
    const path = `${ACCOUNTS}/1/endorsements`;
    const appToken = await obtainAccessToken("client_credentials");
    for (const bearer of [null, appToken, token]) {
      const res = await send(`${path}?limit=0`, { backend }, "GET", bearer);
      expect(await res.json()).toMatchObject([
        { id: alice, display_name: "Alice" },
      ]);
      expect(res.headers.get("link")).toContain("max_id=7");
    }
    // `limit=0` gives all of them only to the owner.
    expect(queries.map(({ limit }) => limit)).toEqual([40, 40, 40]);
    const other = await send(`${ACCOUNTS}/${alice}/endorsements`, { backend });
    expect(await other.json()).toEqual([]);
    const unknown = await send(`${ACCOUNTS}/x/endorsements`, { backend });
    expect(unknown.status).toBe(404);
  });

  it("refuses a token that is not good on the public list", async () => {
    const { backend } = makeBackend();
    const path = `${ACCOUNTS}/1/endorsements`;
    const push = await obtainAccessToken("authorization_code", "push");
    expect((await send(path, { backend }, "GET", "x")).status).toBe(401);
    expect((await send(path, { backend }, "GET", push)).status).toBe(403);
  });

  it("GET /api/v1/endorsements has pages, and all of them with limit=0", async () => {
    const { backend, accounts, queries } = makeBackend();
    accounts.add(ALICE);
    const path = "/api/v1/endorsements";
    const page = await send(`${path}?limit=5&max_id=8`, { backend });
    expect(await page.json()).toMatchObject([{ id: alice }]);
    expect(page.headers.get("link")).toContain("max_id=7");
    const all = await send(`${path}?limit=0`, { backend });
    expect(all.headers.get("link")).toBeNull();
    expect(queries).toMatchObject([
      { limit: 5, maxId: "8" },
      { limit: Infinity },
    ]);
    const appToken = await obtainAccessToken("client_credentials");
    expect((await send(path, { backend }, "GET", appToken)).status).toBe(422);
  });
});

describe("featured hashtags", () => {
  const web = {
    id: "1",
    name: "Web",
    url: "https://owner.example/tags/Web",
    statuses_count: "4",
    last_status_at: "2026-12-24",
  };

  it("features one from a form, JSON or the query, and lists it", async () => {
    const { backend, hashtags } = makeBackend();
    const form = new URLSearchParams({ name: "#Web" });
    const created = await send(TAGS, { backend }, "POST", token, form);
    expect(created.status).toBe(200);
    expect(await created.json()).toEqual(web);
    const again = await send(`${TAGS}?name=web`, { backend }, "POST");
    expect(await again.json()).toEqual(web);
    expect(hashtags.size).toBe(1);
    for (const path of [TAGS, `${ACCOUNTS}/1/featured_tags`]) {
      expect(await (await send(path, { backend })).json()).toEqual([web]);
    }
    const other = `${ACCOUNTS}/${alice}/featured_tags`;
    expect(await (await send(other, { backend })).json()).toEqual([]);
  });

  it("has no date for one without posts", async () => {
    const { backend, hashtags } = makeBackend();
    hashtags.set("web", { id: "1", name: "Web", posts: 0 });
    expect(await (await send(TAGS, { backend })).json()).toEqual([
      { ...web, statuses_count: "0", last_status_at: null },
    ]);
  });

  it.each(["", "?name=", "?name=two%20words", "?name=%23"])(
    "refuses %j",
    async (query) => {
      const { backend, hashtags } = makeBackend();
      const res = await send(`${TAGS}${query}`, { backend }, "POST");
      expect(res.status).toBe(422);
      expect(hashtags.size).toBe(0);
    },
  );

  it("passes on why the backend refuses", async () => {
    const { backend } = makeBackend();
    for (const name of ["a", "b"]) {
      await send(`${TAGS}?name=${name}`, { backend }, "POST");
    }
    for (const path of [`${TAGS}?name=c`, "/api/v1/tags/c/feature"]) {
      const res = await send(path, { backend }, "POST");
      expect(res.status, path).toBe(422);
      expect(await res.json()).toEqual({ error: "Too many" });
    }
  });

  it("deletes one by its id", async () => {
    const { backend, hashtags } = makeBackend();
    await send(`${TAGS}?name=web`, { backend }, "POST");
    expect((await send(`${TAGS}/9`, { backend }, "DELETE")).status).toBe(404);
    const res = await send(`${TAGS}/1`, { backend }, "DELETE");
    expect(await res.json()).toEqual({});
    expect(hashtags.size).toBe(0);
  });

  it("features and unfeatures by the name, and answers the tag", async () => {
    const { backend, hashtags } = makeBackend();
    for (const [action, featuring] of [
      ["feature", true],
      ["feature", true],
      ["unfeature", false],
      ["unfeature", false],
    ] as const) {
      const path = `/api/v1/tags/Web/${action}`;
      const res = await send(path, { backend }, "POST");
      expect(await res.json()).toMatchObject({
        name: "Web",
        featuring,
        following: true,
      });
      expect(hashtags.size).toBe(featuring ? 1 : 0);
    }
    const bad = await send("/api/v1/tags/a%20b/feature", { backend }, "POST");
    expect(bad.status).toBe(404);
  });

  it("suggests hashtags", async () => {
    const { backend } = makeBackend();
    const res = await send(`${TAGS}/suggestions`, { backend });
    expect(await res.json()).toMatchObject([
      { name: "fig", featuring: false, following: true },
    ]);
  });

  it("says that a hashtag is featured only to the owner", async () => {
    const { backend } = makeBackend();
    await send("/api/v1/tags/web/feature", { backend }, "POST");
    const mine = await send("/api/v1/tags/web", { backend });
    expect(await mine.json()).toMatchObject({ featuring: true });
    const others = await send("/api/v1/tags/web", { backend }, "GET", null);
    expect(await others.json()).not.toHaveProperty("featuring");
  });
});

describe("the writes", () => {
  const writes: readonly (readonly [string, string])[] = [
    ...["endorse", "unendorse", "pin", "unpin"].map(
      (action) => ["POST", `${ACCOUNTS}/${alice}/${action}`] as const,
    ),
    ["POST", `${TAGS}?name=web`],
    ["DELETE", `${TAGS}/1`],
    ["POST", "/api/v1/tags/web/feature"],
    ["POST", "/api/v1/tags/web/unfeature"],
  ];

  it.each(writes)(
    "%s %s needs the owner and the scope",
    async (method, path) => {
      const { backend, accounts, hashtags } = makeBackend();
      const status = async (bearer: string | null) =>
        (await send(path, { backend }, method, bearer)).status;
      expect(await status(null)).toBe(401);
      expect(await status(await obtainAccessToken("client_credentials"))).toBe(
        422,
      );
      for (const scopes of ["read push", "write:follows follow"]) {
        const bearer = await obtainAccessToken("authorization_code", scopes);
        expect(await status(bearer), scopes).toBe(403);
      }
      expect(accounts.size + hashtags.size).toBe(0);
      const granted = await obtainAccessToken(
        "authorization_code",
        "write:accounts",
      );
      expect(await status(granted)).toBe(method === "DELETE" ? 404 : 200);
    },
  );

  it.each(writes)(
    "%s %s is not there without the opt-in",
    async (method, path) => {
      const { backend } = makeBackend();
      for (const config of [
        { backend, allowWrites: false },
        { backend: { ...backend, featured: undefined } },
        {},
      ]) {
        expect((await send(path, config, method)).status).toBe(404);
      }
    },
  );
});

describe("without a backend for it", () => {
  it.each([
    "/api/v1/endorsements",
    `${ACCOUNTS}/1/endorsements`,
    TAGS,
    `${TAGS}/suggestions`,
    `${ACCOUNTS}/1/featured_tags`,
  ])("GET %s is empty", async (path) => {
    const res = await send(path, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it("tells an app how many hashtags it can feature", async () => {
    const { backend } = makeBackend();
    const limit = async (config: Partial<typeof testConfig>) => {
      const res = await send("/api/v2/instance", config);
      const { configuration } = (await res.json()) as {
        configuration: { accounts: { max_featured_tags: number } };
      };
      return configuration.accounts.max_featured_tags;
    };
    expect(await limit({ backend })).toBe(10);
    expect(await limit({ backend, allowWrites: false })).toBe(0);
    expect(await limit({})).toBe(0);
  });
});

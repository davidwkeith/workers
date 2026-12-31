import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BackendEntry, MastodonBackend } from "./backend.js";
import { createFilterStore } from "./filter-store.js";
import {
  api,
  obtainAccessToken,
  resetDb,
  testConfig,
  testEnv,
} from "./test-harness.js";

type Json = Record<string, unknown>;

const ALICE = "https://remote.example/users/alice";

const entry = (
  id: string,
  object: Json,
  fields: Partial<BackendEntry> = {},
): BackendEntry => ({
  id,
  activity: {
    type: "Create",
    actor: ALICE,
    object: { type: "Note", ...object },
  },
  receivedAt: 1_753_000_000_000,
  objectType: "Note",
  relayedBy: null,
  ...fields,
});

const football = entry("10", { content: "<p>The <b>foot</b>ball game</p>" });
const quiet = entry("11", { content: "<p>Tea</p>" });
const boost = entry(
  "12",
  {},
  {
    activity: { type: "Announce", actor: ALICE, object: `${ALICE}/10` },
    objectType: null,
    boost: {
      id: "10",
      authorIri: ALICE,
      authorIsOwner: false,
      object: football.activity["object"] as Json,
    },
  },
);
const posts = [football, quiet, boost];
const page = async () => ({ entries: posts });

const backend: MastodonBackend = {
  account: async () => ({
    counts: { followers: 0, following: 0, statuses: 0 },
  }),
  timeline: page,
  publicTimeline: page,
  // The rest of the lists is in `lists.test.ts`.
  lists: {
    get: async (id: string) => ({ id }),
    timeline: page,
  } as unknown as MastodonBackend["lists"],
  // The rest of the conversations is in `conversations.test.ts`.
  conversations: {
    all: async () => ({
      entries: (await page()).entries.map((lastPost, index) => ({
        id: String(index),
        unread: false,
        participants: [],
        lastPost,
      })),
    }),
    posts: page,
  } as unknown as MastodonBackend["conversations"],
  ownStatuses: page,
  pinnedStatuses: async () => posts,
  accountStatuses: page,
  interactedWith: page,
  setInteraction: async () => football,
  publishStatus: async () => football,
  deleteStatus: async () => football,
  context: async () => ({ ancestors: [football], descendants: [quiet] }),
  search: async () => ({ accounts: [], statuses: posts }),
  entry: async (id) => posts.find((post) => post.id === id) ?? null,
  notification: async () => mention,
  notifications: async () => ({ entries: [mention] }),
};
const mention = entry("20", {
  content: "<p>football?</p>",
  tag: [{ type: "Mention", href: "https://owner.example/", name: "@owner" }],
});

let token: string;

beforeEach(async () => {
  await resetDb();
  token = await obtainAccessToken();
});

async function send(
  call: string,
  body?: Json | URLSearchParams,
  { bearer = token, allowWrites = true } = {},
): Promise<{ status: number; json: unknown }> {
  const [method, path] = call.split(" ") as [string, string];
  const isForm = body instanceof URLSearchParams;
  const res = await api({ ...testConfig, backend, allowWrites })(
    new Request(`https://owner.example/api/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(body && !isForm ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: isForm ? body : JSON.stringify(body) } : {}),
    }),
  );
  return { status: res.status, json: await res.json() };
}

/** Send a request that must work. */
async function ok<T = Json>(
  call: string,
  body?: Json | URLSearchParams,
): Promise<T> {
  const { status, json } = await send(call, body);
  expect(status, `${call}: ${JSON.stringify(json)}`).toBe(200);
  return json as T;
}

const sport = (fields: Json = {}) =>
  ok("POST v2/filters", {
    title: "Sport",
    context: ["home", "public"],
    keywords_attributes: [{ keyword: "football" }],
    ...fields,
  });

describe("/api/v2/filters", () => {
  it("creates a filter with keywords, and lists it", async () => {
    const filter = await sport({
      filter_action: "hide",
      keywords_attributes: [
        { keyword: "football", whole_word: false },
        { keyword: "", whole_word: "" },
        { keyword: "goal" },
      ],
    });
    expect(filter).toEqual({
      id: "1",
      title: "Sport",
      context: ["home", "public"],
      expires_at: null,
      filter_action: "hide",
      keywords: [
        { id: "1", keyword: "football", whole_word: false },
        { id: "2", keyword: "goal", whole_word: true },
      ],
      statuses: [],
    });
    expect(await ok("GET v2/filters")).toEqual([filter]);
    expect(await ok("GET v2/filters/1")).toEqual(filter);
  });

  it("takes the form that Tusky sends", async () => {
    const body = new URLSearchParams([
      ["title", "Sport"],
      ["context[]", "home"],
      ["context[]", "thread"],
      ["filter_action", "warn"],
      ["expires_in", ""],
    ]);
    expect(await ok("POST v2/filters", body)).toMatchObject({
      context: ["home", "thread"],
      filter_action: "warn",
      expires_at: null,
      keywords: [],
    });
  });

  it("changes only what the request names", async () => {
    await sport({ expires_in: 3600 });
    const before = await ok("GET v2/filters/1");
    expect(await ok("PUT v2/filters/1", { title: "Games" })).toEqual({
      ...before,
      title: "Games",
    });
    expect(
      await ok("PUT v2/filters/1", { context: ["account"], expires_in: null }),
    ).toEqual({
      ...before,
      title: "Games",
      context: ["account"],
      expires_at: null,
    });
  });

  it("adds, changes and removes keywords in one request", async () => {
    await sport({
      keywords_attributes: [{ keyword: "a" }, { keyword: "b" }],
    });
    const changed = await ok("PUT v2/filters/1", {
      keywords_attributes: [
        { id: "1", keyword: "A", whole_word: false },
        { id: "2", _destroy: true },
        { keyword: "c" },
      ],
    });
    expect(changed["keywords"]).toEqual([
      { id: "1", keyword: "A", whole_word: false },
      { id: "3", keyword: "c", whole_word: true },
    ]);
  });

  it("changes nothing when one part is wrong", async () => {
    await sport();
    const before = await ok("GET v2/filters/1");
    const wrongId = { keywords_attributes: [{ id: "9", keyword: "x" }] };
    expect(
      (await send("PUT v2/filters/1", { title: "New", ...wrongId })).status,
    ).toBe(404);
    const blank = { keywords_attributes: [{ id: "1", keyword: " " }] };
    expect(
      (await send("PUT v2/filters/1", { title: "New", ...blank })).status,
    ).toBe(422);
    expect(await ok("GET v2/filters/1")).toEqual(before);
    // The id of a keyword in another filter is not one of this filter.
    await sport();
    const other = { keywords_attributes: [{ id: "2", keyword: "x" }] };
    expect((await send("PUT v2/filters/1", other)).status).toBe(404);
  });

  it.each([
    [{ title: "" }, "Title can't be blank"],
    [{ title: "x".repeat(257) }, "Title is too long"],
    [{ context: [] }, "Context None or invalid context supplied"],
    [{ context: ["home", "lists"] }, "Context None or invalid"],
    [{ filter_action: "drop" }, "Filter action is not included"],
    // Newer than the version that the instance reports; Ice Cubes drops a page
    // of posts for it.
    [{ filter_action: "blur" }, "Filter action is not included"],
    [{ expires_in: "soon" }, "Expires in is not a number"],
    [{ expires_in: 1e15 }, "Expires in is not a number"],
    [
      { keywords_attributes: [{ keyword: "x".repeat(513) }] },
      "Keyword is too long",
    ],
    [{ keywords_attributes: [{ whole_word: true }] }, "Keyword can't be blank"],
  ])("refuses %j", async (fields, message) => {
    const { status, json } = await send("POST v2/filters", {
      title: "Sport",
      context: ["home"],
      ...fields,
    });
    expect(status).toBe(422);
    expect((json as { error: string }).error).toContain(message);
    expect(await ok("GET v2/filters")).toEqual([]);
  });

  it("refuses a filter without a title or a context", async () => {
    expect((await send("POST v2/filters", { title: "x" })).status).toBe(422);
    expect((await send("POST v2/filters", { context: ["home"] })).status).toBe(
      422,
    );
  });

  it("has a limit on the number of filters and keywords", async () => {
    const words = (count: number, from = 0) =>
      Array.from({ length: count }, (_, i) => ({ keyword: `word${from + i}` }));
    const { id, keywords } = await sport({ keywords_attributes: words(499) });
    await ok(`POST v2/filters/${id}/keywords`, { keyword: "the last one" });

    const one = { title: "More", context: ["home"] };
    for (const [call, body] of [
      ["POST v2/filters", { ...one, keywords_attributes: words(1) }],
      [`PUT v2/filters/${id}`, { keywords_attributes: words(1) }],
      [`POST v2/filters/${id}/keywords`, { keyword: "x" }],
      ["POST v1/filters", { phrase: "x", context: ["home"] }],
    ] as const) {
      expect((await send(call, body)).status, call).toBe(422);
    }
    // One goes and another comes.
    const [first] = keywords as Json[];
    await ok(`PUT v2/filters/${id}`, {
      keywords_attributes: [{ id: first!["id"], _destroy: true }, ...words(1)],
    });

    const store = createFilterStore(testEnv);
    const settings = { ...one, action: "warn", expiresAt: null } as const;
    for (let count = 1; count < 100; count++) {
      await store.create({ ...settings, context: ["home"] }, []);
    }
    expect((await send("POST v2/filters", one)).status).toBe(422);
    await ok(`PUT v2/filters/${id}`, { title: "Still can change" });
  });

  it("deletes a filter with all that is in it", async () => {
    await sport();
    await ok("POST v2/filters/1/statuses", { status_id: "11" });
    expect(await ok("DELETE v2/filters/1")).toEqual({});
    for (const path of ["1", "keywords/1", "statuses/1", "1/keywords"]) {
      expect((await send(`GET v2/filters/${path}`)).status, path).toBe(404);
    }
    // The id is not used again.
    expect((await sport())["id"]).toBe("2");
  });
});

describe("the keywords of a filter", () => {
  it("has a call for each step", async () => {
    await sport();
    // Ice Cubes puts them in the query.
    const added = await ok(
      "POST v2/filters/1/keywords?keyword=goal&whole_word=false",
    );
    expect(added).toEqual({ id: "2", keyword: "goal", whole_word: false });
    expect(await ok("GET v2/filters/1/keywords")).toEqual([
      { id: "1", keyword: "football", whole_word: true },
      added,
    ]);
    const changed = { id: "2", keyword: "goals", whole_word: true };
    expect(
      await ok(
        "PUT v2/filters/keywords/2",
        new URLSearchParams({ keyword: "goals", whole_word: "true" }),
      ),
    ).toEqual(changed);
    expect(await ok("GET v2/filters/keywords/2")).toEqual(changed);
    expect(await ok("DELETE v2/filters/keywords/2")).toEqual({});
    expect((await send("GET v2/filters/keywords/2")).status).toBe(404);
    expect(await ok("GET v2/filters/1/keywords")).toHaveLength(1);
  });

  it("ignores extra spaces, which a phone adds to a word", async () => {
    await sport({ keywords_attributes: [] });
    const keyword = " football   game ";
    expect(
      (await ok("POST v2/filters/1/keywords", { keyword }))["keyword"],
    ).toBe("football game");
    const status = await ok("GET v1/statuses/10");
    expect(status["filtered"]).toHaveLength(1);
  });

  it("refuses a blank one, and one for a filter that is not there", async () => {
    await sport();
    expect((await send("POST v2/filters/1/keywords", {})).status).toBe(422);
    expect(
      (await send("POST v2/filters/9/keywords", { keyword: "a" })).status,
    ).toBe(404);
  });
});

describe("the posts of a filter", () => {
  it("has a call for each step", async () => {
    await sport();
    const added = await ok("POST v2/filters/1/statuses", { status_id: "11" });
    expect(added).toEqual({ id: "1", status_id: "11" });
    expect(await ok("GET v2/filters/1/statuses")).toEqual([added]);
    expect(await ok("GET v2/filters/statuses/1")).toEqual(added);
    expect(await ok("DELETE v2/filters/statuses/1")).toEqual({});
    expect((await send("DELETE v2/filters/statuses/1")).status).toBe(404);
  });

  it("refuses a post that is not held, or that it has already", async () => {
    await sport();
    await ok("POST v2/filters/1/statuses", { status_id: "11" });
    for (const status_id of ["11", "99", ""]) {
      expect(
        (await send("POST v2/filters/1/statuses", { status_id })).status,
        status_id,
      ).toBe(422);
    }
  });
});

describe("who may use the filters", () => {
  const reads = [
    "GET v2/filters",
    "GET v2/filters/1",
    "GET v2/filters/1/keywords",
    "GET v2/filters/keywords/1",
    "GET v2/filters/1/statuses",
    "GET v2/filters/statuses/1",
  ];
  const writes: readonly (readonly [string, Json?])[] = [
    ["POST v2/filters", { title: "a", context: ["home"] }],
    ["PUT v2/filters/1", { title: "b" }],
    ["POST v2/filters/1/keywords", { keyword: "a" }],
    ["PUT v2/filters/keywords/1", { keyword: "b" }],
    ["POST v2/filters/1/statuses", { status_id: "10" }],
    ["DELETE v2/filters/statuses/1"],
    ["DELETE v2/filters/keywords/1"],
    ["DELETE v2/filters/1"],
  ];

  beforeEach(async () => {
    await sport();
    await ok("POST v2/filters/1/statuses", { status_id: "11" });
  });

  it("needs read:filters to read and write:filters to change", async () => {
    const reader = await obtainAccessToken(undefined, "read:filters");
    const writer = await obtainAccessToken(undefined, "write:filters");
    const app = await obtainAccessToken("client_credentials", "read write");
    for (const call of reads) {
      const status = async (bearer: string) =>
        (await send(call, undefined, { bearer })).status;
      expect(await status("none"), call).toBe(401);
      expect(await status(writer), call).toBe(403);
      expect(await status(app), call).toBe(422);
      expect(await status(reader), call).toBe(200);
    }
    for (const [call, body] of writes) {
      const status = async (bearer: string) =>
        (await send(call, body, { bearer })).status;
      expect(await status("none"), call).toBe(401);
      expect(await status(reader), call).toBe(403);
      expect(await status(app), call).toBe(422);
      expect(await status(writer), call).toBe(200);
    }
  });

  it("changes nothing without allowWrites", async () => {
    for (const [call, body] of writes) {
      expect(
        (await send(call, body, { allowWrites: false })).status,
        call,
      ).toBe(404);
    }
    expect(
      (await send("GET v2/filters", undefined, { allowWrites: false })).json,
    ).toHaveLength(1);
  });
});

describe("Status.filtered", () => {
  const ids = (status: Json | null | undefined) =>
    (status?.["filtered"] as Json[] | undefined)?.map(
      (result) => (result["filter"] as Json)["id"],
    );

  it("marks each post with the filters that match", async () => {
    await sport({ context: ["notifications"] });
    const [first, second, third] = await ok<Json[]>("GET v1/timelines/home");
    // Whatever the contexts are: the app compares them with its view.
    expect(first?.["filtered"]).toEqual([
      {
        filter: {
          id: "1",
          title: "Sport",
          context: ["notifications"],
          expires_at: null,
          filter_action: "warn",
        },
        keyword_matches: ["football"],
        status_matches: null,
      },
    ]);
    expect(second?.["filtered"]).toEqual([]);
    // A boost has the result of the post in it, as in Mastodon.
    expect(ids(third)).toEqual(["1"]);
    expect(ids(third?.["reblog"] as Json)).toEqual(["1"]);
  });

  it("marks posts by their id", async () => {
    await sport({ keywords_attributes: [] });
    await ok("POST v2/filters/1/statuses", { status_id: "10" });
    const home = await ok<Json[]>("GET v1/timelines/home");
    expect(home.map(ids)).toEqual([["1"], [], ["1"]]);
    expect(home[0]?.["filtered"]).toMatchObject([
      { keyword_matches: null, status_matches: ["10"] },
    ]);
  });

  it("marks only the boost when the filter names the boost", async () => {
    await sport({ keywords_attributes: [] });
    await ok("POST v2/filters/1/statuses", { status_id: "12" });
    const home = await ok<Json[]>("GET v1/timelines/home");
    expect(home.map(ids)).toEqual([[], [], ["1"]]);
    expect(home[2]?.["filtered"]).toMatchObject([{ status_matches: ["12"] }]);
  });

  it("does nothing any more when the filter has expired", async () => {
    await sport({ expires_in: 3600 });
    expect(ids(await ok("GET v1/statuses/10"))).toEqual(["1"]);
    // Phanpy sends the seconds that are left, which can be past.
    const expired = await ok("PUT v2/filters/1", { expires_in: -5 });
    expect(ids(await ok("GET v1/statuses/10"))).toEqual([]);
    // It is still in the list, so that the owner can use it again.
    expect(await ok("GET v2/filters")).toEqual([expired]);
  });

  it.each([
    "GET v1/timelines/public",
    "GET v1/timelines/tag/sport",
    "GET v1/timelines/list/1",
    "GET v1/timelines/direct",
    "GET v1/accounts/1/statuses",
    "GET v1/accounts/1/statuses?pinned=true",
    "GET v1/statuses?id[]=10&id[]=11&id[]=12",
    "GET v1/favourites",
    "GET v1/bookmarks",
  ])("is there in %s", async (call) => {
    await sport();
    expect((await ok<Json[]>(call)).map(ids)).toEqual([["1"], [], ["1"]]);
  });

  it("is there in each other answer with a post", async () => {
    await sport();
    const context = await ok<Record<string, Json[]>>(
      "GET v1/statuses/10/context",
    );
    expect(context["ancestors"]?.map(ids)).toEqual([["1"]]);
    expect(context["descendants"]?.map(ids)).toEqual([[]]);
    const conversations = await ok<Json[]>("GET v1/conversations");
    expect(
      conversations.map(({ last_status }) => ids(last_status as Json)),
    ).toEqual([["1"], [], ["1"]]);
    const search = await ok<Record<string, Json[]>>("GET v2/search?q=o");
    expect(search["statuses"]?.map(ids)).toEqual([["1"], [], ["1"]]);
    const [notification] = await ok<Json[]>("GET v1/notifications");
    expect(ids(notification?.["status"] as Json)).toEqual(["1"]);
    const one = await ok("GET v1/notifications/20");
    expect(ids(one["status"] as Json)).toEqual(["1"]);
    const grouped = await ok<Record<string, Json[]>>("GET v2/notifications");
    expect(grouped["statuses"]?.map(ids)).toEqual([["1"]]);
    for (const [call, body] of [
      ["POST v1/statuses/10/favourite"],
      ["POST v1/statuses", { status: "football" }],
      ["DELETE v1/statuses/10"],
    ] as const) {
      expect(ids(await ok(call, body)), call).toEqual(["1"]);
    }
  });

  it("compares the content warning and the alternative texts too", async () => {
    const warned = entry("30", { summary: "Football", content: "<p>…</p>" });
    const pictured = entry("31", {
      content: "",
      attachment: [
        { type: "Image", url: "https://a.example/1.png", name: "a football" },
      ],
    });
    const quoting = entry(
      "32",
      { content: "<p>Look</p>" },
      {
        quote: {
          id: "10",
          authorIri: ALICE,
          authorIsOwner: false,
          object: football.activity["object"] as Json,
        },
      },
    );
    await sport();
    const res = await api({
      ...testConfig,
      backend: {
        ...backend,
        timeline: async () => ({ entries: [warned, pictured, quoting] }),
      },
    })(
      new Request("https://owner.example/api/v1/timelines/home", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    const home = (await res.json()) as Json[];
    // Not for the post with the quote: the quoted one is marked.
    expect(home.map(ids)).toEqual([["1"], ["1"], []]);
    const quote = home[2]?.["quote"] as Json;
    expect(ids(quote["quoted_status"] as Json)).toEqual(["1"]);
  });
});

describe("a write when the filters cannot be read", () => {
  it("answers the post, because the write is done", async () => {
    const { AUTH_DB } = testEnv;
    const failing = {
      ...testEnv,
      AUTH_DB: {
        prepare: (sql: string) => {
          if (sql.includes("mastodon_filters")) throw new Error("no filters");
          return AUTH_DB.prepare(sql);
        },
        batch: AUTH_DB.batch.bind(AUTH_DB),
      } as D1Database,
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await api(
      { ...testConfig, backend, allowWrites: true },
      failing,
    )(
      new Request("https://owner.example/api/v1/statuses", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: new URLSearchParams({ status: "football" }),
      }),
    );
    expect(log).toHaveBeenCalled();
    log.mockRestore();
    expect(res.status).toBe(200);
    expect(((await res.json()) as Json)["filtered"]).toEqual([]);
  });
});

describe("createFilterStore", () => {
  it("adds nothing to a filter that is not there", async () => {
    const store = createFilterStore(testEnv);
    expect(
      await store.addKeyword(1, { keyword: "a", wholeWord: true }),
    ).toBeNull();
    expect(await store.addStatus(1, "10")).toBeNull();
  });
});

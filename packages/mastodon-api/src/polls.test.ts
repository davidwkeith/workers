import { beforeEach, describe, expect, it } from "vitest";

import type {
  BackendEditInput,
  BackendEntry,
  BackendPublishInput,
  MastodonBackend,
} from "./backend.js";
import { statusEntity } from "./entities.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

type Json = Record<string, unknown>;

const ALICE = "https://a.example/users/alice";
const END = "2099-01-02T03:04:05Z";

const option = (name: unknown, totalItems: unknown): Json => ({
  type: "Note",
  name,
  replies: { type: "Collection", totalItems },
});

const question = (fields: Json = {}): Json => ({
  id: "https://a.example/o/1",
  type: "Question",
  content: "<p>Tea?</p>",
  oneOf: [option("Yes", 3), option("No", 1)],
  votersCount: 4,
  endTime: END,
  ...fields,
});

const entry = (
  object: Json,
  fields: Partial<BackendEntry> = {},
): BackendEntry => ({
  id: "1",
  receivedAt: 1_753_000_000_100,
  objectType: "Question",
  relayedBy: null,
  source: 0,
  activity: { type: "Create", actor: ALICE, object },
  ...fields,
});

const viewer = (pollVotes: string[]) => ({
  favourited: false,
  reblogged: false,
  bookmarked: false,
  pollVotes,
});

const pollOf = (object: Json, fields: Partial<BackendEntry> = {}) =>
  statusEntity(entry(object, fields), { baseUrl: "https://owner.example" })
    .poll as Json | null;

describe("Status.poll", () => {
  it("has the options, the votes and what the owner chose", () => {
    expect(pollOf(question(), { viewer: viewer(["No"]) })).toEqual({
      id: "1",
      expires_at: "2099-01-02T03:04:05.000Z",
      expired: false,
      multiple: false,
      votes_count: 4,
      voters_count: 4,
      voted: true,
      own_votes: [1],
      options: [
        { title: "Yes", votes_count: 3 },
        { title: "No", votes_count: 1 },
      ],
      emojis: [],
    });
  });

  it("counts people and votes apart when each can choose more", () => {
    const object = question({
      oneOf: undefined,
      anyOf: [option("Red", 3), option("Green", 2)],
      votersCount: 3,
    });
    expect(pollOf(object)).toMatchObject({
      multiple: true,
      votes_count: 5,
      voters_count: 3,
      voted: false,
      own_votes: [],
    });
  });

  it("does not offer the owner to vote in their own", () => {
    expect(pollOf(question(), { source: 1 })).toMatchObject({
      voted: true,
      own_votes: [],
    });
  });

  it.each([
    [{ endTime: "2020-01-01T00:00:00Z" }, "2020-01-01T00:00:00.000Z", true],
    [{ closed: "2020-01-01T00:00:00Z" }, "2020-01-01T00:00:00.000Z", true],
    [{ closed: true }, "2099-01-02T03:04:05.000Z", true],
    [{ closed: false }, "2099-01-02T03:04:05.000Z", false],
    [{ endTime: undefined }, null, false],
    [{ endTime: "soon" }, null, false],
  ])("reads the end in %j", (fields, expiresAt, expired) => {
    expect(pollOf(question(fields))).toMatchObject({
      expires_at: expiresAt,
      expired,
    });
  });

  it("shows a result that the author hides as unknown", () => {
    const object = question({
      oneOf: [option("Yes", null), { type: "Note", name: "No" }],
    });
    expect(pollOf(object)).toMatchObject({
      votes_count: 4,
      options: [
        { title: "Yes", votes_count: null },
        { title: "No", votes_count: null },
      ],
    });
  });

  it("survives what a stranger can send", () => {
    const object = question({
      oneOf: [option(7, 1), null, "x", option("", 1), option("Yes", -1)],
      votersCount: "many",
      closed: {},
    });
    expect(pollOf(object)).toMatchObject({
      voters_count: null,
      votes_count: 0,
      options: [{ title: "Yes", votes_count: null }],
    });
    expect(pollOf(question({ oneOf: option("Yes", 1) }))).toMatchObject({
      options: [{ title: "Yes" }],
    });
    for (const none of [
      question({ oneOf: undefined }),
      question({ oneOf: [] }),
      question({ oneOf: 7 }),
      question({ type: "Note" }),
    ]) {
      expect(pollOf(none)).toBeNull();
    }
  });

  it("is in the boosted post, and not in the boost", () => {
    const opts = { baseUrl: "https://owner.example" };
    const relayed = statusEntity(
      entry(question(), { relayedBy: "https://g.example/c/tea" }),
      opts,
    );
    const boosted = statusEntity(
      {
        ...entry({}),
        activity: { type: "Announce", actor: ALICE, object: "https://a/1" },
        boost: {
          id: "7",
          authorIri: ALICE,
          authorIsOwner: false,
          object: question(),
        },
      },
      opts,
    );
    for (const status of [relayed, boosted]) {
      expect(status.poll).toBeNull();
      expect((status.reblog as Json).poll).toMatchObject({ votes_count: 4 });
    }
    expect((boosted.reblog as Json & { poll: Json }).poll.id).toBe("7");
  });
});

/** Holds a poll by Alice as `1`, the owner's own as `2`, and a note as `3`. */
function recordingBackend() {
  const published: BackendPublishInput[] = [];
  const edits: BackendEditInput[] = [];
  const votes: unknown[][] = [];
  const held: Record<string, BackendEntry> = {
    1: entry(question()),
    2: { ...entry(question(), { source: 1 }), id: "2" },
    3: { ...entry({ type: "Note", content: "x" }, { source: 1 }), id: "3" },
  };
  const backend: MastodonBackend = {
    account: async () => ({
      counts: { followers: 1, following: 2, statuses: 3 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async (id) => held[id] ?? null,
    publishStatus: async (input) => {
      published.push(input);
      return held[2]!;
    },
    editStatus: async (id, input) => {
      edits.push(input);
      return held[id]!;
    },
    statusHistory: async (id) => [held[id]!],
    vote: async (id, choices) => {
      votes.push([id, choices]);
      return id === "1"
        ? { ...held[1]!, viewer: viewer(["Yes"]) }
        : id === "2"
          ? { refused: 422, message: "Validation failed: no" }
          : null;
    },
  };
  return { backend, published, edits, votes };
}

let site: ReturnType<typeof recordingBackend>;
let token: string;

beforeEach(async () => {
  await resetDb();
  token = await obtainAccessToken();
  site = recordingBackend();
});

const send = (
  method: string,
  path: string,
  body?: Json | string,
  options: { token?: string; config?: Json } = {},
) =>
  api({
    ...testConfig,
    allowWrites: true,
    backend: site.backend,
    ...options.config,
  })(
    new Request(`https://owner.example/api/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${options.token ?? token}`,
        "content-type":
          typeof body === "string"
            ? "application/x-www-form-urlencoded"
            : "application/json",
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    }),
  );

const errorOf = async (response: Response) =>
  ((await response.json()) as { error: string }).error;

describe("GET /api/v1/polls/:id", () => {
  it("gives the poll of a held post", async () => {
    const response = await send("GET", "polls/1");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: "1", votes_count: 4 });
    for (const id of ["3", "9"]) {
      expect((await send("GET", `polls/${id}`)).status).toBe(404);
    }
  });
});

describe("POST /api/v1/polls/:id/votes", () => {
  it.each([
    // Ice Cubes sends the choices in the query.
    ["polls/1/votes?choices[]=0&choices[]=1", undefined],
    ["polls/1/votes", "choices[]=0&choices[]=1&choices[]=0"],
    ["polls/1/votes", { choices: [0, "1"] }],
  ])("takes the choices of %s with %j", async (path, body) => {
    const response = await send("POST", path, body);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: "1",
      voted: true,
      own_votes: [0],
    });
    expect(site.votes).toEqual([["1", [0, 1]]]);
  });

  it("refuses a request with no choice, and passes on a wrong one", async () => {
    const response = await send("POST", "polls/1/votes", {});
    expect(response.status).toBe(422);
    expect(await errorOf(response)).toContain("Choose an option");
    expect(site.votes).toEqual([]);
    await send("POST", "polls/1/votes", { choices: ["-1", "x", 1.5] });
    expect(site.votes).toEqual([["1", [-1]]]);
  });

  it("answers why the backend refuses", async () => {
    const refused = await send("POST", "polls/2/votes", { choices: [0] });
    expect(refused.status).toBe(422);
    expect(await errorOf(refused)).toBe("Validation failed: no");
    const unknown = await send("POST", "polls/9/votes", { choices: [0] });
    expect(unknown.status).toBe(404);
  });

  it("needs the opt-in, the owner and the scope", async () => {
    const status = async (options: { token?: string; config?: Json }) =>
      (await send("POST", "polls/1/votes", { choices: [0] }, options)).status;
    expect(await status({ config: { allowWrites: false } })).toBe(404);
    const { vote: _vote, ...without } = site.backend;
    expect(await status({ config: { backend: without } })).toBe(404);
    expect(await status({ token: "nope" })).toBe(401);
    const app = await obtainAccessToken("client_credentials", "write");
    expect(await status({ token: app })).toBe(422);
    for (const [scope, expected] of [
      ["read write:favourites", 403],
      ["write:statuses", 200],
    ] as const) {
      const scoped = await obtainAccessToken("authorization_code", scope);
      expect(await status({ token: scoped }), scope).toBe(expected);
    }
  });
});

describe("a new status with a poll", () => {
  const poll = { options: [" a ", "b", ""], expires_in: 300 };
  const plain = {
    options: ["a", "b"],
    expiresIn: 300,
    multiple: false,
    hideTotals: false,
  };

  it("takes JSON and a form", async () => {
    const form =
      "status=hi&poll[options][]=a&poll[options][]=b&poll[expires_in]=300&poll[multiple]=true&poll[hide_totals]=1";
    expect(
      (await send("POST", "statuses", { status: "hi", poll })).status,
    ).toBe(200);
    expect((await send("POST", "statuses", form)).status).toBe(200);
    expect(site.published).toEqual([
      { status: "hi", poll: plain },
      { status: "hi", poll: { ...plain, multiple: true, hideTotals: true } },
    ]);
  });

  it("takes a form with numbers in its lists", async () => {
    await send(
      "POST",
      "statuses",
      "status=hi&poll[options][0]=a&poll[options][1]=b&poll[expires_in]=300",
    );
    expect(site.published).toEqual([{ status: "hi", poll: plain }]);
  });

  it("is a status without one when the poll is empty", async () => {
    for (const empty of [null, {}]) {
      await send("POST", "statuses", { status: "hi", poll: empty });
    }
    expect(site.published).toEqual([{ status: "hi" }, { status: "hi" }]);
  });

  it.each([
    [{ options: ["a"] }, "more than one item"],
    [{ options: ["a", " "] }, "more than one item"],
    [{ options: ["a", "b", "c", "d", "e"] }, "more than 4 items"],
    [{ options: ["a", "b".repeat(51)] }, "longer than 50"],
    [{ options: ["a", "a "] }, "duplicate"],
    [{ expires_in: 299 }, "too short"],
    [{ expires_in: 2_629_747 }, "too long"],
    [{ expires_in: "soon" }, "must have an end"],
    [{ expires_in: null }, "must have an end"],
  ])("refuses %j", async (fields, reason) => {
    const response = await send("POST", "statuses", {
      status: "hi",
      poll: { ...poll, ...fields },
    });
    expect(response.status).toBe(422);
    expect(await errorOf(response)).toContain(reason);
    expect(site.published).toEqual([]);
  });

  it("counts characters as a person does", async () => {
    const response = await send("POST", "statuses", {
      status: "hi",
      poll: { ...poll, options: ["👩‍👩‍👧".repeat(50), "b"] },
    });
    expect(response.status).toBe(200);
  });

  it("needs a text, and has no pictures", async () => {
    const blank = await send("POST", "statuses", { status: " ", poll });
    expect(await errorOf(blank)).toContain("Text can't be blank");
    const both = await send("POST", "statuses", {
      status: "hi",
      poll,
      media_ids: ["1"],
    });
    expect(both.status).toBe(422);
    expect(await errorOf(both)).toContain("both a poll and media");
  });
});

describe("an edit of a status with a poll", () => {
  it("keeps the poll that the app sends back", async () => {
    // An app gives the time that is left, which can be too short for a new one.
    const poll = { options: ["Yes", "No"], expires_in: 5, multiple: false };
    const response = await send("PUT", "statuses/2", { status: "x", poll });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ poll: { votes_count: 4 } });
    expect(site.edits).toEqual([{ status: "x" }]);
  });

  it("keeps the poll that the app leaves out", async () => {
    // As Ice Cubes does. In Mastodon, this deletes the poll and its votes.
    const response = await send("PUT", "statuses/2", { status: "x" });
    expect(await response.json()).toMatchObject({ poll: { votes_count: 4 } });
    expect(site.edits).toEqual([{ status: "x" }]);
  });

  it.each([
    ["2", { options: ["Yes", "Maybe"] }],
    ["2", { options: ["No", "Yes"] }],
    ["2", { options: ["Yes", "No"], multiple: true }],
    ["3", { options: ["Yes", "No"] }],
  ])("refuses to change the one of %s to %j", async (id, poll) => {
    const response = await send("PUT", `statuses/${id}`, { status: "x", poll });
    expect(response.status).toBe(422);
    expect(await errorOf(response)).toContain("cannot change");
    expect(site.edits).toEqual([]);
  });

  it("refuses to add a picture", async () => {
    const response = await send("PUT", "statuses/2", {
      status: "x",
      poll: { options: ["Yes", "No"] },
      media_ids: ["1"],
    });
    expect(await errorOf(response)).toContain("both a poll and media");
  });

  it("has the options in the history", async () => {
    const history = async (id: string) =>
      (await (await send("GET", `statuses/${id}/history`)).json()) as Json[];
    expect(await history("2")).toMatchObject([
      { poll: { options: [{ title: "Yes" }, { title: "No" }] } },
    ]);
    expect((await history("3"))[0]).not.toHaveProperty("poll");
  });
});

describe("a filter", () => {
  it("finds a word in an option", async () => {
    const created = await send("POST", "../v2/filters", {
      title: "No tea",
      context: ["home"],
      keywords_attributes: [{ keyword: "Yes" }],
    });
    expect(created.status, await created.clone().text()).toBe(200);
    const status = (await (await send("GET", "statuses/1")).json()) as Json;
    expect(status.filtered).toMatchObject([{ keyword_matches: ["Yes"] }]);
  });
});

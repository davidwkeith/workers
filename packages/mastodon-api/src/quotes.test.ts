import { beforeEach, describe, expect, it } from "vitest";

import type {
  BackendEditInput,
  BackendEntry,
  BackendPageQuery,
  BackendPublishInput,
  BackendRefusal,
  MastodonBackend,
} from "./backend.js";
import { notificationEntity, statusEntity } from "./entities.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

type Json = Record<string, unknown>;

const ORIGIN = "https://owner.example";
const ALICE = "https://a.example/users/alice";
const LINK = `<p class="quote-inline">RE: <a href="${ORIGIN}/1">x</a></p>`;

const held = {
  id: "7",
  authorIri: `${ORIGIN}/users/owner`,
  authorIsOwner: true,
  object: { id: `${ORIGIN}/1`, type: "Note", content: "<p>Mine</p>" },
};

const entry = (fields: Partial<BackendEntry> = {}): BackendEntry => ({
  id: "1",
  receivedAt: 1_753_000_000_100,
  objectType: "Note",
  relayedBy: null,
  source: 0,
  activity: {
    type: "Create",
    actor: ALICE,
    object: { id: `${ALICE}/1`, type: "Note", content: `${LINK}<p>Look</p>` },
  },
  ...fields,
});
const render = (fields: Partial<BackendEntry>) =>
  statusEntity(entry(fields), { baseUrl: ORIGIN });

describe("a quote in a Status", () => {
  it("shows the post only when its author permits that", () => {
    expect(render({ quote: held }).quote).toMatchObject({
      state: "accepted",
      quoted_status: { id: "7", content: "<p>Mine</p>", quote: null },
    });
    for (const quoteState of ["pending", "revoked", "muted_account"] as const) {
      expect(render({ quote: held, quoteState }).quote).toEqual({
        state: quoteState,
        quoted_status: null,
      });
    }
    expect(render({ quoteState: "accepted" }).quote).toBeNull();
  });

  it("marks the link for the app only when the app has the quote", () => {
    expect(render({ quote: held }).content).toContain(
      '<p class="quote-inline">',
    );
    expect(render({}).content).toMatch(/^<p>RE: /);
  });

  it("says who can quote the post, and how many did", () => {
    expect(render({})).toMatchObject({
      quotes_count: 0,
      quote_approval: { automatic: [], manual: [], current_user: "denied" },
    });
    const shown = render({
      interactions: { replies: 0, favourites: 0, reblogs: 0, quotes: 3 },
      quoteApproval: {
        automatic: ["followers"],
        manual: ["public"],
        currentUser: "manual",
      },
    });
    expect(shown).toMatchObject({
      quotes_count: 3,
      quote_approval: {
        automatic: ["followers"],
        manual: ["public"],
        current_user: "manual",
      },
    });
  });

  it("is a notification when it shows a post of the owner", () => {
    const notice = (fields: Partial<BackendEntry>) =>
      notificationEntity(entry(fields), { baseUrl: ORIGIN })?.type;
    expect(notice({ quote: held })).toBe("quote");
    expect(
      notice({ quote: { ...held, authorIsOwner: false } }),
    ).toBeUndefined();
    expect(notice({ quoteState: "pending" })).toBeUndefined();
  });
});

function quoter() {
  const calls: unknown[] = [];
  const state: { answer: BackendEntry | BackendRefusal | null } = {
    answer: entry(),
  };
  const backend: MastodonBackend = {
    account: async () => ({
      counts: { followers: 0, following: 0, statuses: 0 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async (id) =>
      id === "7"
        ? entry({ id: "7", source: 1 })
        : id === "8"
          ? entry({ id: "8", source: 1, quote: held })
          : null,
    publishStatus: async (input: BackendPublishInput) => {
      calls.push(["publish", input]);
      return entry({ source: 1 });
    },
    editStatus: async (id: string, input: BackendEditInput) => {
      calls.push(["edit", id, input]);
      return entry({ id, source: 1 });
    },
    quotes: async (id: string, query: BackendPageQuery) => {
      calls.push(["quotes", id, query]);
      return id === "7"
        ? {
            entries: [entry({ quote: held })],
            firstCursor: "30",
            lastCursor: "20",
          }
        : null;
    },
    setQuotePolicy: async (id, policy) => {
      calls.push(["policy", id, policy]);
      return id === "7" || id === "8" ? entry({ id, source: 1 }) : null;
    },
    revokeQuote: async (id, quotingId) => {
      calls.push(["revoke", id, quotingId]);
      return state.answer;
    },
  };
  return { backend, calls, state };
}

describe("the calls for quotes", () => {
  beforeEach(resetDb);

  async function start(scopes = "read write", allowWrites = true) {
    const token = await obtainAccessToken("authorization_code", scopes);
    const { backend, ...rest } = quoter();
    const call = api({ ...testConfig, allowWrites, backend });
    const send = (
      method: string,
      path: string,
      body?: Json,
      auth = `Bearer ${token}`,
    ) =>
      call(
        new Request(`${testConfig.baseUrl}/api/v1/statuses${path}`, {
          method,
          headers: {
            authorization: auth,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );
    return { ...rest, send, backend, call };
  }

  it("lists who quoted a post, in pages", async () => {
    const { send, calls } = await start();
    const response = await send("GET", "/7/quotes?limit=99&max_id=40");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject([
      { id: "1", quote: { state: "accepted", quoted_status: { id: "7" } } },
    ]);
    const link = response.headers.get("link");
    expect(link).toContain("max_id=20");
    expect(link).toContain("min_id=30");
    expect(calls).toEqual([["quotes", "7", { limit: 40, maxId: "40" }]]);
    expect((await send("GET", "/9/quotes")).status).toBe(404);
  });

  it("changes who can quote a post", async () => {
    const { send, calls } = await start();
    const put = (path: string, body: Json) =>
      send("PUT", `${path}/interaction_policy`, body);
    const response = await put("/7", { quote_approval_policy: "nobody" });
    expect(await response.json()).toMatchObject({ id: "7" });
    // As in Mastodon, the default.
    expect((await put("/7", {})).status).toBe(200);
    expect((await put("/9", {})).status).toBe(404);
    expect(calls).toEqual([
      ["policy", "7", "nobody"],
      ["policy", "7", "public"],
      ["policy", "9", "public"],
    ]);
    const wrong = await put("/7", { quote_approval_policy: "friends" });
    expect(wrong.status).toBe(422);
    expect(calls).toHaveLength(3);
  });

  it("takes a quote back", async () => {
    const { send, calls, state } = await start();
    state.answer = entry({ quoteState: "revoked" });
    const response = await send("POST", "/7/quotes/1/revoke");
    expect(await response.json()).toMatchObject({
      id: "1",
      quote: { state: "revoked", quoted_status: null },
    });
    expect(calls).toEqual([["revoke", "7", "1"]]);
    state.answer = null;
    expect((await send("POST", "/7/quotes/2/revoke")).status).toBe(404);
    state.answer = { refused: 422, message: "no" };
    const refused = await send("POST", "/7/quotes/2/revoke");
    expect([refused.status, await refused.json()]).toEqual([
      422,
      { error: "no" },
    ]);
    expect((await send("POST", "/7/quotes/%E0%A4%A/revoke")).status).toBe(404);
  });

  it.each([
    ["PUT", "/7/interaction_policy"],
    ["POST", "/7/quotes/1/revoke"],
  ])("%s %s needs write:statuses and allowWrites", async (method, path) => {
    const body = { quote_approval_policy: "nobody" };
    const reader = await start("read write:favourites");
    expect((await reader.send(method, path, body)).status).toBe(403);
    expect((await reader.send(method, path, body, "")).status).toBe(401);
    expect(reader.calls).toEqual([]);
    const writer = await start("write:statuses");
    expect((await writer.send(method, path, body)).status).toBe(200);
    const off = await start("read write", false);
    expect((await off.send(method, path, body)).status).toBe(404);
    expect(off.calls).toEqual([]);
  });

  it("is 404 without a backend for quotes", async () => {
    const { backend, call } = await start();
    for (const name of ["quotes", "setQuotePolicy", "revokeQuote"] as const) {
      delete (backend as { [K in typeof name]?: unknown })[name];
    }
    const token = await obtainAccessToken("authorization_code", "read write");
    for (const [method, path] of [
      ["GET", "/7/quotes"],
      ["PUT", "/7/interaction_policy"],
      ["POST", "/7/quotes/1/revoke"],
    ] as const) {
      const response = await call(
        new Request(`${testConfig.baseUrl}/api/v1/statuses${path}`, {
          method,
          headers: { authorization: `Bearer ${token}` },
        }),
      );
      expect(response.status, path).toBe(404);
    }
  });

  it("posts a quote, also without a text", async () => {
    const { send, calls } = await start();
    const body = {
      status: "",
      quoted_status_id: "7",
      quote_approval_policy: "followers",
    };
    expect((await send("POST", "", body)).status).toBe(200);
    expect(calls).toEqual([
      [
        "publish",
        { status: "", quotedStatusId: "7", quotePolicy: "followers" },
      ],
    ]);
    const empty = { status: "", quoted_status_id: null };
    expect((await send("POST", "", empty)).status).toBe(422);
  });

  it("keeps the quote in an edit", async () => {
    const { send, calls } = await start();
    // The text can go when the quote stays.
    expect((await send("PUT", "/8", { status: "" })).status).toBe(200);
    expect((await send("PUT", "/7", { status: "" })).status).toBe(422);
    const same = { status: "x", quoted_status_id: "7" };
    expect((await send("PUT", "/8", same)).status).toBe(200);
    for (const [path, id] of [
      ["/8", "9"],
      ["/7", "9"],
    ] as const) {
      const other = { status: "x", quoted_status_id: id };
      expect((await send("PUT", path, other)).status).toBe(422);
    }
    expect(calls).toEqual([
      ["edit", "8", { status: "" }],
      ["edit", "8", { status: "x" }],
    ]);
    const policy = { status: "x", quote_approval_policy: "nobody" };
    expect((await send("PUT", "/7", policy)).status).toBe(200);
    expect(calls.slice(2)).toEqual([
      ["edit", "7", { status: "x" }],
      ["policy", "7", "nobody"],
    ]);
  });
});

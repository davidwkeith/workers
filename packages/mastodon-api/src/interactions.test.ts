import { beforeEach, describe, expect, it } from "vitest";

import type { BackendEntry, MastodonBackend } from "./backend.js";
import { encodeSnowflake } from "./snowflake.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

const POST_ID = encodeSnowflake(1_753_000_000_100, 1, 0);

function entry(viewer: BackendEntry["viewer"]): BackendEntry {
  return {
    id: POST_ID,
    receivedAt: 1_753_000_000_100,
    objectType: "Note",
    relayedBy: null,
    source: 0,
    viewer,
    interactions: { replies: 0, favourites: 1, reblogs: 1 },
    activity: {
      type: "Create",
      actor: "https://a.example/users/alice",
      object: { id: "https://a.example/o/1", type: "Note", content: "hi" },
    },
  };
}

/** A backend that holds one post, and records what the owner did with it. */
function recordingBackend() {
  const calls: unknown[][] = [];
  return {
    calls,
    account: async () => ({
      counts: { followers: 1, following: 2, statuses: 3 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async () => null,
    setInteraction: async (id, kind, active, options) => {
      calls.push([id, kind, active, options]);
      if (id !== POST_ID) return null;
      return entry({
        favourited: kind === "favourite" && active,
        reblogged: kind === "reblog" && active,
        bookmarked: kind === "bookmark" && active,
      });
    },
    interactedWith: async (kind, query) => {
      calls.push([kind, query]);
      return {
        entries: [
          entry({ favourited: true, reblogged: false, bookmarked: true }),
        ],
        firstCursor: "9",
        lastCursor: "7",
      };
    },
  } satisfies MastodonBackend & { calls: unknown[][] };
}

const post = (path: string, token: string, body?: unknown) =>
  new Request(`https://owner.example/api/v1/statuses/${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

const ACTIONS = [
  ["favourite", "favourite", true, "write:favourites"],
  ["unfavourite", "favourite", false, "write:favourites"],
  ["reblog", "reblog", true, "write:statuses"],
  ["unreblog", "reblog", false, "write:statuses"],
  ["bookmark", "bookmark", true, "write:bookmarks"],
  ["unbookmark", "bookmark", false, "write:bookmarks"],
] as const;

describe("POST /api/v1/statuses/:id/{favourite,reblog,bookmark} and their undos", () => {
  beforeEach(resetDb);

  it.each(ACTIONS)(
    "%s answers the new state, with its own scope",
    async (path, kind, active, scope) => {
      const backend = recordingBackend();
      const cfg = { ...testConfig, allowWrites: true, backend };
      const token = await obtainAccessToken("authorization_code", scope);
      const response = await api(cfg)(post(`${POST_ID}/${path}`, token));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        id: POST_ID,
        favourited: kind === "favourite" && active,
        reblogged: kind === "reblog" && active,
        bookmarked: kind === "bookmark" && active,
        favourites_count: 1,
        reblogs_count: 1,
      });
      expect(backend.calls).toEqual([[POST_ID, kind, active, {}]]);
      const other = await api(cfg)(post(`1/${path}`, token));
      expect(other.status).toBe(404);
    },
  );

  it.each(ACTIONS)(
    "%s is refused without writes on, a token, an account or the scope",
    async (path) => {
      const backend = recordingBackend();
      const on = api({ ...testConfig, allowWrites: true, backend });
      const status = async (handler: typeof on, token: string) =>
        (await handler(post(`${POST_ID}/${path}`, token))).status;
      const write = await obtainAccessToken("authorization_code", "read write");
      expect(await status(api({ ...testConfig, backend }), write)).toBe(404);
      expect(await status(on, "wrong")).toBe(401);
      const app = await obtainAccessToken("client_credentials", "read write");
      expect(await status(on, app)).toBe(422);
      const read = await obtainAccessToken(
        "authorization_code",
        "read write:follows",
      );
      expect(await status(on, read)).toBe(403);
      expect(backend.calls).toEqual([]);
    },
  );

  it("passes on the visibility of a boost, and refuses an unknown one", async () => {
    const backend = recordingBackend();
    const handler = api({ ...testConfig, allowWrites: true, backend });
    const token = await obtainAccessToken("authorization_code", "read write");
    const boost = (visibility: string) =>
      handler(post(`${POST_ID}/reblog`, token, { visibility }));
    expect((await boost("private")).status).toBe(200);
    expect(backend.calls).toEqual([
      [POST_ID, "reblog", true, { visibility: "private" }],
    ]);
    for (const visibility of ["direct", "friends"]) {
      expect((await boost(visibility)).status).toBe(422);
    }
    expect(backend.calls).toHaveLength(1);
  });
});

describe.each([
  ["favourites", "favourite"],
  ["bookmarks", "bookmark"],
])("GET /api/v1/%s", (path, kind) => {
  beforeEach(resetDb);

  const list = (token: string, query = "") =>
    new Request(`https://owner.example/api/v1/${path}${query}`, {
      headers: { authorization: `Bearer ${token}` },
    });

  it("lists the posts, and pages by the cursors of the list", async () => {
    const backend = recordingBackend();
    const token = await obtainAccessToken("authorization_code", "read");
    const response = await api({ ...testConfig, backend })(
      list(token, "?max_id=12&limit=5"),
    );
    expect(await response.json()).toMatchObject([
      { id: POST_ID, favourited: true, bookmarked: true },
    ]);
    expect(backend.calls).toMatchObject([[kind, { limit: 5, maxId: "12" }]]);
    const link = response.headers.get("link");
    expect(link).toMatch(/[?&]max_id=7[^>]*>; rel="next"/);
    expect(link).toMatch(/[?&]min_id=9[^>]*>; rel="prev"/);
  });

  it("is for the owner only, and empty without a backend that has it", async () => {
    const backend = recordingBackend();
    const handler = api({ ...testConfig, backend });
    expect((await handler(list("wrong"))).status).toBe(401);
    const app = await obtainAccessToken("client_credentials", "read");
    expect((await handler(list(app))).status).toBe(422);
    const token = await obtainAccessToken("authorization_code", "read");
    expect(await (await api()(list(token))).json()).toEqual([]);
    expect(backend.calls).toEqual([]);
  });
});

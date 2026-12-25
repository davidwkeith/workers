import { beforeEach, describe, expect, it } from "vitest";

import type { BackendEntry, MastodonBackend } from "./backend.js";
import { encodeRemoteAccountId } from "./entities.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

const ALICE = "https://a.example/users/alice";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";

function entry(
  id: string,
  fields: Partial<BackendEntry> = {},
  to: string = PUBLIC,
): BackendEntry {
  return {
    id,
    receivedAt: 1_753_000_000_100,
    objectType: "Note",
    relayedBy: null,
    source: 0,
    activity: {
      type: "Create",
      actor: ALICE,
      object: { id: `https://a.example/o/${id}`, type: "Note", to: [to] },
    },
    ...fields,
  };
}

const viewer = {
  favourited: false,
  reblogged: false,
  bookmarked: false,
  muted: false,
  pinned: false,
};

/** Holds the owner's post `1` and Alice's post `2`; records the other calls. */
function recordingBackend() {
  const calls: unknown[][] = [];
  const held: Record<string, BackendEntry> = {
    1: entry("1", { source: 1, viewer }),
    2: entry("2", { viewer }),
  };
  return {
    calls,
    account: async () => ({
      counts: { followers: 1, following: 2, statuses: 3 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async (id) => held[id] ?? null,
    interactedBy: async (id, kind, query) => {
      calls.push([id, kind, query]);
      return {
        entries: [
          { profile: { actor: ALICE, name: "Alice" } },
          { profile: { actor: "https://owner.example/me" }, isOwner: true },
        ],
        firstCursor: "9",
        lastCursor: "0",
      };
    },
    setPinned: async (id, pinned) => {
      calls.push(["pin", id, pinned]);
      return id === "1"
        ? entry("1", { source: 1, viewer: { ...viewer, pinned } })
        : { refused: 422, message: "Validation failed: no" };
    },
    pinnedStatuses: async () => [held[1]!],
    setThreadMuted: async (id, muted) => {
      calls.push(["mute", id, muted]);
      return held[id] ? { ...held[id], viewer: { ...viewer, muted } } : null;
    },
  } satisfies MastodonBackend & { calls: unknown[][] };
}

const send = (path: string, token: string, method = "GET") =>
  new Request(`https://owner.example/api/v1/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
  });

beforeEach(resetDb);

describe("GET /api/v1/statuses", () => {
  it("gives the held posts, each one once, in the order of the request", async () => {
    const token = await obtainAccessToken();
    const handler = api({ ...testConfig, backend: recordingBackend() });
    const res = await handler(
      send("statuses?id[]=2&id[]=7&id[]=1&id[]=2", token),
    );
    expect(await res.json()).toMatchObject([
      { id: "2", account: { id: encodeRemoteAccountId(ALICE) } },
      { id: "1", account: { id: "1" } },
    ]);
    expect(await (await handler(send("statuses", token))).json()).toEqual([]);
  });

  it("refuses more than 20 ids and an app-level token", async () => {
    const handler = api({ ...testConfig, backend: recordingBackend() });
    const ids = Array.from({ length: 21 }, (_, i) => `id[]=${i}`).join("&");
    const path = `statuses?${ids}`;
    expect((await handler(send(path, await obtainAccessToken()))).status).toBe(
      422,
    );
    const app = await obtainAccessToken("client_credentials", "read");
    expect((await handler(send("statuses?id[]=1", app))).status).toBe(422);
  });
});

describe.each([
  ["favourited_by", "favourite"],
  ["reblogged_by", "reblog"],
])("GET /api/v1/statuses/:id/%s", (path, kind) => {
  it("lists the accounts, and pages by the cursors of the list", async () => {
    const backend = recordingBackend();
    const token = await obtainAccessToken();
    const res = await api({ ...testConfig, backend })(
      send(`statuses/1/${path}?limit=5&max_id=12`, token),
    );
    expect(await res.json()).toMatchObject([
      { id: encodeRemoteAccountId(ALICE), display_name: "Alice" },
      { id: "1", username: "owner" },
    ]);
    expect(backend.calls).toMatchObject([
      ["1", kind, { limit: 5, maxId: "12" }],
    ]);
    expect(res.headers.get("link")).toMatch(/[?&]max_id=0[^>]*>; rel="next"/);
  });

  it("is 404 for a post that is not held, and for the owner alone", async () => {
    const backend = recordingBackend();
    const handler = api({ ...testConfig, backend });
    const token = await obtainAccessToken();
    expect((await handler(send(`statuses/7/${path}`, token))).status).toBe(404);
    const app = await obtainAccessToken("client_credentials", "read");
    expect((await handler(send(`statuses/1/${path}`, app))).status).toBe(422);
    expect(backend.calls).toEqual([]);
    const { interactedBy: _none, ...without } = backend;
    const res = await api({ ...testConfig, backend: without })(
      send(`statuses/1/${path}`, token),
    );
    expect(await res.json()).toEqual([]);
  });
});

describe.each([
  ["pin", "pin", true, "write:accounts"],
  ["unpin", "pin", false, "write:accounts"],
  ["mute", "mute", true, "write:mutes"],
  ["unmute", "mute", false, "write:mutes"],
] as const)("POST /api/v1/statuses/:id/%s", (path, action, active, scope) => {
  it("answers the new state, with its own scope", async () => {
    const backend = recordingBackend();
    const handler = api({ ...testConfig, allowWrites: true, backend });
    const token = await obtainAccessToken("authorization_code", scope);
    const res = await handler(send(`statuses/1/${path}`, token, "POST"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: "1",
      pinned: action === "pin" && active,
      muted: action === "mute" && active,
    });
    expect(backend.calls).toEqual([[action, "1", active]]);
    const other = await handler(send(`statuses/7/${path}`, token, "POST"));
    expect(other.status).toBe(action === "pin" ? 422 : 404);
  });

  it("is refused without writes on, a token, an account or the scope", async () => {
    const backend = recordingBackend();
    const on = api({ ...testConfig, allowWrites: true, backend });
    const status = async (handler: typeof on, token: string) =>
      (await handler(send(`statuses/1/${path}`, token, "POST"))).status;
    const write = await obtainAccessToken("authorization_code", "read write");
    expect(await status(api({ ...testConfig, backend }), write)).toBe(404);
    expect(await status(on, "wrong")).toBe(401);
    const app = await obtainAccessToken("client_credentials", "read write");
    expect(await status(on, app)).toBe(422);
    const other = await obtainAccessToken(
      "authorization_code",
      "read write:statuses",
    );
    expect(await status(on, other)).toBe(403);
    expect(backend.calls).toEqual([]);
  });
});

describe("the pinned posts of a profile", () => {
  it("are all on the first page, and not known for a remote account", async () => {
    const token = await obtainAccessToken();
    const handler = api({ ...testConfig, backend: recordingBackend() });
    const pinned = async (account: string, query = "") =>
      (
        await handler(
          send(`accounts/${account}/statuses?pinned=true${query}`, token),
        )
      ).json();
    expect(await pinned("1")).toMatchObject([{ id: "1" }]);
    expect(await pinned("1", "&max_id=1")).toEqual([]);
    expect(await pinned(encodeRemoteAccountId(ALICE))).toEqual([]);
  });

  it("have the `pinned` field, like each post that the owner can pin", async () => {
    const token = await obtainAccessToken();
    const show = async (shown: BackendEntry) => {
      const backend = { ...recordingBackend(), entry: async () => shown };
      const handler = api({ ...testConfig, backend });
      return (await (
        await handler(send("statuses/1", token))
      ).json()) as object;
    };
    expect(await show(entry("1", { source: 1 }))).toHaveProperty(
      "pinned",
      false,
    );
    for (const other of [
      entry("2"),
      entry("1", { source: 1 }, `${ALICE}/followers`),
    ]) {
      expect(await show(other)).not.toHaveProperty("pinned");
    }
  });
});

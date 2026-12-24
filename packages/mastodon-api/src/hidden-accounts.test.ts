import { beforeEach, describe, expect, it } from "vitest";

import type { MastodonBackend } from "./backend.js";
import { encodeRemoteAccountId } from "./entities.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

const ALICE = "https://a.example/users/alice";
const ALICE_ID = encodeRemoteAccountId(ALICE);

function recordingBackend() {
  const calls: unknown[][] = [];
  const state = (actor: string) => ({
    actor,
    following: false,
    requested: false,
    followedBy: false,
    requestedBy: false,
    blocking: false,
  });
  return {
    calls,
    account: async () => ({
      counts: { followers: 1, following: 2, statuses: 3 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async () => null,
    setBlocking: async (actor, blocking) => {
      calls.push(["block", actor, blocking]);
      return { ...state(actor), blocking: blocking && actor === ALICE };
    },
    setMuting: async (actor, muting, options) => {
      calls.push(["mute", actor, muting, options]);
      return actor === ALICE
        ? { ...state(actor), muting, mutingNotifications: muting }
        : null;
    },
    hiddenAccounts: async (kind, query) => {
      calls.push([kind, query]);
      return {
        entries: [
          {
            profile: { actor: ALICE, name: "Alice" },
            until: 1_800_000_000_000,
          },
          { profile: { actor: ALICE } },
        ],
        firstCursor: "9",
        lastCursor: "7",
      };
    },
  } satisfies MastodonBackend & { calls: unknown[][] };
}

const post = (path: string, token: string, body?: unknown) =>
  new Request(`https://owner.example/api/v1/accounts/${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

const ACTIONS = [
  ["block", "write:blocks", { blocking: true }],
  ["unblock", "write:blocks", { blocking: false }],
  ["mute", "write:mutes", { muting: true, muting_notifications: true }],
  ["unmute", "write:mutes", { muting: false, muting_notifications: false }],
] as const;

describe("POST /api/v1/accounts/:id/{block,mute} and their undos", () => {
  beforeEach(resetDb);

  it.each(ACTIONS)(
    "%s answers the new relationship, with its own scope",
    async (path, scope, expected) => {
      const backend = recordingBackend();
      const on = api({ ...testConfig, allowWrites: true, backend });
      for (const scopes of [scope, "read follow"]) {
        const token = await obtainAccessToken("authorization_code", scopes);
        const response = await on(post(`${ALICE_ID}/${path}`, token));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          id: ALICE_ID,
          ...expected,
        });
      }
      expect(backend.calls).toHaveLength(2);
    },
  );

  it.each(ACTIONS)(
    "%s is refused without writes on, a token, an account or the scope",
    async (path) => {
      const backend = recordingBackend();
      const on = api({ ...testConfig, allowWrites: true, backend });
      const status = async (handler: typeof on, token: string, id = ALICE_ID) =>
        (await handler(post(`${id}/${path}`, token))).status;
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
      // The owner, and an id that is no account.
      expect(await status(on, write, "1")).toBe(403);
      expect(await status(on, write, "nope")).toBe(404);
      expect(backend.calls).toEqual([]);
    },
  );

  it("404s an account that cannot be blocked or muted", async () => {
    const backend = recordingBackend();
    const on = api({ ...testConfig, allowWrites: true, backend });
    const token = await obtainAccessToken("authorization_code", "read write");
    const id = encodeRemoteAccountId("https://127.0.0.1/users/x");
    for (const path of ["block", "mute"]) {
      expect((await on(post(`${id}/${path}`, token))).status).toBe(404);
    }
  });

  it("passes on the options of a mute, and refuses a wrong duration", async () => {
    const backend = recordingBackend();
    const on = api({ ...testConfig, allowWrites: true, backend });
    const token = await obtainAccessToken("authorization_code", "read write");
    const mute = (body?: unknown) => on(post(`${ALICE_ID}/mute`, token, body));
    await mute({ duration: 3600, notifications: false });
    await mute({ duration: "0" });
    await mute();
    expect(backend.calls).toEqual([
      ["mute", ALICE, true, { duration: 3600, notifications: false }],
      ["mute", ALICE, true, { duration: 0, notifications: true }],
      ["mute", ALICE, true, { duration: 0, notifications: true }],
    ]);
    expect((await mute({ duration: "soon" })).status).toBe(422);
    expect((await mute({ duration: -1 })).status).toBe(422);
    expect((await mute({ duration: 10_000_000_000_000 })).status).toBe(422);
    expect(backend.calls).toHaveLength(3);
  });
});

describe.each([
  ["blocks", "blocked"],
  ["mutes", "muted"],
])("GET /api/v1/%s", (path, kind) => {
  beforeEach(resetDb);

  const list = (token: string, query = "") =>
    new Request(`https://owner.example/api/v1/${path}${query}`, {
      headers: { authorization: `Bearer ${token}` },
    });

  it("lists the accounts, and pages by the cursors of the list", async () => {
    const backend = recordingBackend();
    const token = await obtainAccessToken("authorization_code", "read");
    const response = await api({ ...testConfig, backend })(
      list(token, "?max_id=12"),
    );
    const accounts = (await response.json()) as Record<string, unknown>[];
    expect(accounts).toMatchObject([
      { id: ALICE_ID, display_name: "Alice" },
      { id: ALICE_ID },
    ]);
    expect(accounts.map((account) => account.mute_expires_at)).toEqual(
      kind === "muted"
        ? ["2027-01-15T08:00:00.000Z", null]
        : [undefined, undefined],
    );
    expect(backend.calls).toMatchObject([[kind, { limit: 40, maxId: "12" }]]);
    expect(response.headers.get("link")).toMatch(
      /[?&]max_id=7[^>]*>; rel="next"/,
    );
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

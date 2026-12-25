import { beforeEach, describe, expect, it } from "vitest";

import type { MastodonBackend } from "./backend.js";
import type { MastodonApiConfig } from "./config.js";
import { encodeRemoteAccountId } from "./entities.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

const ALICE = "https://a.example/users/alice";
const ALICE_ID = encodeRemoteAccountId(ALICE);
const PROFILE = { actor: ALICE, preferredUsername: "Alice", name: "Alice A." };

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
    actorProfile: async (actor) => {
      calls.push(["profile", actor]);
      return actor === ALICE ? PROFILE : null;
    },
    search: async (query) => {
      calls.push(["search", query]);
      return {
        accounts: [
          { actor: "https://a.example/users/alice2", name: "alice@a.example" },
          PROFILE,
        ],
        statuses: [],
      };
    },
    setNote: async (actor, note) => {
      calls.push(["note", actor, note]);
      return actor === ALICE
        ? {
            actor,
            following: false,
            requested: false,
            followedBy: true,
            requestedBy: false,
            blocking: false,
            note,
          }
        : null;
    },
  } satisfies MastodonBackend & { calls: unknown[][] };
}

const send = (
  config: Partial<MastodonApiConfig>,
  path: string,
  token: string | null,
  init: RequestInit = {},
) =>
  api({ ...testConfig, ...config })(
    new Request(`https://owner.example/api/v1/accounts${path}`, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string>),
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
    }),
  );

beforeEach(resetDb);

describe("GET /api/v1/accounts", () => {
  const path = `?id[]=${ALICE_ID}&id[]=1&id[]=nope&id[]=1`;

  it("gives the accounts with these ids, without the unknown ones", async () => {
    const token = await obtainAccessToken();
    const res = await send({ backend: recordingBackend() }, path, token);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject([
      { id: ALICE_ID, display_name: "Alice A." },
      { id: "1", acct: "owner", followers_count: 1 },
    ]);
  });

  it("shows only the owner without the owner's approval", async () => {
    const backend = recordingBackend();
    // Any app gets a token of the second kind.
    for (const token of [null, await obtainAccessToken("client_credentials")]) {
      const res = await send({ backend }, path, token);
      expect(res.status).toBe(200);
      const accounts = (await res.json()) as Record<string, unknown>[];
      expect(accounts.map(({ id }) => id)).toEqual(["1"]);
      expect(accounts[0]).not.toHaveProperty("source");
    }
    expect(backend.calls).toEqual([]);
  });

  it("checks a token that is there, and its scope", async () => {
    expect((await send({}, path, "wrong")).status).toBe(401);
    const token = await obtainAccessToken("authorization_code", "read:follows");
    expect((await send({}, path, token)).status).toBe(403);
  });

  it("refuses more ids than Mastodon does", async () => {
    const ids = (count: number) =>
      `?${Array.from({ length: count }, (_, i) => `id[]=${i + 1}`).join("&")}`;
    expect((await send({}, ids(40), null)).status).toBe(200);
    expect((await send({}, ids(41), null)).status).toBe(422);
  });
});

describe("GET /api/v1/accounts/:id", () => {
  it("does not tell an app-level token whom the owner knows", async () => {
    const backend = recordingBackend();
    const app = await obtainAccessToken("client_credentials");
    const res = await send({ backend }, `/${ALICE_ID}`, app);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ display_name: "alice" });
    expect((await send({ backend }, "/1", app)).status).toBe(200);
    expect(backend.calls).toEqual([]);

    const owner = await send(
      { backend },
      `/${ALICE_ID}`,
      await obtainAccessToken(),
    );
    expect(await owner.json()).toMatchObject({ display_name: "Alice A." });
  });
});

describe("GET /api/v1/accounts/lookup", () => {
  const lookup = async (acct: string, backend?: MastodonBackend) => {
    const token = await obtainAccessToken();
    const query = new URLSearchParams({ acct });
    return send({ ...(backend ? { backend } : {}) }, `/lookup?${query}`, token);
  };

  it.each([
    "owner",
    "@Owner",
    "owner@owner.example",
    "acct:owner@OWNER.example",
  ])("finds the owner as %s", async (acct) => {
    const res = await lookup(acct);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: "1", acct: "owner" });
  });

  it("finds a known account by its whole handle, and asks no server", async () => {
    const backend = recordingBackend();
    const res = await lookup("@alice@A.example", backend);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: ALICE_ID });
    expect(backend.calls).toEqual([
      [
        "search",
        {
          q: "alice@a.example",
          accounts: { limit: 5, offset: 0, following: false, resolve: false },
        },
      ],
    ]);
  });

  it.each(["", "alice", "lice@a.example", "bob@owner.example"])(
    "404s %s, which names no known account",
    async (acct) => {
      expect((await lookup(acct, recordingBackend())).status).toBe(404);
    },
  );

  it("is for the owner alone", async () => {
    const token = await obtainAccessToken("client_credentials");
    const backend = recordingBackend();
    const path = "/lookup?acct=alice@a.example";
    expect((await send({ backend }, path, token)).status).toBe(422);
    expect((await send({ backend }, path, null)).status).toBe(401);
    expect(backend.calls).toEqual([]);
  });
});

describe("POST /api/v1/accounts/:id/note", () => {
  const note = (
    config: Partial<MastodonApiConfig>,
    token: string | null,
    comment?: unknown,
    id = ALICE_ID,
  ) =>
    send(config, `/${id}/note`, token, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ comment }),
    });

  it("keeps the note, and deletes it when it is blank", async () => {
    const token = await obtainAccessToken();
    const backend = recordingBackend();
    const config = { backend, allowWrites: true };
    const res = await note(config, token, "met in Lisbon");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: ALICE_ID,
      followed_by: true,
      note: "met in Lisbon",
    });
    expect(await (await note(config, token, " \n")).json()).toMatchObject({
      note: "",
    });
    await note(config, token);
    expect(backend.calls).toEqual([
      ["note", ALICE, "met in Lisbon"],
      ["note", ALICE, ""],
      ["note", ALICE, ""],
    ]);
  });

  it("refuses a note that is too long, with nothing changed", async () => {
    const token = await obtainAccessToken();
    const backend = recordingBackend();
    const config = { backend, allowWrites: true };
    expect((await note(config, token, "🌲".repeat(2000))).status).toBe(200);
    expect((await note(config, token, "🌲".repeat(2001))).status).toBe(422);
    expect(backend.calls).toHaveLength(1);
  });

  it("needs writes to be on, the owner's token and the scope", async () => {
    const backend = recordingBackend();
    const config = { backend, allowWrites: true };
    const token = await obtainAccessToken();
    expect((await note({ backend }, token, "a")).status).toBe(404);
    expect((await note({ allowWrites: true }, token, "a")).status).toBe(404);
    expect((await note(config, token, "a", "1")).status).toBe(403);
    expect((await note(config, token, "a", "nope")).status).toBe(404);
    const other = encodeRemoteAccountId("https://b.example/bob");
    expect((await note(config, token, "a", other)).status).toBe(404);
    expect((await note(config, null, "a")).status).toBe(401);
    const app = await obtainAccessToken("client_credentials");
    expect((await note(config, app, "a")).status).toBe(422);
    for (const [scopes, status] of [
      ["read write:follows follow", 403],
      ["write:accounts", 200],
    ] as const) {
      const scoped = await obtainAccessToken("authorization_code", scopes);
      expect((await note(config, scoped, "a")).status, scopes).toBe(status);
    }
  });
});

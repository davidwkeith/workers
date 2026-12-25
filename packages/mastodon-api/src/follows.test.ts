import { beforeEach, describe, expect, it } from "vitest";

import type { MastodonBackend } from "./backend.js";
import type { MastodonApiConfig } from "./config.js";
import { encodeRemoteAccountId } from "./entities.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

const ALICE = "https://a.example/users/alice";
const ALICE_ID = encodeRemoteAccountId(ALICE);
const BOB = "https://b.example/users/bob";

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
    accountFollows: async (kind, query, actor) => {
      calls.push([kind, query, actor]);
      return {
        entries: [
          { profile: { actor: BOB, name: "Bob" } },
          { profile: { actor: "https://owner.example/me" }, isOwner: true },
        ],
        firstCursor: "9",
        lastCursor: "7",
      };
    },
    removeFollower: async (actor) => {
      calls.push(["remove", actor]);
      return {
        actor,
        following: true,
        requested: false,
        followedBy: false,
        requestedBy: false,
        blocking: false,
        note: "met in Lisbon",
      };
    },
  } satisfies MastodonBackend & { calls: unknown[][] };
}

const send = async (
  config: Partial<MastodonApiConfig>,
  path: string,
  token: string,
  method = "GET",
) =>
  api({ ...testConfig, ...config })(
    new Request(`https://owner.example/api/v1/accounts/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
    }),
  );

beforeEach(resetDb);

describe("GET /api/v1/accounts/:id/followers and /following", () => {
  it("gives the owner's own lists, and pages by their cursors", async () => {
    const token = await obtainAccessToken();
    const backend = recordingBackend();
    for (const kind of ["followers", "following"]) {
      const res = await send({ backend }, `1/${kind}?limit=2&max_id=12`, token);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject([
        { acct: "bob@b.example", display_name: "Bob" },
        // As everywhere, or the app would open the owner as a stranger.
        { id: "1", acct: "owner" },
      ]);
      expect(res.headers.get("link")).toBe(
        `<https://owner.example/api/v1/accounts/1/${kind}?limit=2&max_id=7>; rel="next", ` +
          `<https://owner.example/api/v1/accounts/1/${kind}?limit=2&min_id=9>; rel="prev"`,
      );
    }
    const query = { limit: 2, maxId: "12" };
    expect(backend.calls).toEqual([
      ["followers", expect.objectContaining(query), undefined],
      ["following", expect.objectContaining(query), undefined],
    ]);
  });

  it("asks for the list of another account, with Mastodon's limits", async () => {
    const token = await obtainAccessToken();
    const backend = recordingBackend();
    await send({ backend }, `${ALICE_ID}/followers`, token);
    await send({ backend }, `${ALICE_ID}/followers?limit=500`, token);
    expect(backend.calls).toEqual([
      ["followers", expect.objectContaining({ limit: 40 }), ALICE],
      ["followers", expect.objectContaining({ limit: 80 }), ALICE],
    ]);
  });

  it("gives an app without the owner's approval an empty list", async () => {
    const token = await obtainAccessToken("client_credentials");
    const backend = recordingBackend();
    for (const id of ["1", ALICE_ID]) {
      const res = await send({ backend }, `${id}/followers`, token);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([]);
    }
    expect(backend.calls).toEqual([]);
  });

  it("404s an unknown id, and is empty without a backend that has it", async () => {
    const token = await obtainAccessToken();
    const backend = recordingBackend();
    expect((await send({ backend }, "nope/followers", token)).status).toBe(404);
    const res = await send({}, `${ALICE_ID}/following`, token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
    expect(res.headers.get("link")).toBeNull();
  });
});

describe("GET /api/v1/accounts/familiar_followers", () => {
  it("knows of none, for each account that was asked for", async () => {
    const token = await obtainAccessToken();
    const res = await send(
      {},
      `familiar_followers?id[]=${ALICE_ID}&id[]=1&id[]=nope`,
      token,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { id: ALICE_ID, accounts: [] },
      { id: "1", accounts: [] },
    ]);
  });
});

describe("POST /api/v1/accounts/:id/remove_from_followers", () => {
  const remove = (
    config: Partial<MastodonApiConfig>,
    token: string,
    id = ALICE_ID,
  ) => send(config, `${id}/remove_from_followers`, token, "POST");

  it("removes the follower, and answers the new relationship", async () => {
    const token = await obtainAccessToken();
    const backend = recordingBackend();
    const res = await remove({ backend, allowWrites: true }, token);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: ALICE_ID,
      following: true,
      followed_by: false,
      note: "met in Lisbon",
    });
    expect(backend.calls).toEqual([["remove", ALICE]]);
  });

  it("needs writes to be on, the owner's token and the scope", async () => {
    const backend = recordingBackend();
    const config = { backend, allowWrites: true };
    const token = await obtainAccessToken();
    expect((await remove({ backend }, token)).status).toBe(404);
    expect((await remove({ allowWrites: true }, token)).status).toBe(404);
    expect((await remove(config, token, "1")).status).toBe(403);
    expect((await remove(config, token, "nope")).status).toBe(404);
    expect((await remove(config, "wrong")).status).toBe(401);
    const app = await obtainAccessToken("client_credentials");
    expect((await remove(config, app)).status).toBe(422);
    for (const [scopes, status] of [
      ["read write:accounts", 403],
      ["write:follows", 200],
      ["follow", 200],
    ] as const) {
      const scoped = await obtainAccessToken("authorization_code", scopes);
      expect((await remove(config, scoped)).status, scopes).toBe(status);
    }
    expect(backend.calls).toHaveLength(2);
  });
});

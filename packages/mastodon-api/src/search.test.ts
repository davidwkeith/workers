import { beforeEach, describe, expect, it } from "vitest";

import type {
  BackendSearchQuery,
  BackendSearchResults,
  MastodonBackend,
} from "./backend.js";
import type { MastodonApiConfig } from "./config.js";
import { encodeRemoteAccountId } from "./entities.js";
import { encodeSnowflake } from "./snowflake.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

const BOB = "https://friend.example/users/bob";
const POST = {
  id: encodeSnowflake(1_753_000_000_000, 1),
  receivedAt: 1_753_000_000_000,
  objectType: "Note",
  relayedBy: null,
  activity: {
    type: "Create",
    actor: BOB,
    object: { id: `${BOB}/1`, type: "Note", content: "<p>fig jam</p>" },
  },
};

interface Results {
  accounts: { id: string; acct: string }[];
  statuses: { id: string; content: string }[];
  hashtags: unknown[];
}

describe("search", () => {
  let queries: BackendSearchQuery[];
  let found: BackendSearchResults;
  let backend: MastodonBackend;
  let config: MastodonApiConfig;

  beforeEach(async () => {
    await resetDb();
    queries = [];
    found = {
      accounts: [{ actor: BOB, preferredUsername: "bob" }],
      statuses: [POST],
    };
    backend = {
      account: async () => ({
        counts: { followers: 1, following: 2, statuses: 3 },
      }),
      timeline: async () => ({ entries: [] }),
      notifications: async () => ({ entries: [] }),
      entry: async () => null,
      search: async (query) => {
        queries.push(query);
        return found;
      },
    };
    config = {
      ...testConfig,
      account: { username: "owner", displayName: "Kim Owner" },
      backend,
    };
  });

  async function get(path: string, token?: string): Promise<Response> {
    return api(config)(
      new Request(`https://owner.example/api/${path}`, {
        headers: {
          authorization: `Bearer ${token ?? (await obtainAccessToken())}`,
        },
      }),
    );
  }
  const results = async (path: string) =>
    (await (await get(path)).json()) as Results;

  it("finds the owner by the name of an edited profile", async () => {
    backend.account = async () => ({
      counts: { followers: 1, following: 2, statuses: 3 },
      profile: {
        displayName: "Robin",
        note: "",
        fields: [],
        source: { note: "", fields: [] },
      },
    });
    const ids = async (q: string) =>
      (
        (await results(`v1/accounts/search?q=${q}`)) as unknown as {
          id: string;
        }[]
      ).map((a) => a.id);
    expect(await ids("robin")).toContain("1");
    expect(await ids("kim")).not.toContain("1");
  });

  it.each(["v2/search?q=jam", "v1/accounts/search?q=jam&resolve=true"])(
    "is for the owner alone: %s",
    async (path) => {
      const anonymous = await api(config)(
        new Request(`https://owner.example/api/${path}`),
      );
      expect(anonymous.status).toBe(401);
      const app = await obtainAccessToken("client_credentials");
      expect((await get(path, app)).status).toBe(422);
      expect(queries).toEqual([]);
    },
  );

  it("404s when the backend cannot search, and does not say 'nothing found'", async () => {
    config = { ...config, backend: { ...backend, search: undefined } };
    expect((await get("v2/search?q=jam")).status).toBe(404);
    config = { ...config, backend: undefined };
    expect((await get("v1/accounts/search?q=jam")).status).toBe(404);
  });

  it("answers accounts, statuses and an empty hashtags list", async () => {
    // The request that Ice Cubes sends.
    const body = await results("v2/search?q=jam&resolve=true");
    expect(body.accounts.map((a) => a.acct)).toEqual(["bob@friend.example"]);
    expect(body.statuses.map((s) => s.id)).toEqual([POST.id]);
    expect(body.hashtags).toEqual([]);
    expect(queries).toEqual([
      {
        q: "jam",
        accounts: { limit: 20, offset: 0, following: false, resolve: true },
        statuses: { limit: 20, offset: 0 },
      },
    ]);
  });

  it("asks only for the type that the client wants", async () => {
    await results("v2/search?q=jam&type=accounts&following=true&offset=20");
    await results("v2/search?q=jam&type=statuses&offset=5&limit=99");
    await results("v2/search?q=jam&type=hashtags&resolve=true");
    expect(queries).toEqual([
      {
        q: "jam",
        accounts: { limit: 20, offset: 20, following: true, resolve: false },
      },
      { q: "jam", statuses: { limit: 40, offset: 5 } },
      { q: "jam" },
    ]);
  });

  it("ignores offset without type, and looks nothing up on a later page", async () => {
    await results("v2/search?q=jam&offset=20");
    await results("v2/search?q=jam&type=accounts&offset=20&resolve=true");
    expect(queries[0]?.accounts?.offset).toBe(0);
    expect(queries[1]?.accounts?.resolve).toBe(false);
  });

  it("limits statuses to one author for account_id", async () => {
    const id = encodeRemoteAccountId(BOB);
    await results(`v2/search?q=jam&type=statuses&account_id=${id}`);
    await results("v2/search?q=jam&type=statuses&account_id=1");
    await results("v2/search?q=jam&type=statuses&account_id=nobody");
    expect(queries.map((query) => query.statuses?.author)).toEqual([
      BOB,
      "owner",
      undefined,
    ]);
    expect(queries[2]?.statuses).toBeUndefined();
  });

  it("does not run an empty or endless query", async () => {
    for (const q of ["", "%20%20", "x".repeat(1001)]) {
      const body = await results(`v2/search?q=${q}`);
      expect(body).toEqual({ accounts: [], statuses: [], hashtags: [] });
    }
    expect(queries).toEqual([]);
  });

  it("finds the owner by name, handle and address, first in the list", async () => {
    for (const q of [
      "owner",
      "kim",
      "@owner@owner.example",
      "https://owner.example/users/owner",
      "https://owner.example/",
    ]) {
      const body = await results(`v2/search?q=${encodeURIComponent(q)}`);
      expect(
        body.accounts.map((a) => a.id),
        q,
      ).toEqual(["1", encodeRemoteAccountId(BOB)]);
    }
    const other = await results("v2/search?q=https://friend.example/@owner");
    expect(other.accounts.map((a) => a.id)).not.toContain("1");
  });

  it("counts the owner in the paging", async () => {
    const first = await results("v2/search?q=owner&type=accounts&limit=2");
    expect(first.accounts).toHaveLength(2);
    const second = await results(
      "v2/search?q=owner&type=accounts&limit=2&offset=2",
    );
    expect(second.accounts.map((a) => a.id)).not.toContain("1");
    expect(queries.map((query) => query.accounts)).toEqual([
      { limit: 1, offset: 0, following: false, resolve: false },
      { limit: 2, offset: 1, following: false, resolve: false },
    ]);
  });

  it("answers accounts/search as a bare array", async () => {
    const body = (await (
      await get("v1/accounts/search?q=bob&resolve=true&limit=500")
    ).json()) as { acct: string }[];
    expect(body.map((a) => a.acct)).toEqual(["bob@friend.example"]);
    expect(queries).toEqual([
      {
        q: "bob",
        accounts: { limit: 80, offset: 0, following: false, resolve: true },
      },
    ]);
  });
});

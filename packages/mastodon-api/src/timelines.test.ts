import { describe, expect, it, vi } from "vitest";

import {
  api,
  obtainAccessToken,
  resetDb,
  testConfig,
  testEnv,
} from "./test-harness.js";
import { createMastodonStore } from "./store.js";
import type { MastodonBackend } from "./backend.js";
import { encodeSnowflake } from "./snowflake.js";

function fakeBackend(entries: unknown[]): MastodonBackend {
  return {
    account: async () => ({
      counts: { followers: 0, following: 0, statuses: 0 },
    }),
    timeline: async () => ({ entries: entries as never }),
    notifications: async () => ({ entries: [] }),
    entry: async () => null,
  };
}

describe("the tables of the database", () => {
  it("are made one time, and not again for each request", async () => {
    await resetDb();
    const token = await obtainAccessToken();
    const { AUTH_DB: db } = testEnv;
    const sent: string[] = [];
    let trips = 0;
    // A database of its own, so that no other test made the tables in it.
    const AUTH_DB = {
      prepare: (sql: string) => {
        sent.push(sql);
        return db.prepare(sql);
      },
      batch: (statements: D1PreparedStatement[]) => {
        trips += 1;
        return db.batch(statements);
      },
    } as D1Database;
    const read = async () => {
      sent.length = trips = 0;
      const response = await api(
        { ...testConfig, backend: fakeBackend([]) },
        { ...testEnv, AUTH_DB },
      )(
        new Request("https://owner.example/api/v1/timelines/home", {
          headers: { authorization: `Bearer ${token}` },
        }),
      );
      expect(response.status).toBe(200);
      return sent.filter((sql) => sql.startsWith("CREATE")).length;
    };
    expect(await read()).toBeGreaterThan(0);
    // One for the sign-in tables, and one for the filters with theirs.
    expect(trips).toBe(2);
    expect(await read()).toBe(0);
    expect(sent.length).toBeGreaterThan(0);
  });

  it("are tried again after a failure", async () => {
    await resetDb();
    const { AUTH_DB: db } = testEnv;
    const batch = vi
      .fn<D1Database["batch"]>()
      .mockRejectedValueOnce(new Error("D1 is busy"))
      .mockImplementation((statements) => db.batch(statements));
    const AUTH_DB = { prepare: db.prepare.bind(db), batch } as never;
    const init = () => createMastodonStore({ ...testEnv, AUTH_DB }).init();
    await expect(init()).rejects.toThrow("D1 is busy");
    await init();
    await init();
    expect(batch).toHaveBeenCalledTimes(2);
  });
});

describe("GET /api/v1/timelines/home", () => {
  it("401s without a bearer token", async () => {
    await resetDb();
    const response = await api()(
      new Request("https://owner.example/api/v1/timelines/home"),
    );
    expect(response.status).toBe(401);
  });

  it("422s for an app-level (client_credentials) token", async () => {
    await resetDb();
    const token = await obtainAccessToken("client_credentials");
    const response = await api()(
      new Request("https://owner.example/api/v1/timelines/home", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(422);
  });

  it("returns mapped statuses with a Link header when authenticated", async () => {
    await resetDb();
    const token = await obtainAccessToken();
    const entry = {
      id: encodeSnowflake(1_753_000_000_000, 1),
      receivedAt: 1_753_000_000_000,
      objectType: "Note",
      relayedBy: null,
      activity: {
        type: "Create",
        actor: "https://remote.example/users/alice",
        object: { type: "Note", content: "<p>hi</p>" },
      },
    };
    const cfgWithBackend = {
      ...(await import("./test-harness.js")).testConfig,
      backend: fakeBackend([entry]),
    };
    const response = await api(cfgWithBackend)(
      new Request("https://owner.example/api/v1/timelines/home", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { id: string }[];
    expect(body).toHaveLength(1);
    expect(body[0]?.id).toBe(entry.id);
    expect(response.headers.get("link")).toContain('rel="next"');
  });

  it("returns an empty array with no Link header when the timeline is empty", async () => {
    await resetDb();
    const token = await obtainAccessToken();
    const cfgWithBackend = {
      ...(await import("./test-harness.js")).testConfig,
      backend: fakeBackend([]),
    };
    const response = await api(cfgWithBackend)(
      new Request("https://owner.example/api/v1/timelines/home", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as unknown[];
    expect(body).toHaveLength(0);
    expect(response.headers.get("link")).toBeNull();
  });

  it("directs the Link header correctly for a min_id request (backend already newest-first, per the BackendPage.entries contract)", async () => {
    await resetDb();
    const token = await obtainAccessToken();
    const newer = {
      id: encodeSnowflake(1_753_000_000_002, 1),
      receivedAt: 1_753_000_000_002,
      objectType: "Note",
      relayedBy: null,
      activity: {
        type: "Create",
        actor: "https://remote.example/users/alice",
        object: { type: "Note", content: "<p>newer</p>" },
      },
    };
    const older = {
      id: encodeSnowflake(1_753_000_000_001, 1),
      receivedAt: 1_753_000_000_001,
      objectType: "Note",
      relayedBy: null,
      activity: {
        type: "Create",
        actor: "https://remote.example/users/alice",
        object: { type: "Note", content: "<p>older</p>" },
      },
    };
    // A compliant backend (post-fix: @dwk/activitypub's adapter normalizes
    // this) always returns entries newest-first, even when the request used
    // a min_id cursor.
    const cfgWithBackend = {
      ...(await import("./test-harness.js")).testConfig,
      backend: fakeBackend([newer, older]),
    };
    const response = await api(cfgWithBackend)(
      new Request(
        `https://owner.example/api/v1/timelines/home?min_id=${older.id}`,
        { headers: { authorization: `Bearer ${token}` } },
      ),
    );
    expect(response.status).toBe(200);
    const link = response.headers.get("link");
    expect(link).toContain(`max_id=${older.id}`);
    expect(link).toContain(`min_id=${newer.id}`);
    expect(link).toMatch(new RegExp(`max_id=${older.id}[^>]*>; rel="next"`));
    expect(link).toMatch(new RegExp(`min_id=${newer.id}[^>]*>; rel="prev"`));
  });

  it("clamps limit to the configured max", async () => {
    await resetDb();
    const token = await obtainAccessToken();
    let capturedLimit: number | undefined;
    const backend: MastodonBackend = {
      account: async () => ({
        counts: { followers: 0, following: 0, statuses: 0 },
      }),
      timeline: async (query) => {
        capturedLimit = query.limit;
        return { entries: [] };
      },
      notifications: async () => ({ entries: [] }),
      entry: async () => null,
    };
    const cfgWithBackend = {
      ...(await import("./test-harness.js")).testConfig,
      backend,
      pageSize: { default: 20, max: 5 },
    };
    const response = await api(cfgWithBackend)(
      new Request("https://owner.example/api/v1/timelines/home?limit=1000", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(200);
    expect(capturedLimit).toBe(5);
  });
});

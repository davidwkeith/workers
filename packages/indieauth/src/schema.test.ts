import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createIndieAuthStore, type IndieAuthStoreEnv } from "./store.js";

const db = (env as unknown as IndieAuthStoreEnv).AUTH_DB;

/**
 * A view of `db` that counts the requests to it. It is a database of its own for
 * the store, so that no other test made the tables in it.
 */
function counted(db: D1Database) {
  const count = { trips: 0 };
  const watch = (statement: D1PreparedStatement): D1PreparedStatement => {
    const { bind } = statement;
    statement.bind = (...values) => watch(bind.apply(statement, values));
    for (const method of ["run", "all", "first", "raw"] as const) {
      const send = statement[method] as (...args: unknown[]) => unknown;
      Object.assign(statement, {
        [method]: (...args: unknown[]) => {
          count.trips += 1;
          return send.apply(statement, args);
        },
      });
    }
    return statement;
  };
  const view = {
    prepare: (sql: string) => watch(db.prepare(sql)),
    batch: (statements: D1PreparedStatement[]) => {
      count.trips += 1;
      return db.batch(statements);
    },
  } as D1Database;
  /** How many requests `work` sends. */
  const trips = async (work: () => Promise<unknown>): Promise<number> => {
    count.trips = 0;
    await work();
    return count.trips;
  };
  return { view, trips };
}

const code = {
  code: "code",
  clientId: "https://app.example/",
  redirectUri: "https://app.example/cb",
  scope: "create",
  me: "https://me.example/",
  codeChallenge: "challenge",
  codeChallengeMethod: "S256",
  profile: null,
  resources: ["https://media.example.com/"],
  expiresAt: 9_999_999_999,
} as const;

const token = {
  jti: "token",
  clientId: "https://app.example/",
  me: "https://me.example/",
  scope: "create",
  jkt: "",
  issuedAt: 1,
  expiresAt: 9_999_999_999,
};

type Store = ReturnType<typeof createIndieAuthStore>;

describe("the requests to the database", () => {
  it("are one for each check of a token, also the first", async () => {
    const { view, trips } = counted(db);
    // A Worker makes a new store for each request.
    const check = () =>
      createIndieAuthStore({ AUTH_DB: view }).isTokenActive("none", 1);
    expect(await trips(check)).toBe(1);
    expect(await trips(check)).toBe(1);
  });

  it.each<[string, (store: Store) => Promise<unknown>]>([
    ["a code", (store) => store.saveAuthorizationCode({ ...code })],
    ["a used code", (store) => store.redeemAuthorizationCode(code.code, 1)],
    ["a token", (store) => store.recordToken(token)],
    ["a revoked token", (store) => store.revokeToken(token.jti)],
  ])("are one for %s, after the tables are made", async (_name, write) => {
    const { view, trips } = counted(db);
    const work = () => write(createIndieAuthStore({ AUTH_DB: view }));
    await db.prepare("DROP TABLE IF EXISTS authorization_codes").run();
    await db.prepare("DROP TABLE IF EXISTS access_tokens").run();
    expect(await trips(work)).toBe(2);
    await db.prepare("DELETE FROM authorization_codes").run();
    await db.prepare("DELETE FROM access_tokens").run();
    expect(await trips(work)).toBe(1);
  });
});

describe("a table of codes from before the `resource` column", () => {
  const legacy = async () => {
    await db.batch([
      db.prepare("DROP TABLE IF EXISTS authorization_codes"),
      db.prepare(
        `CREATE TABLE authorization_codes (
           code TEXT PRIMARY KEY, client_id TEXT NOT NULL,
           redirect_uri TEXT NOT NULL, scope TEXT NOT NULL, me TEXT NOT NULL,
           code_challenge TEXT NOT NULL, code_challenge_method TEXT NOT NULL,
           profile TEXT, expires_at INTEGER NOT NULL,
           used INTEGER NOT NULL DEFAULT 0)`,
      ),
    ]);
    const { view } = counted(db);
    return () => createIndieAuthStore({ AUTH_DB: view });
  };

  it("gets the column after a token check made the other table", async () => {
    const store = await legacy();
    expect(await store().isTokenActive("none", 1)).toBe(false);
    await store().saveAuthorizationCode({ ...code });
    expect(await store().redeemAuthorizationCode(code.code, 1)).toEqual(code);
  });

  it("gets the column one time, by two writes at the same moment", async () => {
    const store = await legacy();
    await Promise.all(
      ["one", "two"].map((name) =>
        store().saveAuthorizationCode({ ...code, code: name }),
      ),
    );
    expect(await store().redeemAuthorizationCode("two", 1)).not.toBeNull();
  });
});

describe("a failure of the database", () => {
  it("is not remembered, so that the next use makes the tables", async () => {
    const { view } = counted(db);
    const store = () => createIndieAuthStore({ AUTH_DB: view });
    vi.spyOn(view, "batch")
      .mockRejectedValueOnce(new Error("D1 is busy"))
      .mockRejectedValueOnce(new Error("D1 is busy"));
    await expect(store().isTokenActive("a", 1)).rejects.toThrow("D1 is busy");
    await expect(store().recordToken(token)).rejects.toThrow("D1 is busy");
    await store().recordToken({ ...token, jti: "after-failure" });
    expect(await store().isTokenActive("after-failure", 2)).toBe(true);
  });
});

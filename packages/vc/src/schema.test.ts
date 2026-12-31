import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createVcStatusStore, type VcStatusStoreEnv } from "./status-list.js";

const db = (env as unknown as VcStatusStoreEnv).VC_STATUS_DB;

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

const list = ["https://example.com/status/revocation", "revocation"] as const;

type Store = ReturnType<typeof createVcStatusStore>;

describe("the requests to the database", () => {
  it.each<[string, (store: Store) => Promise<unknown>]>([
    ["a status list", (store) => store.setIndices(...list)],
    ["a status", (store) => store.getStatus(...list, 1)],
    ["a new index", (store) => store.allocateIndex(...list)],
  ])("are one for %s, also the first", async (_name, read) => {
    const { view, trips } = counted(db);
    // A Worker makes a new store for each request.
    const work = () => read(createVcStatusStore({ VC_STATUS_DB: view }));
    expect(await trips(work)).toBe(1);
    expect(await trips(work)).toBe(1);
  });

  it("are one for each change of a status, after the tables are made", async () => {
    const { view, trips } = counted(db);
    const set = (value: boolean) => () =>
      createVcStatusStore({ VC_STATUS_DB: view }).setStatus(...list, 7, value);
    expect(await trips(set(true))).toBe(2);
    expect(await trips(set(false))).toBe(1);
  });
});

describe("the tables", () => {
  it("are made again by init(), also when this isolate made them", async () => {
    const store = createVcStatusStore({ VC_STATUS_DB: db });
    await store.init();
    await db.prepare("DROP TABLE status_entries").run();
    await store.init();
    expect(await store.setIndices(...list)).toEqual([]);
  });

  it("are tried again after a failure", async () => {
    const { view } = counted(db);
    const store = () => createVcStatusStore({ VC_STATUS_DB: view });
    vi.spyOn(view, "batch")
      .mockRejectedValueOnce(new Error("D1 is busy"))
      .mockRejectedValueOnce(new Error("D1 is busy"));
    await expect(store().allocateIndex(...list)).rejects.toThrow("D1 is busy");
    await expect(store().setStatus(...list, 3, true)).rejects.toThrow(
      "D1 is busy",
    );
    await store().setStatus(...list, 3, true);
    expect(await store().getStatus(...list, 3)).toBe(true);
  });
});

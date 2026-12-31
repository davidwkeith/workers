import { env } from "cloudflare:test";
import type {
  D1Database,
  D1PreparedStatement,
} from "@cloudflare/workers-types";
import { describe, expect, it, vi } from "vitest";
import { createD1SubscriptionStore, type SubscriptionStore } from "./store.js";

const db = (env as unknown as { WEBSUB_DB: D1Database }).WEBSUB_DB;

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

const topic = "https://example.com/feed";
const callback = "https://sub.example/cb";
const subscription = { callback, topic, leaseSeconds: 60, now: 1 };

describe("the requests to the database", () => {
  it.each<[string, (store: SubscriptionStore) => Promise<unknown>]>([
    ["the subscriptions of a topic", (store) => store.listActive(topic, 1)],
    ["a subscription", (store) => store.get(callback, topic)],
    ["the digest of a topic", (store) => store.getDigest!(topic)],
  ])("are one for each read of %s, also the first", async (_name, read) => {
    const { view, trips } = counted(db);
    // The queue consumer makes a new store for each batch.
    const work = () =>
      read(createD1SubscriptionStore(view, { table: "ws_trips" }));
    expect(await trips(work)).toBe(1);
    expect(await trips(work)).toBe(1);
  });

  it.each<[string, (store: SubscriptionStore) => Promise<unknown>]>([
    ["a new subscription", (store) => store.upsert(subscription)],
    ["a removal", (store) => store.remove(callback, topic)],
    ["the removal of expired ones", (store) => store.pruneExpired(1)],
    ["a digest", (store) => store.setDigest!(topic, "a")],
  ])("are one for %s, after the tables are made", async (_name, write) => {
    const { view, trips } = counted(db);
    const work = () =>
      write(createD1SubscriptionStore(view, { table: "ws_trips_write" }));
    expect(await trips(work)).toBe(2);
    expect(await trips(work)).toBe(1);
  });
});

describe("a table from before the `origin` column", () => {
  const legacy = async (table: string) => {
    await db.batch([
      db.prepare(
        `CREATE TABLE ${table} (callback TEXT NOT NULL, topic TEXT NOT NULL,
           secret TEXT, lease_seconds INTEGER NOT NULL,
           expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
           PRIMARY KEY (callback, topic))`,
      ),
      db
        .prepare(`INSERT INTO ${table} VALUES (?1, ?2, NULL, 60, 60001, 1)`)
        .bind(callback, topic),
    ]);
    const { view } = counted(db);
    return () => createD1SubscriptionStore(view, { table });
  };

  it("gets the column by a subscription after a read", async () => {
    const store = await legacy("ws_old_read");
    expect(await store().listActive(topic, 2)).toHaveLength(1);
    expect(await store().upsert({ ...subscription, now: 2 })).toBe(true);
    expect((await store().get(callback, topic))?.createdAt).toBe(2);
  });

  it("gets the column one time, by two at the same moment", async () => {
    const store = await legacy("ws_old_write");
    const added = await Promise.all(
      ["https://a.example/", "https://b.example/"].map((other) =>
        store().upsert({ ...subscription, callback: other }),
      ),
    );
    expect(added).toEqual([true, true]);
    expect(await store().listActive(topic, 2)).toHaveLength(3);
  });
});

describe("a failure of the database", () => {
  it("is not remembered, so that the next use makes the tables", async () => {
    const { view } = counted(db);
    const store = () => createD1SubscriptionStore(view, { table: "ws_busy" });
    vi.spyOn(view, "batch")
      .mockRejectedValueOnce(new Error("D1 is busy"))
      .mockRejectedValueOnce(new Error("D1 is busy"));
    await expect(store().listActive(topic, 1)).rejects.toThrow("D1 is busy");
    await expect(store().upsert(subscription)).rejects.toThrow("D1 is busy");
    await store().upsert(subscription);
    expect(await store().listActive(topic, 1)).toHaveLength(1);
  });
});

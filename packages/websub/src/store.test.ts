import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { createD1SubscriptionStore } from "./store.js";

interface TestEnv {
  WEBSUB_DB: import("@cloudflare/workers-types").D1Database;
}

const db = (env as unknown as TestEnv).WEBSUB_DB;

describe("createD1SubscriptionStore", () => {
  it("creates its table and upserts then reads a subscription", async () => {
    const store = createD1SubscriptionStore(db, { table: "ws_basic" });
    await store.upsert({
      callback: "https://sub.example/cb",
      topic: "https://example.com/feed",
      secret: "s",
      leaseSeconds: 600,
      now: 1000,
    });
    const got = await store.get(
      "https://sub.example/cb",
      "https://example.com/feed",
    );
    expect(got).toEqual({
      callback: "https://sub.example/cb",
      topic: "https://example.com/feed",
      secret: "s",
      leaseSeconds: 600,
      expiresAt: 1000 + 600 * 1000,
      createdAt: 1000,
    });
  });

  it("limits the subscriptions of a topic, and those of one origin", async () => {
    const store = createD1SubscriptionStore(db, {
      table: "ws_limits",
      maxPerTopic: 3,
      maxPerOrigin: 2,
    });
    const topic = "https://example.com/feed";
    const add = (callback: string, now = 1000) =>
      store.upsert({ callback, topic, leaseSeconds: 60, now });
    expect(await add("https://a.example/1")).toBe(true);
    expect(await add("https://a.example/2")).toBe(true);
    expect(await add("https://a.example/3")).toBe(false);
    expect(await add("https://a.example/2")).toBe(true);
    expect(await add("https://a.example.org/1")).toBe(true);
    expect(await add("https://b.example/1")).toBe(false);
    expect(await store.listActive(topic, 1000)).toHaveLength(3);
    // The others are expired by then.
    expect(await add("https://a.example/3", 100_000)).toBe(true);
  });

  it("counts each spelling of an origin as the same one", async () => {
    // A table from before the `origin` column.
    await db
      .prepare(
        `CREATE TABLE ws_origins (callback TEXT NOT NULL, topic TEXT NOT NULL,
           secret TEXT, lease_seconds INTEGER NOT NULL,
           expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
           PRIMARY KEY (callback, topic))`,
      )
      .run();
    const store = createD1SubscriptionStore(db, {
      table: "ws_origins",
      maxPerOrigin: 1,
    });
    const topic = "https://example.com/feed";
    const add = (callback: string) =>
      store.upsert({ callback, topic, leaseSeconds: 60, now: 1000 });
    expect(await add("https://A.example/1")).toBe(true);
    for (const other of [
      "https://A.example/2",
      "https://a.example/3",
      "https://a.example:443/4",
      "https://u@a.example/5",
    ]) {
      expect(await add(other), other).toBe(false);
    }
    expect(await add("https://A.example/1")).toBe(true);
    // The callback stays as the subscriber sent it.
    expect((await store.listActive(topic, 1000))[0]?.callback).toBe(
      "https://A.example/1",
    );
  });

  it("remembers the digest of a topic", async () => {
    const store = createD1SubscriptionStore(db, { table: "ws_digest" });
    expect(await store.getDigest!("https://example.com/feed")).toBeNull();
    await store.setDigest!("https://example.com/feed", "a");
    await store.setDigest!("https://example.com/feed", "b");
    expect(await store.getDigest!("https://example.com/feed")).toBe("b");
  });

  it("renews (upserts) in place on the (callback, topic) key", async () => {
    const store = createD1SubscriptionStore(db, { table: "ws_renew" });
    const base = {
      callback: "https://sub.example/cb",
      topic: "https://example.com/feed",
      leaseSeconds: 100,
    };
    await store.upsert({ ...base, now: 1000 });
    await store.upsert({ ...base, leaseSeconds: 200, now: 5000 });
    const active = await store.listActive("https://example.com/feed", 6000);
    expect(active).toHaveLength(1);
    expect(active[0]?.expiresAt).toBe(5000 + 200 * 1000);
  });

  it("stores a null secret when none is given", async () => {
    const store = createD1SubscriptionStore(db, { table: "ws_nosecret" });
    await store.upsert({
      callback: "https://sub.example/cb",
      topic: "https://example.com/feed",
      leaseSeconds: 600,
      now: 1,
    });
    const got = await store.get(
      "https://sub.example/cb",
      "https://example.com/feed",
    );
    expect(got?.secret).toBeNull();
  });

  it("listActive excludes expired leases and scopes by topic", async () => {
    const store = createD1SubscriptionStore(db, { table: "ws_active" });
    await store.upsert({
      callback: "https://a.example/cb",
      topic: "https://example.com/feed",
      leaseSeconds: 10,
      now: 0,
    });
    await store.upsert({
      callback: "https://b.example/cb",
      topic: "https://example.com/feed",
      leaseSeconds: 1000,
      now: 0,
    });
    await store.upsert({
      callback: "https://c.example/cb",
      topic: "https://example.com/other",
      leaseSeconds: 1000,
      now: 0,
    });
    // At t=20_000ms, a's 10s lease has expired; only b is active for the feed.
    const active = await store.listActive("https://example.com/feed", 20_000);
    expect(active.map((s) => s.callback)).toEqual(["https://b.example/cb"]);
  });

  it("removes a subscription", async () => {
    const store = createD1SubscriptionStore(db, { table: "ws_remove" });
    await store.upsert({
      callback: "https://sub.example/cb",
      topic: "https://example.com/feed",
      leaseSeconds: 600,
      now: 0,
    });
    await store.remove("https://sub.example/cb", "https://example.com/feed");
    expect(
      await store.get("https://sub.example/cb", "https://example.com/feed"),
    ).toBeNull();
  });

  it("with a creation time, removes only the subscription from that time", async () => {
    const store = createD1SubscriptionStore(db, { table: "ws_remove_at" });
    const key = ["https://sub.example/cb", "https://example.com/feed"] as const;
    const [callback, topic] = key;
    await store.upsert({ callback, topic, leaseSeconds: 600, now: 1 });
    await store.upsert({ callback, topic, leaseSeconds: 600, now: 2 });
    await store.remove(...key, 1);
    expect((await store.get(...key))?.createdAt).toBe(2);
    await store.remove(...key, 2);
    expect(await store.get(...key)).toBeNull();
  });

  it("pruneExpired deletes only dead leases and returns the count", async () => {
    const store = createD1SubscriptionStore(db, { table: "ws_prune" });
    await store.upsert({
      callback: "https://dead.example/cb",
      topic: "https://example.com/feed",
      leaseSeconds: 10,
      now: 0,
    });
    await store.upsert({
      callback: "https://live.example/cb",
      topic: "https://example.com/feed",
      leaseSeconds: 1000,
      now: 0,
    });
    const removed = await store.pruneExpired(20_000);
    expect(removed).toBe(1);
    const active = await store.listActive("https://example.com/feed", 20_000);
    expect(active.map((s) => s.callback)).toEqual(["https://live.example/cb"]);
  });

  it("rejects an unsafe table name", () => {
    expect(() => createD1SubscriptionStore(db, { table: "bad name;" })).toThrow(
      /invalid subscription table name/,
    );
  });
});

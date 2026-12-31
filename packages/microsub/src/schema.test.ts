import { env } from "cloudflare:test";
import type {
  D1Database,
  D1PreparedStatement,
  D1Result,
} from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDpopReplayStore } from "./replay.js";
import {
  channelsWithUnread,
  createMicrosubStore,
  NOTIFICATIONS_CHANNEL,
  type MicrosubStore,
  type MicrosubStoreEnv,
} from "./store.js";

const db = (env as unknown as MicrosubStoreEnv).MICROSUB_DB;

/**
 * A view of `db` that counts the requests to it and the rows that they read. It is
 * a database of its own for the store, so that no other test made the tables in it.
 */
function counted(db: D1Database) {
  const count = { trips: 0, rows: 0 };
  /** Count one request. */
  const sent = async <T>(answer: Promise<T>): Promise<T> => {
    count.trips += 1;
    const result = await answer;
    for (const part of [result].flat() as (Partial<D1Result> | null)[]) {
      count.rows += part?.meta?.rows_read ?? 0;
    }
    return result;
  };
  const watch = (statement: D1PreparedStatement): D1PreparedStatement => {
    const { bind } = statement;
    statement.bind = (...values) => watch(bind.apply(statement, values));
    for (const method of ["run", "all", "first"] as const) {
      const send = statement[method] as (...args: unknown[]) => Promise<object>;
      Object.assign(statement, {
        [method]: (...args: unknown[]) => sent(send.apply(statement, args)),
      });
    }
    return statement;
  };
  const view = {
    prepare: (sql: string) => watch(db.prepare(sql)),
    batch: (statements: D1PreparedStatement[]) => sent(db.batch(statements)),
  } as D1Database;
  /** What `work` sends and reads. */
  const measure = async (work: () => Promise<unknown>) => {
    Object.assign(count, { trips: 0, rows: 0 });
    await work();
    return { ...count };
  };
  const trips = async (work: () => Promise<unknown>) =>
    (await measure(work)).trips;
  return { view, measure, trips };
}

const FEED = "https://blog.example/feed";

const entry = (id: string) => ({ type: "entry" as const, _id: id });

beforeEach(async () => {
  await createMicrosubStore({ MICROSUB_DB: db }).init();
});

describe("the requests to the database", () => {
  it.each<[string, (store: MicrosubStore) => Promise<unknown>]>([
    ["the channels", (store) => store.listChannels()],
    ["the channels with their unread counts", channelsWithUnread],
    ["a channel", (store) => store.channelExists("none")],
    ["the feeds of a channel", (store) => store.listFollows("none")],
    ["all feeds", (store) => store.distinctFeedUrls()],
    ["the channels of a feed", (store) => store.channelsForFeed(FEED)],
    ["a timeline", (store) => store.listItems("none", { limit: 1 })],
    [
      "a newer timeline",
      (store) => store.listItems("none", { limit: 1, after: "1" }),
    ],
    ["an unread count", (store) => store.unreadCount("none")],
    ["a search", (store) => store.searchItems("none", "a", 1)],
    ["the validators of a feed", (store) => store.getFeedCache(FEED)],
  ])("are one for each read of %s, also the first", async (_name, read) => {
    const { view, trips } = counted(db);
    // A Worker makes a new store for each request.
    const work = () => read(createMicrosubStore({ MICROSUB_DB: view }));
    expect(await trips(work)).toBe(1);
    expect(await trips(work)).toBe(1);
  });

  it("are one for a write and for a proof, after the tables are made", async () => {
    const { view, trips } = counted(db);
    const write = () =>
      createMicrosubStore({ MICROSUB_DB: view }).removeItem("none", "a");
    expect(await trips(write)).toBe(2);
    expect(await trips(write)).toBe(1);
    const proof = () =>
      createDpopReplayStore({ MICROSUB_DB: view }).recordProof("a", 2, 1);
    expect(await trips(proof)).toBe(2);
    expect(await trips(proof)).toBe(1);
  });

  it("read only the follows of a feed, however many there are", async () => {
    const { view, measure } = counted(db);
    const store = createMicrosubStore({ MICROSUB_DB: view });
    await db.batch(
      Array.from({ length: 300 }, (_, n) =>
        db
          .prepare(`INSERT INTO microsub_follows VALUES ('c', ?1, ?1, 1)`)
          .bind(`https://feed.example/${n}`),
      ),
    );
    await store.addFollow("c", FEED, FEED, 1);
    await store.addFollow("d", FEED, FEED, 1);
    expect((await store.channelsForFeed(FEED)).sort()).toEqual(["c", "d"]);
    const { rows } = await measure(() => store.channelsForFeed(FEED));
    expect(rows).toBeLessThan(5);
  });
});

describe("the unread counts", () => {
  it("are those of each channel, in the same read", async () => {
    const store = createMicrosubStore({ MICROSUB_DB: db });
    const { uid } = await store.createChannel("News", 1);
    await store.insertItems(uid, FEED, [entry("a"), entry("b")], 1, 10);
    await store.markRead(uid, ["a"], true);
    const channels = await channelsWithUnread(store);
    expect(channels.find((channel) => channel.uid === uid)).toEqual({
      uid,
      name: "News",
      unread: 1,
    });
    expect(channels[0]).toMatchObject({
      uid: NOTIFICATIONS_CHANNEL,
      unread: 0,
    });
  });

  it("come one by one from a store without the option", async () => {
    const store: MicrosubStore = {
      ...createMicrosubStore({ MICROSUB_DB: db }),
      listChannels: async () => [
        { uid: "a", name: "A", position: 0, createdAt: 1 },
      ],
      unreadCount: async () => 3,
    };
    expect(await channelsWithUnread(store)).toEqual([
      { uid: "a", name: "A", unread: 3 },
    ]);
  });
});

describe("a database from an earlier version", () => {
  it("gets the index of follows by feed with the first read", async () => {
    await db.prepare("DROP INDEX microsub_follows_feed").run();
    const { view } = counted(db);
    await createMicrosubStore({ MICROSUB_DB: view }).distinctFeedUrls();
    const { results } = await db
      .prepare("PRAGMA index_list(microsub_follows)")
      .all<{ name: string }>();
    expect(results.map(({ name }) => name)).toContain("microsub_follows_feed");
  });
});

describe("a failure of the database", () => {
  it("is not remembered, so that the next use makes the tables", async () => {
    const { view } = counted(db);
    const store = () => createMicrosubStore({ MICROSUB_DB: view });
    const proofs = () => createDpopReplayStore({ MICROSUB_DB: view });
    vi.spyOn(view, "batch")
      .mockRejectedValueOnce(new Error("D1 is busy"))
      .mockRejectedValueOnce(new Error("D1 is busy"))
      .mockRejectedValueOnce(new Error("D1 is busy"));
    await expect(store().listChannels()).rejects.toThrow("D1 is busy");
    await expect(store().removeItem("c", "a")).rejects.toThrow("D1 is busy");
    await expect(proofs().recordProof("b", 2, 1)).rejects.toThrow("D1 is busy");
    expect(await proofs().recordProof("b", 2, 1)).toBe(true);
    expect((await store().listChannels())[0]?.uid).toBe(NOTIFICATIONS_CHANNEL);
  });
});

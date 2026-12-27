import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createMicropubContactStore } from "./contacts.js";
import { createMicropubMediaStore } from "./media.js";
import { createDpopReplayStore } from "./replay.js";
import { createMicropubStore, type MicropubStoreEnv } from "./store.js";
import { createMicropubVenueStore } from "./venues.js";

const db = (env as unknown as MicropubStoreEnv).MICROPUB_DB;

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

const page = { limit: 10, offset: 0 };
const post = { url: "https://example.com/trips", type: "h-entry" };

/** One read of each store that has reads, with a new store for each request. */
const READS: Record<string, (env: MicropubStoreEnv) => Promise<unknown>> = {
  "a post": (env) => createMicropubStore(env).getPost(post.url),
  "a list of posts": (env) => createMicropubStore(env).listPosts(page),
  categories: (env) => createMicropubStore(env).listCategories(),
  "a media file": (env) => createMicropubMediaStore(env).get("key"),
  "a list of media": (env) => createMicropubMediaStore(env).list(page),
  "a contact": (env) => createMicropubContactStore(env).get("id"),
  contacts: (env) => createMicropubContactStore(env).list(page),
  venues: (env) =>
    createMicropubVenueStore(env).searchNearby({
      ...page,
      point: { latitude: 0, longitude: 0 },
      radiusMetres: 1,
    }),
};

/** One write of each store that has writes. */
const WRITES: Record<string, (env: MicropubStoreEnv) => Promise<unknown>> = {
  "a post": (env) =>
    createMicropubStore(env).insertPost({ ...post, properties: {}, now: 1 }),
  "a media file": (env) => createMicropubMediaStore(env).setDeleted("key", 1),
  "a contact": (env) => createMicropubContactStore(env).delete("id"),
  "a DPoP proof": (env) => createDpopReplayStore(env).recordProof("a", 2, 1),
};

describe("the requests to the database", () => {
  it.each(Object.entries(READS))(
    "are one for each read of %s, also the first",
    async (_name, read) => {
      const { view, trips } = counted(db);
      const work = () => read({ MICROPUB_DB: view });
      expect(await trips(work)).toBe(1);
      expect(await trips(work)).toBe(1);
    },
  );

  it.each(Object.entries(WRITES))(
    "are one for each write of %s, after the tables are made",
    async (_name, write) => {
      const { view, trips } = counted(db);
      const work = () => write({ MICROPUB_DB: view });
      expect(await trips(work)).toBe(2);
      expect(await trips(work)).toBe(1);
    },
  );
});

describe("the tables", () => {
  it("are made again by init(), also when this isolate made them", async () => {
    const store = createMicropubMediaStore({ MICROPUB_DB: db });
    await store.init();
    await db.prepare("DROP TABLE micropub_media").run();
    await store.init();
    expect(await store.list(page)).toEqual([]);
  });

  it("are tried again after a failure", async () => {
    const { view } = counted(db);
    const store = () => createMicropubStore({ MICROPUB_DB: view });
    vi.spyOn(view, "batch")
      .mockRejectedValueOnce(new Error("D1 is busy"))
      .mockRejectedValueOnce(new Error("D1 is busy"));
    await expect(store().listPosts(page)).rejects.toThrow("D1 is busy");
    await expect(store().setDeleted(post.url, true, 1)).rejects.toThrow(
      "D1 is busy",
    );
    expect(await store().setDeleted("https://example.com/none", true, 1)).toBe(
      false,
    );
  });
});

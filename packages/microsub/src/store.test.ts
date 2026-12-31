import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createMicrosubStore,
  NOTIFICATIONS_CHANNEL,
  type MicrosubStore,
  type MicrosubStoreEnv,
} from "./store.js";
import type { Jf2Entry } from "./jf2.js";

const harness = env as unknown as MicrosubStoreEnv;
let store: MicrosubStore;

function entry(id: string, published?: string): Jf2Entry {
  return {
    type: "entry",
    _id: id,
    name: `Title ${id}`,
    content: { text: `Body ${id}` },
    ...(published ? { published } : {}),
  };
}

beforeEach(async () => {
  store = createMicrosubStore(harness);
  await store.init();
});

describe("channels", () => {
  it("always exposes a reserved notifications channel first", async () => {
    const channels = await store.listChannels();
    expect(channels[0]?.uid).toBe(NOTIFICATIONS_CHANNEL);
  });

  it("creates, renames, reorders, and deletes channels", async () => {
    const a = await store.createChannel("Photos", 100);
    const b = await store.createChannel("News", 101);
    expect(await store.channelExists(a.uid)).toBe(true);

    const renamed = await store.renameChannel(a.uid, "Pictures");
    expect(renamed?.name).toBe("Pictures");

    await store.reorderChannels([b.uid, a.uid]);
    const ordered = await store.listChannels();
    const positions = ordered
      .filter((c) => c.uid !== NOTIFICATIONS_CHANNEL)
      .map((c) => c.uid);
    expect(positions).toEqual([b.uid, a.uid]);

    expect(await store.deleteChannel(a.uid)).toBe(true);
    expect(await store.channelExists(a.uid)).toBe(false);
  });

  it("protects the reserved channel from rename and delete", async () => {
    expect(await store.renameChannel(NOTIFICATIONS_CHANNEL, "Nope")).toBeNull();
    expect(await store.deleteChannel(NOTIFICATIONS_CHANNEL)).toBe(false);
  });

  it("reports unknown channels on rename/delete", async () => {
    expect(await store.renameChannel("ghost", "x")).toBeNull();
    expect(await store.deleteChannel("ghost")).toBe(false);
  });

  it("generates a channel uid using crypto.randomUUID, not Math.random", async () => {
    const spy = vi.spyOn(Math, "random");
    const channel = await store.createChannel("TestChannel", 100);
    expect(spy).not.toHaveBeenCalled();
    expect(channel.uid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    spy.mockRestore();
  });
});

describe("follows", () => {
  it("adds, lists, and removes by feed or page URL", async () => {
    const channel = await store.createChannel("Blogs", 1);
    await store.addFollow(
      channel.uid,
      "https://feed.example/atom",
      "https://feed.example/",
      1,
    );
    expect(await store.listFollows(channel.uid)).toHaveLength(1);
    expect(await store.distinctFeedUrls()).toContain(
      "https://feed.example/atom",
    );
    expect(await store.channelsForFeed("https://feed.example/atom")).toEqual([
      channel.uid,
    ]);

    // Unfollow with the page URL the client was given back.
    expect(await store.removeFollow(channel.uid, "https://feed.example/")).toBe(
      true,
    );
    expect(await store.listFollows(channel.uid)).toHaveLength(0);
  });
});

describe("items", () => {
  it("dedupes across inserts and tracks read state + unread counts", async () => {
    const channel = await store.createChannel("C", 1);
    const feed = "https://f.example/atom";
    const first = await store.insertItems(
      channel.uid,
      feed,
      [entry("1"), entry("2")],
      10,
      5000,
    );
    expect(first).toBe(2);
    // Re-inserting the same ids adds nothing.
    const second = await store.insertItems(
      channel.uid,
      feed,
      [entry("2"), entry("3")],
      11,
      5000,
    );
    expect(second).toBe(1);

    expect(await store.unreadCount(channel.uid)).toBe(3);
    await store.markRead(channel.uid, ["1"], true);
    expect(await store.unreadCount(channel.uid)).toBe(2);
    await store.markRead(channel.uid, ["1"], false);
    expect(await store.unreadCount(channel.uid)).toBe(3);
  });

  it("paginates with before/after cursors", async () => {
    const channel = await store.createChannel("C", 1);
    const feed = "https://f.example/atom";
    await store.insertItems(
      channel.uid,
      feed,
      [entry("1"), entry("2"), entry("3"), entry("4"), entry("5")],
      10,
      5000,
    );

    const page1 = await store.listItems(channel.uid, { limit: 2 });
    expect(page1.items.map((i) => i.entryId)).toEqual(["5", "4"]);
    expect(page1.before).toBeDefined();

    const page2 = await store.listItems(channel.uid, {
      before: page1.before!,
      limit: 2,
    });
    expect(page2.items.map((i) => i.entryId)).toEqual(["3", "2"]);

    const newer = await store.listItems(channel.uid, {
      after: page2.after!,
      limit: 10,
    });
    expect(newer.items.map((i) => i.entryId)).toEqual(["5", "4"]);
    // A partial newer-page still offers `before` so the client can page back
    // down to the entries it came from.
    expect(newer.before).toBe(String(newer.items.at(-1)!.seq));
  });

  it("materialises the reserved channel via ensureSchema (no list needed)", async () => {
    // A fresh store that never lists channels still sees `notifications`, so a
    // direct timeline/unread request for it does not 404.
    const fresh = createMicrosubStore(harness);
    expect(await fresh.channelExists(NOTIFICATIONS_CHANNEL)).toBe(true);
    expect(await fresh.unreadCount(NOTIFICATIONS_CHANNEL)).toBe(0);
  });

  it("marks read through a cursor and removes items", async () => {
    const channel = await store.createChannel("C", 1);
    const feed = "https://f.example/atom";
    await store.insertItems(
      channel.uid,
      feed,
      [entry("1"), entry("2"), entry("3")],
      10,
      5000,
    );

    // Items inserted oldest-first: 1,2,3 ascending seq. mark_read through "2".
    await store.markReadThrough(channel.uid, "2");
    expect(await store.unreadCount(channel.uid)).toBe(1);
    // Unknown id is a no-op.
    await store.markReadThrough(channel.uid, "ghost");
    expect(await store.unreadCount(channel.uid)).toBe(1);

    expect(await store.removeItem(channel.uid, "3")).toBe(true);
    expect(await store.removeItem(channel.uid, "3")).toBe(false);
  });

  it("reaps items past the retention ceiling, keeping the newest", async () => {
    const channel = await store.createChannel("C", 1);
    const feed = "https://f.example/atom";
    await store.insertItems(
      channel.uid,
      feed,
      [entry("1"), entry("2"), entry("3")],
      10,
      2, // keep only 2
    );
    const page = await store.listItems(channel.uid, { limit: 10 });
    expect(page.items.map((i) => i.entryId)).toEqual(["3", "2"]);
  });

  describe("an entry that the timeline lost", () => {
    const feed = "https://f.example/atom";
    const DAY = 86_400;
    const ids = async (channel: string) =>
      (await store.listItems(channel, { limit: 10 })).items.map(
        (i) => i.entryId,
      );
    const poll = (channel: string, now: number, ...entries: string[]) =>
      store.insertItems(
        channel,
        feed,
        entries.map((id) => entry(id)),
        now,
        5000,
      );

    it("does not come back after a remove while the feed has it", async () => {
      const { uid } = await store.createChannel("C", 1);
      const other = await store.createChannel("D", 1);
      const now = Math.floor(Date.now() / 1000);
      await poll(uid, now, "1", "2");
      await poll(other.uid, now, "1", "2");
      await store.removeItem(uid, "1");

      expect(await poll(uid, now + 100 * DAY, "1", "2", "3")).toBe(1);
      expect(await poll(uid, now + 200 * DAY, "1", "2", "3")).toBe(0);
      expect(await ids(uid)).toEqual(["3", "2"]);
      expect(await store.unreadCount(uid)).toBe(2);
      expect(await ids(other.uid)).toEqual(["2", "1"]);
    });

    it("does not replace newer ones when the feed is longer than the ceiling", async () => {
      const { uid } = await store.createChannel("C", 1);
      const long = ["1", "2", "3", "4", "5", "6"].map((id) => entry(id));
      await store.insertItems(uid, feed, long, 10, 3);
      expect(await ids(uid)).toEqual(["6", "5", "4"]);
      expect(await store.insertItems(uid, feed, long, 20, 3)).toBe(0);
      expect(await ids(uid)).toEqual(["6", "5", "4"]);
      await store.insertItems(uid, feed, [...long, entry("7")], 30, 3);
      expect(await ids(uid)).toEqual(["7", "6", "5"]);
    });

    it("is forgotten when its feed has not had it for 30 days", async () => {
      const { uid } = await store.createChannel("C", 1);
      const marks = async () =>
        (
          await harness.MICROSUB_DB.prepare(
            "SELECT entry_id FROM microsub_removed WHERE channel = ?",
          )
            .bind(uid)
            .all<{ entry_id: string }>()
        ).results.map((row) => row.entry_id);
      const now = Math.floor(Date.now() / 1000);
      await store.addFollow(uid, feed, feed, now);
      await poll(uid, now, "1", "2");
      await store.removeItem(uid, "1");
      await poll(uid, now + 29 * DAY, "2");
      expect(await marks()).toEqual(["1"]);

      // Another feed of the channel does not forget it while this one is quiet.
      const late = now + 40 * DAY;
      const second = "https://second.example/atom";
      await store.insertItems(uid, second, [entry("s")], late, 5000);
      expect(await marks()).toEqual(["1"]);
      await poll(uid, late, "2");
      expect(await marks()).toEqual([]);

      await store.removeItem(uid, "2");
      await store.removeFollow(uid, feed);
      await store.insertItems(uid, second, [entry("t")], late, 5000);
      expect(await marks()).toEqual([]);
    });

    it("does not come back from a second feed that has it too", async () => {
      const { uid } = await store.createChannel("C", 1);
      const [a, b, c] = ["a", "b", "c"].map((n) => `https://${n}.example/atom`);
      const now = Math.floor(Date.now() / 1000);
      const pollOf = (url: string, day: number, ...entries: string[]) =>
        store.insertItems(
          uid,
          url,
          entries.map((id) => entry(id)),
          now + day * DAY,
          5000,
        );
      for (const url of [a!, b!, c!]) await store.addFollow(uid, url, url, now);
      await pollOf(a!, 0, "x", "y");
      await pollOf(b!, 0, "x", "y");
      await store.removeItem(uid, "x");
      await store.removeItem(uid, "y");

      // `b` answers only 304 for 40 days, and `a` does not have `x` any more.
      await pollOf(a!, 40, "y");
      expect(await pollOf(b!, 41, "x", "y")).toBe(0);

      await store.removeFollow(uid, a!);
      await pollOf(c!, 80, "z");
      expect(await pollOf(b!, 81, "x", "y")).toBe(0);

      // A feed that somebody follows after the remove.
      const late = "https://late.example/atom";
      await store.addFollow(uid, late, late, now);
      expect(await pollOf(late, 82, "x")).toBe(0);
      await store.removeFollow(uid, b!);
      await pollOf(c!, 115, "z");
      expect(await pollOf(late, 116, "x")).toBe(0);
      expect(await ids(uid)).toEqual(["z"]);
    });

    it("does not come back with a higher ceiling", async () => {
      const { uid } = await store.createChannel("C", 1);
      const all = ["1", "2", "3", "4", "5"].map((id) => entry(id));
      await store.insertItems(uid, feed, all, 10, 3);
      await store.insertItems(uid, feed, [...all, entry("6")], 20, 10);
      expect(await ids(uid)).toEqual(["6", "5", "4", "3"]);
    });

    it("goes with its channel", async () => {
      const { uid } = await store.createChannel("C", 1);
      await poll(uid, 1, "1");
      await store.removeItem(uid, "1");
      await store.deleteChannel(uid);
      const left = await harness.MICROSUB_DB.prepare(
        "SELECT COUNT(*) AS n FROM microsub_removed WHERE channel = ?",
      )
        .bind(uid)
        .first<{ n: number }>();
      expect(left?.n).toBe(0);
    });
  });

  it("searches item name + content", async () => {
    const channel = await store.createChannel("C", 1);
    const feed = "https://f.example/atom";
    await store.insertItems(
      channel.uid,
      feed,
      [entry("1"), entry("2")],
      10,
      5000,
    );
    const results = await store.searchItems(channel.uid, "Body 2", 10);
    expect(results.map((r) => r.entryId)).toEqual(["2"]);
  });
});

describe("feed poll cache", () => {
  it("round-trips validators", async () => {
    const feed = "https://f.example/atom";
    expect(await store.getFeedCache(feed)).toBeNull();
    await store.setFeedCache(feed, '"etag"', "Mon", 99);
    expect(await store.getFeedCache(feed)).toEqual({
      etag: '"etag"',
      lastModified: "Mon",
    });
    await store.setFeedCache(feed, '"etag2"', null, 100);
    expect(await store.getFeedCache(feed)).toEqual({
      etag: '"etag2"',
      lastModified: null,
    });
  });
});

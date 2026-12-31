import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { createDpopReplayStore } from "./replay.js";
import { parseSourceListFilters } from "./source-filters.js";
import { createMicropubStore, type MicropubStoreEnv } from "./store.js";

/**
 * Fresh-deploy regression: the post store and the DPoP replay store must
 * materialise their own schema lazily, so a consumer that composes
 * `@dwk/micropub` against a brand-new D1 does not 500 on the first publish or
 * the first authenticated (replay-checked) request. Each test file gets
 * isolated D1 storage, so these run against an empty database with no `init()`.
 */

const harness = env as unknown as MicropubStoreEnv;

describe("lazy schema on a fresh D1 (no init)", () => {
  it("insertPost/getPost work without a prior init()", async () => {
    const store = createMicropubStore(harness);
    const inserted = await store.insertPost({
      url: "https://example.com/a",
      type: "h-entry",
      properties: { content: ["hi"] },
      now: 1,
    });
    expect(inserted).toBe(true);
    expect((await store.getPost("https://example.com/a"))?.type).toBe(
      "h-entry",
    );
  });

  it("recordProof works (and detects replay) without a prior init()", async () => {
    const store = createDpopReplayStore(harness);
    expect(await store.recordProof("jti-1", 100, 1)).toBe(true);
    expect(await store.recordProof("jti-1", 100, 1)).toBe(false);
  });

  it("listPosts works without a prior init()", async () => {
    const store = createMicropubStore(harness);
    const posts = await store.listPosts({ limit: 10, offset: 0 });
    expect(Array.isArray(posts)).toBe(true);
  });
});

describe("listPosts", () => {
  it("returns posts in DESC order by created_at", async () => {
    const store = createMicropubStore(harness);
    await store.init();
    await store.insertPost({
      url: "https://example.com/desc-order-old",
      type: "h-entry",
      properties: { content: ["old"] },
      now: 1,
    });
    await store.insertPost({
      url: "https://example.com/desc-order-new",
      type: "h-entry",
      properties: { content: ["new"] },
      now: 2,
    });
    const posts = await store.listPosts({ limit: 10, offset: 0 });
    const matching = posts.filter((p) => p.url.includes("desc-order"));
    expect(matching.length).toBeGreaterThanOrEqual(2);
    expect(matching[0]!.url).toBe("https://example.com/desc-order-new");
  });

  it("respects limit", async () => {
    const store = createMicropubStore(harness);
    await store.init();
    for (let i = 0; i < 5; i++) {
      await store.insertPost({
        url: `https://example.com/limit-test-${i}`,
        type: "h-entry",
        properties: { content: [`post ${i}`] },
        now: i,
      });
    }
    const posts = await store.listPosts({ limit: 2, offset: 0 });
    expect(posts).toHaveLength(2);
  });

  it("respects offset", async () => {
    const store = createMicropubStore(harness);
    await store.init();
    for (let i = 0; i < 5; i++) {
      await store.insertPost({
        url: `https://example.com/offset-test-${i}`,
        type: "h-entry",
        properties: { content: [`post ${i}`] },
        now: i,
      });
    }
    const first = await store.listPosts({ limit: 10, offset: 0 });
    const second = await store.listPosts({ limit: 10, offset: 2 });
    expect(first.length).toBeGreaterThanOrEqual(5);
    expect(second.length).toBeGreaterThanOrEqual(3);
  });

  it("excludes soft-deleted posts", async () => {
    const store = createMicropubStore(harness);
    await store.init();
    await store.insertPost({
      url: "https://example.com/soft-delete-live",
      type: "h-entry",
      properties: { content: ["live"] },
      now: 1,
    });
    await store.insertPost({
      url: "https://example.com/soft-delete-deleted",
      type: "h-entry",
      properties: { content: ["deleted"] },
      now: 2,
    });
    await store.setDeleted("https://example.com/soft-delete-deleted", true, 3);
    const posts = await store.listPosts({ limit: 10, offset: 0 });
    const matching = posts.filter((p) => p.url.includes("soft-delete"));
    expect(matching).toHaveLength(1);
    expect(matching[0]!.url).toBe("https://example.com/soft-delete-live");
  });

  it("has deterministic ordering with same created_at (url DESC tiebreaker)", async () => {
    const store = createMicropubStore(harness);
    await store.init();
    const now = Math.floor(Date.now() / 1000);
    await store.insertPost({
      url: "https://example.com/tiebreak-a",
      type: "h-entry",
      properties: { content: ["a"] },
      now,
    });
    await store.insertPost({
      url: "https://example.com/tiebreak-b",
      type: "h-entry",
      properties: { content: ["b"] },
      now,
    });
    const posts1 = await store.listPosts({ limit: 10, offset: 0 });
    const posts2 = await store.listPosts({ limit: 10, offset: 0 });
    const urls1 = posts1.map((p) => p.url);
    const urls2 = posts2.map((p) => p.url);
    expect(urls1).toEqual(urls2);
  });

  it("composes proposed filters and continues from an exclusive keyset", async () => {
    const store = createMicropubStore(harness);
    await store.init();
    await store.insertPost({
      url: "https://example.com/filter-a",
      type: "h-entry",
      properties: {
        content: ["a"],
        category: ["workers"],
        "post-status": ["draft"],
      },
      now: 10,
    });
    await store.insertPost({
      url: "https://example.com/filter-b",
      type: "h-entry",
      properties: {
        content: ["b"],
        category: ["workers"],
        "post-status": ["draft"],
      },
      now: 11,
    });
    const filters = parseSourceListFilters(
      new URLSearchParams(
        "post-type=h-entry&post-status=draft&property-exists%5B%5D=content&property-value%5Bcategory%5D=workers",
      ),
    );
    const first = await store.listPosts(
      { limit: 1, offset: 0 },
      { filters, lookahead: true },
    );
    expect(first.map((post) => post.url)).toEqual([
      "https://example.com/filter-b",
      "https://example.com/filter-a",
    ]);
    const second = await store.listPosts(
      { limit: 1, offset: 0 },
      {
        filters,
        cursor: { createdAt: first[0]!.createdAt, url: first[0]!.url },
      },
    );
    expect(second.map((post) => post.url)).toEqual([
      "https://example.com/filter-a",
    ]);
  });
});

describe("addPropertyValues", () => {
  it("appends new values atomically, keeping concurrent edits and updated_at", async () => {
    const store = createMicropubStore(harness);
    await store.init();
    const url = "https://example.com/add-values";
    await store.insertPost({
      url,
      type: "h-entry",
      properties: { content: ["v1"] },
      now: 1,
    });
    // An edit lands between publishing and recording the syndication.
    await store.updateProperties(url, { content: ["v2"] }, 2);
    expect(
      await store.addPropertyValues(url, "syndication", [
        "https://a.example/1",
      ]),
    ).toBe(true);
    expect(
      await store.addPropertyValues(url, "syndication", [
        "https://a.example/1",
        "https://b.example/2",
      ]),
    ).toBe(true);
    const post = await store.getPost(url);
    expect(post?.properties).toEqual({
      content: ["v2"],
      syndication: ["https://a.example/1", "https://b.example/2"],
    });
    expect(post?.updatedAt).toBe(2);
  });

  it("reports unknown and deleted posts", async () => {
    const store = createMicropubStore(harness);
    await store.init();
    expect(
      await store.addPropertyValues("https://example.com/none", "x", ["y"]),
    ).toBe(false);
    const url = "https://example.com/add-values-deleted";
    await store.insertPost({ url, type: "h-entry", properties: {}, now: 1 });
    await store.setDeleted(url, true, 2);
    expect(await store.addPropertyValues(url, "syndication", ["z"])).toBe(
      false,
    );
    expect((await store.getPost(url))?.properties).toEqual({});
  });
});

describe("removePropertyValues", () => {
  it("takes out only the named values, and an empty property", async () => {
    const store = createMicropubStore(harness);
    await store.init();
    const url = "https://example.com/remove-values";
    const nested = { type: ["h-cite"], properties: { url: ["https://a/"] } };
    await store.insertPost({
      url,
      type: "h-entry",
      properties: { content: ["v1"], syndication: ["a", nested, "b"] },
      now: 1,
    });
    expect(await store.removePropertyValues(url, "syndication", ["x"])).toBe(
      false,
    );
    expect(await store.removePropertyValues(url, "syndication", ["a"])).toBe(
      true,
    );
    expect((await store.getPost(url))?.properties).toEqual({
      content: ["v1"],
      syndication: [nested, "b"],
    });
    await store.updateProperties(url, { syndication: ["b"] }, 2);
    expect(await store.removePropertyValues(url, "syndication", ["b"])).toBe(
      true,
    );
    expect(await store.getPost(url)).toMatchObject({
      properties: {},
      updatedAt: 2,
    });
    expect(await store.removePropertyValues(url, "syndication", ["b"])).toBe(
      false,
    );
    await store.updateProperties(url, { syndication: ["c"] }, 3);
    await store.setDeleted(url, true, 4);
    await store.removePropertyValues(url, "syndication", ["c"]);
    expect((await store.getPost(url))?.properties).toEqual({});
  });
});

describe("open retractions", () => {
  const url = "https://example.com/retraction";
  const DAY = 86_400;

  it("gives each one to one caller, and waits longer after each try", async () => {
    const store = createMicropubStore(harness);
    await store.addRetractions(url, ["https://ap.example/1"], 1000);
    expect(await store.claimRetractions(1059, 5)).toEqual([]);
    let now = 1060;
    const pauses: number[] = [];
    for (let i = 0; i < 13; i++) {
      expect(await store.claimRetractions(now, 5)).toEqual([
        { object: "https://ap.example/1", url },
      ]);
      expect(await store.claimRetractions(now, 5)).toEqual([]);
      const row = await harness.MICROPUB_DB.prepare(
        "SELECT next_at FROM micropub_retractions",
      ).first<{ next_at: number }>();
      pauses.push(row!.next_at - now);
      now = row!.next_at;
    }
    expect(pauses.slice(0, 3)).toEqual([120, 240, 480]);
    expect(pauses.slice(-2)).toEqual([DAY, DAY]);
    await store.removeRetractions(["https://ap.example/1"]);
    expect(await store.claimRetractions(now, 5)).toEqual([]);
  });

  it("takes no more than the limit, the oldest first", async () => {
    const store = createMicropubStore(harness);
    await store.addRetractions(url, ["https://ap.example/b"], 2);
    await store.addRetractions(url, ["https://ap.example/a"], 1);
    const first = await store.claimRetractions(5000, 1);
    expect(first.map(({ object }) => object)).toEqual(["https://ap.example/a"]);
  });

  it("go back to the post when it opens again, and only once", async () => {
    const store = createMicropubStore(harness);
    const url = "https://example.com/opens-again";
    const nested = { type: ["h-cite"], properties: { url: ["https://a/"] } };
    const copies = ["https://ap.example/x", "https://ap.example/y"];
    const properties = { syndication: [nested, copies[0]!] };
    await store.insertPost({ url, type: "h-entry", properties, now: 1 });
    await store.setDeleted(url, true, 1, copies);
    await store.setDeleted(url, false, 2);
    const open = await store.getPost(url);
    expect(open?.properties).toEqual({ syndication: [nested, ...copies] });
    const due = await store.claimRetractions(5000, 5);
    expect(due.filter((row) => row.url === url)).toEqual([]);
    await store.updateProperties(url, { content: ["v"] }, 3);
    expect((await store.getPost(url))?.properties).toEqual({ content: ["v"] });
  });

  it("are kept when an update of an open post finds it deleted", async () => {
    const store = createMicropubStore(harness);
    await store.insertPost({ url, type: "h-entry", properties: {}, now: 1 });
    await store.setDeleted(url, true, 1, ["https://ap.example/kept"]);
    expect(await store.updateProperties(url, {}, 2)).toBe(false);
    const due = await store.claimRetractions(5000, 5);
    expect(due.map(({ object }) => object)).toContain(
      "https://ap.example/kept",
    );
  });
});

import { encodeSnowflake } from "@dwk/mastodon-api";
import { describe, expect, it } from "vitest";

import {
  ALICE,
  NEW_ALICE as BOB,
  makeOwner,
  type Json,
} from "../test/owner.js";

/** The grouped notifications in a Mastodon app, through the real Durable Object. */

const CAROL = "https://c.friend.example/users/carol";
const MINUTE = 60_000;
const PERIOD = 12 * 60 * MINUTE;
/** The start of a period. */
const START = Math.floor(1_790_000_000_000 / PERIOD) * PERIOD;

/** An owner with two posts, and peers whose activities come at a given time. */
async function makeAuthor() {
  const owner = await makeOwner();
  const { backend } = owner;
  const publish = async (status: string) => {
    const published = await backend.publishStatus!({ status });
    if ("refused" in published) throw new Error(published.message);
    const { id } = published.activity.object as { id: string };
    return { iri: id, status: published.id };
  };
  const post = await publish("My post");
  const other = await publish("My other post");
  let minutes = 0;
  /** Store an activity `at` ms after START, a minute after the last by default. */
  const receive = async (
    type: string,
    actor: string,
    { at, ...fields }: Json & { at?: number } = {},
  ): Promise<string> => {
    const id = `${actor}/${crypto.randomUUID()}`;
    const response = await owner.receive({
      id,
      type,
      actor,
      object: type === "Follow" ? owner.me : post.iri,
      ...fields,
    });
    expect(response.ok, await response.text()).toBe(true);
    minutes += 1;
    const time = START + (at ?? minutes * MINUTE);
    const [row] = await owner.sql<{ seq: number }>(
      `UPDATE inbox SET received_at = ? WHERE id = ? RETURNING seq`,
      time,
      id,
    );
    return encodeSnowflake(time, row!.seq, 0);
  };
  const list = async (query: Json = {}) =>
    (await backend.notificationGroups!({ limit: 40, ...query })).entries;
  return {
    ...owner,
    post,
    other,
    receive,
    reply: (actor: string, fields: Json = {}) =>
      receive("Create", actor, {
        object: {
          id: `${actor}/${crypto.randomUUID()}`,
          type: "Note",
          content: "Nice",
          inReplyTo: post.iri,
        },
        ...fields,
      }),
    list,
    /** Type, count and accounts of each group. */
    shape: async (query: Json = {}) =>
      (await list(query)).map(({ latest, count, accounts }) => [
        latest.activity.type,
        count,
        ...accounts.map(({ actor }) => actor),
      ]),
  };
}

describe("the groups of notifications", () => {
  it("has one for the likes of a post, one for its boosts, and one for the followers", async () => {
    const owner = await makeAuthor();
    const first = await owner.receive("Like", ALICE);
    await owner.receive("Announce", ALICE);
    const mention = await owner.reply(ALICE);
    await owner.receive("Follow", ALICE);
    await owner.receive("Like", BOB, { object: owner.other.iri });
    await owner.receive("Follow", BOB);
    await owner.receive("Announce", BOB);
    const like = await owner.receive("EmojiReact", BOB);

    expect(await owner.shape()).toEqual([
      ["EmojiReact", 2, BOB, ALICE],
      ["Announce", 2, BOB, ALICE],
      ["Follow", 2, BOB, ALICE],
      ["Like", 1, BOB],
      ["Create", 1, ALICE],
    ]);
    const groups = await owner.list();
    const period = START / PERIOD;
    expect(groups.map(({ key }) => key)).toEqual([
      `favourite-${owner.post.status}-${period}`,
      `reblog-${owner.post.status}-${period}`,
      `follow-${period}`,
      `favourite-${owner.other.status}-${period}`,
      `ungrouped-${mention}`,
    ]);
    expect(groups[0]!.latest).toMatchObject({
      id: like,
      boost: { id: owner.post.status, authorIsOwner: true },
    });
    // As in Mastodon, the first like is older than the page.
    expect(groups[0]!.pageMinId).toBe(like);
    expect(await owner.backend.notificationGroup!(groups[0]!.key)).toEqual({
      ...groups[0],
      pageMinId: first,
    });
  });

  it("has the same keys as the notifications by themselves", async () => {
    const owner = await makeAuthor();
    const { backend } = owner;
    for (const type of ["Like", "Announce", "Follow"]) {
      await owner.receive(type, ALICE);
      await owner.receive(type, BOB);
    }
    await owner.receive("Like", CAROL, { at: PERIOD });
    await owner.reply(ALICE);
    // A boost of a post that the owner deleted stands alone.
    const boost = await owner.receive("Announce", CAROL, {
      object: owner.other.iri,
    });
    await backend.deleteStatus!(owner.other.status);

    const { entries } = await backend.notifications({ limit: 40 });
    const counts = new Map<string, number>();
    for (const { id, groupKey } of entries) {
      expect((await backend.notification!(id))?.groupKey).toBe(groupKey);
      counts.set(groupKey!, (counts.get(groupKey!) ?? 0) + 1);
    }
    expect(counts.get(`ungrouped-${boost}`)).toBe(1);
    expect(counts).toEqual(
      new Map((await owner.list()).map(({ key, count }) => [key, count])),
    );
    expect(counts.size).toBe(6);
  });

  it("starts new groups after 12 hours", async () => {
    const owner = await makeAuthor();
    await owner.receive("Like", ALICE, { at: PERIOD - 1 });
    await owner.receive("Like", BOB, { at: PERIOD });
    await owner.receive("Like", CAROL, { at: 2 * PERIOD - 1 });
    expect(await owner.shape()).toEqual([
      ["Like", 2, CAROL, BOB],
      ["Like", 1, ALICE],
    ]);
  });

  it("counts each group in full, and shows it on one page", async () => {
    const owner = await makeAuthor();
    // The likes of two posts and the replies come in turns.
    for (const actor of [ALICE, BOB, CAROL]) {
      await owner.receive("Like", actor);
      await owner.receive("Like", actor, { object: owner.other.iri });
      await owner.reply(actor);
    }
    const all = await owner.list();
    expect(all.map(({ count }) => count)).toEqual([1, 3, 3, 1, 1]);

    const walk = async (step: (page: typeof all) => Json, first: Json = {}) => {
      const pages: (typeof all)[] = [];
      let page = await owner.list({ limit: 2, ...first });
      while (page.length > 0) {
        pages.push(page);
        page = await owner.list({ limit: 2, ...step(page) });
      }
      return pages;
    };
    const facts = (page: typeof all) =>
      page.map(({ key, count, latest }) => [key, count, latest.id]);
    const down = await walk((page) => ({ maxId: page.at(-1)!.latest.id }));
    expect(down.map((page) => page.length)).toEqual([2, 2, 1]);
    expect(facts(down.flat())).toEqual(facts(all));
    const up = await walk((page) => ({ minId: page[0]!.latest.id }), {
      minId: "1",
    });
    expect(up.map((page) => page.length)).toEqual([2, 2, 1]);
    expect(facts(up.reverse().flat())).toEqual(facts(all));

    // After a refresh, a group that got one more is there again, in full.
    const newest = all[0]!.latest.id;
    expect(await owner.list({ sinceId: newest })).toEqual([]);
    await owner.receive("Like", "https://d.friend.example/users/dan");
    const [grown, ...rest] = await owner.list({ sinceId: newest });
    expect(rest).toEqual([]);
    expect(grown).toMatchObject({ key: all[2]!.key, count: 4 });
  });

  it("tells the oldest member on the page", async () => {
    const owner = await makeAuthor();
    await owner.receive("Like", ALICE);
    await owner.reply(ALICE);
    const second = await owner.receive("Like", BOB);
    await owner.receive("Like", CAROL);
    // Its page ends at the reply, so the first like is not on it.
    const [group] = await owner.list();
    expect(group).toMatchObject({ count: 3, pageMinId: second });
  });

  it("goes on after the rows that show nothing new", async () => {
    const owner = await makeAuthor();
    const last = await owner.reply(ALICE);
    // More likes than one read of the table has.
    await owner.sql(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 450)
       INSERT INTO inbox (id, json, received_at, type, target)
         SELECT 'like-' || i, json_object('type', 'Like', 'object', ?1,
                  'actor', 'https://many.example/users/' || i),
                ?2 + i / 3, 'Like', ?1 FROM n`,
      owner.post.iri,
      START + 60 * MINUTE,
    );
    const groups = await owner.list();
    expect(groups.map(({ count }) => count)).toEqual([450, 1]);
    expect(groups[0]!.accounts).toHaveLength(8);
    expect(groups[1]!.latest.id).toBe(last);
    expect(await owner.list({ maxId: groups[0]!.latest.id })).toEqual([
      groups[1],
    ]);

    const { key } = groups[0]!;
    const seen: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await owner.backend.notificationGroupAccounts!(key, {
        limit: 80,
        maxId: cursor,
      });
      if (page!.entries.length === 0) break;
      seen.push(...page!.entries.map(({ actor }) => actor));
      cursor = page!.lastCursor;
    }
    expect(seen).toHaveLength(450);
    expect(new Set(seen).size).toBe(450);
    const back = await owner.backend.notificationGroupAccounts!(key, {
      limit: 5,
      minId: cursor,
    });
    expect(back!.entries.map(({ actor }) => actor)).toEqual(seen.slice(-6, -1));
  });

  it("goes on after more rows than one page reads", async () => {
    const owner = await makeAuthor();
    await owner.receive("Follow", ALICE);
    // Posts that name the owner's address, but are no reply and no mention.
    await owner.sql(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10001)
       INSERT INTO inbox (id, json, received_at, type)
         SELECT 'named-' || i, json_object('type', 'Create', 'actor', ?1,
                  'object', json_object('type', 'Note', 'content', ?2)),
                ?3 + i, 'Create' FROM n`,
      BOB,
      `See ${owner.me}`,
      START + 60 * MINUTE,
    );
    const page = await owner.backend.notificationGroups!({ limit: 40 });
    expect(page.entries).toEqual([]);
    expect(await owner.shape({ maxId: page.lastCursor })).toEqual([
      ["Follow", 1, ALICE],
    ]);
  });

  it("obeys the types, the account and the types to group", async () => {
    const owner = await makeAuthor();
    await owner.receive("Like", ALICE);
    await owner.receive("Like", BOB);
    await owner.receive("Follow", ALICE);
    await owner.receive("Follow", BOB);
    await owner.reply(BOB);
    expect(await owner.shape({ types: ["favourite", "mention"] })).toEqual([
      ["Create", 1, BOB],
      ["Like", 2, BOB, ALICE],
    ]);
    expect(await owner.shape({ actor: ALICE })).toEqual([
      ["Follow", 1, ALICE],
      ["Like", 1, ALICE],
    ]);
    expect(await owner.shape({ groupedTypes: ["follow"] })).toEqual([
      ["Create", 1, BOB],
      ["Follow", 2, BOB, ALICE],
      ["Like", 1, BOB],
      ["Like", 1, ALICE],
    ]);
    const alone = await owner.list({ groupedTypes: [] });
    expect(alone.map(({ count }) => count)).toEqual([1, 1, 1, 1, 1]);
    for (const { key, latest } of alone) {
      expect(key).toBe(`ungrouped-${latest.id}`);
    }
  });

  it("has no group for a post that is gone, and none from a hidden account", async () => {
    const owner = await makeAuthor();
    await owner.receive("Like", ALICE);
    await owner.receive("Like", BOB);
    const { key } = (await owner.list())[0]!;
    await owner.backend.setMuting!(ALICE, true);
    expect(await owner.shape()).toEqual([["Like", 1, BOB]]);
    await owner.backend.setMuting!(ALICE, false);

    await owner.backend.deleteStatus!(owner.post.status);
    expect(await owner.shape()).toEqual([
      ["Like", 1, BOB],
      ["Like", 1, ALICE],
    ]);
    expect(await owner.backend.notificationGroup!(key)).toBeNull();
  });

  it("does not show what is no notification", async () => {
    const owner = await makeAuthor();
    const held = await owner.hold(ALICE);
    // It has the owner's address, but it is no reply and no mention.
    const named = await owner.receive("Create", ALICE, {
      object: { id: `${ALICE}/1`, type: "Note", content: `See ${owner.me}` },
    });
    expect(await owner.list()).toEqual([]);
    const period = START / PERIOD;
    for (const key of [
      `ungrouped-${named}`,
      `ungrouped-${held.status}`,
      `follow-${period}`,
      `favourite-${owner.post.status}-${period}`,
      `favourite-${held.status}-${period}`,
      `mention-${period}`,
      "ungrouped-99999999999999999999",
      "x' OR 1=1",
      "",
    ]) {
      expect(await owner.backend.notificationGroup!(key), key).toBeNull();
      expect(
        await owner.backend.notificationGroupAccounts!(key, { limit: 40 }),
        key,
      ).toBeNull();
    }
  });
});

describe("a dismissed group", () => {
  it("does not come back, and the others stay", async () => {
    const owner = await makeAuthor();
    await owner.receive("Like", ALICE);
    await owner.receive("Like", BOB);
    await owner.receive("Announce", ALICE);
    const reply = await owner.reply(ALICE);
    const [, boosts, likes] = await owner.list();
    const dismiss = owner.backend.dismissNotificationGroup!;
    await dismiss(likes!.key);
    const left = [
      ["Create", 1, ALICE],
      ["Announce", 1, ALICE],
    ];
    expect(await owner.shape()).toEqual(left);
    expect(await owner.backend.notificationGroup!(likes!.key)).toBeNull();
    expect((await owner.backend.notifications({ limit: 40 })).entries).toEqual([
      expect.objectContaining({ id: reply }),
      expect.objectContaining({ id: boosts!.latest.id }),
    ]);
    // Nothing is in it any more, and no key is no error.
    for (const key of [likes!.key, "nothing"]) await dismiss(key);
    await owner.restart();
    expect(await owner.shape()).toEqual(left);

    // The post keeps its likes, and a new one makes the group again.
    const post = await owner.backend.entry(owner.post.status);
    expect(post?.interactions?.favourites).toBe(2);
    await owner.receive("Like", CAROL);
    expect((await owner.shape())[0]).toEqual(["Like", 1, CAROL]);

    await dismiss(`ungrouped-${reply}`);
    expect(await owner.shape()).toEqual([
      ["Like", 1, CAROL],
      ["Announce", 1, ALICE],
    ]);
  });
});

describe("the number of unread groups", () => {
  it("counts a group once when a member is after the read position", async () => {
    const owner = await makeAuthor();
    const count = (query: Json = {}) =>
      owner.backend.unreadNotificationGroups!({ limit: 100, ...query });
    expect(await count()).toBe(0);
    await owner.receive("Like", ALICE);
    const read = await owner.reply(ALICE);
    await owner.receive("Like", BOB);
    await owner.receive("Like", CAROL);
    await owner.receive("Announce", BOB);
    expect(await count()).toBe(3);
    expect(await count({ sinceId: read })).toBe(2);
    expect(await count({ sinceId: read, groupedTypes: [] })).toBe(3);
    expect(await count({ limit: 1 })).toBe(1);
    expect(await count({ types: ["mention"] })).toBe(1);
    expect(await count({ actor: ALICE })).toBe(2);
  });
});

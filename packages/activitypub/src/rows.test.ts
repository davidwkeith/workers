import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

import {
  ALICE,
  NEW_ALICE as BOB,
  makeOwner,
  type Json,
} from "../test/owner.js";

/**
 * How many rows a request reads and writes. A SQLite-backed Durable Object has a
 * limit and a price for both.
 */

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const POSTS = 1_000;

type Owner = Awaited<ReturnType<typeof makeOwner>>;

/** The rows that the statements in `run` read and write. */
async function countRows(owner: Owner, run: () => Promise<unknown>) {
  const cursors: { query: string; cursor: SqlStorageCursor<never> }[] = [];
  await runInDurableObject(owner.stub, (_instance, state) => {
    const { sql } = state.storage;
    const exec = sql.exec.bind(sql);
    vi.spyOn(sql, "exec").mockImplementation(((query: string, ...args) => {
      const cursor = exec(query, ...args);
      cursors.push({ query, cursor: cursor as never });
      return cursor;
    }) as typeof sql.exec);
  });
  await run();
  return runInDurableObject(owner.stub, () => {
    vi.restoreAllMocks();
    const pages = cursors.filter(({ query }) =>
      /FROM inbox\s.*ORDER BY received_at/s.test(query),
    );
    return {
      statements: cursors.length,
      /** Read by the statements that give a page of the inbox. */
      pageRead: pages.reduce((sum, { cursor }) => sum + cursor.rowsRead, 0),
      /** Read by the statements that choose notifications. */
      notableRead: cursors
        .filter(({ query }) => /notable = 1 AND/.test(query))
        .reduce((sum, { cursor }) => sum + cursor.rowsRead, 0),
      written: cursors.reduce((sum, { cursor }) => sum + cursor.rowsWritten, 0),
    };
  });
}

/** An owner with many posts in the inbox. Each tenth one is by Alice. */
async function makeReader(): Promise<Owner> {
  const owner = await makeOwner();
  await owner.sql(
    `WITH RECURSIVE n (i, actor) AS (
       SELECT 1, ?3 UNION ALL
       SELECT i + 1, iif((i + 1) % 10 = 0, ?2, ?3) FROM n WHERE i < ?1)
     INSERT INTO inbox (id, json, received_at, object_type, type, followed)
       SELECT actor || '/' || i || '/activity',
              json_object('id', actor || '/' || i || '/activity',
                'type', 'Create', 'actor', actor, 'to', json_array(?4),
                'object', json_object('id', actor || '/' || i, 'type', 'Note',
                  'attributedTo', actor, 'content', 'post ' || i,
                  'to', json_array(?4))),
              1790000000000 + i, 'Note', 'Create', 1
         FROM n`,
    POSTS,
    ALICE,
    BOB,
    PUBLIC,
  );
  return owner;
}

describe("the app timelines", () => {
  it.each([
    ["home", (owner: Owner) => owner.backend.timeline({ limit: 20 })],
    ["public", (owner: Owner) => owner.backend.publicTimeline!({ limit: 20 })],
    [
      "account",
      (owner: Owner) => owner.backend.accountStatuses!(ALICE, { limit: 20 }),
    ],
  ])("read a page, not the full inbox: %s", async (_name, read) => {
    const owner = await makeReader();
    let texts: unknown[] = [];
    const { pageRead } = await countRows(owner, async () => {
      const { entries } = (await read(owner)) as {
        entries: readonly { activity: Json }[];
      };
      texts = entries.map(({ activity }) => (activity.object as Json).content);
    });
    expect(texts).toHaveLength(20);
    expect(texts[0]).toBe(`post ${POSTS}`);
    expect(pageRead).toBeGreaterThan(0);
    expect(pageRead).toBeLessThan(POSTS);
  });
});

describe("the notifications", () => {
  it.each([
    ["list", (owner: Owner) => owner.backend.notifications({ limit: 20 })],
    [
      "unread count",
      (owner: Owner) => owner.backend.unreadNotifications!({ limit: 20 }),
    ],
  ])("read few rows of an inbox with many posts: %s", async (_name, read) => {
    const owner = await makeReader();
    const follow = { type: "Follow", object: owner.me };
    for (const actor of [ALICE, BOB]) {
      await owner.receive({ ...follow, id: `${actor}/follow`, actor });
    }
    await read(owner);
    const { notableRead, written } = await countRows(owner, () => read(owner));
    expect(notableRead).toBeGreaterThan(0);
    expect(notableRead).toBeLessThan(POSTS / 10);
    expect(written).toBe(0);
  });

  it("cost no row for a post that is none", async () => {
    const owner = await makeOwner();
    const post = { id: `${ALICE}/1`, type: "Note", content: "Hi" };
    await owner.receive({
      id: `${ALICE}/1/activity`,
      type: "Create",
      actor: ALICE,
      to: [PUBLIC],
      object: post,
    });
    expect(await owner.sql(`SELECT notable FROM inbox`)).toEqual([
      { notable: null },
    ]);
  });
});

describe("a request that changes nothing", () => {
  it("writes no rows", async () => {
    const owner = await makeReader();
    const read = async () => {
      expect((await owner.read(`${owner.me}/followers`)).status).toBe(200);
      await owner.backend.timeline({ limit: 20 });
    };
    await read();
    const { statements, written } = await countRows(owner, read);
    expect(statements).toBeGreaterThan(0);
    expect(written).toBe(0);
  });
});

describe("a post to the followers", () => {
  it("goes once to an inbox that followers share", async () => {
    const owner = await makeOwner();
    const shared = "https://big.example/inbox";
    const inboxes = [shared, shared, shared, "https://small.example/in"];
    for (const [i, inbox] of inboxes.entries()) {
      await owner.sql(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at)
           VALUES (?, ?, 1, 1)`,
        `https://big.example/users/${i}`,
        inbox,
      );
    }
    for (const visibility of ["public", "private"] as const) {
      await owner.backend.publishStatus!({ status: visibility, visibility });
      const sent = await owner.deliver();
      expect(sent.map(({ inbox }) => inbox).sort()).toEqual([
        shared,
        "https://small.example/in",
      ]);
    }
  });

  it("goes once from a group too, and so does its Undo", async () => {
    const moderator = "https://big.example/users/0";
    const group = await makeOwner({
      actor: { username: "cats", type: "Group" },
      moderators: [moderator],
    });
    const shared = "https://big.example/inbox";
    for (const i of [0, 1, 2]) {
      await group.sql(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at)
           VALUES (?, ?, 1, 1)`,
        `https://big.example/users/${i}`,
        shared,
      );
    }
    const id = `${moderator}/posts/1`;
    const post = { id, type: "Note", attributedTo: moderator, content: "Hi" };
    await group.receive({
      id: `${id}/activity`,
      type: "Create",
      actor: moderator,
      object: post,
    });
    const sent = await group.deliver();
    expect(sent.map(({ inbox, activity }) => [inbox, activity.type])).toEqual([
      [shared, "Announce"],
    ]);

    await group.receive({
      id: `${id}/remove`,
      type: "Remove",
      actor: moderator,
      object: sent[0]!.activity.id,
      target: group.config.iris.outbox,
    });
    expect(
      (await group.deliver()).map(({ inbox, activity }) => [
        inbox,
        activity.type,
      ]),
    ).toEqual([[shared, "Undo"]]);
  });
});

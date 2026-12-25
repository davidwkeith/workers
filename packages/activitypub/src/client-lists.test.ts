import type { BackendListSettings } from "@dwk/mastodon-api";
import { describe, expect, it } from "vitest";

import {
  ALICE,
  NEW_ALICE as BOB,
  makeOwner,
  type Json,
} from "../test/owner.js";
import { INTERNAL_HEADERS } from "./config.js";
import { forwardedConfig } from "./handler.js";

/**
 * The owner's lists of accounts in a Mastodon app, through the real Durable
 * Object.
 */

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const CAROL = "https://c.friend.example/users/carol";
const GROUP = "https://g.friend.example/c/cats";

/** An owner who follows Alice and Bob. */
async function makeReader() {
  const owner = await makeOwner();
  const lists = owner.backend.lists!;
  for (const actor of [ALICE, BOB]) {
    await owner.follow(actor);
    await owner.accept(actor);
  }
  let at = 1_790_000_000_000;
  const texts = (page: { entries: readonly { activity: Json }[] }) =>
    page.entries.map(({ activity }) => (activity.object as Json).content);
  return {
    ...owner,
    lists,
    /** A new list with these members. */
    list: async (
      members: readonly string[] = [],
      settings: Partial<BackendListSettings> = {},
    ): Promise<string> => {
      const list = await lists.create({
        title: "Friends",
        repliesPolicy: "list",
        exclusive: false,
        ...settings,
      });
      if ("refused" in list) throw new Error(list.message);
      expect(await lists.add(list.id, members)).toBeNull();
      return list.id;
    },
    members: async (id: string) =>
      (await lists.members(id, { limit: 20 })).entries.map(
        ({ profile }) => profile.actor,
      ),
    /** A stored post by `actor`, one second after the one before it. */
    post: async (
      actor: string,
      content: string,
      object: Json = {},
      { relayedBy = null, state = null, to = [PUBLIC] }: Json = {},
    ) => {
      const id = `${actor}/${content}`;
      at += 1000;
      await owner.sql(
        `INSERT INTO inbox (id, json, received_at, object_type, type,
                            relayed_by, verify_state)
           VALUES (?, ?, ?, 'Note', 'Create', ?, ?)`,
        `${id}/activity`,
        JSON.stringify({
          id: `${id}/activity`,
          type: "Create",
          actor,
          to,
          object: { id, type: "Note", attributedTo: actor, content, ...object },
        }),
        at,
        relayedBy,
        state,
      );
      return id;
    },
    timeline: async (id: string, query: Json = {}) =>
      texts(await lists.timeline(id, { limit: 20, ...query })),
    home: async () => texts(await owner.backend.timeline({ limit: 20 })),
  };
}

describe("lists of accounts", () => {
  it("makes, changes and deletes a list", async () => {
    const { lists, list, sql } = await makeReader();
    const first = await list([ALICE, BOB]);
    const second = await list([BOB], { title: "Bikes", exclusive: true });
    const bikes = {
      id: second,
      title: "Bikes",
      repliesPolicy: "list",
      exclusive: true,
    };
    expect((await lists.all()).map(({ id }) => id)).toEqual([first, second]);
    expect(await lists.all(ALICE)).toMatchObject([{ id: first }]);
    expect(await lists.all(CAROL)).toEqual([]);
    expect(await lists.get(second)).toEqual(bikes);
    expect(await lists.update(second, { repliesPolicy: "none" })).toEqual({
      ...bikes,
      repliesPolicy: "none",
    });
    await lists.delete(second);
    expect(await lists.get(second)).toBeNull();
    expect(await lists.update(second, { title: "Gone" })).toBeNull();
    expect(await sql(`SELECT DISTINCT list FROM client_list_member`)).toEqual([
      { list: Number(first) },
    ]);
    for (const id of ["", "x", "-1", "1.5", "9".repeat(30)]) {
      expect(await lists.get(id), id).toBeNull();
    }
  });

  it("has at most 50 lists", async () => {
    const { lists, list } = await makeReader();
    for (let n = 0; n < 50; n++) await list();
    expect(
      await lists.create({
        title: "One more",
        repliesPolicy: "list",
        exclusive: false,
      }),
    ).toMatchObject({ refused: 422 });
    expect(await lists.all()).toHaveLength(50);
  });

  it("adds all accounts or none, and only those that the owner follows", async () => {
    const owner = await makeReader();
    const { lists, members } = owner;
    const id = await owner.list();
    expect(await lists.add(id, [ALICE, CAROL])).toEqual({
      refused: 404,
      message: "Record not found",
    });
    expect(await lists.add("99", [ALICE])).toMatchObject({ refused: 404 });
    expect(await members(id)).toEqual([]);
    expect(await lists.add(id, [ALICE])).toBeNull();
    expect(await lists.add(id, [BOB, ALICE])).toEqual({
      refused: 422,
      message: "Validation failed: Account has already been taken",
    });
    expect(await members(id)).toEqual([ALICE]);
    // As in Mastodon, one that did not answer the request yet can be in it.
    await owner.follow(CAROL);
    expect(await lists.add(id, [CAROL])).toBeNull();
    await lists.remove(id, [ALICE, BOB]);
    expect(await members(id)).toEqual([CAROL]);
  });

  it("gives the members in pages, or all of them", async () => {
    const owner = await makeReader();
    const id = await owner.list([ALICE]);
    await owner.lists.add(id, [BOB]);
    const other = await owner.list([ALICE]);
    const first = await owner.lists.members(id, { limit: 1 });
    expect(first.entries).toMatchObject([{ profile: { actor: BOB } }]);
    const next = await owner.lists.members(id, {
      limit: 1,
      maxId: first.lastCursor!,
    });
    expect(next.entries).toMatchObject([{ profile: { actor: ALICE } }]);
    await owner.sql(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 99)
         INSERT INTO client_list_member (list, actor)
         SELECT ?, 'https://x.friend.example/' || i FROM n`,
      Number(id),
    );
    const all = await owner.lists.members(id, { limit: Infinity });
    expect(all.entries).toHaveLength(101);
    expect(await owner.members(other)).toEqual([ALICE]);
  });

  it("takes an account out of all lists when the owner stops following it", async () => {
    const owner = await makeReader();
    const [one, two] = [
      await owner.list([ALICE, BOB]),
      await owner.list([ALICE]),
    ];
    await owner.unfollow(ALICE);
    expect(await owner.members(one)).toEqual([BOB]);
    expect(await owner.members(two)).toEqual([]);
    // To follow it again does not bring it back.
    await owner.follow(ALICE);
    expect(await owner.members(one)).toEqual([BOB]);
    await owner.backend.setBlocking!(BOB, true);
    expect(await owner.members(one)).toEqual([]);
  });

  it("takes an account out when it rejects the follow", async () => {
    const owner = await makeReader();
    const id = await owner.list([ALICE, BOB]);
    await owner.receive({
      id: `${ALICE}/reject`,
      type: "Reject",
      actor: ALICE,
      object: { type: "Follow", actor: owner.me, object: ALICE },
    });
    expect(await owner.members(id)).toEqual([BOB]);
  });

  it("puts the new address of a moved account in its lists, and keeps its posts there", async () => {
    const owner = await makeReader();
    await owner.unfollow(BOB);
    await owner.deliver();
    await owner.follow(CAROL);
    await owner.accept(CAROL);
    const id = await owner.list([ALICE, CAROL], { exclusive: true });
    const inReplyTo = await owner.post(ALICE, "old");
    await owner.post(CAROL, "reply", { inReplyTo });
    await owner.receive({
      id: `${ALICE}/move`,
      type: "Move",
      actor: ALICE,
      object: ALICE,
      target: BOB,
    });
    await owner.deliver(202, {
      [ALICE]: { movedTo: BOB },
      [BOB]: { alsoKnownAs: [ALICE] },
    });
    expect(await owner.members(id)).toEqual([BOB, CAROL]);
    await owner.post(BOB, "new");
    expect(await owner.timeline(id)).toEqual(["new", "reply", "old"]);
    expect(await owner.home()).toEqual([]);
    // Not hidden by the end of the old follow, but by the list.
    await owner.lists.update(id, { exclusive: false });
    expect(await owner.home()).toEqual(["new", "reply", "old"]);
    // An app can still have the old address.
    expect(await owner.lists.all(ALICE)).toMatchObject([{ id }]);
    expect(await owner.lists.add(id, [ALICE])).toMatchObject({ refused: 422 });
    await owner.lists.remove(id, [ALICE]);
    expect(await owner.members(id)).toEqual([CAROL]);
    // The old address goes with the new one.
    await owner.lists.add(id, [BOB]);
    await owner.lists.update(id, { exclusive: true });
    await owner.unfollow(BOB);
    expect(await owner.home()).toEqual([]);
  });

  it("keeps the lists after a restart, and sends nothing", async () => {
    const owner = await makeReader();
    await owner.deliver();
    const id = await owner.list([ALICE], { exclusive: true });
    await owner.restart();
    expect(await owner.members(id)).toEqual([ALICE]);
    await owner.unfollow(ALICE);
    expect(await owner.members(id)).toEqual([]);
    expect(
      (await owner.deliver()).map(({ activity }) => activity.type),
    ).toEqual(["Undo"]);
  });

  it("changes nothing without the marker of a write", async () => {
    const owner = await makeReader();
    const id = await owner.list([ALICE]);
    const send = (route: string, method: string, headers: Json = {}) =>
      owner.stub.fetch(
        new Request(`${owner.me}/__client/${route}?id=${id}`, {
          method,
          headers: {
            [INTERNAL_HEADERS.config]: JSON.stringify(
              forwardedConfig(owner.config),
            ),
            ...(headers as Record<string, string>),
          },
        }),
      );
    for (const route of ["lists", "list_members"]) {
      expect((await send(route, "GET")).status).toBe(404);
      expect(
        (await send(route, "DELETE", { [INTERNAL_HEADERS.internal]: "1" }))
          .status,
      ).toBe(403);
    }
    expect(await owner.members(id)).toEqual([ALICE]);
  });
});

describe("the timeline of a list", () => {
  it("has only the posts of its members, in pages", async () => {
    const owner = await makeReader();
    const id = await owner.list([ALICE]);
    for (const n of [1, 2, 3]) {
      await owner.post(ALICE, `a${n}`);
      await owner.post(BOB, `b${n}`);
    }
    await owner.backend.publishStatus!({ status: "mine" });
    expect(await owner.timeline(id)).toEqual(["a3", "a2", "a1"]);
    const page = await owner.lists.timeline(id, { limit: 1 });
    const cursor = page.entries[0]!.id;
    expect(await owner.timeline(id, { limit: 1, maxId: cursor })).toEqual([
      "a2",
    ]);
    const last = (await owner.lists.timeline(id, { limit: 3 })).entries[2]!.id;
    expect(await owner.timeline(id, { limit: 1, minId: last })).toEqual(["a2"]);
    expect(await owner.timeline(id, { sinceId: last })).toEqual(["a3", "a2"]);
    expect(await owner.timeline(await owner.list())).toEqual([]);
    expect(await owner.timeline("99")).toEqual([]);
  });

  it("finds the posts of a quiet member behind many others", async () => {
    const owner = await makeReader();
    const id = await owner.list([ALICE]);
    await owner.post(ALICE, "quiet");
    await owner.sql(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
         INSERT INTO inbox (id, json, received_at, object_type, type)
         SELECT 'https://b.friend.example/' || i,
                json_object('type', 'Create', 'actor', ?, 'to', ?, 'object',
                  json_object('type', 'Note', 'content', 'loud')),
                1800000000000 + i, 'Note', 'Create' FROM n`,
      BOB,
      PUBLIC,
    );
    expect(await owner.timeline(id)).toEqual(["quiet"]);
  });

  it("has no direct post, and nothing from a muted or blocked member", async () => {
    const owner = await makeReader();
    const id = await owner.list([ALICE, BOB]);
    const mention = { tag: [{ type: "Mention", href: owner.me }] };
    await owner.post(ALICE, "public", mention);
    await owner.post(ALICE, "followers", {}, { to: [`${ALICE}/followers`] });
    await owner.post(ALICE, "direct", mention, { to: [owner.me] });
    await owner.post(BOB, "bob");
    expect(await owner.timeline(id)).toEqual(["bob", "followers", "public"]);
    await owner.backend.setMuting!(BOB, true);
    expect(await owner.timeline(id)).toEqual(["followers", "public"]);
    expect(await owner.members(id)).toEqual([BOB, ALICE]);
  });

  it("shows replies as its policy says", async () => {
    const owner = await makeReader();
    await owner.follow(CAROL);
    await owner.accept(CAROL);
    const note = `https://notes.example/n/1`;
    const id = await owner.list([ALICE, BOB]);
    const mine = await owner.backend.publishStatus!({ status: "mine" });
    if ("refused" in mine) throw new Error(mine.message);
    const replies: [string, string | undefined][] = [
      ["self", await owner.post(ALICE, "post")],
      ["owner", (mine.activity.object as Json).id as string],
      ["member", await owner.post(BOB, "bob")],
      ["followed", await owner.post(CAROL, "carol")],
      // Not held, but the address tells the author.
      ["self2", `${ALICE}/statuses/1`],
      ["member2", `${BOB}/statuses/1`],
      ["followed2", `${CAROL}/statuses/1`],
      ["stranger", "https://d.example/users/dan/statuses/1"],
      ["unknown", note],
    ];
    for (const [content, inReplyTo] of replies) {
      await owner.post(ALICE, content, { inReplyTo });
    }
    const shown = async (repliesPolicy: "list" | "followed" | "none") => {
      await owner.lists.update(id, { repliesPolicy });
      return (await owner.timeline(id)).filter(
        (text) => !["post", "bob"].includes(text as string),
      );
    };
    expect(await shown("none")).toEqual(["self2", "owner", "self"]);
    expect(await shown("list")).toEqual([
      "member2",
      "self2",
      "member",
      "owner",
      "self",
    ]);
    expect(await shown("followed")).toEqual([
      "followed2",
      "member2",
      "self2",
      "followed",
      "member",
      "owner",
      "self",
    ]);
  });

  it("shows what a group relayed as a boost only when the group is in the list", async () => {
    const owner = await makeReader();
    await owner.follow(GROUP);
    await owner.accept(GROUP);
    await owner.post(CAROL, "cat", {}, { relayedBy: GROUP, state: "pending" });
    await owner.post(
      ALICE,
      "relayed",
      { inReplyTo: "https://d.example/1" },
      { relayedBy: GROUP, state: "verified" },
    );
    await owner.post(
      ALICE,
      "doubt",
      {},
      { relayedBy: GROUP, state: "pending" },
    );
    await owner.post(
      ALICE,
      "sure",
      {},
      { relayedBy: GROUP, state: "verified" },
    );
    const relays = async (id: string) =>
      (await owner.lists.timeline(id, { limit: 20 })).entries.map(
        ({ activity, relayedBy }) => [
          (activity.object as Json).content,
          relayedBy,
        ],
      );
    expect(await relays(await owner.list([GROUP]))).toEqual([
      ["sure", GROUP],
      ["doubt", GROUP],
      ["relayed", GROUP],
      ["cat", GROUP],
    ]);
    expect(await relays(await owner.list([ALICE]))).toEqual([["sure", null]]);
  });

  it("takes the members of an exclusive list out of the home timeline", async () => {
    const owner = await makeReader();
    await owner.post(ALICE, "alice");
    await owner.post(BOB, "bob");
    // The group shows it, not Alice.
    await owner.post(ALICE, "cat", {}, { relayedBy: GROUP, state: "verified" });
    const id = await owner.list([ALICE]);
    expect(await owner.home()).toEqual(["cat", "bob", "alice"]);
    await owner.lists.update(id, { exclusive: true });
    expect(await owner.home()).toEqual(["cat", "bob"]);
    expect(await owner.timeline(id)).toEqual(["cat", "alice"]);
    expect(
      (await owner.backend.accountStatuses!(ALICE, { limit: 20 })).entries,
    ).toHaveLength(2);
    await owner.lists.delete(id);
    expect(await owner.home()).toEqual(["cat", "bob", "alice"]);
  });

  it("does not show what an exclusive list hid when the owner unfollows", async () => {
    const owner = await makeReader();
    await owner.post(ALICE, "alice");
    await owner.post(BOB, "bob");
    const id = await owner.list([ALICE], { exclusive: true });
    await owner.list([BOB]);
    await owner.unfollow(ALICE);
    await owner.unfollow(BOB);
    expect(await owner.home()).toEqual(["bob"]);
    await owner.lists.delete(id);
    expect(await owner.home()).toEqual(["bob"]);
    // A later one was never in the list, and a new follow is a new start.
    await owner.post(ALICE, "later");
    expect(await owner.home()).toEqual(["later", "bob"]);
    await owner.follow(ALICE);
    expect(await owner.home()).toEqual(["later", "bob", "alice"]);
  });
});

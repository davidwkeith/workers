import { describe, expect, it } from "vitest";

import {
  ALICE,
  NEW_ALICE as BOB,
  makeOwner,
  type Json,
} from "../test/owner.js";
import { serverOf } from "./server-blocks.js";

/**
 * Block a whole server from a Mastodon app: `serverBlocks` through the real
 * Durable Object, with stubbed peers.
 */

const ALICES_SERVER = "a.friend.example";
/** Another account on that server. */
const CAROL = `https://${ALICES_SERVER}/users/carol`;
/** Servers whose names look like it. */
const SIMILAR = [
  "friend.example",
  "friend",
  "b.a.friend.example",
  "xa.friend.example",
  "a.friend.example.org",
  "a.friend.exampl",
].map((host) => `https://${host}/users/alice`);

async function makeReader() {
  const owner = await makeOwner();
  const { backend } = owner;
  const blocks = backend.serverBlocks!;
  const authors = ({ entries }: { entries: readonly { activity: Json }[] }) =>
    entries.map(({ activity }) => activity.actor);
  return {
    ...owner,
    block: (host = ALICES_SERVER) => blocks.block(host),
    unblock: (host = ALICES_SERVER) => blocks.unblock(host),
    list: (query = {}) => blocks.list({ limit: 20, ...query }),
    /** A `Like` of a post of the owner, as the inbox stores it. */
    like: (actor: string) =>
      owner.sql(
        `INSERT INTO inbox (id, json, received_at, type) VALUES (?, ?, 5, 'Like')`,
        `${actor}/like`,
        JSON.stringify({
          id: `${actor}/like`,
          type: "Like",
          actor,
          object: `${owner.config.iris.outbox}/x/object`,
        }),
      ),
    addFollower: (actor: string, acceptedAt: number | null = 1) =>
      owner.sql(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at, follow_id)
           VALUES (?, ?, 1, ?, ?)`,
        actor,
        `${actor}/in`,
        acceptedAt,
        `${actor}/follow`,
      ),
    note: (actor: string, id = crypto.randomUUID()): Json => ({
      id: `${actor}/${id}/activity`,
      type: "Create",
      actor,
      to: [owner.me],
      object: { id: `${actor}/${id}`, type: "Note", attributedTo: actor },
    }),
    home: async () => authors(await backend.timeline({ limit: 20 })),
    notices: async () => authors(await backend.notifications({ limit: 20 })),
    unread: () => backend.unreadNotifications!({ limit: 20 }),
  };
}

describe("a blocked server", () => {
  it("is refused at the inbox, also an account that is new", async () => {
    const owner = await makeReader();
    expect((await owner.receive(owner.note(ALICE))).status).toBe(202);
    await owner.block();
    const blocked = [
      ALICE,
      CAROL,
      `https://${ALICES_SERVER}:8443/users/dan`,
      `https://${ALICES_SERVER}./users/dan`,
      "https://A.Friend.Example/users/dan",
    ];
    for (const actor of blocked) {
      expect((await owner.receive(owner.note(actor))).status, actor).toBe(403);
      const follow = { id: `${actor}/f`, type: "Follow", actor };
      const res = await owner.receive({ ...follow, object: owner.me });
      expect(res.status, actor).toBe(403);
    }
    expect(await owner.sql(`SELECT * FROM followers`)).toEqual([]);

    await owner.unblock();
    expect((await owner.receive(owner.note(ALICE))).status).toBe(202);
  });

  it("does not block a server with a similar name", async () => {
    const owner = await makeReader();
    for (const actor of SIMILAR) {
      await owner.hold(actor);
      await owner.like(actor);
    }
    await owner.block();
    expect((await owner.home()).sort()).toEqual([...SIMILAR].sort());
    expect((await owner.notices()).sort()).toEqual([...SIMILAR].sort());
    for (const actor of SIMILAR) {
      expect((await owner.receive(owner.note(actor))).status, actor).toBe(202);
      expect(await owner.relationship(actor)).toMatchObject({
        blockingServer: false,
      });
    }
  });

  it("is out of the lists of the owner until the block ends", async () => {
    const owner = await makeReader();
    const withPort = `https://${ALICES_SERVER}:8443/users/dan`;
    const withDot = `https://A.${ALICES_SERVER.slice(2)}./users/dan`;
    for (const actor of [ALICE, CAROL, withPort, withDot, BOB]) {
      await owner.hold(actor);
      await owner.like(actor);
    }
    const relayed = await owner.hold(BOB);
    await owner.sql(
      `UPDATE inbox SET relayed_by = ? WHERE json_extract(json, '$.object.id') = ?`,
      `https://${ALICES_SERVER}/c/group`,
      relayed.iri,
    );
    expect(await owner.unread()).toBe(5);
    await owner.block();
    expect(await owner.home()).toEqual([BOB]);
    expect(await owner.notices()).toEqual([BOB]);
    expect(await owner.unread()).toBe(1);
    const open = await owner.backend.publicTimeline!({ limit: 20 });
    expect(open.entries.map(({ activity }) => activity.actor)).toEqual([BOB]);
    // As for a blocked account, the profile still shows its posts.
    const posts = await owner.backend.accountStatuses!(ALICE, { limit: 20 });
    expect(posts.entries).toHaveLength(1);

    await owner.unblock();
    expect(await owner.home()).toHaveLength(6);
    expect(await owner.notices()).toHaveLength(5);
  });

  it.each(["server", "account"])(
    "is hidden when another server passes its post on (%s)",
    async (what) => {
      const owner = await makeReader();
      const group = "https://groups.example/c/g";
      const relayed = await owner.hold(ALICE);
      await owner.sql(
        `UPDATE inbox SET relayed_by = ?, verify_state = 'verified'
         WHERE json_extract(json, '$.object.id') = ?`,
        group,
        relayed.iri,
      );
      const post = await owner.hold(ALICE, { content: "<p>pancakes</p>" });
      const quoting = await owner.hold(BOB, { quoteUrl: post.iri });
      const reply = await owner.hold(ALICE, { inReplyTo: quoting.iri });
      await owner.sql(
        `UPDATE inbox SET target = ? WHERE json_extract(json, '$.object.id') = ?`,
        quoting.iri,
        reply.iri,
      );
      await owner.receive({
        id: `${BOB}/boost`,
        type: "Announce",
        actor: BOB,
        to: ["https://www.w3.org/ns/activitystreams#Public"],
        object: post.iri,
      });
      const quote = async () =>
        (await owner.backend.entry(quoting.status))!.quote !== undefined;
      const thread = async () =>
        (await owner.backend.context!(quoting.status))!.descendants.length;
      const profile = async (actor = BOB) =>
        (await owner.backend.accountStatuses!(actor, { limit: 20 })).entries
          .length;
      const find = async (query: string) =>
        (
          await owner.backend.search!({
            q: query,
            statuses: { limit: 5, offset: 0 },
          })
        ).statuses.length;

      expect([await profile(), await profile(group)]).toEqual([2, 1]);
      const own = await profile(ALICE);
      expect([await quote(), await thread()]).toEqual([true, 1]);
      expect([await find("pancakes"), await find(post.iri)]).toEqual([1, 1]);

      await (what === "server"
        ? owner.block()
        : owner.backend.setBlocking!(ALICE, true));
      // Bob's own post stays, without what it quotes.
      expect([await profile(), await profile(group)]).toEqual([1, 0]);
      expect(await profile(ALICE)).toBe(own);
      expect([await quote(), await thread()]).toEqual([false, 0]);
      expect([await find("pancakes"), await find(post.iri)]).toEqual([0, 1]);
    },
  );

  it("ends the follows in both directions, and says nothing of a block", async () => {
    const owner = await makeReader();
    for (const actor of [ALICE, BOB]) await owner.follow(actor);
    const sent = await owner.deliver();
    const follow = sent.find(({ inbox }) => inbox === `${ALICE}/in`)!;
    for (const actor of [ALICE, BOB]) await owner.accept(actor);
    for (const actor of [ALICE, BOB]) await owner.addFollower(actor);
    await owner.addFollower(CAROL, null);
    const before = await owner.outbox();

    await Promise.all([owner.block(), owner.block()]);
    expect(await owner.relationship()).toMatchObject({
      blockingServer: true,
      blocking: false,
      following: false,
      requested: false,
      followedBy: false,
    });
    expect(await owner.relationship(CAROL)).toMatchObject({
      blockingServer: true,
      requestedBy: false,
    });
    expect(await owner.relationship(BOB)).toMatchObject({
      blockingServer: false,
      following: true,
      followedBy: true,
    });
    const told = (await owner.deliver()).map(({ inbox, activity }) => ({
      inbox,
      type: activity.type,
      to: activity.to,
      object: activity.object,
    }));
    const reject = (actor: string) => ({
      inbox: `${actor}/in`,
      type: "Reject",
      to: [actor],
      object: {
        id: `${actor}/follow`,
        type: "Follow",
        actor,
        object: owner.me,
      },
    });
    expect(told).toHaveLength(3);
    expect(told).toContainEqual(reject(ALICE));
    expect(told).toContainEqual(reject(CAROL));
    expect(told).toContainEqual(
      expect.objectContaining({
        inbox: `${ALICE}/in`,
        type: "Undo",
        object: {
          id: follow.activity.id,
          type: "Follow",
          actor: owner.me,
          object: ALICE,
        },
      }),
    );
    // The outbox is public, and would show the block.
    expect(await owner.outbox()).toEqual(before);

    await owner.unblock();
    expect(await owner.relationship()).toMatchObject({
      blockingServer: false,
      following: false,
      followedBy: false,
    });
    expect(await owner.deliver()).toEqual([]);
  });

  it("cannot be followed, not even through an account that moves", async () => {
    const owner = await makeReader();
    await owner.follow(BOB);
    await owner.deliver();
    await owner.accept(BOB);
    await owner.block();
    expect(await owner.follow(ALICE)).toMatchObject({
      blockingServer: true,
      following: false,
      requested: false,
    });
    await owner.receive({
      id: `${BOB}/move`,
      type: "Move",
      actor: BOB,
      object: BOB,
      target: ALICE,
    });
    expect(
      await owner.deliver(202, { [ALICE]: { alsoKnownAs: [BOB] } }),
    ).toEqual([]);
    expect(await owner.sql(`SELECT actor FROM following`)).toEqual([
      { actor: BOB },
    ]);
  });

  it("is apart from a block of one of its accounts", async () => {
    const owner = await makeReader();
    await owner.backend.setBlocking!(ALICE, true);
    await owner.block();
    await owner.backend.setBlocking!(CAROL, true);
    expect(await owner.relationship(CAROL)).toMatchObject({ blocking: true });
    await owner.unblock();
    expect(await owner.relationship(ALICE)).toMatchObject({
      blocking: true,
      blockingServer: false,
    });
    expect((await owner.receive(owner.note(ALICE))).status).toBe(403);
    await owner.block();
    await owner.backend.setBlocking!(ALICE, false);
    expect((await owner.receive(owner.note(ALICE))).status).toBe(403);
  });
});

describe("the list of blocked servers", () => {
  it("has the latest first, in pages, and each server once", async () => {
    const owner = await makeReader();
    for (const host of ["one.example", "two.example", "one.example"]) {
      expect(await owner.block(host)).toBeNull();
    }
    const first = await owner.list({ limit: 1 });
    expect(first.entries).toEqual(["two.example"]);
    const next = await owner.list({ maxId: first.lastCursor });
    expect(next.entries).toEqual(["one.example"]);
    await owner.unblock("two.example");
    await owner.unblock("unknown.example");
    expect((await owner.list()).entries).toEqual(["one.example"]);
    await owner.restart();
    expect((await owner.list()).entries).toEqual(["one.example"]);
  });

  it("never has the owner's own server", async () => {
    const owner = await makeReader();
    expect(await owner.block(serverOf(owner.me)!)).toEqual({
      refused: 422,
      message: "Validation failed: Domain is your own server",
    });
    expect((await owner.list()).entries).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";

import {
  ALICE,
  NEW_ALICE as BOB,
  makeOwner,
  type Json,
} from "../test/owner.js";

/**
 * Block and mute from a Mastodon app: `setBlocking`, `setMuting` and
 * `hiddenAccounts` through the real Durable Object, with stubbed peers.
 */

/** An owner who holds one post by Alice and one by Bob, both with a like. */
async function makeReader() {
  const owner = await makeOwner();
  const alice = await owner.hold(ALICE);
  const bob = await owner.hold(BOB);
  for (const actor of [ALICE, BOB]) {
    await owner.sql(
      `INSERT INTO inbox (id, json, received_at) VALUES (?, ?, 5)`,
      `${actor}/like`,
      JSON.stringify({
        id: `${actor}/like`,
        type: "Like",
        actor,
        object: `${owner.config.iris.outbox}/x/object`,
      }),
    );
  }
  const { backend } = owner;
  const authors = (entries: readonly { activity: Json }[]) =>
    entries.map(({ activity }) => activity.actor);
  return {
    ...owner,
    alice,
    bob,
    block: (actor = ALICE) => backend.setBlocking!(actor, true),
    unblock: (actor = ALICE) => backend.setBlocking!(actor, false),
    mute: (options = {}) => backend.setMuting!(ALICE, true, options),
    unmute: () => backend.setMuting!(ALICE, false),
    home: async () => authors((await backend.timeline({ limit: 20 })).entries),
    notices: async () =>
      authors((await backend.notifications({ limit: 20 })).entries),
    hidden: async (kind: "blocked" | "muted", query: Json = {}) => {
      const page = await backend.hiddenAccounts!(kind, { limit: 20, ...query });
      return {
        ...page,
        actors: page.entries.map(({ profile }) => profile.actor),
      };
    },
  };
}

describe("block", () => {
  it("tells the server of the account, and ends both follows", async () => {
    const owner = await makeReader();
    await owner.follow();
    await owner.deliver();
    await owner.accept();
    await owner.sql(
      `INSERT INTO followers (actor, inbox, added_at, accepted_at)
         VALUES (?, ?, 1, 1)`,
      ALICE,
      `${ALICE}/in`,
    );
    const [state] = await Promise.all([owner.block(), owner.block()]);
    expect(state).toMatchObject({
      blocking: true,
      following: false,
      requested: false,
      followedBy: false,
    });
    const sent = await owner.deliver();
    expect(sent).toMatchObject([
      {
        inbox: `${ALICE}/in`,
        activity: {
          type: "Block",
          actor: owner.me,
          object: ALICE,
          to: [ALICE],
        },
      },
    ]);
    // The list of blocks is the owner's own.
    expect((await owner.outbox()).map(({ type }) => type)).toEqual(["Follow"]);
    expect(await owner.home()).toEqual([BOB]);
    expect(await owner.notices()).toEqual([BOB]);
    expect((await owner.hidden("blocked")).actors).toEqual([ALICE]);

    await Promise.all([owner.unblock(), owner.unblock()]);
    expect(await owner.relationship()).toMatchObject({
      blocking: false,
      following: false,
    });
    expect(await owner.deliver()).toMatchObject([
      {
        inbox: `${ALICE}/in`,
        activity: {
          type: "Undo",
          object: {
            id: sent[0]!.activity.id,
            type: "Block",
            actor: owner.me,
            object: ALICE,
          },
        },
      },
    ]);
    expect(await owner.home()).toEqual([BOB, ALICE]);
  });

  it("drops what still waits when the owner changes it", async () => {
    const owner = await makeReader();
    await owner.follow();
    await owner.block();
    await owner.unblock();
    await owner.block();
    expect(await owner.deliver()).toMatchObject([
      { activity: { type: "Block" } },
    ]);
    expect(await owner.deliver()).toEqual([]);
  });

  it("ends the follow of the new address when the account moved", async () => {
    const owner = await makeReader();
    const docs = {
      [ALICE]: { movedTo: BOB },
      [BOB]: { alsoKnownAs: [ALICE] },
    };
    await owner.follow();
    const sent = [
      ...(await owner.deliver(202, docs)),
      ...(await owner.deliver(202, docs)),
    ];
    const follow = sent.find(({ activity }) => activity.type === "Follow")!;
    await owner.accept(BOB);
    expect(await owner.block()).toMatchObject({
      blocking: true,
      following: false,
    });
    expect(await owner.relationship(BOB)).toMatchObject({ following: false });
    const left = await owner.deliver(202, docs);
    expect(left.map(({ inbox }) => inbox).sort()).toEqual([
      `${ALICE}/in`,
      `${BOB}/in`,
    ]);
    expect(left.find(({ inbox }) => inbox === `${BOB}/in`)).toMatchObject({
      activity: {
        type: "Undo",
        actor: owner.me,
        object: { id: follow.activity.id, type: "Follow", object: BOB },
      },
    });
    // The owner's blocks stay out of the public outbox.
    expect(await owner.outbox()).toHaveLength(1);
  });

  it("sends nothing for the owner, an unsafe address or no block", async () => {
    const owner = await makeReader();
    for (const target of [owner.me, "https://127.0.0.1/users/x", "x"]) {
      expect(await owner.block(target)).toMatchObject({ blocking: false });
    }
    await owner.unblock();
    expect(await owner.deliver()).toEqual([]);
    expect((await owner.hidden("blocked")).actors).toEqual([]);
  });

  it("lists the accounts, the latest block first, in pages", async () => {
    const owner = await makeReader();
    await owner.block(ALICE);
    await owner.block(BOB);
    const first = await owner.hidden("blocked", { limit: 1 });
    expect(first.actors).toEqual([BOB]);
    const next = await owner.hidden("blocked", { maxId: first.lastCursor });
    expect(next.actors).toEqual([ALICE]);
  });
});

describe("mute", () => {
  it("hides the account from the owner's lists, and is sent to nobody", async () => {
    const owner = await makeReader();
    expect(await owner.mute()).toMatchObject({
      muting: true,
      mutingNotifications: true,
      blocking: false,
    });
    expect(await owner.home()).toEqual([BOB]);
    expect(await owner.notices()).toEqual([BOB]);
    // The profile still shows the posts.
    const posts = await owner.backend.accountStatuses!(ALICE, { limit: 20 });
    expect(posts.entries.map(({ id }) => id)).toEqual([owner.alice.status]);
    expect(await owner.hidden("muted")).toMatchObject({
      actors: [ALICE],
      entries: [{ profile: { actor: ALICE } }],
    });

    expect(await owner.unmute()).toMatchObject({ muting: false });
    expect(await owner.home()).toEqual([BOB, ALICE]);
    expect((await owner.hidden("muted")).actors).toEqual([]);
    expect(await owner.deliver()).toEqual([]);
  });

  it("can leave the notifications on", async () => {
    const owner = await makeReader();
    expect(await owner.mute({ notifications: false })).toMatchObject({
      muting: true,
      mutingNotifications: false,
    });
    expect(await owner.home()).toEqual([BOB]);
    expect(await owner.notices()).toEqual([BOB, ALICE]);
  });

  it("ends by itself after its duration", async () => {
    const owner = await makeReader();
    await owner.mute({ duration: 60 });
    const [entry] = (await owner.hidden("muted")).entries;
    expect(entry!.until).toBeGreaterThan(Date.now());
    await owner.sql(`UPDATE muted SET until = 1`);
    expect(await owner.home()).toEqual([BOB, ALICE]);
    expect(await owner.relationship()).toMatchObject({ muting: false });
    expect((await owner.hidden("muted")).actors).toEqual([]);
  });

  it("leaves the account out of a thread", async () => {
    const owner = await makeReader();
    const reply = await owner.hold(ALICE, { inReplyTo: owner.bob.iri });
    await owner.sql(
      `UPDATE inbox SET target = ? WHERE json_extract(json, '$.object.id') = ?`,
      owner.bob.iri,
      reply.iri,
    );
    const replies = async () =>
      (await owner.backend.context!(owner.bob.status))!.descendants.length;
    expect(await replies()).toBe(1);
    await owner.mute();
    expect(await replies()).toBe(0);
  });

  it("reads no more of a thread than its limit, with hidden posts too", async () => {
    const owner = await makeReader();
    let parent = owner.bob.iri;
    let last = owner.bob.status;
    for (let i = 0; i < 70; i++) {
      const reply = await owner.hold(i < 69 ? ALICE : BOB, {
        inReplyTo: parent,
      });
      await owner.sql(
        `UPDATE inbox SET target = ? WHERE json_extract(json, '$.object.id') = ?`,
        parent,
        reply.iri,
      );
      parent = reply.iri;
      last = reply.status;
    }
    await owner.mute();
    const below = await owner.backend.context!(owner.bob.status);
    expect(below!.descendants).toEqual([]);
    const above = await owner.backend.context!(last);
    expect(above!.ancestors).toEqual([]);
  });

  it("refuses the owner and an unsafe address", async () => {
    const owner = await makeReader();
    for (const target of [owner.me, "x"]) {
      expect(await owner.backend.setMuting!(target, true)).toBeNull();
    }
  });
});

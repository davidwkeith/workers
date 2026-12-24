import { describe, expect, it } from "vitest";

import { ALICE, NEW_ALICE, makeOwner } from "../test/owner.js";

/**
 * Follow and unfollow from a Mastodon app: `setFollowing` through the real
 * Durable Object, with stubbed peers.
 */

describe("follow", () => {
  it("shows the follow as requested until the account accepts it", async () => {
    const owner = await makeOwner();
    expect(await owner.follow()).toMatchObject({
      following: false,
      requested: true,
    });
    const sent = await owner.deliver();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      inbox: `${ALICE}/in`,
      activity: { type: "Follow", actor: owner.me, object: ALICE },
    });

    await owner.accept();
    expect(await owner.relationship()).toMatchObject({
      following: true,
      requested: false,
    });
  });

  it("sends one Follow for two presses, together or later", async () => {
    const owner = await makeOwner();
    await Promise.all([owner.follow(), owner.follow()]);
    await owner.accept();
    expect(await owner.follow()).toMatchObject({ following: true });
    expect(await owner.outbox()).toHaveLength(1);
    expect(await owner.deliver()).toHaveLength(1);
  });

  it("sends nothing to a blocked account, the owner or an unsafe address", async () => {
    const owner = await makeOwner();
    await owner.sql(
      `INSERT INTO blocked (actor, blocked_at) VALUES (?, 1)`,
      ALICE,
    );
    expect(await owner.follow()).toMatchObject({
      blocking: true,
      following: false,
      requested: false,
    });
    for (const target of [owner.me, "https://127.0.0.1/users/x", "x"]) {
      expect(await owner.follow(target)).toMatchObject({
        following: false,
        requested: false,
      });
    }
    expect(await owner.outbox()).toEqual([]);
  });
});

describe("unfollow", () => {
  it("sends one Undo that names the Follow, for two presses", async () => {
    const owner = await makeOwner();
    await owner.follow();
    await owner.deliver();
    await owner.accept();

    const states = await Promise.all([owner.unfollow(), owner.unfollow()]);
    for (const state of states) {
      expect(state).toMatchObject({ following: false, requested: false });
    }
    const [follow, undo, ...rest] = await owner.outbox();
    expect(rest).toEqual([]);
    expect(undo).toMatchObject({
      type: "Undo",
      actor: owner.me,
      object: {
        id: follow!.id,
        type: "Follow",
        actor: owner.me,
        object: ALICE,
      },
    });
    expect(await owner.deliver()).toMatchObject([
      { inbox: `${ALICE}/in`, activity: { type: "Undo", id: undo!.id } },
    ]);
  });

  it("withdraws a follow that still waits for approval", async () => {
    const owner = await makeOwner();
    await owner.follow();
    await owner.deliver();
    expect(await owner.unfollow()).toMatchObject({ requested: false });
    expect(await owner.deliver()).toMatchObject([
      { activity: { type: "Undo" } },
    ]);
  });

  it("sends nothing for an account that is not followed", async () => {
    const owner = await makeOwner();
    expect(await owner.unfollow()).toMatchObject({ following: false });
    expect(await owner.outbox()).toEqual([]);
  });

  it("drops a Follow that still retries, so it cannot arrive after the Undo", async () => {
    const owner = await makeOwner();
    await owner.follow();
    expect(await owner.deliver(503)).toHaveLength(1);
    await owner.unfollow();
    expect(await owner.deliver()).toMatchObject([
      { activity: { type: "Undo" } },
    ]);
    expect(await owner.deliver()).toEqual([]);
  });

  it("drops an Undo that still retries when the owner follows again", async () => {
    const owner = await makeOwner();
    await owner.follow();
    await owner.deliver();
    await owner.unfollow();
    await owner.deliver(503);
    expect(await owner.follow()).toMatchObject({ requested: true });
    expect(await owner.deliver()).toMatchObject([
      { activity: { type: "Follow" } },
    ]);
    expect(await owner.deliver()).toEqual([]);
  });

  it("drops the Follow when the owner unfollows while the account is looked up", async () => {
    const owner = await makeOwner();
    await owner.follow();
    let pressed = false;
    const sent = await owner.deliver(202, {}, async (url) => {
      if (pressed || url !== ALICE) return;
      pressed = true;
      await owner.unfollow();
    });
    expect([...sent, ...(await owner.deliver())]).toMatchObject([
      { activity: { type: "Undo" } },
    ]);
  });
});

describe("an account that moved", () => {
  const docs = {
    [ALICE]: { movedTo: NEW_ALICE },
    [NEW_ALICE]: { alsoKnownAs: [ALICE] },
  };

  it("follows and unfollows the new address from the old profile", async () => {
    const owner = await makeOwner();
    await owner.follow();
    // The first pass finds the new address, and sends it the Follow.
    const sent = [
      ...(await owner.deliver(202, docs)),
      ...(await owner.deliver(202, docs)),
    ];
    const follow = sent.find(({ activity }) => activity.type === "Follow")!;
    expect(follow.inbox).toBe(`${NEW_ALICE}/in`);
    await owner.accept(NEW_ALICE);
    for (const address of [ALICE, NEW_ALICE]) {
      expect(await owner.relationship(address)).toMatchObject({
        actor: address,
        following: true,
      });
    }
    // The old profile shows the account as followed: nothing more to send.
    await owner.follow();
    expect(await owner.outbox()).toHaveLength(1);

    expect(await owner.unfollow()).toMatchObject({
      actor: ALICE,
      following: false,
    });
    expect(await owner.relationship(NEW_ALICE)).toMatchObject({
      following: false,
    });
    expect(await owner.deliver(202, docs)).toMatchObject([
      {
        inbox: `${NEW_ALICE}/in`,
        activity: {
          type: "Undo",
          object: { id: follow.activity.id, object: NEW_ALICE },
        },
      },
    ]);
  });

  it("drops an Undo that still retries when the old profile is followed again", async () => {
    const owner = await makeOwner();
    await owner.follow();
    await owner.deliver(202, docs);
    await owner.deliver(202, docs);
    await owner.unfollow();
    await owner.deliver(503, docs);
    await owner.follow();
    const sent = [
      ...(await owner.deliver(202, docs)),
      ...(await owner.deliver(202, docs)),
    ].filter(({ inbox }) => inbox === `${NEW_ALICE}/in`);
    expect(sent).toMatchObject([{ activity: { type: "Follow" } }]);
  });

  it("names the last Follow, not an older one for the same address", async () => {
    const owner = await makeOwner();
    await owner.follow(NEW_ALICE);
    await owner.deliver();
    await owner.unfollow(NEW_ALICE);
    await owner.deliver();
    await owner.follow();
    const sent = [
      ...(await owner.deliver(202, docs)),
      ...(await owner.deliver(202, docs)),
    ];
    const last = sent.find(({ activity }) => activity.type === "Follow")!;
    await owner.unfollow();
    expect((await owner.outbox()).at(-1)).toMatchObject({
      type: "Undo",
      object: { id: last.activity.id, object: NEW_ALICE },
    });
  });

  it("sends the Follow again when the first one was given up", async () => {
    const owner = await makeOwner();
    await owner.follow();
    // The new server refuses it for good.
    await owner.deliver(410, docs);
    await owner.deliver(410, docs);
    expect(await owner.relationship()).toMatchObject({
      following: false,
      requested: false,
    });
    expect(await owner.follow()).toMatchObject({ requested: true });
    const sent = [
      ...(await owner.deliver(202, docs)),
      ...(await owner.deliver(202, docs)),
    ].filter(({ inbox }) => inbox === `${NEW_ALICE}/in`);
    expect(sent).toMatchObject([{ activity: { type: "Follow" } }]);
    expect(await owner.relationship()).toMatchObject({ requested: true });
  });

  it("lets the owner follow the old account when it cancelled its move", async () => {
    const owner = await makeOwner();
    await owner.follow();
    await owner.deliver(202, docs);
    await owner.deliver(202, docs);
    await owner.accept(NEW_ALICE);

    await owner.refreshProfile(ALICE);
    await owner.deliver();
    expect(await owner.relationship()).toMatchObject({
      following: false,
      requested: false,
    });
    expect(await owner.follow()).toMatchObject({ requested: true });
    expect(await owner.deliver()).toMatchObject([
      { inbox: `${ALICE}/in`, activity: { type: "Follow", object: ALICE } },
    ]);
    // The two accounts are followed, and unfollowed, each on its own.
    expect(await owner.unfollow()).toMatchObject({ following: false });
    expect(await owner.unfollow()).toMatchObject({ following: false });
    expect(await owner.relationship(NEW_ALICE)).toMatchObject({
      following: true,
    });
  });

  it("stops at a loop of moved accounts", async () => {
    const owner = await makeOwner();
    await owner.sql(
      `INSERT INTO moved_follow (actor, target) VALUES (?1, ?2), (?2, ?1)`,
      ALICE,
      NEW_ALICE,
    );
    expect(await owner.relationship()).toMatchObject({ following: false });
    expect(await owner.unfollow()).toMatchObject({ following: false });
  });
});

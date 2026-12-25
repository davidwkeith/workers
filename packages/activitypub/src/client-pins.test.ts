import { describe, expect, it } from "vitest";

import {
  ALICE,
  NEW_ALICE as BOB,
  makeOwner,
  type Json,
} from "../test/owner.js";

/**
 * Who liked and boosted a post, the pins on the profile, and the mute of a
 * thread, from a Mastodon app through the real Durable Object.
 */

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const CAROL = "https://c.friend.example/users/carol";

/** An owner with one follower and one post. */
async function makeAuthor() {
  const owner = await makeOwner();
  const { backend } = owner;
  await owner.sql(
    `INSERT INTO followers (actor, inbox, added_at, accepted_at)
       VALUES (?, ?, 1, 1)`,
    CAROL,
    `${CAROL}/in`,
  );
  const post = async (text = "mine", visibility = "public") => {
    const entry = await backend.publishStatus!({
      status: text,
      visibility: visibility as "public",
    });
    if ("refused" in entry) throw new Error(entry.message);
    return { status: entry.id, iri: (entry.activity.object as Json).id };
  };
  const receive = async (type: string, actor: string, fields: Json) => {
    const activity = { id: `${actor}/${crypto.randomUUID()}`, type, actor };
    const response = await owner.receive({ ...activity, ...fields });
    expect(response.ok, await response.text()).toBe(true);
  };
  const mine = await post();
  await owner.deliver();
  return {
    ...owner,
    mine,
    post,
    receive,
    pin: (id = mine.status, pinned = true) => backend.setPinned!(id, pinned),
    pinned: async () => (await backend.pinnedStatuses!()).map(({ id }) => id),
    featured: async () => {
      const response = await owner.read(`${owner.me}/collections/featured`);
      expect(response.status).toBe(200);
      return (await response.json()) as Json;
    },
    /** A reply by `actor`; returns its address. */
    reply: async (inReplyTo: unknown, actor = ALICE, fields: Json = {}) => {
      const id = `${actor}/${crypto.randomUUID()}`;
      await receive("Create", actor, {
        object: { id, type: "Note", content: "Nice", inReplyTo, ...fields },
      });
      return id;
    },
    notified: async () =>
      (await backend.notifications({ limit: 40 })).entries.length,
  };
}

describe("who liked or boosted a post", () => {
  const actors = (page: {
    entries: readonly { profile: { actor: string } }[];
  }) => page.entries.map(({ profile }) => profile.actor);

  it("lists each account once, the latest first, in pages", async () => {
    const owner = await makeAuthor();
    const { status, iri } = owner.mine;
    for (const [type, actor] of [
      ["Like", ALICE],
      ["Like", BOB],
      ["EmojiReact", ALICE],
      ["Like", CAROL],
      ["Announce", BOB],
    ] as const) {
      await owner.receive(type, actor, { object: iri });
    }
    const other = await owner.post("another");
    await owner.receive("Like", ALICE, { object: other.iri });

    const likes = (query: Json = {}) =>
      owner.backend.interactedBy!(status, "favourite", { limit: 2, ...query });
    const first = await likes();
    expect(actors(first)).toEqual([CAROL, ALICE]);
    const second = await likes({ maxId: first.lastCursor });
    expect(actors(second)).toEqual([BOB]);
    expect(actors(await likes({ maxId: second.lastCursor }))).toEqual([]);
    expect(actors(await likes({ minId: second.firstCursor }))).toEqual([
      CAROL,
      ALICE,
    ]);
    const boosts = await owner.backend.interactedBy!(status, "reblog", {
      limit: 40,
    });
    expect(actors(boosts)).toEqual([BOB]);
  });

  it("has the owner, and only what still stands", async () => {
    const owner = await makeAuthor();
    const held = await owner.hold(ALICE);
    const like = { id: `${BOB}/like`, type: "Like", actor: BOB };
    await owner.receive("Like", BOB, { ...like, object: held.iri });
    await owner.backend.setInteraction!(held.status, "favourite", true);
    const likes = () =>
      owner.backend.interactedBy!(held.status, "favourite", { limit: 40 });
    expect((await likes()).entries).toMatchObject([
      { profile: { actor: BOB }, isOwner: false },
      { profile: { actor: owner.me }, isOwner: true },
    ]);
    await owner.receive("Undo", BOB, { object: like.id });
    await owner.backend.setInteraction!(held.status, "favourite", false);
    expect((await likes()).entries).toEqual([]);
  });

  it("has no account that the owner blocked or muted", async () => {
    const owner = await makeAuthor();
    const { status, iri } = owner.mine;
    for (const actor of [ALICE, BOB, CAROL]) {
      await owner.receive("Like", actor, { object: iri });
    }
    await owner.backend.setBlocking!(ALICE, true);
    await owner.backend.setMuting!(CAROL, true);
    const likes = () =>
      owner.backend.interactedBy!(status, "favourite", { limit: 1 });
    const page = await likes();
    expect(actors(page)).toEqual([BOB]);
    await owner.backend.setMuting!(CAROL, false);
    expect(actors(await likes())).toEqual([CAROL]);
  });

  it("is empty for a post that is not held", async () => {
    const owner = await makeAuthor();
    for (const id of ["12345678", "nope"]) {
      expect(
        await owner.backend.interactedBy!(id, "reblog", { limit: 40 }),
      ).toEqual({ entries: [] });
    }
  });
});

describe("a pin", () => {
  it("shows the post in the collection that the profile names", async () => {
    const owner = await makeAuthor();
    const profile = (await (await owner.read(owner.me)).json()) as Json;
    expect(profile.featured).toBe(`${owner.me}/collections/featured`);
    expect(await owner.featured()).toMatchObject({
      id: profile.featured,
      type: "OrderedCollection",
      totalItems: 0,
      orderedItems: [],
    });

    expect(await owner.pin()).toMatchObject({
      id: owner.mine.status,
      viewer: { pinned: true },
    });
    const second = await owner.post("unlisted", "unlisted");
    await owner.pin(second.status);
    expect(await owner.featured()).toMatchObject({
      totalItems: 2,
      orderedItems: [second.iri, owner.mine.iri],
    });
    // A peer reads the post there.
    const post = await owner.read(owner.mine.iri as string);
    expect(await post.json()).toMatchObject({ content: "<p>mine</p>" });
    expect(await owner.pinned()).toEqual([second.status, owner.mine.status]);

    expect(await owner.pin(owner.mine.status, false)).toMatchObject({
      viewer: { pinned: false },
    });
    expect(await owner.featured()).toMatchObject({
      orderedItems: [second.iri],
    });
  });

  it("tells the followers once, the first time with the profile", async () => {
    const owner = await makeAuthor();
    await Promise.all([owner.pin(), owner.pin()]);
    const target = `${owner.me}/collections/featured`;
    const sent = await owner.deliver();
    expect(sent.map(({ inbox }) => inbox)).toEqual([
      `${CAROL}/in`,
      `${CAROL}/in`,
    ]);
    expect(sent.map(({ activity }) => activity)).toMatchObject([
      { type: "Add", actor: owner.me, object: owner.mine.iri, target },
      { type: "Update", object: { id: owner.me, featured: target } },
    ]);
    await owner.pin(owner.mine.status, false);
    await owner.pin(owner.mine.status, false);
    expect(await owner.deliver()).toMatchObject([
      {
        activity: {
          type: "Remove",
          object: owner.mine.iri,
          target,
          to: [PUBLIC],
        },
      },
    ]);
    // What still waits is replaced.
    await owner.pin();
    await owner.pin(owner.mine.status, false);
    const last = await owner.deliver();
    expect(last.map(({ activity }) => activity.type)).toEqual(["Remove"]);
    // None of it is a post.
    expect((await owner.outbox()).map(({ type }) => type)).toEqual(["Create"]);
  });

  it("is refused for what others wrote and for what not everyone can read", async () => {
    const owner = await makeAuthor();
    const refused = (message: string) => ({
      refused: 422,
      message: `Validation failed: ${message}`,
    });
    const held = await owner.hold(ALICE);
    expect(await owner.pin(held.status)).toEqual(
      refused("Someone else's post cannot be pinned"),
    );
    const boost = await owner.backend.setInteraction!(
      held.status,
      "reblog",
      true,
    );
    expect(await owner.pin(boost!.id)).toEqual(
      refused("A boost cannot be pinned"),
    );
    const secret = await owner.post("for followers", "private");
    expect(await owner.pin(secret.status)).toEqual(
      refused("Only a public or unlisted post can be pinned"),
    );
    // To take off a pin that is not there is no error.
    expect(await owner.pin(held.status, false)).toMatchObject({
      id: held.status,
    });
    expect(await owner.pin("12345678")).toMatchObject({ refused: 404 });
    expect(await owner.pin("nope")).toMatchObject({ refused: 404 });
    expect(await owner.featured()).toMatchObject({ orderedItems: [] });
  });

  it("is not shown for a post that is no longer public", async () => {
    const owner = await makeAuthor();
    await owner.pin();
    const narrowed = {
      type: "Update",
      to: [`${owner.me}/followers`],
      object: {
        id: owner.mine.iri,
        type: "Note",
        content: "mine",
        to: [`${owner.me}/followers`],
      },
    };
    await owner.sql(
      `INSERT INTO outbox (id, json, published_at) VALUES ('narrow', ?, 1)`,
      JSON.stringify(narrowed),
    );
    expect(await owner.featured()).toMatchObject({ orderedItems: [] });
    expect(await owner.pinned()).toEqual([]);
    expect(await owner.pin()).toMatchObject({ refused: 422 });
    expect(await owner.pin(owner.mine.status, false)).toMatchObject({
      viewer: { pinned: false },
    });
  });

  it("stops at five, and a deleted post makes room", async () => {
    const owner = await makeAuthor();
    const posts = [];
    for (let i = 0; i < 6; i += 1) posts.push(await owner.post(`post ${i}`));
    for (const { status } of posts.slice(0, 5)) await owner.pin(status);
    const [first, second] = posts;
    const last = posts[5]!;
    expect(await owner.pin(last.status)).toMatchObject({ refused: 422 });
    expect(await owner.pinned()).toHaveLength(5);

    await owner.backend.deleteStatus!(first!.status);
    // As after a `Delete` that the owner sent straight to the outbox.
    await owner.sql(
      `INSERT INTO outbox (id, json, published_at) VALUES ('gone', ?, 1)`,
      JSON.stringify({ type: "Delete", object: second!.iri }),
    );
    expect(await owner.featured()).toMatchObject({ totalItems: 3 });
    expect(await owner.pin(last.status)).toMatchObject({ id: last.status });
    expect(await owner.featured()).toMatchObject({ totalItems: 4 });
    const pinned = await owner.pinned();
    expect(pinned).toHaveLength(4);
    expect(pinned[0]).toBe(last.status);
  });
});

describe("a muted thread", () => {
  it("gives no notification of what comes, also not later", async () => {
    const owner = await makeAuthor();
    const { status, iri } = owner.mine;
    const before = await owner.reply(iri);
    expect(await owner.notified()).toBe(1);

    expect(await owner.backend.setThreadMuted!(status, true)).toMatchObject({
      id: status,
      viewer: { muted: true },
    });
    const reply = await owner.reply(before, BOB, {
      tag: [{ type: "Mention", href: owner.me }],
    });
    await owner.reply(iri);
    await owner.receive("Like", BOB, { object: iri });
    await owner.receive("Announce", BOB, { object: iri });
    expect(await owner.notified()).toBe(1);
    expect(await owner.backend.unreadNotifications!({ limit: 40 })).toBe(1);

    // The posts and the counts are there all the same.
    const { descendants } = (await owner.backend.context!(status))!;
    expect(descendants).toHaveLength(3);
    expect(descendants.every(({ viewer }) => viewer?.muted)).toBe(true);
    expect((await owner.backend.entry(status))?.interactions).toEqual({
      replies: 2,
      favourites: 1,
      reblogs: 1,
      quotes: 0,
    });
    // Another thread, and a new follower.
    const other = await owner.post("another");
    await owner.reply(other.iri);
    expect(await owner.notified()).toBe(2);

    // The mute can end from any post in the thread.
    const last = descendants.find(
      ({ activity }) => (activity.object as Json).id === reply,
    )!;
    expect(await owner.backend.setThreadMuted!(last.id, false)).toMatchObject({
      viewer: { muted: false },
    });
    expect(await owner.notified()).toBe(2);
    await owner.reply(iri);
    expect(await owner.notified()).toBe(3);
    // Nobody was told.
    expect(await owner.outbox()).toHaveLength(2);
  });

  it("knows the post also by the address of its `Create`", async () => {
    const owner = await makeAuthor();
    await owner.backend.setThreadMuted!(owner.mine.status, true);
    const [create] = await owner.outbox();
    await owner.receive("Like", BOB, { object: create!.id });
    const reply = await owner.reply(create!.id);
    await owner.reply(reply, BOB, {
      tag: [{ type: "Mention", href: owner.me }],
    });
    expect(await owner.notified()).toBe(0);
  });

  it("starts at the first post that is known, and survives its deletion", async () => {
    const owner = await makeAuthor();
    const lost = `${ALICE}/not-held`;
    const held = await owner.hold(ALICE, { inReplyTo: lost });
    const mention = { tag: [{ type: "Mention", href: owner.me }] };
    await owner.backend.setThreadMuted!(held.status, true);
    await owner.reply(held.iri, BOB, mention);
    await owner.reply(lost, BOB, mention);
    expect(await owner.notified()).toBe(0);

    await owner.backend.setThreadMuted!(owner.mine.status, true);
    await owner.backend.deleteStatus!(owner.mine.status);
    await owner.reply(owner.mine.iri, BOB, mention);
    expect(await owner.notified()).toBe(0);
  });

  it("ends in a thread that is a loop", async () => {
    const owner = await makeAuthor();
    const id = `${ALICE}/loop`;
    const held = await owner.hold(ALICE, { id, inReplyTo: id });
    expect(
      await owner.backend.setThreadMuted!(held.status, true),
    ).toMatchObject({ viewer: { muted: true } });
  });

  it("answers null for a post that is not held", async () => {
    const owner = await makeAuthor();
    expect(await owner.backend.setThreadMuted!("12345678", true)).toBeNull();
    expect(await owner.backend.setThreadMuted!("nope", true)).toBeNull();
  });
});

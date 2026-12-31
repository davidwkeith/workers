import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

import {
  ALICE,
  NEW_ALICE as BOB,
  makeOwner,
  type Json,
} from "../test/owner.js";
import { INTERNAL_HEADERS } from "./config.js";
import { forwardedConfig } from "./handler.js";
import type { ActivityPubObject } from "./index.js";

/**
 * The owner's direct posts and conversations in a Mastodon app, through the real
 * Durable Object.
 */

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const CAROL = "https://c.friend.example/users/carol";
const GROUP = "https://g.friend.example/c/cats";

const mention = (href: string) => ({ type: "Mention", href, name: "@x" });
/** Without this, two posts can have the same millisecond. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 2));

async function makeReader() {
  const owner = await makeOwner();
  const conversations = owner.backend.conversations!;
  const headers = {
    "content-type": "application/json",
    [INTERNAL_HEADERS.config]: JSON.stringify(forwardedConfig(owner.config)),
    [INTERNAL_HEADERS.internal]: "1",
    [INTERNAL_HEADERS.publish]: "1",
  };
  /** An activity that the owner publishes from the site. */
  const publish = (activity: Json) =>
    owner.stub.fetch(
      new Request(owner.config.iris.outbox, {
        method: "POST",
        headers,
        body: JSON.stringify(activity),
      }),
    );
  const textOf = ({ activity }: { activity: Json }) =>
    String((activity.object as Json).content);
  const list = async (query: Json = {}) =>
    (await conversations.all({ limit: 20, ...query })).entries;
  return {
    ...owner,
    conversations,
    publish,
    list,
    /** The first request to a new version of the object. */
    upgrade: () =>
      runInDurableObject(owner.stub, async (instance, state) => {
        const fresh = new (instance.constructor as typeof ActivityPubObject)(
          state,
          {} as never,
        );
        await fresh.fetch(
          new Request(`${owner.me}/__client/direct`, { headers }),
        );
      }),
    /** Each conversation as its text, its other accounts, and `*` for unread. */
    show: async (query: Json = {}) =>
      (await list(query)).map(
        ({ unread, participants, lastPost }) =>
          `${unread ? "*" : ""}${textOf(lastPost)} (${participants
            .map(({ actor }) => actor.split("/").at(-1))
            .join(" ")})`,
      ),
    direct: async (query: Json = {}) =>
      (await conversations.posts({ limit: 20, ...query })).entries.map(textOf),
    /** A post that arrives from `actor`, direct unless `activity` says more. */
    send: async (
      actor: string,
      content: string,
      object: Json = {},
      activity: Json = {},
    ) => {
      await tick();
      const id = `${actor}/${content.replace(/\W/g, "-")}`;
      const to = [owner.me];
      const response = await owner.receive({
        id: `${id}/activity`,
        type: "Create",
        actor,
        to,
        object: {
          id,
          type: "Note",
          attributedTo: actor,
          to,
          tag: [mention(owner.me)],
          content,
          ...object,
        },
        ...activity,
      });
      expect(response.status).toBe(202);
      return id;
    },
    /** A post that the owner publishes for these readers. */
    write: async (
      to: readonly string[],
      content: string,
      object: Json = {},
    ) => {
      await tick();
      const id = `${owner.me}/posts/${crypto.randomUUID()}`;
      const response = await publish({
        type: "Create",
        to,
        object: { id, type: "Note", to, content, ...object },
      });
      expect(response.status).toBe(201);
      return id;
    },
  };
}

describe("conversations", () => {
  it("puts the direct posts of a thread in one conversation", async () => {
    const { send, write, show, list, direct, outbox } = await makeReader();
    const first = await send(ALICE, "hi");
    await send(BOB, "hello");
    expect(await show()).toEqual(["*hello (alice)", "*hi (alice)"]);
    await write([ALICE], "hi you", { inReplyTo: first });
    const { id: activity } = (await outbox()).at(-1)!;
    expect(await show()).toEqual(["hi you (alice)", "*hello (alice)"]);
    const [before] = await list();
    // Some servers name the activity in place of the post.
    await send(ALICE, "how are you", { inReplyTo: activity });
    expect(await show()).toEqual(["*how are you (alice)", "*hello (alice)"]);
    expect((await list())[0]).toMatchObject({
      id: before!.id,
      participants: [{ actor: ALICE }],
      lastPost: { source: 0 },
    });
    expect(await direct()).toEqual(["how are you", "hi you", "hello", "hi"]);
  });

  it("has what the owner writes in an app", async () => {
    const { backend, send, show, list, sql } = await makeReader();
    await sql(
      `INSERT INTO actor_cache (actor, json, fetched_at) VALUES (?, ?, ?)`,
      ALICE,
      JSON.stringify({ id: ALICE, preferredUsername: "alice" }),
      Date.now(),
    );
    await send(ALICE, "hi");
    const [{ lastPost } = { lastPost: { id: "" } }] = await list();
    await tick();
    const answer = await backend.publishStatus!({
      status: "@alice@a.friend.example hi you",
      visibility: "direct",
      inReplyToId: lastPost.id,
    });
    expect(await list()).toHaveLength(1);
    expect((await list())[0]!.lastPost).toEqual(answer);
    await backend.deleteStatus!((await list())[0]!.lastPost.id);
    expect(await show()).toEqual(["hi (alice)"]);
  });

  it("has a scheduled answer that goes out from an alarm on a cold isolate", async () => {
    const { backend, list, sql, stub, write } = await makeReader();
    await sql(
      `INSERT INTO actor_cache (actor, json, fetched_at) VALUES (?, ?, ?)`,
      ALICE,
      JSON.stringify({ id: ALICE, preferredUsername: "alice" }),
      Date.now(),
    );
    await write([PUBLIC], "public");
    const [parent] = (await backend.timeline({ limit: 1 })).entries;
    const post = await backend.scheduled!.create(
      {
        status: "@alice@a.friend.example later",
        visibility: "direct",
        inReplyToId: parent!.id,
      },
      Date.now() + 60 * 60 * 1000,
    );
    expect(post).not.toHaveProperty("refused");
    expect(await list()).toEqual([]);
    await sql(`UPDATE scheduled_post SET next_at = 1`);
    await runInDurableObject(stub, async (instance, state) => {
      const cold = new (instance.constructor as typeof ActivityPubObject)(
        state,
        {} as never,
      );
      vi.stubGlobal("fetch", async () => new Response(null, { status: 202 }));
      try {
        await cold.alarm();
      } finally {
        vi.unstubAllGlobals();
      }
    });
    expect(await list()).toMatchObject([
      { unread: false, participants: [{ actor: ALICE }] },
    ]);
  });

  it("makes another one for other readers of the thread", async () => {
    const { send, show, me } = await makeReader();
    const first = await send(
      ALICE,
      "all",
      { to: [me, BOB, CAROL] },
      { to: [me, BOB, CAROL] },
    );
    await send(ALICE, "only you", { inReplyTo: first });
    await send(CAROL, "both", {
      inReplyTo: first,
      to: [ALICE, me],
      cc: [BOB],
    });
    // Sorted by address: Alice, the other Alice (BOB) and Carol.
    expect(await show()).toEqual([
      "*both (alice alice carol)",
      "*only you (alice)",
    ]);
  });

  it("has a poll that names the owner", async () => {
    const { send, show } = await makeReader();
    await send(ALICE, "a poll", { type: "Question" });
    expect(await show()).toEqual(["*a poll (alice)"]);
  });

  it("shows only direct posts that name the owner", async () => {
    const { send, write, publish, show, direct, me } = await makeReader();
    for (const [index, to] of [
      [PUBLIC],
      ["as:Public"],
      [`${ALICE}/followers`],
      // Friendica.
      ["https://a.friend.example/followers/alice"],
    ].entries()) {
      await send(ALICE, `to ${index}`, {}, { to: [me], cc: to });
      await send(ALICE, `in ${index}`, { cc: to });
    }
    await send(ALICE, "not me", { to: [BOB], tag: [] }, { to: [BOB] });
    await send(ALICE, "an event", { type: "Event" });
    // Refused: the address is on the server of someone else.
    await expect(
      send(ALICE, "not hers", { id: "https://other.example/1" }),
    ).rejects.toThrow("403");
    await write([PUBLIC, ALICE], "public");
    await write([`${me}/followers`, ALICE], "followers");
    for (const field of ["audience", "bto", "bcc"]) {
      const followers = { [field]: [`${me}/followers`] };
      await write([ALICE], field, followers);
      await publish({
        type: "Create",
        to: [ALICE],
        ...followers,
        object: { id: `${me}/posts/${field}`, type: "Note", content: field },
      });
      const hers = { [field]: `${ALICE}/followers` };
      await send(ALICE, `${field} in`, hers);
      await send(ALICE, `${field} at`, {}, hers);
    }
    expect(await show()).toEqual([]);
    expect(await direct()).toEqual([]);
  });

  it("shows a direct post to nobody else", async () => {
    const { send, write, backend, read, config, me } = await makeReader();
    await send(ALICE, "secret", {
      tag: [mention(me), { type: "Hashtag", name: "#cats" }],
    });
    const own = await write([ALICE], "my secret #cats", {
      tag: [{ type: "Hashtag", name: "#cats" }],
    });
    const page = { limit: 20 };
    expect((await backend.publicTimeline!(page, {})).entries).toEqual([]);
    expect(
      (
        await backend.publicTimeline!(page, {
          hashtags: { any: ["cats"], all: [], none: [] },
        })
      ).entries,
    ).toEqual([]);
    expect((await read(own)).status).toBe(404);
    for (const path of ["", "?page=1"]) {
      const text = await (await read(`${config.iris.outbox}${path}`)).text();
      expect(text).not.toContain("secret");
    }
    // The internal routes are not on the actor's public surface.
    for (const route of ["conversations", "direct"]) {
      expect((await read(`${me}/__client/${route}`)).status).toBe(404);
    }
  });

  it("marks as read, and keeps that until the next post from another account", async () => {
    const { conversations, send, write, show, list, restart } =
      await makeReader();
    const first = await send(ALICE, "hi");
    const [{ id } = { id: "" }] = await list();
    expect(await conversations.markRead(id)).toMatchObject({
      id,
      unread: false,
      participants: [{ actor: ALICE }],
    });
    await restart();
    expect(await show()).toEqual(["hi (alice)"]);
    await write([ALICE], "hi you", { inReplyTo: first });
    expect(await show()).toEqual(["hi you (alice)"]);
    await send(ALICE, "again", { inReplyTo: first });
    expect(await show()).toEqual(["*again (alice)"]);
    for (const wrong of ["", "x", "0", "99", "-1", "1.5", "9".repeat(30)]) {
      expect(await conversations.markRead(wrong), wrong).toBeNull();
      expect(await conversations.remove(wrong), wrong).toBe(false);
    }
  });

  it("removes a conversation and no posts, and starts a new one with the next post", async () => {
    const { conversations, backend, send, show, list, direct } =
      await makeReader();
    const first = await send(ALICE, "hi");
    const [old] = await list();
    expect(await conversations.remove(old!.id)).toBe(true);
    expect(await conversations.remove(old!.id)).toBe(false);
    expect(await show()).toEqual([]);
    expect(await direct()).toEqual(["hi"]);
    expect(await backend.entry(old!.lastPost.id)).not.toBeNull();

    const second = await send(ALICE, "and", { inReplyTo: first });
    await send(ALICE, "then", { inReplyTo: second });
    const entries = await list();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.id).not.toBe(old!.id);
    // The older post is not in the new one, so it does not come back later.
    await conversations.remove(entries[0]!.id);
    expect(await show()).toEqual([]);
  });

  it("forgets a deleted post, and a conversation without posts", async () => {
    const { send, write, show, direct, receive, publish, me, sql } =
      await makeReader();
    const first = await send(ALICE, "one");
    const own = await write([ALICE], "two", { inReplyTo: first });
    expect((await publish({ type: "Delete", object: own })).ok).toBe(true);
    expect(await show()).toEqual(["one (alice)"]);
    await receive({
      id: `${first}/delete`,
      type: "Delete",
      actor: ALICE,
      to: [me],
      object: { id: first, type: "Tombstone" },
    });
    expect(await show()).toEqual([]);
    expect(await direct()).toEqual([]);
    expect(await sql(`SELECT * FROM client_conversation`)).toEqual([]);

    // As a moderator of a community removes it.
    await send(ALICE, "three");
    await sql(`UPDATE inbox SET removed_at = 1`);
    expect(await show()).toEqual([]);
  });

  it("shows the text of an edit in the place of the post", async () => {
    const { send, show, list, receive, me } = await makeReader();
    const id = await send(ALICE, "tpyo");
    await send(BOB, "later");
    const before = (await list())[1]!.lastPost.id;
    await tick();
    await receive({
      id: `${id}/edit`,
      type: "Update",
      actor: ALICE,
      to: [me],
      object: {
        id,
        type: "Note",
        attributedTo: ALICE,
        // An edit cannot make the message look public.
        to: [PUBLIC],
        content: "typo",
      },
    });
    expect(await show()).toEqual(["*later (alice)", "*typo (alice)"]);
    const { lastPost } = (await list())[1]!;
    expect(lastPost.id).toBe(before);
    expect((lastPost.activity.object as Json).to).toEqual([me]);
  });

  it("shows no text by another account of the author's server", async () => {
    const { send, list, receive, me } = await makeReader();
    const mallory = "https://a.friend.example/users/mallory";
    const id = await send(ALICE, "real");
    const edit = (actor: string, content: string) =>
      receive({
        id: `${actor}/edit/${content}`,
        type: "Update",
        actor,
        to: [me],
        object: { id, type: "Note", attributedTo: actor, content },
      });
    const text = async () =>
      ((await list())[0]!.lastPost.activity.object as Json).content;
    await edit(mallory, "forged");
    await send(mallory, "again", { id });
    expect(await list()).toHaveLength(1);
    expect(await text()).toBe("real");
    await edit(ALICE, "edited");
    await edit(mallory, "forged more");
    expect(await text()).toBe("edited");
  });

  it("stays unread when the site adds an older answer", async () => {
    const { send, publish, show, me } = await makeReader();
    const first = await send(ALICE, "hi");
    const to = [ALICE];
    await publish({
      type: "Create",
      to,
      published: "2020-01-01T00:00:00Z",
      object: {
        id: `${me}/posts/old`,
        type: "Note",
        to,
        content: "old",
        inReplyTo: first,
      },
    });
    expect(await show()).toEqual(["*hi (alice)"]);
  });

  it("joins replies that arrive before the post that they answer", async () => {
    const { send, show, list } = await makeReader();
    const [one, two] = [`${ALICE}/one`, `${ALICE}/two`];
    await send(ALICE, "three", { inReplyTo: two });
    await send(ALICE, "one");
    expect(await show()).toHaveLength(2);
    await send(ALICE, "two", { inReplyTo: one });
    expect(await show()).toEqual(["*two (alice)"]);
    await send(ALICE, "four", { inReplyTo: `${ALICE}/three` });
    expect(await list()).toHaveLength(1);
  });

  it("joins direct posts below one public post, and survives a loop", async () => {
    const { send, show, hold } = await makeReader();
    const top = await hold(BOB);
    const reply = await hold(BOB, { inReplyTo: top.iri });
    await send(ALICE, "a", { inReplyTo: top.iri });
    await send(ALICE, "b", { inReplyTo: reply.iri });
    expect(await show()).toEqual(["*b (alice)"]);
    await send(CAROL, "x", { inReplyTo: `${CAROL}/y` });
    await send(CAROL, "y", { inReplyTo: `${CAROL}/x` });
    expect(await show()).toEqual(["*y (carol)", "*b (alice)"]);
  });

  it("leaves out blocked and muted accounts", async () => {
    const { send, show, direct, backend, me } = await makeReader();
    const both = { to: [me, CAROL] };
    const first = await send(ALICE, "group", both, both);
    await send(ALICE, "alone");
    await send(BOB, "bob");
    await backend.setMuting!(ALICE, true);
    // Carol is still in the first one, but no post of hers is.
    expect(await show()).toEqual(["*bob (alice)"]);
    await send(CAROL, "carol", { to: [me, ALICE], inReplyTo: first });
    await send(ALICE, "quiet", { ...both, inReplyTo: first });
    expect(await show()).toEqual(["*carol (alice carol)", "*bob (alice)"]);
    expect(await direct()).toEqual(["carol", "bob"]);
    await backend.setMuting!(ALICE, false);
    expect(await show()).toHaveLength(3);
    await backend.setBlocking!(ALICE, true);
    expect(await show()).toEqual(["*bob (alice)"]);
    await backend.setBlocking!(ALICE, false);
    await backend.serverBlocks!.block(new URL(ALICE).hostname);
    expect(await show()).toEqual(["*bob (alice)"]);
    expect(await direct()).toEqual(["carol", "bob"]);
    await backend.serverBlocks!.unblock(new URL(ALICE).hostname);
    expect(await show()).toHaveLength(3);
  });

  it("does not become unread for a muted account or in a muted thread", async () => {
    const { conversations, send, show, list, backend } = await makeReader();
    await send(ALICE, "hi");
    await conversations.markRead((await list())[0]!.id);
    await backend.setMuting!(ALICE, true);
    await send(ALICE, "hi again", { inReplyTo: `${ALICE}/hi` });
    await backend.setMuting!(ALICE, false);
    expect(await show()).toEqual(["hi again (alice)"]);
    await backend.setThreadMuted!((await list())[0]!.lastPost.id, true);
    await send(ALICE, "and again", { inReplyTo: `${ALICE}/hi` });
    expect(await show()).toEqual(["and again (alice)"]);
  });

  it("leaves out what a group relayed", async () => {
    const owner = await makeReader();
    await owner.follow(GROUP);
    await owner.accept(GROUP);
    await owner.sql(`UPDATE following SET actor_type = 'Group'`);
    const id = `${ALICE}/relayed`;
    await owner.receive({
      id: `${GROUP}/announce/1`,
      type: "Announce",
      actor: GROUP,
      to: [PUBLIC],
      object: {
        id: `${id}/activity`,
        type: "Create",
        actor: ALICE,
        to: [owner.me],
        object: {
          id,
          type: "Note",
          attributedTo: ALICE,
          to: [owner.me],
          tag: [mention(owner.me)],
          content: "forged",
        },
      },
    });
    expect(
      await owner.sql(`SELECT 1 AS n FROM inbox WHERE relayed_by = ?`, GROUP),
    ).toEqual([{ n: 1 }]);
    expect(await owner.show()).toEqual([]);
  });

  it("has the author's own copy of what a group relayed before", async () => {
    const owner = await makeReader();
    await owner.follow(GROUP);
    await owner.accept(GROUP);
    await owner.sql(`UPDATE following SET actor_type = 'Group'`);
    const id = `${ALICE}/hi`;
    const notified = async () =>
      (await owner.sql<{ notable: number | null }>(
        `SELECT notable FROM inbox WHERE id = ?`,
        `${id}/activity`,
      ))!;
    await owner.receive({
      id: `${GROUP}/announce/1`,
      type: "Announce",
      actor: GROUP,
      to: [PUBLIC],
      object: {
        id: `${id}/activity`,
        type: "Create",
        actor: ALICE,
        object: { id, type: "Note", attributedTo: ALICE, content: "other" },
      },
    });
    expect(await notified()).toEqual([{ notable: null }]);
    await owner.send(ALICE, "hi");
    expect(await owner.show()).toEqual(["*hi (alice)"]);
    expect(await notified()).toEqual([{ notable: 1 }]);
  });

  it("gives pages in both directions", async () => {
    const { send, conversations, show, direct } = await makeReader();
    for (const text of ["1", "2", "3", "4", "5"]) await send(ALICE, text);
    const first = await conversations.all({ limit: 2 });
    expect(first.firstCursor).toBe(first.entries[0]!.lastPost.id);
    expect(first.lastCursor).toBe(first.entries[1]!.lastPost.id);
    const below = { limit: 2, maxId: first.lastCursor };
    expect(await show(below)).toEqual(["*3 (alice)", "*2 (alice)"]);
    expect(await direct(below)).toEqual(["3", "2"]);
    const { lastCursor } = await conversations.all(below);
    expect(await direct({ limit: 2, minId: lastCursor })).toEqual(["4", "3"]);
    expect(await direct({ limit: 2, sinceId: lastCursor })).toEqual(["5", "4"]);
    expect(await show({ limit: 2, minId: first.firstCursor })).toEqual([]);
  });

  it("finds the direct posts of an older version once, as read", async () => {
    const { send, write, show, direct, upgrade, sql, publish } =
      await makeReader();
    const first = await send(ALICE, "old");
    await write([ALICE], "mine", { inReplyTo: first });
    const gone = await write([BOB], "gone");
    await publish({ type: "Delete", object: gone });
    await send(BOB, "public", { cc: [PUBLIC] });
    for (const table of ["client_direct", "client_conversation"]) {
      await sql(`DROP TABLE ${table}`);
    }
    await sql(`DELETE FROM kv WHERE k = 'directPostsIndexed'`);
    await upgrade();
    expect(await direct()).toEqual(["mine", "old"]);
    expect(await show()).toEqual(["mine (alice)"]);
    // Not again: this would bring a removed conversation back.
    await sql(`DELETE FROM client_direct`);
    await upgrade();
    expect(await direct()).toEqual([]);
  });
});

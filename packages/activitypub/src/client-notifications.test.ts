import { encodeSnowflake } from "@dwk/mastodon-api";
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
 * The notifications in a Mastodon app: one by its id, the number of unread ones,
 * and what the owner dismissed, through the real Durable Object.
 */

/** An owner with one post, which peers can like, boost and answer. */
async function makeAuthor() {
  const owner = await makeOwner();
  const { backend } = owner;
  const published = await backend.publishStatus!({ status: "My post" });
  if ("refused" in published) throw new Error(published.message);
  const post = (published.activity.object as { id: string }).id;
  const receive = async (type: string, actor = ALICE, fields: Json = {}) => {
    const activity = {
      id: `${actor}/${crypto.randomUUID()}`,
      type,
      actor,
      object: post,
      ...fields,
    };
    const response = await owner.receive(activity);
    expect(response.ok, await response.text()).toBe(true);
    return activity;
  };
  const list = async () => (await backend.notifications({ limit: 40 })).entries;
  return {
    ...owner,
    post,
    postStatus: published.id,
    receive,
    reply: (actor = ALICE) => {
      const id = `${actor}/${crypto.randomUUID()}`;
      return receive("Create", actor, {
        object: { id, type: "Note", content: "Nice", inReplyTo: post },
      });
    },
    list,
    actors: async () => (await list()).map(({ activity }) => activity.actor),
    /** The id that the app has for the newest notification. */
    newest: async () => (await list())[0]!.id,
  };
}

describe("one notification", () => {
  it("has the owner's post that was liked or boosted", async () => {
    const owner = await makeAuthor();
    for (const [type, object] of [
      ["Like", owner.post],
      ["EmojiReact", owner.post],
      ["Announce", owner.post],
      // The copy in the activity is the sender's, and not what the owner wrote.
      ["Announce", { id: owner.post, type: "Note", content: "Forged" }],
    ] as const) {
      const activity = await owner.receive(type, ALICE, { object });
      const id = await owner.newest();
      const entry = await owner.backend.notification!(id);
      expect(entry).toEqual((await owner.list())[0]);
      expect(entry).toMatchObject({
        id,
        activity: { id: activity.id },
        boost: {
          id: owner.postStatus,
          authorIsOwner: true,
          object: { id: owner.post, content: "<p>My post</p>" },
        },
      });
      // The app then opens the post by this id.
      expect(await owner.backend.entry(entry!.boost!.id)).not.toBeNull();
    }
    const entry = await owner.backend.notification!(await owner.newest());
    // An account counts one time.
    expect(entry?.boost?.interactions).toEqual({
      replies: 0,
      favourites: 1,
      reblogs: 1,
      quotes: 0,
    });
  });

  it("has the text of the last edit, under the first id", async () => {
    const owner = await makeAuthor();
    await owner.receive("Like");
    const id = await owner.newest();
    // An edit that leaves out who gets the post.
    await owner.sql(
      `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
      `${owner.post}#edit`,
      JSON.stringify({
        type: "Update",
        actor: owner.me,
        object: { id: owner.post, type: "Note", content: "<p>Edited</p>" },
      }),
      1_790_000_000_001,
    );
    const entry = await owner.backend.notification!(id);
    const [before] = await owner.outbox();
    const edited = {
      content: "<p>Edited</p>",
      to: (before!.object as Json).to,
    };
    expect(edited.to).toBeDefined();
    expect(entry?.boost).toMatchObject({
      id: owner.postStatus,
      object: edited,
    });
    // The app reads the post again when it opens it.
    const opened = await owner.backend.entry(owner.postStatus);
    expect(opened).toMatchObject({
      id: owner.postStatus,
      activity: { type: "Create", object: edited },
    });
  });

  it("has no post after the owner deleted it", async () => {
    const owner = await makeAuthor();
    await owner.receive("Like");
    const id = await owner.newest();
    await owner.backend.deleteStatus!(owner.postStatus);
    const entry = await owner.backend.notification!(id);
    expect(entry?.activity.type).toBe("Like");
    expect(entry?.boost).toBeUndefined();
  });

  it("finds only what the list shows", async () => {
    const owner = await makeAuthor();
    const held = await owner.hold(ALICE);
    await owner.receive("Like");
    const id = await owner.newest();
    for (const other of [
      held.status,
      owner.postStatus,
      // Another number in the same millisecond.
      String(BigInt(id) + 1n),
      "1",
      "x",
    ]) {
      expect(await owner.backend.notification!(other), other).toBeNull();
      expect(await owner.backend.dismissNotification!(other)).toBe(false);
    }
    await owner.backend.setBlocking!(ALICE, true);
    expect(await owner.backend.notification!(id)).toBeNull();
  });
});

describe("a dismissed notification", () => {
  it("does not come back, and the others stay", async () => {
    const owner = await makeAuthor();
    const like = await owner.receive("Like", ALICE);
    await owner.receive("Like", BOB);
    const id = (await owner.list()).find(
      ({ activity }) => activity.id === like.id,
    )!.id;
    expect(await owner.backend.dismissNotification!(id)).toBe(true);
    expect(await owner.actors()).toEqual([BOB]);
    expect(await owner.backend.notification!(id)).toBeNull();
    expect(await owner.backend.dismissNotification!(id)).toBe(false);

    // The peer sends it again, also when the object forgot that it has it.
    await owner.receive("Like", ALICE, { id: like.id });
    await owner.sql(`DELETE FROM seen`);
    await owner.receive("Like", ALICE, { id: like.id });
    await owner.restart();
    expect(await owner.actors()).toEqual([BOB]);
  });

  it("stays in the thread and in the counts of the post", async () => {
    const owner = await makeAuthor();
    await owner.receive("Like");
    await owner.reply();
    await owner.receive("Announce");
    const rows = await owner.sql(`SELECT id, json FROM inbox ORDER BY seq`);
    expect(await owner.actors()).toEqual([ALICE, ALICE, ALICE]);

    await owner.backend.dismissNotification!(await owner.newest());
    expect(await owner.actors()).toEqual([ALICE, ALICE]);
    await owner.backend.clearNotifications!();
    expect(await owner.actors()).toEqual([]);

    expect(await owner.sql(`SELECT id, json FROM inbox ORDER BY seq`)).toEqual(
      rows,
    );
    const post = await owner.backend.entry(owner.postStatus);
    expect(post?.interactions).toEqual({
      replies: 1,
      favourites: 1,
      reblogs: 1,
      quotes: 0,
    });
    const context = await owner.backend.context!(owner.postStatus);
    expect(context?.descendants).toHaveLength(1);
  });

  it("does not stop a new one after clear", async () => {
    const owner = await makeAuthor();
    // Nothing to clear yet.
    await owner.backend.clearNotifications!();
    await owner.receive("Like", ALICE);
    expect(await owner.actors()).toEqual([ALICE]);
    await owner.backend.clearNotifications!();
    await owner.restart();
    expect(await owner.actors()).toEqual([]);
    await owner.receive("Like", BOB);
    expect(await owner.actors()).toEqual([BOB]);
  });
});

describe("the number of unread notifications", () => {
  it("counts the same entries as the list, after the read position", async () => {
    const owner = await makeAuthor();
    const count = (query: Json = {}) =>
      owner.backend.unreadNotifications!({ limit: 100, ...query });
    expect(await count()).toBe(0);
    await owner.hold(ALICE);
    await owner.receive("Like", ALICE);
    await owner.reply(ALICE);
    await owner.receive("Announce", BOB);
    await owner.receive("Like", BOB);
    // It has the owner's address, but it is no reply and no mention.
    await owner.receive("Create", BOB, {
      object: { id: `${BOB}/1`, type: "Note", content: `See ${owner.me}` },
    });

    const list = await owner.list();
    expect(list).toHaveLength(4);
    expect(await count()).toBe(4);
    // Also when they came in the same millisecond.
    await owner.sql(`UPDATE inbox SET received_at = 1790000000001`);
    for (const [index, { id }] of (await owner.list()).entries()) {
      expect(await count({ sinceId: id }), `after ${index}`).toBe(index);
    }

    expect(await count({ limit: 3 })).toBe(3);
    expect(await count({ types: ["favourite"] })).toBe(2);
    expect(await count({ types: ["mention", "follow"] })).toBe(1);
    expect(await count({ actor: BOB })).toBe(2);
    expect(await count({ actor: BOB, types: ["reblog"] })).toBe(1);

    await owner.backend.dismissNotification!(await owner.newest());
    expect(await count()).toBe(3);
    await owner.backend.setMuting!(ALICE, true);
    expect(await count()).toBe(1);
    await owner.backend.clearNotifications!();
    expect(await count()).toBe(0);
  });

  it("counts nothing of a millisecond when the read position is after all of it", async () => {
    const owner = await makeAuthor();
    const at = 1_790_000_000_123;
    // The last inbox row that an id can name, whose id JavaScript rounds up.
    await owner.receive("Like", ALICE);
    await owner.sql(`UPDATE inbox SET seq = 32767, received_at = ?`, at);
    const count = (sinceId: string) =>
      owner.backend.unreadNotifications!({ limit: 100, sinceId });
    expect(await count(encodeSnowflake(at, 32766))).toBe(1);
    // What `newerThan` makes of it: such an id has the bit of an outbox row.
    expect(await count(encodeSnowflake(at, 8, 1))).toBe(0);
    expect(await count(encodeSnowflake(at - 1, 8, 1))).toBe(1);
  });
});

describe("a notification in a database from before the `notable` column", () => {
  it("shows after the upgrade, and once more after a new address", async () => {
    const owner = await makeAuthor();
    const { id } = await owner.receive("Like");
    await owner.reply(BOB);
    await owner.sql(`DROP INDEX idx_inbox_notable`);
    await owner.sql(`ALTER TABLE inbox DROP COLUMN notable`);
    await owner.sql(`DELETE FROM kv WHERE k = 'notableFor'`);
    await owner.restart();
    expect(await owner.actors()).toEqual([BOB, ALICE]);

    // The rows were marked for another address of the actor.
    await owner.sql(`UPDATE inbox SET notable = NULL`);
    await owner.sql(
      `UPDATE kv SET v = 'https://old.example/' WHERE k = 'notableFor'`,
    );
    expect(await owner.actors()).toEqual([BOB, ALICE]);
    expect((await owner.list())[1]!.activity.id).toBe(id);
  });
});

describe("a like that comes before the post", () => {
  it("shows when the site publishes the post", async () => {
    const owner = await makeAuthor();
    const page = "https://client.example/blog/new";
    await owner.receive("Like", ALICE, { object: page });
    expect(await owner.list()).toEqual([]);
    const response = await owner.stub.fetch(
      new Request(owner.config.iris.outbox, {
        method: "POST",
        headers: {
          [INTERNAL_HEADERS.config]: JSON.stringify(
            forwardedConfig(owner.config),
          ),
          [INTERNAL_HEADERS.publish]: "1",
        },
        body: JSON.stringify({
          type: "Create",
          object: { id: page, type: "Article", name: "New", content: "Text" },
        }),
      }),
    );
    expect(response.ok, await response.text()).toBe(true);
    expect(await owner.actors()).toEqual([ALICE]);
  });
});

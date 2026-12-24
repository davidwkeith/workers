import { describe, expect, it } from "vitest";

import { ALICE, makeOwner, type Json } from "../test/owner.js";

/**
 * Like, boost and bookmark from a Mastodon app: `setInteraction` and `interactedWith`
 * through the real Durable Object, with stubbed peers.
 */

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const FOLLOWER = "https://c.friend.example/users/carol";

/** An owner with one follower, who holds a post by Alice. */
async function makeReader(post: Json = {}) {
  const owner = await makeOwner();
  await owner.sql(
    `INSERT INTO followers (actor, inbox, added_at, accepted_at)
       VALUES (?, ?, 1, 1)`,
    FOLLOWER,
    `${FOLLOWER}/in`,
  );
  const held = await owner.hold(ALICE, { content: "hi", ...post });
  const { backend } = owner;
  const act =
    (kind: "favourite" | "reblog" | "bookmark", active: boolean) =>
    (id = held.status) =>
      backend.setInteraction!(id, kind, active);
  return {
    ...owner,
    post: held,
    like: act("favourite", true),
    unlike: act("favourite", false),
    boost: act("reblog", true),
    unboost: act("reblog", false),
    bookmark: act("bookmark", true),
    unbookmark: act("bookmark", false),
    /** Every activity that left, after the lookups and the deliveries. */
    deliverAll: async () => [
      ...(await owner.deliver()),
      ...(await owner.deliver()),
    ],
  };
}

const inboxes = (sent: readonly { inbox: string }[]) =>
  sent.map(({ inbox }) => inbox).sort();

describe("like", () => {
  it("reaches the author alone, and shows after a reload", async () => {
    const owner = await makeReader();
    expect(await owner.like()).toMatchObject({
      id: owner.post.status,
      viewer: { favourited: true, reblogged: false },
      interactions: { favourites: 1 },
    });
    const sent = await owner.deliverAll();
    expect(sent).toMatchObject([
      {
        inbox: `${ALICE}/in`,
        activity: { type: "Like", actor: owner.me, object: owner.post.iri },
      },
    ]);
    // Nobody else can see it.
    expect(await owner.outbox()).toEqual([]);
    const { entries } = await owner.backend.timeline({ limit: 20 });
    expect(entries).toMatchObject([{ viewer: { favourited: true } }]);

    expect(await owner.unlike()).toMatchObject({
      viewer: { favourited: false },
      interactions: { favourites: 0 },
    });
    expect(await owner.deliverAll()).toMatchObject([
      {
        inbox: `${ALICE}/in`,
        activity: {
          type: "Undo",
          actor: owner.me,
          object: {
            id: sent[0]!.activity.id,
            type: "Like",
            object: owner.post.iri,
          },
        },
      },
    ]);
  });

  it("acts once for two presses, and sends nothing without a change", async () => {
    const owner = await makeReader();
    await owner.unlike();
    expect(await owner.deliverAll()).toEqual([]);
    await Promise.all([owner.like(), owner.like()]);
    expect(await owner.deliverAll()).toHaveLength(1);
    await Promise.all([owner.unlike(), owner.unlike()]);
    expect(await owner.deliverAll()).toHaveLength(1);
  });

  it("drops what still waits when the owner changes it", async () => {
    const owner = await makeReader();
    await owner.like();
    await owner.unlike();
    expect(await owner.deliverAll()).toMatchObject([
      { activity: { type: "Undo" } },
    ]);
    await owner.like();
    await owner.deliverAll();
    await owner.unlike();
    await owner.like();
    expect(await owner.deliverAll()).toMatchObject([
      { activity: { type: "Like" } },
    ]);
  });

  it("likes the owner's own post without a delivery", async () => {
    const owner = await makeReader();
    const own = await owner.backend.publishStatus!({ status: "mine" });
    if ("refused" in own) throw new Error(own.message);
    await owner.deliverAll();
    expect(await owner.like(own.id)).toMatchObject({
      interactions: { favourites: 1 },
    });
    expect(await owner.deliverAll()).toEqual([]);
  });

  it("answers the id that the app asked about, also for an edited post", async () => {
    const owner = await makeReader();
    const [row] = await owner.sql<{ json: string }>(`SELECT json FROM inbox`);
    await owner.sql(
      `INSERT INTO inbox (id, json, received_at, object_type)
         VALUES ('edit', json_set(?, '$.type', 'Update'), 1790000000001, 'Note')`,
      row!.json,
    );
    expect(await owner.like()).toMatchObject({ id: owner.post.status });
    const { entries } = await owner.backend.timeline({ limit: 20 });
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(await owner.unlike(entry.id)).toMatchObject({ id: entry.id });
      expect(await owner.like(entry.id)).toMatchObject({
        id: entry.id,
        viewer: { favourited: true },
      });
    }
  });

  it("answers null for a post that is not held", async () => {
    const owner = await makeReader();
    expect(await owner.like("12345678")).toBeNull();
    expect(await owner.like("nope")).toBeNull();
  });

  it("lists the liked posts, the latest like first, in pages", async () => {
    const owner = await makeReader();
    const second = await owner.hold(ALICE, { content: "two" });
    const third = await owner.hold(ALICE, { content: "three" });
    for (const { status } of [third, owner.post, second]) {
      await owner.like(status);
    }
    const list = async (query: Json = {}) => {
      const page = await owner.backend.interactedWith!("favourite", {
        limit: 2,
        ...query,
      });
      return { ...page, ids: page.entries.map(({ id }) => id) };
    };
    const first = await list();
    expect(first.ids).toEqual([second.status, owner.post.status]);
    const next = await list({ maxId: first.lastCursor });
    expect(next.ids).toEqual([third.status]);
    expect((await list({ minId: next.firstCursor })).ids).toEqual(first.ids);
    expect((await list({ maxId: next.lastCursor })).ids).toEqual([]);

    // A post that its author deleted is left out, and does not end the list.
    await owner.sql(`DELETE FROM inbox WHERE json LIKE '%"content":"two"%'`);
    const after = await list();
    expect(after.ids).toEqual([owner.post.status]);
    expect((await list({ maxId: after.lastCursor })).ids).toEqual([
      third.status,
    ]);
  });
});

describe("bookmark", () => {
  it("is kept for the owner, and sent to nobody", async () => {
    const owner = await makeReader();
    await Promise.all([owner.bookmark(), owner.bookmark()]);
    const { entries } = await owner.backend.timeline({ limit: 20 });
    expect(entries).toMatchObject([
      { viewer: { bookmarked: true, favourited: false } },
    ]);
    const list = () => owner.backend.interactedWith!("bookmark", { limit: 20 });
    expect((await list()).entries.map(({ id }) => id)).toEqual([
      owner.post.status,
    ]);
    const liked = await owner.backend.interactedWith!("favourite", {
      limit: 20,
    });
    expect(liked.entries).toEqual([]);

    expect(await owner.unbookmark()).toMatchObject({
      viewer: { bookmarked: false },
    });
    expect((await list()).entries).toEqual([]);
    expect(await owner.deliverAll()).toEqual([]);
    expect(await owner.outbox()).toEqual([]);
  });
});

describe("boost", () => {
  it("reaches the followers and the author, and can be taken back", async () => {
    const owner = await makeReader();
    const boost = await owner.boost();
    expect(boost).toMatchObject({
      source: 1,
      activity: {
        type: "Announce",
        object: owner.post.iri,
        to: [PUBLIC],
        cc: [owner.config.iris.followers, ALICE],
      },
      boost: {
        id: owner.post.status,
        authorIri: ALICE,
        viewer: { reblogged: true },
        interactions: { reblogs: 1 },
      },
    });
    const { id } = boost!.activity;
    const sent = await owner.deliverAll();
    expect(inboxes(sent)).toEqual([`${ALICE}/in`, `${FOLLOWER}/in`]);
    expect(await owner.outbox()).toHaveLength(1);

    expect(await owner.unboost()).toMatchObject({
      id: owner.post.status,
      viewer: { reblogged: false },
      interactions: { reblogs: 0 },
    });
    const undone = await owner.deliverAll();
    expect(inboxes(undone)).toEqual([`${ALICE}/in`, `${FOLLOWER}/in`]);
    for (const { activity } of undone) {
      expect(activity).toMatchObject({
        type: "Undo",
        object: { id, type: "Announce", object: owner.post.iri },
      });
    }
    expect(await owner.outbox()).toEqual([]);
  });

  it("acts once for two presses", async () => {
    const owner = await makeReader();
    const [a, b] = await Promise.all([owner.boost(), owner.boost()]);
    expect(b!.id).toBe(a!.id);
    expect(await owner.outbox()).toHaveLength(1);
    await Promise.all([owner.unboost(), owner.unboost()]);
    const sent = await owner.deliverAll();
    expect(sent.map(({ activity }) => activity.type)).toEqual(["Undo", "Undo"]);
  });

  it("shows on the owner's profile, and not among the posts of home", async () => {
    const owner = await makeReader();
    const boost = await owner.boost();
    const own = async (filter = {}) =>
      (await owner.backend.ownStatuses!({ limit: 20 }, filter)).entries.map(
        ({ id }) => id,
      );
    expect(await own()).toEqual([boost!.id]);
    expect(await own({ excludeReblogs: true })).toEqual([]);
    const home = await owner.backend.timeline({ limit: 20 });
    expect(home.entries.map(({ id }) => id)).toEqual([owner.post.status]);
    expect((await owner.backend.account()).counts.statuses).toBe(0);
  });

  it("boosts and unboosts the original from a boost of it", async () => {
    const owner = await makeReader();
    const boost = await owner.boost();
    await owner.deliverAll();
    expect(await owner.like(boost!.id)).toMatchObject({
      id: owner.post.status,
      viewer: { favourited: true },
    });
    expect(await owner.unboost(boost!.id)).toMatchObject({
      id: owner.post.status,
    });
    expect(await owner.outbox()).toEqual([]);
  });

  it.each([
    ["followers-only", { to: [`${ALICE}/followers`] }],
    ["direct", { to: ["https://client.example/users/kim"] }],
  ])("refuses a %s post, which would show it to others", async (_, to) => {
    const owner = await makeReader();
    // The addressing of the activity and of the post.
    await owner.sql(
      `UPDATE inbox SET json = json_set(json, '$.to', json(?1), '$.object.to', json(?1))`,
      JSON.stringify(to.to),
    );
    expect(await owner.boost()).toBeNull();
    expect(await owner.outbox()).toEqual([]);
    expect(await owner.like()).not.toBeNull();
  });

  it("boosts for the followers only when the app asks for that", async () => {
    const owner = await makeReader();
    const { id } = (await owner.backend.setInteraction!(
      owner.post.status,
      "reblog",
      true,
      { visibility: "private" },
    ))!.activity;
    const page = await owner.read(`${owner.config.iris.outbox}?page=1`);
    expect(await page.text()).not.toContain(id as string);
    const [sent] = await owner.deliverAll();
    expect(sent!.activity.to).toEqual([owner.config.iris.followers]);
  });

  it("goes away when the author deletes the post, and only then", async () => {
    const owner = await makeReader();
    await owner.boost();
    await owner.like();
    await owner.deliverAll();
    const left = () =>
      owner.sql<{ kind: string }>(`SELECT kind FROM client_interaction`);
    const receiveDelete = (actor: string) =>
      owner.receive({
        id: `${actor}/${crypto.randomUUID()}`,
        type: "Delete",
        actor,
        object: { id: owner.post.iri, type: "Tombstone" },
      });
    await receiveDelete(FOLLOWER);
    expect(await left()).toHaveLength(2);
    expect(await owner.outbox()).toHaveLength(1);
    await receiveDelete(ALICE);
    expect(await left()).toEqual([]);
    expect(await owner.outbox()).toEqual([]);
  });

  it("goes away with the owner's own post", async () => {
    const owner = await makeReader();
    const own = await owner.backend.publishStatus!({ status: "mine" });
    if ("refused" in own) throw new Error(own.message);
    await owner.boost(own.id);
    await owner.backend.deleteStatus!(own.id);
    expect((await owner.outbox()).map(({ type }) => type)).toEqual([
      "Create",
      "Delete",
    ]);
  });
});

import { describe, expect, it } from "vitest";

import {
  ALICE,
  NEW_ALICE as BOB,
  makeOwner,
  type Json,
} from "../test/owner.js";
import {
  judge,
  readPolicy,
  type NotificationSender,
} from "./notification-policy.js";

/**
 * The notification policy of a Mastodon app, and the requests of the accounts
 * that it keeps out of the list, through the real Durable Object.
 */

const CAROL = "https://c.friend.example/users/carol";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) =>
  new Date(Date.now() - days * DAY).toISOString();
const PAGE = { limit: 20 };

async function makeInbox() {
  const owner = await makeOwner();
  const { backend } = owner;
  const filter = backend.notificationFilter!;
  const published = await backend.publishStatus!({ status: "My post" });
  if ("refused" in published) throw new Error(published.message);
  const post = (published.activity.object as { id: string }).id;
  const receive = async (type: string, actor: string, fields: Json = {}) => {
    const id = `${actor}/${crypto.randomUUID()}`;
    const response = await owner.receive({
      id,
      type,
      actor,
      object: type === "Follow" ? owner.me : post,
      ...fields,
    });
    expect(response.ok, await response.text()).toBe(true);
  };
  /** The type and account of each entry in the list, newest first. */
  const list = async (query: Json = {}) =>
    (await backend.notifications({ ...PAGE, ...query })).entries.map(
      ({ activity }) => `${String(activity.type)} ${String(activity.actor)}`,
    );
  return {
    ...owner,
    filter,
    post,
    receive,
    like: (actor: string) => receive("Like", actor),
    mention: (actor: string, object: Json = {}, to: string[] = [PUBLIC]) =>
      receive("Create", actor, {
        to: [...to, owner.me],
        object: {
          id: `${actor}/${crypto.randomUUID()}`,
          type: "Note",
          content: "Hello",
          to: [...to, owner.me],
          tag: [{ type: "Mention", href: owner.me }],
          ...object,
        },
      }),
    list,
    unread: () => backend.unreadNotifications!({ limit: 100 }),
    /** The account and the count of each request, the latest first. */
    requests: async (query: Json = {}) =>
      (await filter.requests({ ...PAGE, ...query })).entries.map(
        ({ profile, count }) => [profile.actor, count],
      ),
    /** Keep the profile of an account, as when it was active here before. */
    know: (actor: string, published: string) =>
      owner.sql(
        `INSERT INTO actor_cache (actor, json, fetched_at) VALUES (?, ?, 1)`,
        actor,
        JSON.stringify({ id: actor, published }),
      ),
    /** Read the profiles that wait, as the alarm does. */
    readProfiles: async (docs: Record<string, Json> = {}) => {
      await owner.sql(`UPDATE actor_profile_queue SET next_at = 0`);
      await owner.deliver(202, docs);
    },
  };
}

describe("the notification policy", () => {
  it("shows everything until the owner changes it", async () => {
    const { filter, like, list } = await makeInbox();
    const accept = {
      notFollowing: "accept",
      notFollowers: "accept",
      newAccounts: "accept",
      privateMentions: "accept",
      limitedAccounts: "accept",
    };
    expect(await filter.policy()).toEqual({
      policy: accept,
      pendingRequests: 0,
      pendingNotifications: 0,
    });
    await like(ALICE);
    expect(await list()).toEqual([`Like ${ALICE}`]);

    await filter.setPolicy({ notFollowing: "filter" });
    const { policy } = await filter.setPolicy({ limitedAccounts: "drop" });
    expect(policy).toEqual({
      ...accept,
      notFollowing: "filter",
      limitedAccounts: "drop",
    });
    // It is for what arrives from now on.
    expect(await list()).toEqual([`Like ${ALICE}`]);
  });

  it("puts what it filters in a request, and nothing that it drops", async () => {
    const owner = await makeInbox();
    await owner.follow(ALICE);
    await owner.accept(ALICE);
    await owner.filter.setPolicy({ notFollowing: "filter" });
    await owner.like(ALICE);
    await owner.like(BOB);
    await owner.mention(BOB);
    await owner.receive("Follow", CAROL);
    expect(await owner.list()).toEqual([`Like ${ALICE}`]);
    expect(await owner.unread()).toBe(1);
    expect(await owner.requests()).toEqual([
      [CAROL, 1],
      [BOB, 2],
    ]);
    expect(await owner.filter.policy()).toMatchObject({
      pendingRequests: 2,
      pendingNotifications: 3,
    });

    await owner.filter.setPolicy({ notFollowing: "drop" });
    await owner.like(BOB);
    expect(await owner.requests()).toEqual([
      [CAROL, 1],
      [BOB, 2],
    ]);
    expect(await owner.list({ includeFiltered: true })).toEqual([
      `Follow ${CAROL}`,
      `Create ${BOB}`,
      `Like ${BOB}`,
      `Like ${ALICE}`,
    ]);
    expect(await owner.list({ includeFiltered: true, actor: BOB })).toEqual([
      `Create ${BOB}`,
      `Like ${BOB}`,
    ]);
    const groups = async (query: Json = {}) =>
      (
        await owner.backend.notificationGroups!({ ...PAGE, ...query })
      ).entries.map(({ count, latest }) => [latest.activity.type, count]);
    expect(await groups()).toEqual([["Like", 1]]);
    expect(await groups({ includeFiltered: true })).toEqual([
      ["Follow", 1],
      ["Create", 1],
      ["Like", 2],
    ]);
    // An app opens one by its id, also when it waits.
    const [entry] = (
      await owner.backend.notifications({ ...PAGE, includeFiltered: true })
    ).entries;
    expect(await owner.backend.notification!(entry!.id)).toEqual(entry);
  });

  it("leaves posts that are no notification alone", async () => {
    const owner = await makeInbox();
    await owner.follow(ALICE);
    await owner.accept(ALICE);
    await owner.filter.setPolicy({ notFollowers: "drop" });
    await owner.mention(ALICE, { tag: [], to: [PUBLIC] }, []);
    expect((await owner.backend.timeline(PAGE)).entries).toHaveLength(2);
    expect(await owner.requests()).toEqual([]);
  });

  it("counts a follower after three days", async () => {
    const owner = await makeInbox();
    await owner.filter.setPolicy({ notFollowers: "filter" });
    for (const [actor, days] of [
      [ALICE, 4],
      [BOB, 2],
    ] as const) {
      await owner.sql(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at)
           VALUES (?, ?, ?, 1)`,
        actor,
        `${actor}/in`,
        Date.now() - days * DAY,
      );
      await owner.like(actor);
    }
    await owner.like(CAROL);
    expect(await owner.list()).toEqual([`Like ${ALICE}`]);
    expect(await owner.requests()).toEqual([
      [CAROL, 1],
      [BOB, 1],
    ]);
  });

  it("goes by the age of an account, and waits for its profile", async () => {
    const owner = await makeInbox();
    await owner.filter.setPolicy({ newAccounts: "filter" });
    await owner.know(ALICE, daysAgo(31));
    await owner.like(ALICE);
    expect(await owner.list()).toEqual([`Like ${ALICE}`]);

    await owner.like(BOB);
    await owner.like(CAROL);
    // Nowhere yet: neither in the list nor in a request.
    expect(await owner.list({ includeFiltered: true })).toEqual([
      `Like ${ALICE}`,
    ]);
    expect(await owner.requests()).toEqual([]);
    await owner.readProfiles({
      [BOB]: { published: daysAgo(400) },
      [CAROL]: { published: daysAgo(1) },
    });
    expect(await owner.list()).toEqual([`Like ${BOB}`, `Like ${ALICE}`]);
    expect(await owner.requests()).toEqual([[CAROL, 1]]);

    await owner.filter.setPolicy({ newAccounts: "drop" });
    await owner.like(CAROL);
    expect(await owner.requests()).toEqual([[CAROL, 1]]);
  });

  it("takes an account whose profile cannot be read as new", async () => {
    const owner = await makeInbox();
    await owner.filter.setPolicy({ newAccounts: "filter" });
    await owner.like(BOB);
    await owner.sql(`UPDATE actor_profile_queue SET attempts = 2`);
    await owner.deliver();
    expect(await owner.requests()).toEqual([]);
    await owner.sql(`UPDATE actor_profile_queue SET attempts = 3`);
    await owner.deliver();
    expect(await owner.requests()).toEqual([[BOB, 1]]);
  });

  it("takes only a mention as a direct one", async () => {
    const owner = await makeInbox();
    await owner.filter.setPolicy({ privateMentions: "drop" });
    await owner.like(ALICE);
    await owner.receive("Follow", BOB);
    expect(await owner.list()).toEqual([`Follow ${BOB}`, `Like ${ALICE}`]);
  });

  it("keeps two changes that come at the same time", async () => {
    const { filter } = await makeInbox();
    await Promise.all([
      filter.setPolicy({ notFollowing: "filter" }),
      filter.setPolicy({ newAccounts: "drop" }),
    ]);
    expect((await filter.policy()).policy).toMatchObject({
      notFollowing: "filter",
      newAccounts: "drop",
    });
  });

  it("filters a direct mention, unless it answers a direct post", async () => {
    const owner = await makeInbox();
    await owner.filter.setPolicy({ privateMentions: "filter" });
    await owner.mention(ALICE);
    await owner.mention(ALICE, {}, [`${ALICE}/followers`]);
    expect(await owner.requests()).toEqual([]);
    await owner.mention(ALICE, {}, []);
    await owner.mention(ALICE, { inReplyTo: owner.post }, []);
    expect(await owner.requests()).toEqual([[ALICE, 2]]);

    const direct = `${owner.me}/direct`;
    await owner.sql(
      `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, 1)`,
      `${direct}/create`,
      JSON.stringify({
        type: "Create",
        to: [ALICE],
        object: { id: direct, type: "Note", to: [ALICE] },
      }),
    );
    const answer = `${ALICE}/answer`;
    await owner.mention(ALICE, { id: answer, inReplyTo: direct }, []);
    await owner.mention(ALICE, { inReplyTo: answer }, []);
    expect(await owner.requests()).toEqual([[ALICE, 2]]);
    // Someone else in the same thread.
    await owner.mention(BOB, { inReplyTo: answer }, []);
    expect(await owner.requests()).toEqual([
      [BOB, 1],
      [ALICE, 2],
    ]);
  });
});

describe("the requests of accounts", () => {
  it("keeps a filtered direct post out of the conversations until its account is accepted", async () => {
    const { backend, filter, mention } = await makeInbox();
    const authors = async () => [
      (await backend.conversations!.all(PAGE)).entries.map(({ participants }) =>
        participants.map(({ actor }) => actor),
      ),
      (await backend.conversations!.posts(PAGE)).entries.length,
    ];
    await filter.setPolicy({ privateMentions: "filter" });
    await mention(ALICE, {}, []);
    await filter.setPolicy({ privateMentions: "drop" });
    await mention(BOB, {}, []);
    expect(await authors()).toEqual([[], 0]);

    const { entries } = await filter.requests(PAGE);
    expect(entries.map(({ profile }) => profile.actor)).toEqual([ALICE]);
    await filter.answer(
      entries.map(({ id }) => id),
      "accept",
    );
    expect(await authors()).toEqual([[[ALICE]], 1]);
  });

  it("shows an accepted account now and from then on", async () => {
    const owner = await makeInbox();
    await owner.filter.setPolicy({ notFollowing: "filter" });
    await owner.like(ALICE);
    await owner.mention(ALICE);
    await owner.like(BOB);
    const [bob, alice] = (await owner.filter.requests(PAGE)).entries;
    expect(alice).toMatchObject({
      profile: { actor: ALICE },
      count: 2,
      post: { activity: { type: "Create", actor: ALICE } },
    });
    expect(alice!.firstAt).toBeLessThanOrEqual(alice!.lastAt);
    expect(bob).not.toHaveProperty("post");
    expect(await owner.filter.request(alice!.id)).toEqual(alice);

    expect(await owner.filter.answer([alice!.id, "999"], "accept")).toBe(1);
    expect(await owner.filter.request(alice!.id)).toBeNull();
    expect(await owner.requests()).toEqual([[BOB, 1]]);
    await owner.filter.setPolicy({ notFollowers: "drop" });
    await owner.like(ALICE);
    expect(await owner.list()).toEqual([
      `Like ${ALICE}`,
      `Create ${ALICE}`,
      `Like ${ALICE}`,
    ]);
  });

  it("keeps the id when the first notification is undone", async () => {
    const owner = await makeInbox();
    await owner.filter.setPolicy({ notFollowing: "filter" });
    const like = { id: `${ALICE}/like`, type: "Like", object: owner.post };
    await owner.receive("Like", ALICE, like);
    await owner.mention(ALICE);
    const [before] = (await owner.filter.requests(PAGE)).entries;
    await owner.receive("Undo", ALICE, { object: { ...like, actor: ALICE } });
    const [after] = (await owner.filter.requests(PAGE)).entries;
    expect(after).toMatchObject({ id: before!.id, count: 1 });
    expect(await owner.filter.answer([before!.id], "accept")).toBe(1);
    expect(await owner.list()).toEqual([`Create ${ALICE}`]);
  });

  it("forgets a dismissed request, until the account comes back", async () => {
    const owner = await makeInbox();
    await owner.filter.setPolicy({ notFollowing: "filter" });
    await owner.like(ALICE);
    await owner.like(BOB);
    const { entries } = await owner.filter.requests(PAGE);
    const ids = entries.map(({ id }) => id);
    expect(await owner.filter.answer(ids, "dismiss")).toBe(2);
    expect(await owner.filter.answer(ids, "dismiss")).toBe(0);
    expect(await owner.requests()).toEqual([]);
    expect(await owner.list({ includeFiltered: true })).toEqual([]);
    await owner.like(ALICE);
    expect(await owner.requests()).toEqual([[ALICE, 1]]);
    await owner.backend.clearNotifications!();
    expect(await owner.requests()).toEqual([]);
  });

  it("has none for a blocked account, and goes through them in pages", async () => {
    const owner = await makeInbox();
    await owner.filter.setPolicy({ notFollowing: "filter" });
    for (const actor of [ALICE, BOB, CAROL]) await owner.like(actor);
    const { entries, firstCursor, lastCursor } = await owner.filter.requests({
      limit: 2,
    });
    expect(entries.map(({ profile }) => profile.actor)).toEqual([CAROL, BOB]);
    expect([firstCursor, lastCursor]).toEqual(entries.map(({ id }) => id));
    expect(await owner.requests({ maxId: lastCursor })).toEqual([[ALICE, 1]]);
    expect(await owner.requests({ minId: lastCursor })).toEqual([[CAROL, 1]]);

    await owner.sql(
      `INSERT INTO blocked (actor, blocked_at) VALUES (?, 1)`,
      BOB,
    );
    expect(await owner.requests()).toEqual([
      [CAROL, 1],
      [ALICE, 1],
    ]);
    expect(await owner.filter.request(entries[1]!.id)).toBeNull();
    expect(await owner.filter.request("nothing")).toBeNull();
  });
});

describe("the timeline of a link", () => {
  it("has the public posts with that link", async () => {
    const { backend, hold } = await makeInbox();
    const link = "https://news.example/a?id=1&page=2";
    const anchor = (href: string) => ({
      content: `<p>Read <a class="u" href="${href}">this</a></p>`,
    });
    const { status: first } = await hold(
      ALICE,
      anchor("https://news.example/a?id=1&amp;page=2"),
    );
    await hold(ALICE, anchor("https://news.example/a?id=1&amp;page=3"));
    await hold(ALICE, { content: "https://news.example/a?id=1&page=2" });
    const { status: attached } = await hold(BOB, {
      attachment: [{ type: "Link", href: `${link}#top` }],
    });
    const mine = await backend.publishStatus!({ status: `Look: ${link}` });
    if ("refused" in mine) throw new Error(mine.message);
    const { entries } = await backend.publicTimeline!(PAGE, { link });
    expect(entries.map(({ id }) => id).sort()).toEqual(
      [first, attached, mine.id].sort(),
    );
    const accented = await hold(
      ALICE,
      anchor("https://News.example/caf%C3%A9"),
    );
    for (const same of [
      "https://news.example/café",
      "HTTPS://NEWS.example/caf%C3%A9",
    ]) {
      const found = await backend.publicTimeline!(PAGE, { link: same });
      expect(found.entries.map(({ id }) => id)).toEqual([accented.status]);
    }
    const other = { link: "https://news.example/b" };
    expect((await backend.publicTimeline!(PAGE, other)).entries).toEqual([]);
  });
});

describe("the decision about a notification", () => {
  const stranger: NotificationSender = {
    isFollowed: false,
    followerSince: null,
    createdAt: () => null,
    isPrivateMention: () => false,
  };
  it.each([
    [{ notFollowing: "filter", notFollowers: "drop" }, "drop"],
    [{ notFollowing: "filter", newAccounts: "drop" }, "hold"],
    [{ notFollowing: "drop", newAccounts: "drop" }, "drop"],
    [{ notFollowing: "filter", newAccounts: "filter" }, "filter"],
    [{ newAccounts: "filter" }, "hold"],
    [{ privateMentions: "drop", limitedAccounts: "drop" }, "accept"],
    [{ notFollowing: "nonsense" }, "accept"],
  ])("%j says %s for a stranger with no profile", (policy, decision) => {
    expect(judge(readPolicy(policy), stranger, Date.now())).toBe(decision);
  });
});

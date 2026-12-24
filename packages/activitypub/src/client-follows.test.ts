import type { BackendPageQuery } from "@dwk/mastodon-api";
import { beforeEach, describe, expect, it } from "vitest";

import {
  ALICE,
  NEW_ALICE as BOB,
  makeOwner,
  type Json,
} from "../test/owner.js";
import type { ActivityPubConfig } from "./config.js";

/**
 * The lists of followers and of followed accounts in a Mastodon app, the removal
 * of a follower, and the private notes, through the real Durable Object.
 */

const AS2 = "application/activity+json";
const HOST = "https://list.friend.example";
const CAROL = `${HOST}/users/carol`;
const FOLLOWERS = `${CAROL}/followers`;

let answers: Record<string, Json | (() => Response | Promise<Response>)>;
let requests: string[];

const peers = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const { url } = new Request(input as RequestInfo, init);
  requests.push(url);
  const answer = answers[url];
  if (!answer) return new Response("not found", { status: 404 });
  return typeof answer === "function"
    ? answer()
    : Response.json(answer, { headers: { "content-type": AS2 } });
}) as typeof fetch;

const person = (iri: string, extra: Json = {}): Json => ({
  id: iri,
  type: "Person",
  preferredUsername: `name-of-${iri.split("/").pop()}`,
  inbox: `${iri}/inbox`,
  followers: `${iri}/followers`,
  following: `${iri}/following`,
  ...extra,
});

const fan = (n: number) => `https://fans.example/users/${n}`;
const fans = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => fan(from + i));

/** A list of `pages`, as Mastodon and this package serve it. */
function serveList(address: string, pages: readonly (readonly unknown[])[]) {
  answers[address] = {
    id: address,
    type: "OrderedCollection",
    totalItems: pages.flat().length,
    first: `${address}?page=1`,
  };
  pages.forEach((orderedItems, i) => {
    answers[`${address}?page=${i + 1}`] = {
      id: `${address}?page=${i + 1}`,
      type: "OrderedCollectionPage",
      partOf: address,
      first: `${address}?page=1`,
      ...(i + 1 < pages.length ? { next: `${address}?page=${i + 2}` } : {}),
      orderedItems,
    };
  });
}

beforeEach(() => {
  answers = { [CAROL]: person(CAROL) };
  requests = [];
});

async function site(overrides: Partial<ActivityPubConfig> = {}) {
  const owner = await makeOwner({ fetch: peers, ...overrides });
  const list = async (
    actor?: string,
    query: Partial<BackendPageQuery> = {},
    kind: "followers" | "following" = "followers",
  ) => {
    requests = [];
    const page = await owner.backend.accountFollows!(
      kind,
      { limit: 40, ...query },
      actor,
    );
    return {
      ...page,
      actors: page.entries.map(({ profile }) => profile.actor),
      names: page.entries.map(({ profile }) => profile.preferredUsername),
    };
  };
  return {
    ...owner,
    list,
    addFollower: (actor: string, acceptedAt: number | null = 1) =>
      owner.sql(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at)
           VALUES (?, ?, 1, ?)`,
        actor,
        `${actor}/in`,
        acceptedAt,
      ),
    /** As after the time for which a list stands. */
    age: (minutes: number) =>
      owner.sql(
        `UPDATE remote_list SET read_at = read_at - ?`,
        minutes * 60_000,
      ),
  };
}

describe("the owner's own lists", () => {
  it("have who was accepted, the latest first, page by page", async () => {
    const owner = await site();
    await owner.addFollower(ALICE);
    await owner.addFollower(fan(1), null);
    await owner.addFollower(BOB);
    await owner.addFollower(CAROL);
    const first = await owner.list(undefined, { limit: 2 });
    expect(first.actors).toEqual([CAROL, BOB]);
    const second = await owner.list(undefined, {
      limit: 2,
      maxId: first.lastCursor,
    });
    expect(second.actors).toEqual([ALICE]);
    expect(
      (await owner.list(undefined, { maxId: second.lastCursor })).entries,
    ).toEqual([]);
    expect(
      (await owner.list(undefined, { minId: second.firstCursor })).actors,
    ).toEqual([CAROL, BOB]);

    await owner.follow(ALICE);
    await owner.follow(BOB);
    await owner.accept(BOB);
    expect((await owner.list(undefined, {}, "following")).actors).toEqual([
      BOB,
    ]);
    expect(requests).toEqual([]);
  });

  it("get a profile that is missing from the alarm", async () => {
    const owner = await site();
    await owner.addFollower(ALICE);
    expect((await owner.list()).names).toEqual([undefined]);
    await owner.sql(`UPDATE actor_profile_queue SET next_at = 0`);
    await owner.deliver(202, { [ALICE]: { preferredUsername: "alice" } });
    expect((await owner.list()).names).toEqual(["alice"]);
  });
});

describe("the lists of an account on another server", () => {
  it("show each account with its name, page by page", async () => {
    const owner = await site();
    serveList(FOLLOWERS, [fans(0, 12), fans(12, 24), fans(24, 30)]);
    for (const iri of fans(0, 30)) answers[iri] = person(iri);

    const first = await owner.list(CAROL);
    expect(first.actors).toEqual(fans(0, 20));
    expect(first.names).toEqual(fans(0, 20).map((_, i) => `name-of-${i}`));
    // Ice Cubes reads only digits.
    expect(first.lastCursor).toBe("20");
    // The account, its list, two pages, and the accounts on this page.
    expect(requests).toHaveLength(1 + 1 + 2 + 20);

    const second = await owner.list(CAROL, { maxId: first.lastCursor });
    expect(second.actors).toEqual(fans(20, 30));
    expect(second.lastCursor).toBeUndefined();
    expect([...requests].sort()).toEqual([
      ...fans(20, 30),
      `${FOLLOWERS}?page=3`,
    ]);

    // Both are kept, and the accounts open without their server.
    expect((await owner.list(CAROL)).names).toEqual(first.names);
    expect(requests).toEqual([]);
    expect(await owner.backend.actorProfile!(fan(3))).toMatchObject({
      preferredUsername: "name-of-3",
    });
  });

  it("read a list again after a while, and keep the old one when that fails", async () => {
    const owner = await site();
    serveList(FOLLOWERS, [[ALICE]]);
    expect((await owner.list(CAROL)).actors).toEqual([ALICE]);
    serveList(FOLLOWERS, [[BOB, ALICE]]);
    expect((await owner.list(CAROL)).actors).toEqual([ALICE]);
    await owner.age(11);
    expect((await owner.list(CAROL)).actors).toEqual([BOB, ALICE]);
    answers = {};
    await owner.age(11);
    expect((await owner.list(CAROL)).actors).toEqual([BOB, ALICE]);
  });

  it("keep the old list when only its first page does not answer", async () => {
    const owner = await site();
    serveList(FOLLOWERS, [[ALICE, BOB]]);
    await owner.list(CAROL);
    await owner.age(11);
    const { [`${FOLLOWERS}?page=1`]: page1 } = answers;
    delete answers[`${FOLLOWERS}?page=1`];
    expect((await owner.list(CAROL)).actors).toEqual([ALICE, BOB]);

    // With no list yet, nothing is kept, so that the next look tries again.
    const other = await site();
    const empty = await other.list(CAROL);
    expect(empty).toMatchObject({ entries: [] });
    expect(empty.lastCursor).toBeUndefined();
    answers[`${FOLLOWERS}?page=1`] = page1!;
    expect((await other.list(CAROL)).actors).toEqual([ALICE, BOB]);
  });

  it("find the names of the first accounts also after a later page", async () => {
    const owner = await site();
    serveList(FOLLOWERS, [fans(0, 30)]);
    for (const iri of fans(0, 30)) answers[iri] = person(iri);
    const later = await owner.list(CAROL, { maxId: "20" });
    expect(later.names).toEqual(
      fans(20, 30).map((_, i) => `name-of-${i + 20}`),
    );
    const first = await owner.list(CAROL);
    expect(first.names).toEqual(fans(0, 20).map((_, i) => `name-of-${i}`));
  });

  it("forget a profile that only a list needed", async () => {
    const owner = await site();
    const [stranger, opened, follower] = fans(0, 3) as [string, string, string];
    serveList(FOLLOWERS, [[stranger, opened, follower]]);
    for (const iri of fans(0, 3)) answers[iri] = person(iri);
    await owner.list(CAROL);
    const search = async (q: string) =>
      (
        await owner.backend.search!({
          q,
          accounts: { limit: 5, offset: 0, following: false, resolve: false },
        })
      ).accounts.map(({ actor }) => actor);
    expect(await search("name-of-0")).toEqual([]);

    await owner.backend.actorProfile!(opened);
    await owner.sql(`UPDATE actor_profile_queue SET next_at = 0`);
    await owner.deliver(202, { [opened]: { preferredUsername: "opened" } });
    await owner.addFollower(follower);
    expect(await search("opened")).toEqual([opened]);

    await owner.sql(
      `UPDATE actor_cache SET listed_at = listed_at - ?`,
      25 * 60 * 60_000,
    );
    serveList(`${CAROL}/following`, [[]]);
    await owner.list(CAROL, {}, "following");
    const kept = await owner.sql<{ actor: string }>(
      `SELECT actor FROM actor_cache ORDER BY actor`,
    );
    expect(kept.map(({ actor }) => actor)).toEqual([opened, follower, CAROL]);
  });

  it("ask for a profile that does not answer only once for each reading", async () => {
    const owner = await site();
    serveList(FOLLOWERS, [[ALICE, BOB]]);
    answers[BOB] = person(BOB);
    const page = await owner.list(CAROL);
    expect(page.actors).toEqual([ALICE, BOB]);
    expect(page.names).toEqual([undefined, "name-of-alice"]);
    expect(requests).toContain(ALICE);
    await owner.list(CAROL);
    expect(requests).toEqual([]);
  });

  it("mark the owner, and do not ask this site for it", async () => {
    const owner = await site();
    serveList(`${CAROL}/following`, [[owner.me, ALICE]]);
    const { entries } = await owner.list(CAROL, {}, "following");
    expect(entries).toEqual([
      { profile: { actor: owner.me }, isOwner: true },
      { profile: { actor: ALICE }, isOwner: false },
    ]);
    expect(requests).not.toContain(owner.me);
  });

  it("are empty when the server hides them or does not answer", async () => {
    const owner = await site();
    // As Mastodon does for an account that hides its network.
    answers[FOLLOWERS] = {
      id: FOLLOWERS,
      type: "OrderedCollection",
      totalItems: 24,
    };
    expect(await owner.list(CAROL)).toMatchObject({ entries: [] });
    answers[`${CAROL}/following`] = () => new Response(null, { status: 403 });
    expect(await owner.list(CAROL, {}, "following")).toMatchObject({
      entries: [],
    });
    expect(await owner.list("https://gone.example/users/x")).toMatchObject({
      entries: [],
    });
    expect(await owner.list("not an address")).toMatchObject({ entries: [] });
  });

  it("can have the members or the first page inside the collection", async () => {
    const owner = await site();
    answers[FOLLOWERS] = {
      id: FOLLOWERS,
      type: "Collection",
      items: [{ id: ALICE, type: "Person" }],
    };
    answers[`${CAROL}/following`] = {
      id: `${CAROL}/following`,
      type: "OrderedCollection",
      first: {
        type: "OrderedCollectionPage",
        orderedItems: [ALICE],
        next: `${CAROL}/following?cursor=abc`,
      },
    };
    answers[`${CAROL}/following?cursor=abc`] = {
      type: "OrderedCollectionPage",
      orderedItems: BOB,
    };
    expect((await owner.list(CAROL)).actors).toEqual([ALICE]);
    expect((await owner.list(CAROL, {}, "following")).actors).toEqual([
      ALICE,
      BOB,
    ]);
  });

  it("read nothing from another server than the account's", async () => {
    const owner = await site();
    const elsewhere = "https://other.example/list";
    serveList(elsewhere, [[ALICE]]);
    answers[CAROL] = person(CAROL, { followers: elsewhere });
    expect((await owner.list(CAROL)).entries).toEqual([]);
    expect(requests).toEqual([CAROL]);

    answers[`${CAROL}/following`] = {
      type: "OrderedCollection",
      orderedItems: [ALICE],
      next: elsewhere,
      first: elsewhere,
    };
    const page = await owner.list(CAROL, {}, "following");
    expect(page.actors).toEqual([ALICE]);
    expect(requests).not.toContain(elsewhere);
  });

  it("leave out what is not the address of an account", async () => {
    const owner = await site();
    serveList(FOLLOWERS, [
      [
        ALICE,
        ALICE,
        "http://a.example/users/plain",
        "https://127.0.0.1/users/local",
        `https://a.example/${"x".repeat(600)}`,
        "alice",
        7,
        null,
        {},
      ],
    ]);
    expect((await owner.list(CAROL)).actors).toEqual([ALICE]);
  });

  it("do not trust a profile that another server sends", async () => {
    const owner = await site();
    serveList(FOLLOWERS, [[ALICE, BOB]]);
    answers[ALICE] = person(BOB, { preferredUsername: "mallory" });
    answers[BOB] = { id: BOB, type: "Note", preferredUsername: "mallory" };
    expect((await owner.list(CAROL)).names).toEqual([undefined, undefined]);
  });

  it("read a few pages for one request, and end in a list without end", async () => {
    const owner = await site();
    serveList(
      FOLLOWERS,
      Array.from({ length: 9 }, (_, i) => [fan(i)]),
    );
    const first = await owner.list(CAROL);
    expect(first.actors).toEqual(fans(0, 4));
    const second = await owner.list(CAROL, { maxId: first.lastCursor });
    expect(second.actors).toEqual(fans(4, 9));
    expect(second.lastCursor).toBeUndefined();

    // Each page leads to another one that has nothing new.
    const looping = `${CAROL}/following`;
    answers[looping] = { type: "OrderedCollection", first: `${looping}?a` };
    answers[`${looping}?a`] = { orderedItems: [ALICE], next: `${looping}?b` };
    answers[`${looping}?b`] = { orderedItems: [ALICE], next: `${looping}?a` };
    const loop = await owner.list(CAROL, {}, "following");
    expect(loop.actors).toEqual([ALICE]);
    expect(loop.lastCursor).toBe("1");
    const end = await owner.list(CAROL, { maxId: "1" }, "following");
    expect(end).toMatchObject({ entries: [] });
    expect(end.lastCursor).toBeUndefined();
  });

  it("end for now when the server stops answering, and go on later", async () => {
    const owner = await site();
    serveList(FOLLOWERS, [fans(0, 20), fans(20, 25)]);
    const { [`${FOLLOWERS}?page=2`]: page2 } = answers;
    const first = await owner.list(CAROL);
    expect(first.lastCursor).toBe("20");
    delete answers[`${FOLLOWERS}?page=2`];
    const failed = await owner.list(CAROL, { maxId: "20" });
    expect(failed).toMatchObject({ entries: [] });
    expect(failed.lastCursor).toBeUndefined();
    // The first page still knows that there is more.
    expect((await owner.list(CAROL)).lastCursor).toBe("20");
    answers[`${FOLLOWERS}?page=2`] = page2!;
    expect((await owner.list(CAROL, { maxId: "20" })).actors).toEqual(
      fans(20, 25),
    );
  });

  it("forget a list after a day", async () => {
    const owner = await site();
    serveList(FOLLOWERS, [[ALICE]]);
    serveList(`${CAROL}/following`, [[BOB]]);
    await owner.list(CAROL);
    await owner.age(25 * 60);
    await owner.list(CAROL, {}, "following");
    expect(await owner.sql(`SELECT kind FROM remote_list`)).toEqual([
      { kind: "following" },
    ]);
  });
});

describe("removing a follower", () => {
  it("tells the account's server once, and sends no more posts", async () => {
    const owner = await site();
    await owner.addFollower(ALICE);
    await owner.addFollower(BOB);
    const [state] = await Promise.all([
      owner.backend.removeFollower!(ALICE),
      owner.backend.removeFollower!(ALICE),
    ]);
    expect(state).toMatchObject({ actor: ALICE, followedBy: false });
    expect(await owner.deliver()).toMatchObject([
      {
        inbox: `${ALICE}/in`,
        activity: {
          type: "Reject",
          actor: owner.me,
          to: [ALICE],
          object: { type: "Follow", actor: ALICE, object: owner.me },
        },
      },
    ]);
    // The outbox is public.
    expect(await owner.outbox()).toEqual([]);
    expect((await owner.list()).actors).toEqual([BOB]);

    await owner.backend.publishStatus!({
      status: "for followers",
      visibility: "private",
    });
    expect((await owner.deliver()).map(({ inbox }) => inbox)).toEqual([
      `${BOB}/in`,
    ]);
  });

  it("sends nothing for an account that is not a follower", async () => {
    const owner = await site();
    await owner.addFollower(BOB, null);
    for (const actor of [ALICE, BOB]) {
      expect(await owner.backend.removeFollower!(actor)).toMatchObject({
        followedBy: false,
      });
    }
    expect(await owner.deliver()).toEqual([]);
    // A request to follow has its own answer.
    expect(await owner.relationship(BOB)).toMatchObject({ requestedBy: true });
  });
});

describe("a private note", () => {
  it("shows in the relationship, and is sent to nobody", async () => {
    const owner = await site();
    const { setNote } = owner.backend;
    expect(await setNote!(ALICE, "met in Lisbon")).toMatchObject({
      actor: ALICE,
      note: "met in Lisbon",
    });
    await setNote!(ALICE, "met in Porto");
    expect(await owner.relationship(ALICE)).toMatchObject({
      note: "met in Porto",
    });
    expect(await owner.relationship(BOB)).toMatchObject({ note: "" });
    expect(await owner.deliver()).toEqual([]);
    expect(await owner.outbox()).toEqual([]);
    expect(await setNote!(ALICE, "")).toMatchObject({ note: "" });
    expect(await owner.sql(`SELECT * FROM account_note`)).toEqual([]);
  });

  it("is refused for the owner, and for what is no account", async () => {
    const owner = await site();
    for (const actor of [owner.me, "alice", "https://localhost/users/a"]) {
      expect(await owner.backend.setNote!(actor, "a")).toBeNull();
    }
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ALICE,
  NEW_ALICE as BOB,
  makeOwner,
  type Json,
} from "../test/owner.js";

/**
 * The accounts and hashtags on the owner's profile, from a Mastodon app through
 * the real Durable Object.
 */

const CAROL = "https://c.friend.example/users/carol";

async function makeAuthor() {
  const owner = await makeOwner();
  const { backend } = owner;
  const featured = backend.featured!;
  const post = async (status: string, options: Json = {}) => {
    const entry = await backend.publishStatus!({ status, ...options });
    if ("refused" in entry) throw new Error(entry.message);
    return entry.id;
  };
  return {
    ...owner,
    featured,
    post,
    befriend: async (actor: string) => {
      await owner.follow(actor);
      await owner.accept(actor);
    },
    accounts: async (query: Json = {}) =>
      (await featured.accounts({ limit: 20, ...query })).entries.map(
        ({ actor }) => actor,
      ),
    tags: async () =>
      (await featured.hashtags()).map(({ name, posts }) => [name, posts]),
    suggested: async () =>
      (await featured.suggestedHashtags()).map(({ name }) => name),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("featured accounts", () => {
  it("has only accounts that the owner follows, the latest first", async () => {
    const owner = await makeAuthor();
    const { featured, accounts } = owner;
    expect(await featured.setAccount(CAROL, true)).toBeNull();
    // Asked to follow, and not accepted yet.
    await owner.follow(ALICE);
    expect(await featured.setAccount(ALICE, true)).toBeNull();
    await owner.accept(ALICE);
    await owner.befriend(BOB);
    for (const actor of [ALICE, BOB, ALICE]) {
      expect(await featured.setAccount(actor, true)).toMatchObject({
        actor,
        following: true,
        endorsed: true,
      });
    }
    expect(await accounts()).toEqual([BOB, ALICE]);
    expect(await accounts({ limit: Infinity })).toEqual([BOB, ALICE]);
    const first = await featured.accounts({ limit: 1 });
    expect(first.entries).toMatchObject([{ actor: BOB }]);
    expect(await accounts({ maxId: first.lastCursor })).toEqual([ALICE]);
    expect(await owner.relationship(ALICE)).toMatchObject({ endorsed: true });

    for (const _press of [1, 2]) {
      expect(await featured.setAccount(BOB, false)).toMatchObject({
        endorsed: false,
      });
    }
    expect(await featured.setAccount(CAROL, false)).toMatchObject({
      actor: CAROL,
      endorsed: false,
    });
    expect(await accounts()).toEqual([ALICE]);
  });

  it("loses an account when the follow ends", async () => {
    const owner = await makeAuthor();
    const { featured, accounts, backend } = owner;
    for (const actor of [ALICE, BOB, CAROL]) {
      await owner.befriend(actor);
      await featured.setAccount(actor, true);
    }
    await owner.unfollow(ALICE);
    expect(await accounts()).toEqual([CAROL, BOB]);
    await backend.setBlocking!(BOB, true);
    expect(await accounts()).toEqual([CAROL]);
    await owner.receive({
      id: `${CAROL}/reject`,
      type: "Reject",
      actor: CAROL,
      object: { type: "Follow", actor: owner.me, object: CAROL },
    });
    expect(await accounts()).toEqual([]);
    // A new follow does not put it back.
    await owner.befriend(ALICE);
    expect(await accounts()).toEqual([]);
    expect(await owner.relationship(ALICE)).toMatchObject({ endorsed: false });
  });

  it("does not show the new address of an account that moved", async () => {
    const owner = await makeAuthor();
    await owner.befriend(ALICE);
    await owner.featured.setAccount(ALICE, true);
    await owner.receive({
      id: `${ALICE}/move`,
      type: "Move",
      actor: ALICE,
      object: ALICE,
      target: BOB,
    });
    await owner.deliver(202, { [BOB]: { alsoKnownAs: [ALICE] } });
    await owner.accept(BOB);
    expect(await owner.relationship(BOB)).toMatchObject({ following: true });
    expect(await owner.accounts()).toEqual([]);
    // The old id stands for the address that is followed now.
    expect(await owner.featured.setAccount(ALICE, true)).toMatchObject({
      endorsed: true,
    });
    expect(await owner.accounts()).toEqual([BOB]);
  });

  it("asks no other server when someone reads the list", async () => {
    const owner = await makeAuthor();
    await owner.befriend(ALICE);
    const queue = () => owner.sql(`SELECT actor FROM actor_profile_queue`);
    await owner.sql(`DELETE FROM actor_cache`);
    await owner.featured.setAccount(ALICE, true);
    expect(await queue()).toEqual([{ actor: ALICE }]);
    await owner.sql(`DELETE FROM actor_profile_queue`);
    expect(await owner.accounts()).toEqual([ALICE]);
    expect(await queue()).toEqual([]);
  });

  it("sends nothing, and puts nothing in the outbox", async () => {
    const owner = await makeAuthor();
    await owner.befriend(ALICE);
    await owner.deliver();
    const before = await owner.outbox();
    await owner.featured.setAccount(ALICE, true);
    await owner.featured.addHashtag("web");
    await owner.featured.removeHashtag({ name: "web" });
    await owner.featured.setAccount(ALICE, false);
    expect(await owner.deliver()).toEqual([]);
    expect(await owner.outbox()).toEqual(before);
  });
});

describe("featured hashtags", () => {
  it("counts the public posts of the owner, the most used first", async () => {
    const owner = await makeAuthor();
    const { featured, post, tags } = owner;
    await post("one #Fig");
    const gone = await post("two #web");
    await post("three #WEB #fig");
    for (const visibility of ["unlisted", "private"]) {
      await post(`${visibility} #web`, { visibility });
    }
    // Somebody else's post does not count.
    await owner.hold(ALICE, { tag: [{ type: "Hashtag", name: "#fig" }] });

    expect(await featured.addHashtag("nothing")).toEqual({
      id: "1",
      name: "nothing",
      posts: 0,
    });
    const web = await featured.addHashtag("Web");
    expect(web).toMatchObject({ id: "2", name: "Web", posts: 2 });
    expect((web as { lastPostAt: number }).lastPostAt).toBeGreaterThan(
      Date.now() - 60_000,
    );
    await post("four #fig");
    await featured.addHashtag("fig");
    expect(await tags()).toEqual([
      ["fig", 3],
      ["Web", 2],
      ["nothing", 0],
    ]);
    await owner.backend.deleteStatus!(gone);
    expect((await tags())[1]).toEqual(["Web", 1]);
  });

  it("counts again only after the owner's posts changed", async () => {
    const owner = await makeAuthor();
    const { featured, post, tags } = owner;
    await featured.addHashtag("web");
    await featured.addHashtag("fig");
    const first = await post("one #web #fig");
    const once = [
      ["web", 1],
      ["fig", 1],
    ];
    expect(await tags()).toEqual(once);
    // Behind the back of the object, to see that it does not read the posts again.
    const index = await owner.sql<Json>(`SELECT * FROM post_tag`);
    await owner.sql(`DELETE FROM post_tag`);
    expect(await tags()).toEqual(once);
    for (const { source, seq, tag, at } of index) {
      await owner.sql(
        `INSERT INTO post_tag (source, seq, tag, at) VALUES (?, ?, ?, ?)`,
        ...[source, seq, tag, at],
      );
    }
    await post("two #web");
    expect(await tags()).toEqual([
      ["web", 2],
      ["fig", 1],
    ]);
    await owner.backend.deleteStatus!(first);
    expect(await tags()).toEqual([
      ["web", 1],
      ["fig", 0],
    ]);
  });

  it("counts an edited post by the hashtags that it has now", async () => {
    const owner = await makeAuthor();
    const id = await owner.post("before #web");
    await owner.featured.addHashtag("web");
    await owner.featured.addHashtag("fig");
    await owner.backend.editStatus!(id, { status: "after #fig" });
    expect(await owner.tags()).toEqual([
      ["fig", 1],
      ["web", 0],
    ]);
  });

  it("has the posts of an account with a hashtag, and no boosts", async () => {
    const owner = await makeAuthor();
    const { backend, post } = owner;
    const texts = async (hashtag: string, author?: string) => {
      const query = { limit: 20 };
      const { entries } = await (author
        ? backend.accountStatuses!(author, query, { hashtag })
        : backend.ownStatuses!(query, { hashtag }));
      return entries.map(({ activity }) => (activity.object as Json).content);
    };
    await post("one #Fig");
    const edited = await post("two #web");
    await post("three #fig", { visibility: "private" });
    await backend.editStatus!(edited, { status: "now #fig" });
    const send = async (
      content: string,
      tag: string,
      { id = `${ALICE}/${content}`, type = "Create" } = {},
    ) => {
      const to = ["https://www.w3.org/ns/activitystreams#Public"];
      await owner.receive({
        id: `${id}/${type}`,
        type,
        actor: ALICE,
        to,
        object: {
          id,
          type: "Note",
          attributedTo: ALICE,
          to,
          content,
          tag: [{ type: "Hashtag", name: tag }],
        },
      });
      return id;
    };
    const object = await send("hers", "#FIG");
    await send("other", "#jam");
    await send("before", "#jam", { id: `${ALICE}/edited` });
    await send("after", "#tea", { id: `${ALICE}/edited`, type: "Update" });
    const held = await backend.accountStatuses!(ALICE, { limit: 20 });
    await backend.setInteraction!(held.entries.at(-1)!.id, "reblog", true);
    await owner.receive({
      id: `${ALICE}/boost`,
      type: "Announce",
      actor: ALICE,
      object,
    });

    const mine = await texts("fig");
    expect(mine).toHaveLength(3);
    expect(mine.map(String).join()).toContain("now #fig");
    expect(await texts("web")).toEqual([]);
    expect(await texts("fig", ALICE)).toEqual(["hers"]);
    expect(await texts("jam", ALICE)).toEqual(["other"]);
    expect(await texts("tea", ALICE)).toEqual(["after"]);
    expect(await texts("nothing", ALICE)).toEqual([]);
  });

  it("has each hashtag once, in any spelling", async () => {
    const { featured, backend, tags } = await makeAuthor();
    const cafe = await featured.addHashtag("Café");
    expect(await featured.addHashtag("CAFE")).toEqual(cafe);
    expect(await tags()).toEqual([["Café", 0]]);
    expect(await backend.hashtag!("cafe")).toMatchObject({ featuring: true });
    await backend.setHashtagFollowing!("cafe", true);
    expect(
      (await backend.followedHashtags!({ limit: 5 })).entries,
    ).toMatchObject([{ name: "cafe", featuring: true }]);
    expect(await featured.removeHashtag({ name: "cafe" })).toBe(true);
    expect(await featured.removeHashtag({ name: "cafe" })).toBe(false);
    expect(await backend.hashtag!("cafe")).toMatchObject({ featuring: false });
  });

  it("takes ten, and removes one by its id", async () => {
    const { featured, tags } = await makeAuthor();
    for (let n = 0; n < 10; n++) await featured.addHashtag(`tag${n}`);
    expect(await featured.addHashtag("more")).toEqual({
      refused: 422,
      message:
        "Validation failed: You have already featured the maximum number of hashtags",
    });
    expect(await featured.addHashtag("TAG3")).toMatchObject({ name: "tag3" });
    for (const id of ["", "x", "99", "4 "]) {
      expect(await featured.removeHashtag({ id }), id).toBe(false);
    }
    expect(await featured.removeHashtag({ id: "4" })).toBe(true);
    expect((await tags()).map(([name]) => name)).not.toContain("tag3");
    // An id does not come back.
    expect(await featured.addHashtag("more")).toMatchObject({ id: "11" });
  });

  it("suggests what more than one public post of the last year has", async () => {
    const owner = await makeAuthor();
    const { featured, post, suggested } = owner;
    for (const text of ["#fig #web", "#fig #web #once", "#Fig #jam", "#jam"]) {
      await post(text);
    }
    for (const n of [1, 2]) {
      await post(`${n} #secret`, { visibility: "private" });
    }
    await owner.hold(ALICE, { tag: [{ type: "Hashtag", name: "#once" }] });
    const names = await suggested();
    expect(names[0]!.toLowerCase()).toBe("fig");
    expect(new Set(names.slice(1))).toEqual(new Set(["web", "jam"]));
    await featured.addHashtag("web");
    await owner.backend.setHashtagFollowing!("jam", true);
    expect(await featured.suggestedHashtags()).toMatchObject([
      { following: false, featuring: false },
      { name: "jam", following: true },
    ]);
    vi.useFakeTimers({
      toFake: ["Date"],
      now: Date.now() + 366 * 24 * 60 * 60 * 1000,
    });
    expect(await suggested()).toEqual([]);
  });
});

it("keeps what is featured over a restart", async () => {
  const owner = await makeAuthor();
  await owner.befriend(ALICE);
  await owner.featured.setAccount(ALICE, true);
  await owner.featured.addHashtag("web");
  await owner.restart();
  expect(await owner.accounts()).toEqual([ALICE]);
  expect(await owner.tags()).toEqual([["web", 0]]);
});

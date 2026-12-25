import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendPublicFilter } from "@dwk/mastodon-api";

import {
  ALICE,
  NEW_ALICE as BOB,
  makeOwner,
  type Json,
} from "../test/owner.js";
import { INTERNAL_HEADERS } from "./config.js";
import { forwardedConfig } from "./handler.js";

/**
 * The public and hashtag timelines and the followed hashtags of a Mastodon app,
 * through the real Durable Object.
 */

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const hashtag = (name: string) => ({ type: "Hashtag", name: `#${name}` });

async function makeReader(config: Parameters<typeof makeOwner>[0] = {}) {
  const owner = await makeOwner(config);
  const { backend } = owner;
  const texts = async (
    filter: BackendPublicFilter = {},
    query: Json = {},
  ): Promise<unknown[]> =>
    (
      await backend.publicTimeline!({ limit: 20, ...query }, filter)
    ).entries.map(({ activity }) => (activity.object as Json).content);
  /** An activity about a post by `actor`, from its server. */
  const send = async (
    actor: string,
    content: string,
    { type = "Create", id = content, ...object }: Json = {},
    activity: Json = {},
  ) => {
    const response = await owner.receive({
      id: `${actor}/${String(id)}/${crypto.randomUUID()}`,
      type,
      actor,
      to: [PUBLIC],
      ...activity,
      object: {
        id: `${actor}/${String(id)}`,
        type: "Note",
        attributedTo: actor,
        to: activity.to ?? [PUBLIC],
        ...(activity.cc ? { cc: activity.cc } : {}),
        content,
        tag: [hashtag("Web")],
        ...object,
      },
    });
    expect(response.status).toBeLessThan(300);
  };
  return {
    ...owner,
    send,
    texts,
    tagged: (any: string, filter: BackendPublicFilter = {}, query: Json = {}) =>
      texts({ hashtags: { any: [any], all: [], none: [] }, ...filter }, query),
    post: async (status: string, options: Json = {}) => {
      const entry = await backend.publishStatus!({ status, ...options });
      if ("refused" in entry) throw new Error(entry.message);
      return entry;
    },
    /** An activity of the owner's, as the site sends it to the outbox. */
    publish: (activity: Json) =>
      owner.stub.fetch(
        new Request(owner.config.iris.outbox, {
          method: "POST",
          headers: {
            [INTERNAL_HEADERS.config]: JSON.stringify(
              forwardedConfig(owner.config),
            ),
            [INTERNAL_HEADERS.publish]: "1",
          },
          body: JSON.stringify(activity),
        }),
      ),
    index: () =>
      owner.sql<{ source: number; tag: string }>(
        `SELECT source, tag FROM post_tag ORDER BY source, seq, tag`,
      ),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the hashtag timeline", () => {
  it("has the public posts with the hashtag, also the owner's, newest first", async () => {
    const owner = await makeReader();
    await owner.send(ALICE, "one");
    await owner.send(ALICE, "other", { tag: [hashtag("fig")] });
    await owner.send(BOB, "none", { tag: undefined });
    await owner.post("mine #web");
    await owner.send(BOB, "two", { tag: [hashtag("fig"), hashtag("WEB")] });
    expect(new Set(await owner.tagged("web"))).toEqual(
      new Set(["one", "two", "<p>mine #web</p>"]),
    );
    expect(await owner.tagged("Fig")).toEqual(["two", "other"]);
    expect(await owner.tagged("nothing")).toEqual([]);
  });

  it("has no unlisted, followers-only or direct post", async () => {
    const owner = await makeReader();
    const followers = `${ALICE}/followers`;
    const audiences: Json[] = [
      { to: [followers], cc: [PUBLIC] },
      { to: [followers] },
      { to: [owner.me] },
      { to: [] },
    ];
    for (const [n, audience] of audiences.entries()) {
      await owner.send(ALICE, `a${n}`, {}, audience);
    }
    // A post whose two levels disagree is not public.
    await owner.send(ALICE, "mixed", { to: [followers] }, { to: [PUBLIC] });
    for (const visibility of ["unlisted", "private"]) {
      await owner.post(`${visibility} #web`, { visibility });
    }
    expect((await owner.index()).length).toBe(7);
    expect(await owner.tagged("web")).toEqual([]);
    expect(await owner.texts()).toEqual([]);
    expect((await owner.backend.hashtag!("web")).history[0]).toMatchObject({
      uses: 0,
      accounts: 0,
    });
  });

  it("selects by more hashtags, by origin and by media", async () => {
    const owner = await makeReader();
    await owner.send(ALICE, "web");
    await owner.send(ALICE, "web fig", {
      tag: [hashtag("web"), hashtag("fig")],
      attachment: [{ type: "Image", url: "https://a.friend.example/1.png" }],
    });
    await owner.send(ALICE, "fig", { tag: [hashtag("fig")] });
    await owner.post("mine #web");
    const select = async (any: string[], all: string[], none: string[]) =>
      new Set(await owner.texts({ hashtags: { any, all, none } }));
    const mine = "<p>mine #web</p>";
    expect(await select(["web", "FIG"], [], [])).toEqual(
      new Set(["web", "web fig", "fig", mine]),
    );
    expect(await select(["web"], ["Fig"], [])).toEqual(new Set(["web fig"]));
    expect(await select(["web"], [], ["Fig"])).toEqual(new Set(["web", mine]));
    expect(await owner.tagged("web", { origin: "local" })).toEqual([mine]);
    expect(await owner.tagged("web", { origin: "remote" })).toEqual([
      "web fig",
      "web",
    ]);
    expect(await owner.tagged("web", { onlyMedia: true })).toEqual(["web fig"]);
  });

  it("shows an edited post once, as it is now", async () => {
    const owner = await makeReader();
    await owner.send(ALICE, "before", { id: "1" });
    await owner.send(ALICE, "after", { id: "1", type: "Update" });
    await owner.send(BOB, "tagged", { id: "2" });
    await owner.send(BOB, "no tag", { id: "2", type: "Update", tag: [] });
    await owner.send(BOB, "open", { id: "3" });
    await owner.send(
      BOB,
      "closed",
      { id: "3", type: "Update" },
      { to: [`${BOB}/followers`] },
    );
    expect(await owner.tagged("web")).toEqual(["after"]);
  });

  it("shows the owner's edit, also when it leaves out who can read it", async () => {
    const owner = await makeReader();
    const { activity } = await owner.post("before #web");
    const { id } = activity.object as Json;
    const update = await owner.publish({
      type: "Update",
      object: { id, type: "Note", content: "after", tag: [hashtag("web")] },
    });
    expect(update.status).toBe(201);
    const { entries } = await owner.backend.publicTimeline!({ limit: 20 });
    expect(
      entries.map((entry) => (entry.activity.object as Json).content),
    ).toEqual(["after"]);
    // An app shows who can see a post from this.
    expect((entries[0]!.activity.object as Json).to).toContain(PUBLIC);
    expect(await owner.tagged("web")).toEqual(["after"]);
  });

  it("drops a deleted post, and its hashtags from the index", async () => {
    const owner = await makeReader();
    await owner.send(ALICE, "gone", { id: "1" });
    const mine = await owner.post("mine #web");
    await owner.receive({
      id: `${ALICE}/delete`,
      type: "Delete",
      actor: ALICE,
      object: `${ALICE}/1`,
    });
    await owner.backend.deleteStatus!(mine.id);
    expect(await owner.tagged("web")).toEqual([]);
    expect(await owner.texts()).toEqual([]);
    expect((await owner.index()).filter(({ source }) => source === 0)).toEqual(
      [],
    );
  });

  it("does not show a post that claims another server's id", async () => {
    const owner = await makeReader();
    await owner.send(BOB, "real", { id: "1" });
    await owner.receive({
      id: `${BOB}/forgery`,
      type: "Create",
      actor: BOB,
      to: [PUBLIC],
      object: {
        id: `${ALICE}/1`,
        type: "Note",
        to: [PUBLIC],
        content: "not Alice",
        tag: [hashtag("web")],
      },
    });
    expect(await owner.tagged("web")).toEqual(["real"]);
  });

  it("leaves out blocked and muted accounts", async () => {
    const owner = await makeReader();
    await owner.send(ALICE, "alice");
    await owner.send(BOB, "bob");
    await owner.backend.setMuting!(ALICE, true);
    expect(await owner.tagged("web")).toEqual(["bob"]);
    expect((await owner.backend.hashtag!("web")).history[0]?.uses).toBe(1);
    await owner.backend.setBlocking!(BOB, true);
    expect(await owner.tagged("web")).toEqual([]);
  });

  it("shows a relayed post as its author's, once its origin confirmed it", async () => {
    const owner = await makeReader();
    const group = "https://group.example/c/web";
    await owner.send(ALICE, "relayed");
    await owner.sql(
      `UPDATE inbox SET relayed_by = ?, verify_state = 'pending'`,
      group,
    );
    expect(await owner.tagged("web")).toEqual([]);
    await owner.sql(`UPDATE inbox SET verify_state = 'verified'`);
    const { entries } = await owner.backend.publicTimeline!({ limit: 20 });
    expect(entries).toMatchObject([
      { relayedBy: null, activity: { actor: ALICE } },
    ]);
  });

  it("keeps a confirmed post while a relayed edit of it is in doubt", async () => {
    const group = "https://group.example/c/web";
    const relay = async (verifyRelayedObjects: "tiered" | "off") => {
      const owner = await makeReader({ verifyRelayedObjects });
      await owner.sql(
        `INSERT INTO following (actor, state, added_at, actor_type)
           VALUES (?, 'accepted', 1, 'Group')`,
        group,
      );
      await owner.send(ALICE, "first", { id: "1" });
      const response = await owner.receive({
        id: `${group}/announce`,
        type: "Announce",
        actor: group,
        to: [PUBLIC],
        object: {
          id: `${ALICE}/1/update`,
          type: "Update",
          actor: ALICE,
          to: [PUBLIC],
          object: {
            id: `${ALICE}/1`,
            type: "Note",
            attributedTo: ALICE,
            to: [PUBLIC],
            content: "edited",
            tag: [hashtag("web")],
          },
        },
      });
      expect(response.status).toBeLessThan(300);
      return owner;
    };
    const owner = await relay("tiered");
    expect(await owner.tagged("web")).toEqual(["first"]);
    expect(await owner.texts()).toEqual(["first"]);
    expect((await owner.backend.hashtag!("web")).history[0]?.uses).toBe(1);
    await owner.sql(
      `UPDATE inbox SET verify_state = 'verified' WHERE relayed_by = ?`,
      group,
    );
    expect(await owner.tagged("web")).toEqual(["edited"]);
    // Without the check, the owner trusts the group, and the row stays pending.
    const trusting = await relay("off");
    expect(await trusting.tagged("web")).toEqual(["edited"]);
    expect((await trusting.backend.hashtag!("web")).history[0]?.uses).toBe(1);
  });

  it("pages through posts of the owner and of others", async () => {
    const owner = await makeReader();
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 24), toFake: ["Date"] });
    for (let n = 0; n < 6; n += 1) {
      vi.setSystemTime(Date.UTC(2026, 11, 24, 0, n));
      await (n % 2 ? owner.post(`${n} #web`) : owner.send(ALICE, String(n)));
    }
    const web = { hashtags: { any: ["web"], all: [], none: [] } };
    const seen: string[] = [];
    let maxId: string | undefined;
    for (let page = 0; page < 4; page += 1) {
      const { entries } = await owner.backend.publicTimeline!(
        { limit: 2, ...(maxId ? { maxId } : {}) },
        web,
      );
      seen.push(
        ...entries.map(({ activity }) =>
          String((activity.object as Json).content).replace(/\D/g, ""),
        ),
      );
      maxId = entries.at(-1)?.id ?? maxId;
    }
    expect(seen).toEqual(["5", "4", "3", "2", "1", "0"]);
  });

  it("finds an old post behind many newer rows", async () => {
    const owner = await makeReader();
    await owner.send(ALICE, "old");
    await owner.sql(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
      INSERT INTO inbox (id, json, received_at)
        SELECT 'x' || i, json_object('type', 'Create', 'actor', '${BOB}',
          'object', json_object('id', '${BOB}/' || i, 'type', 'Note')),
          (SELECT MAX(received_at) FROM inbox) + i FROM n`);
    expect(await owner.tagged("web", {}, { limit: 1 })).toEqual(["old"]);
  });
});

describe("the public timeline", () => {
  it("has the public posts without boosts and replies to others", async () => {
    const owner = await makeReader();
    await owner.send(ALICE, "post", { id: "1", tag: undefined });
    await owner.send(ALICE, "thread", { inReplyTo: `${ALICE}/1` });
    await owner.send(BOB, "reply", { inReplyTo: `${ALICE}/1` });
    await owner.receive({
      id: `${BOB}/boost`,
      type: "Announce",
      actor: BOB,
      to: [PUBLIC],
      object: `${ALICE}/1`,
    });
    await owner.post("mine");
    expect(new Set(await owner.texts({ excludeReplies: true }))).toEqual(
      new Set(["post", "thread", "<p>mine</p>"]),
    );
    expect(
      await owner.texts({ excludeReplies: true, origin: "local" }),
    ).toEqual(["<p>mine</p>"]);
    expect(new Set(await owner.texts({ origin: "remote" }))).toEqual(
      new Set(["post", "thread", "reply"]),
    );
  });

  it("leaves the owner's boosts out of the local posts", async () => {
    const owner = await makeReader();
    const { status } = await owner.hold(ALICE, { content: "held" });
    await owner.backend.setInteraction!(status, "reblog", true);
    expect(await owner.texts({ origin: "local" })).toEqual([]);
    expect(await owner.texts()).toEqual(["held"]);
  });
});

describe("the index of hashtags", () => {
  it("gets the posts that an older version stored, once", async () => {
    const owner = await makeReader();
    await owner.send(ALICE, "held");
    await owner.post("mine #web #fig");
    const index = await owner.index();
    expect(index).toEqual([
      { source: 0, tag: "web" },
      { source: 1, tag: "fig" },
      { source: 1, tag: "web" },
    ]);
    await owner.sql(`DELETE FROM post_tag`);
    await owner.restart();
    expect(await owner.index()).toEqual([]);
    await owner.sql(`DELETE FROM kv WHERE k = 'hashtagsIndexed'`);
    await owner.restart();
    expect(await owner.index()).toEqual(index);
    expect((await owner.tagged("web")).length).toBe(2);
  });

  it("goes through a large inbox in parts", async () => {
    const owner = await makeReader();
    await owner.sql(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 450)
      INSERT INTO inbox (id, json, received_at)
        SELECT 'x' || i, json_object('type', 'Create', 'object', json_object(
          'tag', json_object('type', 'Hashtag', 'name', '#t' || i))), i FROM n`);
    await owner.sql(`DELETE FROM kv WHERE k = 'hashtagsIndexed'`);
    await owner.restart();
    expect(await owner.index()).toHaveLength(450);
  });
});

describe("followed hashtags", () => {
  it("are kept by any spelling, and sent to nobody", async () => {
    const owner = await makeReader();
    const { backend } = owner;
    expect(await backend.hashtag!("Web")).toMatchObject({
      name: "Web",
      following: false,
    });
    for (const name of ["Web", "WEB"]) {
      expect(await backend.setHashtagFollowing!(name, true)).toMatchObject({
        name: "Web",
        following: true,
      });
    }
    expect((await backend.hashtag!("web")).following).toBe(true);
    for (let n = 0; n < 2; n += 1) {
      expect(await backend.setHashtagFollowing!("web", false)).toMatchObject({
        name: "web",
        following: false,
      });
    }
    expect(await owner.outbox()).toEqual([]);
    expect(await owner.deliver()).toEqual([]);
  });

  it("are a list in pages, the latest first", async () => {
    const { backend } = await makeReader();
    for (const name of ["a", "b", "c"]) {
      await backend.setHashtagFollowing!(name, true);
    }
    const first = await backend.followedHashtags!({ limit: 2 });
    expect(first.entries.map(({ name }) => name)).toEqual(["c", "b"]);
    const next = await backend.followedHashtags!({
      limit: 2,
      maxId: first.lastCursor,
    });
    expect(next.entries).toMatchObject([{ name: "a", following: true }]);
    const previous = await backend.followedHashtags!({
      limit: 2,
      minId: next.firstCursor,
    });
    expect(previous.entries.map(({ name }) => name)).toEqual(["c", "b"]);
  });

  it("tell how many posts and accounts used them in each of 7 days", async () => {
    const owner = await makeReader();
    const day = (n: number) => Date.UTC(2026, 11, n, 12);
    vi.useFakeTimers({ now: day(10), toFake: ["Date"] });
    await owner.send(ALICE, "too old");
    vi.setSystemTime(day(18));
    await owner.send(ALICE, "first day");
    vi.setSystemTime(day(24));
    await owner.send(ALICE, "one", { id: "1" });
    await owner.send(ALICE, "one, edited", { id: "1", type: "Update" });
    await owner.send(ALICE, "two");
    await owner.send(BOB, "three");
    await owner.post("mine #web");
    const { history } = await owner.backend.hashtag!("web");
    expect(history).toHaveLength(7);
    expect(history[0]).toEqual({
      day: Date.UTC(2026, 11, 24) / 1000,
      uses: 4,
      accounts: 3,
    });
    expect(history[6]).toEqual({
      day: Date.UTC(2026, 11, 18) / 1000,
      uses: 1,
      accounts: 1,
    });
    expect(history.slice(1, 6).every(({ uses }) => uses === 0)).toBe(true);
  });
});

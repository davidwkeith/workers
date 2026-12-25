import { describe, expect, it, vi } from "vitest";

import type {
  BackendEditInput,
  BackendEntry,
  BackendPublishInput,
} from "@dwk/mastodon-api";

import {
  ALICE,
  NEW_ALICE as BOB,
  makeOwner,
  type Json,
} from "../test/owner.js";
import { INTERNAL_HEADERS } from "./config.js";
import { forwardedConfig } from "./handler.js";

/**
 * An edit from a Mastodon app: `editStatus`, `statusSource` and `statusHistory`
 * through the real Durable Object, with stubbed peers. And which posts an app
 * cannot change or delete.
 */

const FOLLOWER = "https://c.friend.example/users/carol";
const PAGE = "https://client.example/posts/hello";
const REFUSED = {
  refused: 422,
  message: expect.stringContaining("did not come from an app") as string,
};

type Owner = Awaited<ReturnType<typeof makeOwner>>;

/** An owner with one follower, who knows the profiles of Alice and Bob. */
async function makePoster(fetchImpl?: typeof fetch) {
  const owner = await makeOwner(fetchImpl ? { fetch: fetchImpl } : {});
  await owner.sql(
    `INSERT INTO followers (actor, inbox, added_at, accepted_at)
       VALUES (?, ?, 1, 1)`,
    FOLLOWER,
    `${FOLLOWER}/in`,
  );
  for (const [iri, name] of [
    [ALICE, "Alice"],
    [BOB, "Bob"],
    [FOLLOWER, "Carol"],
  ]) {
    await owner.sql(
      `INSERT INTO actor_cache (actor, json, fetched_at) VALUES (?, ?, ?)`,
      iri,
      JSON.stringify({ id: iri, preferredUsername: name }),
      Date.now(),
    );
  }
  return owner;
}

/** Publish from an app, and let everyone get the post. */
async function publish(
  owner: Owner,
  input: BackendPublishInput,
): Promise<BackendEntry> {
  const entry = await owner.backend.publishStatus!(input);
  if ("refused" in entry) throw new Error(entry.message);
  await deliverAll(owner);
  return entry;
}

async function edit(
  owner: Owner,
  { id }: BackendEntry,
  input: BackendEditInput,
): Promise<BackendEntry> {
  const entry = await owner.backend.editStatus!(id, input);
  if (!entry || "refused" in entry) throw new Error(entry?.message ?? "404");
  return entry;
}

/** Publish as the site does, and answer the id of the post in an app. */
async function publishFromSite(owner: Owner, post: Json): Promise<string> {
  const response = await owner.stub.fetch(
    new Request(`${owner.me}/publish`, {
      method: "POST",
      headers: {
        [INTERNAL_HEADERS.config]: JSON.stringify(
          forwardedConfig(owner.config),
        ),
        [INTERNAL_HEADERS.publish]: "1",
      },
      body: JSON.stringify({ kind: "note", ...post }),
    }),
  );
  expect(response.status).toBe(201);
  await deliverAll(owner);
  const { entries } = await owner.backend.ownStatuses!({ limit: 1 });
  return entries[0]!.id;
}

/** Every activity that left, after the lookups and the deliveries. */
async function deliverAll(owner: Owner) {
  return [...(await owner.deliver()), ...(await owner.deliver())];
}

const inboxes = (sent: readonly { inbox: string }[]) =>
  sent.map(({ inbox }) => inbox).sort();
const objectOf = (entry: BackendEntry) =>
  (entry.activity as Json).object as Json;

describe("an edit", () => {
  it("sends the new text to everyone who got the post", async () => {
    const owner = await makePoster();
    const first = await publish(owner, {
      status: "helo @alice@a.friend.example",
    });
    const entry = await edit(owner, first, {
      status: "hello @alice@a.friend.example",
    });
    expect(entry.id).toBe(first.id);
    const { id, published, to, cc } = objectOf(first);
    expect(objectOf(entry)).toMatchObject({ id, published, to, cc });

    const sent = await deliverAll(owner);
    expect(inboxes(sent)).toEqual([`${ALICE}/in`, `${FOLLOWER}/in`]);
    for (const { activity } of sent) {
      expect(activity).toMatchObject({ type: "Update", to, cc });
      expect(activity.object).toMatchObject({
        id,
        type: "Note",
        content: expect.stringContaining("<p>hello ") as string,
        published,
        updated: expect.any(String) as string,
      });
    }
    // Also for a server that asks for the post later.
    const read = await owner.read(id as string);
    expect(((await read.json()) as Json).content).toContain("<p>hello ");
  });

  it("stays one post in the app, at its place", async () => {
    const owner = await makePoster();
    const first = await publish(owner, { status: "one" });
    const second = await publish(owner, { status: "two" });
    await owner.sql(`UPDATE outbox SET published_at = published_at - 1000 * (
      SELECT COUNT(*) FROM outbox o WHERE o.seq >= outbox.seq)`);
    const { entries: before } = await owner.backend.timeline({ limit: 20 });
    await edit(owner, before[1]!, { status: "one, corrected" });

    for (const { entries } of [
      await owner.backend.timeline({ limit: 20 }),
      await owner.backend.ownStatuses!({ limit: 20 }),
    ]) {
      expect(
        entries.map((entry) => [entry.id, objectOf(entry).content]),
      ).toEqual([
        [before[0]!.id, "<p>two</p>"],
        [before[1]!.id, "<p>one, corrected</p>"],
      ]);
    }
    const found = await owner.backend.search!({
      q: "corrected",
      statuses: { limit: 5, offset: 0 },
    });
    expect(found.statuses.map(({ id }) => id)).toEqual([before[1]!.id]);
    expect((await owner.backend.account()).counts.statuses).toBe(2);
    expect(first.id).not.toBe(second.id);
  });

  it("has its new hashtags in the hashtag timelines, also after an upgrade", async () => {
    const owner = await makePoster();
    const first = await publish(owner, { status: "a #cats #dogs" });
    await publish(owner, { status: "b #dogs" });
    await edit(owner, first, { status: "a #dogs #birds" });
    const tagged = async (tag: string) =>
      (
        await owner.backend.publicTimeline!(
          { limit: 20 },
          { hashtags: { any: [tag], all: [], none: [] } },
        )
      ).entries.map(({ id }) => id);
    const check = async () => {
      expect(await tagged("cats")).toEqual([]);
      expect(await tagged("dogs")).toHaveLength(2);
      expect(await tagged("birds")).toEqual([first.id]);
    };
    await check();
    // An older version had the hashtags of the edit under a row of its own.
    await owner.sql(`DELETE FROM post_tag`);
    await owner.sql(`INSERT INTO post_tag (source, seq, tag, at)
                       VALUES (1, 1, 'cats', 1), (1, 3, 'birds', 1)`);
    await owner.sql(`UPDATE kv SET v = '1' WHERE k = 'hashtagsIndexed'`);
    // The posts of others are not read again.
    await owner.hold(BOB, { tag: [{ type: "Hashtag", name: "#birds" }] });
    await owner.restart();
    await check();
  });

  it("takes away what it leaves out, also on other servers", async () => {
    const owner = await makePoster();
    const picture = {
      url: "https://client.example/api/v1/media/files/a.jpg",
      mediaType: "image/jpeg",
      width: 10,
      height: 10,
    };
    const first = await publish(owner, {
      status: "#cats",
      spoilerText: "Cats",
      sensitive: true,
      pictures: [picture],
    });
    await edit(owner, first, { status: "dogs" });
    const [sent] = await deliverAll(owner);
    const gone = {
      content: "<p>dogs</p>",
      summary: null,
      sensitive: false,
      attachment: [],
      tag: [],
    };
    expect(sent?.activity.object).toMatchObject(gone);
    const read = await owner.read(objectOf(first).id as string);
    expect(await read.json()).toMatchObject(gone);
  });

  it("sends nothing when nothing changes, or for a second press", async () => {
    const owner = await makePoster();
    const first = await publish(owner, { status: "same", spoilerText: "cw" });
    await edit(owner, first, { status: "same", spoilerText: "cw" });
    expect(await owner.outbox()).toHaveLength(1);
    const input = { status: "other", spoilerText: "cw" };
    const [a, b] = await Promise.all([
      edit(owner, first, input),
      edit(owner, first, input),
    ]);
    expect(objectOf(a)).toEqual(objectOf(b));
    expect(await owner.outbox()).toHaveLength(2);
    expect(await deliverAll(owner)).toHaveLength(1);
  });

  it("replaces an older edit that still waits to be sent", async () => {
    const owner = await makePoster();
    const first = await publish(owner, { status: "one" });
    await edit(owner, first, { status: "two" });
    await edit(owner, first, { status: "three" });
    expect(await deliverAll(owner)).toMatchObject([
      { activity: { type: "Update", object: { content: "<p>three</p>" } } },
    ]);
  });

  it("puts the new text into a post that still waits for a server", async () => {
    const owner = await makePoster();
    const first = await owner.backend.publishStatus!({
      status: "old #x @alice@a.friend.example",
      spoilerText: "cw",
    });
    if ("refused" in first) throw new Error(first.message);
    // Carol's server is down, and the inbox of Alice is not known yet.
    await owner.sql(`UPDATE delivery SET attempts = 1`);
    await edit(owner, first, { status: "new @alice@a.friend.example" });
    const sent = await deliverAll(owner);
    expect(
      sent.map(({ inbox, activity }) => [inbox, activity.type]).sort(),
    ).toEqual([
      [`${ALICE}/in`, "Create"],
      [`${ALICE}/in`, "Update"],
      [`${FOLLOWER}/in`, "Create"],
      [`${FOLLOWER}/in`, "Update"],
    ]);
    for (const { activity } of sent) {
      expect(activity.object).toMatchObject({
        content: expect.stringContaining("<p>new ") as string,
        summary: null,
      });
    }
  });

  it("keeps the thread, and tells the author of the parent", async () => {
    const owner = await makePoster();
    const parent = await owner.hold(BOB);
    const reply = await publish(owner, {
      status: "I agre",
      inReplyToId: parent.status,
    });
    const entry = await edit(owner, reply, { status: "I agree" });
    expect(entry.inReplyTo?.id).toBe(parent.status);
    expect(objectOf(entry)).toMatchObject({ inReplyTo: parent.iri });
    expect(inboxes(await deliverAll(owner))).toEqual([
      `${BOB}/in`,
      `${FOLLOWER}/in`,
    ]);
  });

  it("does not change a deleted post, one of someone else, or a follow", async () => {
    const owner = await makePoster();
    const entry = await publish(owner, { status: "bye" });
    await owner.backend.deleteStatus!(entry.id);
    const { status } = await owner.hold(BOB);
    const before = (await owner.outbox()).length;
    for (const id of [entry.id, status, "nope"]) {
      expect(await owner.backend.editStatus!(id, { status: "x" })).toBeNull();
      expect(await owner.backend.statusSource!(id)).toBeNull();
    }
    expect(await owner.outbox()).toHaveLength(before);
  });
});

describe("who sees an edited post", () => {
  it("adds an account that an open post names now, and its delete too", async () => {
    const owner = await makePoster();
    const first = await publish(owner, { status: "hi" });
    const entry = await edit(owner, first, {
      status: "hi @alice@a.friend.example",
    });
    expect(objectOf(entry).cc).toEqual([owner.config.iris.followers, ALICE]);
    expect(inboxes(await deliverAll(owner))).toEqual([
      `${ALICE}/in`,
      `${FOLLOWER}/in`,
    ]);
    // Taken out of the text again, Alice still has the post, so gets the news.
    await edit(owner, first, { status: "hi all" });
    expect(inboxes(await deliverAll(owner))).toContain(`${ALICE}/in`);
    await owner.backend.deleteStatus!(first.id);
    expect(inboxes(await deliverAll(owner))).toEqual([
      `${ALICE}/in`,
      `${FOLLOWER}/in`,
    ]);
  });

  it.each(["private", "direct"] as const)(
    "refuses to show a %s post to someone new",
    async (visibility) => {
      const owner = await makePoster();
      const first = await publish(owner, {
        status: "@alice@a.friend.example secret",
        visibility,
      });
      expect(
        await owner.backend.editStatus!(first.id, {
          status: "@alice@a.friend.example @bob@b.friend.example secret",
        }),
      ).toMatchObject({
        refused: 422,
        message: expect.stringContaining("@bob@b.friend.example") as string,
      });
      expect(await deliverAll(owner)).toEqual([]);

      await edit(owner, first, {
        status: "@alice@a.friend.example a secret",
      });
      expect(inboxes(await deliverAll(owner))).toEqual(
        visibility === "direct"
          ? [`${ALICE}/in`]
          : [`${ALICE}/in`, `${FOLLOWER}/in`],
      );
      // Neither the post nor the edit is there for anyone who asks.
      const page = await owner.read(`${owner.config.iris.outbox}?page=1`);
      expect(await page.text()).not.toContain("secret");
    },
  );

  it("lets a post for the followers name a follower", async () => {
    const owner = await makePoster();
    const first = await publish(owner, { status: "x", visibility: "private" });
    await edit(owner, first, { status: "x @carol@c.friend.example" });
    expect(inboxes(await deliverAll(owner))).toEqual([`${FOLLOWER}/in`]);
  });

  it("refuses a handle in a private post that cannot be found", async () => {
    const lookup = async () => new Response(null, { status: 404 });
    const owner = await makePoster(lookup as unknown as typeof fetch);
    const first = await publish(owner, { status: "x", visibility: "private" });
    expect(
      await owner.backend.editStatus!(first.id, {
        status: "x @gone@d.friend.example",
      }),
    ).toMatchObject({
      refused: 422,
      message: expect.stringContaining("was not found") as string,
    });
  });

  it("keeps a mention while the server of the account does not answer", async () => {
    const down = async () => new Response(null, { status: 503 });
    const owner = await makePoster(down as unknown as typeof fetch);
    const first = await publish(owner, {
      status: "@alice@a.friend.example secret",
      visibility: "direct",
    });
    await owner.sql(`DELETE FROM actor_cache`);
    const entry = await edit(owner, first, {
      status: "@alice@a.friend.example a secret",
    });
    expect(objectOf(entry).tag).toEqual(objectOf(first).tag);
  });
});

describe("a post from the site", () => {
  it.each([
    ["with a page", { content: "<p>hello</p>", url: PAGE }],
    ["without one", { content: "<p>hello</p>" }],
    ["with a title", { kind: "article", name: "Hello", content: "<p>x</p>" }],
  ])("cannot be changed or deleted in an app: one %s", async (_name, post) => {
    const lookup = vi.fn(async () => new Response(null, { status: 404 }));
    const owner = await makePoster(lookup as unknown as typeof fetch);
    const id = await publishFromSite(owner, post);
    const { backend } = owner;
    expect(
      await backend.editStatus!(id, { status: "x @new@d.friend.example" }),
    ).toMatchObject(REFUSED);
    expect(await backend.deleteStatus!(id)).toMatchObject(REFUSED);
    expect(await backend.statusSource!(id)).toMatchObject(REFUSED);
    // No other server hears of it, not even to look up a handle.
    expect(lookup).not.toHaveBeenCalled();
    expect(await deliverAll(owner)).toEqual([]);
    expect(await owner.outbox()).toHaveLength(1);
    expect(await backend.entry(id)).not.toBeNull();
  });

  it("shows an edit that the site made once, with its new text", async () => {
    const owner = await makePoster();
    const id = await publishFromSite(owner, { content: "<p>old</p>" });
    const [create] = await owner.outbox();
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
          type: "Update",
          object: { ...(create!.object as Json), content: "<p>new</p>" },
        }),
      }),
    );
    expect(response.status).toBe(201);
    const { entries } = await owner.backend.timeline({ limit: 20 });
    expect(entries).toMatchObject([
      {
        id,
        activity: {
          object: {
            content: "<p>new</p>",
            updated: expect.any(String) as string,
          },
        },
      },
    ]);
    expect(await owner.backend.deleteStatus!(id)).toMatchObject(REFUSED);
  });

  it("is told from an app post in an outbox from before the record", async () => {
    const owner = await makePoster();
    const fromApp = await publish(owner, {
      status:
        'Hi @alice@a.friend.example <3 "x"\n\nsee https://e.example/?a&b\nbye',
      spoilerText: "a & b",
    });
    const fromSite = await publishFromSite(owner, {
      content: "<p>hello</p>",
      url: PAGE,
    });
    await owner.sql(`ALTER TABLE outbox DROP COLUMN app_text`);
    await owner.restart();
    expect(await owner.backend.statusSource!(fromApp.id)).toEqual({
      text: 'Hi @alice@a.friend.example <3 "x"\n\nsee https://e.example/?a&b\nbye',
      spoilerText: "a & b",
    });
    expect(await owner.backend.deleteStatus!(fromSite)).toMatchObject(REFUSED);
    // Only once: what the site publishes later is not taken for an app post.
    const later = await publishFromSite(owner, { content: "<p>later</p>" });
    await owner.restart();
    expect(await owner.backend.deleteStatus!(later)).toMatchObject(REFUSED);
    expect(await owner.backend.deleteStatus!(fromApp.id)).toMatchObject({
      id: fromApp.id,
    });
  });
});

describe("the source of a post", () => {
  it("is the text as the owner typed it, after an edit too", async () => {
    const owner = await makePoster();
    const typed = "a  b #x\n\n\nhttps://e.example/ <b>";
    const first = await publish(owner, { status: typed, spoilerText: "<cw>" });
    expect(await owner.backend.statusSource!(first.id)).toEqual({
      text: typed,
      spoilerText: "<cw>",
    });
    await edit(owner, first, { status: `${typed}!` });
    expect(await owner.backend.statusSource!(first.id)).toEqual({
      text: `${typed}!`,
      spoilerText: "",
    });
  });
});

describe("the history of a post", () => {
  const texts = (versions: readonly BackendEntry[] | null) =>
    versions?.map((version) => objectOf(version).content);

  it("has each version of the owner's post, oldest first", async () => {
    const owner = await makePoster();
    const first = await publish(owner, { status: "one" });
    expect(texts(await owner.backend.statusHistory!(first.id))).toEqual([
      "<p>one</p>",
    ]);
    await edit(owner, first, { status: "two" });
    await edit(owner, first, { status: "three" });
    expect(texts(await owner.backend.statusHistory!(first.id))).toEqual([
      "<p>one</p>",
      "<p>two</p>",
      "<p>three</p>",
    ]);
    expect(await owner.backend.statusHistory!("nope")).toBeNull();
  });

  it("has the held versions of someone else's post, and only theirs", async () => {
    const owner = await makePoster();
    const held = await owner.hold(BOB, { content: "one" });
    const update = (actor: string, content: string) =>
      owner.sql(
        `INSERT INTO inbox (id, json, received_at, object_type, type)
           VALUES (?, ?, 2, 'Note', 'Update')`,
        `${actor}/${crypto.randomUUID()}`,
        JSON.stringify({
          type: "Update",
          actor,
          object: { id: held.iri, type: "Note", content },
        }),
      );
    await update(BOB, "two");
    await update(ALICE, "forged");
    // Such as an `Update` with new votes.
    await update(BOB, "two");
    expect(texts(await owner.backend.statusHistory!(held.status))).toEqual([
      "one",
      "two",
    ]);
  });
});

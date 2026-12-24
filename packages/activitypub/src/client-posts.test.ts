import { describe, expect, it, vi } from "vitest";

import type { BackendEntry, BackendPublishInput } from "@dwk/mastodon-api";

import {
  ALICE,
  NEW_ALICE as BOB,
  makeOwner,
  type Json,
} from "../test/owner.js";
import { publishOnce } from "./mastodon-api.js";

/**
 * Posts, replies and deletes from a Mastodon app: `publishStatus` and
 * `deleteStatus` through the real Durable Object, with stubbed peers.
 */

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const FOLLOWER = "https://c.friend.example/users/carol";

type Owner = Awaited<ReturnType<typeof makeOwner>>;

/** An owner with one follower, who knows Alice's profile. */
async function makePoster(fetchImpl?: typeof fetch) {
  const owner = await makeOwner(fetchImpl ? { fetch: fetchImpl } : {});
  await owner.sql(
    `INSERT INTO followers (actor, inbox, added_at, accepted_at)
       VALUES (?, ?, 1, 1)`,
    FOLLOWER,
    `${FOLLOWER}/in`,
  );
  await owner.sql(
    `INSERT INTO actor_cache (actor, json, fetched_at) VALUES (?, ?, ?)`,
    ALICE,
    JSON.stringify({ id: ALICE, preferredUsername: "Alice" }),
    Date.now(),
  );
  return owner;
}

async function publish(
  { backend }: Owner,
  input: BackendPublishInput,
): Promise<BackendEntry> {
  const entry = await backend.publishStatus!(input);
  if ("refused" in entry) throw new Error(entry.message);
  return entry;
}

/** Every activity that left, after the lookups and the deliveries. */
async function deliverAll(owner: Owner) {
  return [...(await owner.deliver()), ...(await owner.deliver())];
}

const inboxes = (sent: readonly { inbox: string }[]) =>
  sent.map(({ inbox }) => inbox).sort();

describe("who gets a post", () => {
  it.each([
    ["public", [PUBLIC], ["followers", ALICE], [ALICE, FOLLOWER]],
    ["unlisted", ["followers"], [PUBLIC, ALICE], [ALICE, FOLLOWER]],
    ["private", ["followers"], [ALICE], [ALICE, FOLLOWER]],
    ["direct", [ALICE], [], [ALICE]],
  ] as const)(
    "addresses and delivers a %s post",
    async (visibility, to, cc, receivers) => {
      const owner = await makePoster();
      const { followers } = owner.config.iris;
      const named = (values: readonly string[]) =>
        values.map((value) => (value === "followers" ? followers : value));
      const entry = await publish(owner, {
        status: "hi @alice@a.friend.example",
        visibility,
      });
      const activity = entry.activity as Json;
      expect(activity).toMatchObject({ to: named(to), cc: named(cc) });
      expect(activity.object).toMatchObject({
        to: named(to),
        cc: named(cc),
        tag: [
          { type: "Mention", href: ALICE, name: "@alice@a.friend.example" },
        ],
      });

      const sent = await deliverAll(owner);
      expect(inboxes(sent)).toEqual(receivers.map((iri) => `${iri}/in`));
      for (const { activity: copy } of sent) {
        expect(copy.id).toBe(activity.id);
      }
      // Only a post for the public is there for anyone who asks.
      const isOpen = visibility === "public" || visibility === "unlisted";
      const page = await owner.read(`${owner.config.iris.outbox}?page=1`);
      expect((await page.text()).includes(activity.id as string)).toBe(isOpen);
      for (const iri of [activity.id, (activity.object as Json).id]) {
        const read = await owner.read(iri as string);
        expect(read.status).toBe(isOpen ? 200 : 404);
      }
      // The owner still sees it in the app.
      expect(await owner.backend.entry(entry.id)).toMatchObject({
        id: entry.id,
      });
    },
  );

  it.each([
    ["the followers", (followers: string) => [followers], [FOLLOWER]],
    ["one account", () => [ALICE], [ALICE]],
  ])(
    "keeps a raw post for %s private, as one from an app",
    async (_label, to, receivers) => {
      const owner = await makePoster();
      const { iris } = owner.config;
      const object = {
        id: `${iris.outbox}/raw/object`,
        type: "Note",
        content: "for a few",
      };
      await publishOnce(owner.config, owner.actors, {
        type: "Create",
        to: to(iris.followers),
        audience: "https://lemmy.example/c/birds",
        object,
      });
      expect(inboxes(await deliverAll(owner))).toEqual(
        receivers.map((iri) => `${iri}/in`),
      );
      const [activity] = await owner.outbox();
      for (const iri of [
        `${iris.outbox}?page=1`,
        object.id,
        activity!.id as string,
      ]) {
        const read = await owner.read(iri);
        expect(await read.text()).not.toContain("for a few");
      }
    },
  );

  it("keeps a raw post to `as:Public` public", async () => {
    const owner = await makePoster();
    await publishOnce(owner.config, owner.actors, {
      type: "Create",
      to: ["as:Public"],
      object: { type: "Note", content: "for all" },
    });
    expect(inboxes(await deliverAll(owner))).toEqual([`${FOLLOWER}/in`]);
    const page = await owner.read(`${owner.config.iris.outbox}?page=1`);
    expect(await page.text()).toContain("for all");
  });

  it("sends a public post without a mention to the followers only", async () => {
    const owner = await makePoster();
    await publish(owner, { status: "hello" });
    expect(inboxes(await deliverAll(owner))).toEqual([`${FOLLOWER}/in`]);
  });

  it("asks the server of a handle that is not known", async () => {
    const lookup = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toContain("b.friend.example/.well-known/webfinger");
      return Response.json({
        subject: "acct:alice@b.friend.example",
        links: [{ rel: "self", type: "application/activity+json", href: BOB }],
      });
    });
    const owner = await makePoster(lookup as unknown as typeof fetch);
    await publish(owner, {
      status: "@alice@b.friend.example hi",
      visibility: "direct",
    });
    expect(inboxes(await deliverAll(owner))).toEqual([`${BOB}/in`]);
  });

  it.each([
    ["private", "hi @gone@b.friend.example", "was not found"],
    ["direct", "hi @gone@b.friend.example", "was not found"],
    ["direct", "a note to nobody", "Mention who gets"],
  ] as const)(
    "refuses a %s post that a named account would not get: %s",
    async (visibility, status, message) => {
      const lookup = async () => new Response(null, { status: 404 });
      const owner = await makePoster(lookup as unknown as typeof fetch);
      expect(
        await owner.backend.publishStatus!({ status, visibility }),
      ).toMatchObject({
        refused: 422,
        message: expect.stringContaining(message) as string,
      });
      expect(await owner.outbox()).toEqual([]);
    },
  );
});

describe("a reply", () => {
  it("names the post, and reaches its author without a mention", async () => {
    const owner = await makePoster();
    const parent = await owner.hold(BOB);
    const entry = await publish(owner, {
      status: "I agree",
      inReplyToId: parent.status,
    });
    expect((entry.activity as Json).object).toMatchObject({
      inReplyTo: parent.iri,
    });
    const sent = await deliverAll(owner);
    expect(inboxes(sent)).toEqual([`${BOB}/in`, `${FOLLOWER}/in`]);
    const thread = await owner.backend.context!(entry.id);
    expect(thread!.ancestors.map(({ id }) => id)).toEqual([parent.status]);
  });

  it("answers the owner's own post without a delivery to the owner", async () => {
    const owner = await makePoster();
    const first = await publish(owner, { status: "one" });
    await publish(owner, { status: "two", inReplyToId: first.id });
    expect(inboxes(await deliverAll(owner))).toEqual([
      `${FOLLOWER}/in`,
      `${FOLLOWER}/in`,
    ]);
  });

  it("refuses a reply to a post that is not held", async () => {
    const owner = await makePoster();
    expect(
      await owner.backend.publishStatus!({
        status: "hi",
        inReplyToId: "12345678",
      }),
    ).toMatchObject({ refused: 404 });
    expect(await owner.outbox()).toEqual([]);
  });
});

describe("two presses", () => {
  it("publishes the same text one time, together or soon after", async () => {
    const owner = await makePoster();
    const input = { status: "hello" };
    const [a, b] = await Promise.all([
      publish(owner, input),
      publish(owner, input),
    ]);
    const c = await publish(owner, input);
    expect([b.id, c.id]).toEqual([a.id, a.id]);
    expect(await owner.outbox()).toHaveLength(1);
    expect(await deliverAll(owner)).toHaveLength(1);

    await publish(owner, { status: "hello", visibility: "unlisted" });
    expect(await owner.outbox()).toHaveLength(2);
    // The same words later are a new post.
    await owner.sql(`UPDATE client_post SET until = 1`);
    expect((await publish(owner, input)).id).not.toBe(a.id);
  });

  it("goes by the Idempotency-Key when the app sends one", async () => {
    const owner = await makePoster();
    const first = await publish(owner, { status: "a", idempotencyKey: "k1" });
    const retry = await publish(owner, { status: "a", idempotencyKey: "k1" });
    const other = await publish(owner, { status: "a", idempotencyKey: "k2" });
    expect(retry.id).toBe(first.id);
    expect(other.id).not.toBe(first.id);
    expect(await owner.outbox()).toHaveLength(2);
  });
});

describe("delete", () => {
  it("tells everyone who got the post, and hides it from the app", async () => {
    const owner = await makePoster();
    const entry = await publish(owner, {
      status: "oops @alice@a.friend.example",
    });
    await deliverAll(owner);
    const object = ((entry.activity as Json).object as Json).id;

    const [first, second] = await Promise.all([
      owner.backend.deleteStatus!(entry.id),
      owner.backend.deleteStatus!(entry.id),
    ]);
    expect([first?.id, second]).toEqual([entry.id, null]);
    const sent = await deliverAll(owner);
    expect(inboxes(sent)).toEqual([`${ALICE}/in`, `${FOLLOWER}/in`]);
    expect(sent[0]!.activity).toMatchObject({
      type: "Delete",
      object: { id: object, type: "Tombstone" },
    });
    expect(await owner.backend.entry(entry.id)).toBeNull();
    expect((await owner.backend.timeline({ limit: 20 })).entries).toEqual([]);
  });

  it("takes the text out of the public outbox, and the post out of the count", async () => {
    const owner = await makePoster();
    const entry = await publish(owner, { status: "regretted text" });
    await publish(owner, { status: "another" });
    await owner.follow();
    expect((await owner.backend.account()).counts.statuses).toBe(2);
    await owner.backend.deleteStatus!(entry.id);
    expect((await owner.backend.account()).counts.statuses).toBe(1);
    const { outbox } = owner.config.iris;
    const page = (await (await owner.read(`${outbox}?page=1`)).json()) as {
      orderedItems: Json[];
      totalItems: number;
    };
    expect(JSON.stringify(page)).not.toContain("regretted text");
    expect(page.orderedItems.map(({ type }) => type)).toEqual([
      "Delete",
      "Follow",
      "Create",
    ]);
    expect(page.totalItems).toBe(3);
    const object = ((entry.activity as Json).object as Json).id as string;
    expect((await owner.read(object)).status).toBe(410);
  });

  it("keeps the delete of a direct post out of the public outbox", async () => {
    const owner = await makePoster();
    const entry = await publish(owner, {
      status: "@alice@a.friend.example secret",
      visibility: "direct",
    });
    await deliverAll(owner);
    await owner.backend.deleteStatus!(entry.id);
    expect(inboxes(await deliverAll(owner))).toEqual([`${ALICE}/in`]);
    const page = await owner.read(`${owner.config.iris.outbox}?page=1`);
    expect(await page.text()).not.toContain("Tombstone");
  });

  it("stops a post that still waits to be sent", async () => {
    const owner = await makePoster();
    const entry = await publish(owner, { status: "oops" });
    await owner.backend.deleteStatus!(entry.id);
    expect(await deliverAll(owner)).toMatchObject([
      { activity: { type: "Delete" } },
    ]);
  });

  it("lets the owner post the same text again at once", async () => {
    const owner = await makePoster();
    const first = await publish(owner, { status: "hello" });
    await owner.backend.deleteStatus!(first.id);
    const again = await publish(owner, { status: "hello" });
    expect(again.id).not.toBe(first.id);
    expect(await owner.backend.entry(again.id)).not.toBeNull();
  });

  it("does not delete the post of someone else, or a follow", async () => {
    const owner = await makePoster();
    const { status } = await owner.hold(BOB);
    expect(await owner.backend.deleteStatus!(status)).toBeNull();
    expect(await owner.backend.deleteStatus!("nope")).toBeNull();
    expect(await owner.outbox()).toEqual([]);
  });
});

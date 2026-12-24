import { describe, expect, it } from "vitest";

import { ALICE, makeOwner, type Json } from "../test/owner.js";
import { publishOnce } from "./mastodon-api.js";

/**
 * A post for named readers that the owner publishes as raw ActivityPub (`POST
 * <actor>/outbox`), through the real Durable Object, with stubbed peers.
 */

const FOLLOWER = "https://c.friend.example/users/carol";
const COMMUNITY = "https://lemmy.example/c/birds";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";

async function makePublisher() {
  const owner = await makeOwner();
  await owner.sql(
    `INSERT INTO followers (actor, inbox, added_at, accepted_at)
       VALUES (?, ?, 1, 1)`,
    FOLLOWER,
    `${FOLLOWER}/in`,
  );
  const { iris } = owner.config;
  return {
    ...owner,
    iris,
    object: { id: `${iris.outbox}/raw/object`, type: "Note", content: "words" },
    publish: (activity: Json) =>
      publishOnce(owner.config, owner.actors, activity),
    /** The inboxes that got something, after the lookups and deliveries. */
    receivers: async () =>
      [...(await owner.deliver()), ...(await owner.deliver())]
        .map(({ inbox }) => inbox.replace(/\/in$/, ""))
        .sort(),
    /** The types that anyone can read in the outbox collection. */
    listed: async () => {
      const page = await owner.read(`${iris.outbox}?page=1`);
      const { orderedItems } = (await page.json()) as { orderedItems: Json[] };
      return orderedItems.map(({ type }) => type);
    },
  };
}

describe("a raw post for named readers", () => {
  it.each([
    ["the followers", { to: ["followers"] }, [FOLLOWER]],
    ["one account", { to: [ALICE] }, [ALICE]],
    ["an account as an object", { to: { type: "Person", id: ALICE } }, [ALICE]],
    ["a community by name", { to: [COMMUNITY] }, [COMMUNITY]],
  ])("reaches %s only, and is not public", async (_label, { to }, expected) => {
    const owner = await makePublisher();
    await owner.publish({
      type: "Create",
      to: Array.isArray(to)
        ? to.map((iri) => (iri === "followers" ? owner.iris.followers : iri))
        : to,
      audience: COMMUNITY,
      object: owner.object,
    });
    expect(await owner.receivers()).toEqual(expected);
    expect(await owner.listed()).toEqual([]);
    const [activity] = await owner.outbox();
    for (const iri of [owner.object.id, activity!.id as string]) {
      expect((await owner.read(iri)).status).toBe(404);
    }
  });

  it("reads the addressing of a bare object", async () => {
    const owner = await makePublisher();
    await owner.publish({ ...owner.object, to: [ALICE] });
    expect(await owner.receivers()).toEqual([ALICE]);
    expect(await owner.listed()).toEqual([]);
  });

  it.each(["Update", "Delete"])(
    "keeps its readers for an %s without addressing",
    async (type) => {
      const owner = await makePublisher();
      const create = { type: "Create", to: [ALICE], object: owner.object };
      await owner.publish(create);
      await owner.receivers();
      await owner.publish({ type, object: owner.object });
      await owner.publish({ type, to: [ALICE], object: owner.object });
      expect(await owner.receivers()).toEqual([ALICE, ALICE]);
      expect(await owner.listed()).toEqual([]);
    },
  );

  it("refuses addressing that names nobody", async () => {
    const owner = await makePublisher();
    await expect(
      owner.publish({
        type: "Create",
        to: [{ type: "Person", name: "Alice" }],
        object: owner.object,
      }),
    ).rejects.toThrow("400");
    expect(await owner.outbox()).toEqual([]);
  });

  it("hides one that an older version stored as public", async () => {
    const owner = await makePublisher();
    await owner.publish({ type: "Create", to: [ALICE], object: owner.object });
    await owner.publish({ type: "Create", object: { type: "Note" } });
    await owner.sql(`UPDATE outbox SET restricted = NULL`);
    await owner.sql(`DELETE FROM kv WHERE k = 'namedReadersRestricted'`);
    expect(await owner.listed()).toEqual(["Create", "Create"]);
    await owner.restart();
    expect(await owner.listed()).toEqual(["Create"]);
  });
});

describe("a public post", () => {
  it("refuses an edit for fewer people, which would leave the old text", async () => {
    const owner = await makePublisher();
    await owner.publish({ type: "Create", object: owner.object });
    const update = {
      type: "Update",
      object: { ...owner.object, content: "new" },
    };
    await expect(owner.publish({ ...update, to: [ALICE] })).rejects.toThrow(
      "400",
    );
    await owner.publish(update);
    const read = await owner.read(owner.object.id);
    expect(await read.json()).toMatchObject({ content: "new" });
  });

  it("is gone for everyone after a delete, whoever that names", async () => {
    const owner = await makePublisher();
    await owner.publish({ type: "Create", object: owner.object });
    await owner.publish({
      type: "Delete",
      to: [ALICE],
      object: owner.object.id,
    });
    expect((await owner.read(owner.object.id)).status).toBe(410);
    expect(await owner.receivers()).toContain(FOLLOWER);
    // Also when an older version stored both.
    await owner.sql(`UPDATE outbox SET restricted = NULL`);
    await owner.sql(`DELETE FROM kv WHERE k = 'namedReadersRestricted'`);
    await owner.restart();
    expect((await owner.read(owner.object.id)).status).toBe(410);
  });
});

describe("a raw post for everyone", () => {
  it.each([
    ["no addressing", {}],
    ["the short name of the public", { to: ["as:Public"] }],
    ["the public in audience", { to: [], audience: PUBLIC }],
    ["the public and a blind copy", { to: ["Public"], bto: [FOLLOWER] }],
  ])("stays public with %s, and so does its delete", async (_label, to) => {
    const owner = await makePublisher();
    await owner.publish({ type: "Create", ...to, object: owner.object });
    expect(await owner.receivers()).toContain(FOLLOWER);
    expect(await owner.listed()).toEqual(["Create"]);
    await owner.publish({ type: "Delete", object: owner.object.id });
    expect(await owner.receivers()).toContain(FOLLOWER);
    expect(await owner.listed()).toEqual(["Delete"]);
  });
});

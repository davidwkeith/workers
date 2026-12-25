/**
 * Collections of accounts, through the Mastodon client backend and a real
 * Durable Object, with other servers that answer as Mastodon does.
 */
import type {
  BackendCollection,
  BackendCollectionSettings,
} from "@dwk/mastodon-api";
import { describe, expect, it } from "vitest";

import { ALICE, makeOwner, type Json } from "../test/owner.js";

const BOB = "https://bob.example/users/bob";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const AS2 = { "content-type": "application/activity+json" };
const LIST = `${ALICE}/collections_list`;
const HERS = `${ALICE}/featured/1`;
const HER_REQUEST = `${ALICE}/feature_requests/1`;

const settings: BackendCollectionSettings = {
  name: "Bakers",
  description: "Bread & <cake>",
  language: "en",
  tag: "Bread",
  sensitive: false,
  discoverable: true,
};

/** An account that lets these actors put it in a collection. */
const person = (id: string, ...automatic: string[]): Json => ({
  id,
  type: "Person",
  inbox: `${id}/in`,
  followers: `${id}/followers`,
  following: `${id}/following`,
  featuredCollections: `${id}/collections_list`,
  ...(automatic.length > 0
    ? {
        interactionPolicy: {
          canFeature: { automaticApproval: automatic },
        },
      }
    : {}),
});

const item = (
  collection: string,
  actor: string,
  proof = `${actor}/authorizations/1`,
): Json => ({
  id: `${collection}/items/${encodeURIComponent(actor)}`,
  type: "FeaturedItem",
  featuredObject: actor,
  featureAuthorization: proof,
  published: "2026-12-01T00:00:00Z",
});

const collection = (items: Json[] = [], fields: Json = {}): Json => ({
  id: HERS,
  type: "FeaturedCollection",
  attributedTo: ALICE,
  name: "Friends of Alice",
  summaryMap: { de: "<p>Hallo</p>" },
  topic: { type: "Hashtag", name: "#Friends", href: "https://a.example/t" },
  url: "https://a.friend.example/@alice/1",
  sensitive: false,
  discoverable: true,
  totalItems: items.length,
  published: "2026-11-01T00:00:00Z",
  updated: "2026-11-02T00:00:00Z",
  orderedItems: items,
  ...fields,
});

/** An owner whose front door finds these documents. */
async function makeCurator(
  docs: Record<string, Json> = {},
  overrides: Parameters<typeof makeOwner>[0] = {},
) {
  const web: Record<string, Json> = {
    [ALICE]: person(ALICE, PUBLIC),
    [BOB]: person(BOB, PUBLIC),
    ...docs,
  };
  const asked: string[] = [];
  const owner = await makeOwner({
    fetch: (async (input: string | URL | Request) => {
      const url = String(input);
      asked.push(url);
      return web[url]
        ? new Response(JSON.stringify(web[url]), { headers: AS2 })
        : new Response(null, { status: 404 });
    }) as typeof fetch,
    ...overrides,
  });
  const collections = owner.backend.collections!;
  const make = async (
    actors: (string | null)[] = [],
    change: Partial<BackendCollectionSettings> = {},
  ): Promise<BackendCollection> => {
    const made = await collections.create({ ...settings, ...change }, actors);
    if ("refused" in made) throw new Error(made.message);
    return made;
  };
  const readJson = async (url: string) => {
    const response = await owner.read(url);
    return response.ok ? await response.json<Json>() : response.status;
  };
  /** The state of each account in one of the owner's collections. */
  const states = async (id: string) =>
    Object.fromEntries(
      (await collections.get(id, true))!.items.map(({ profile, state }) => [
        profile?.actor ?? "me",
        state,
      ]),
    );
  return { ...owner, web, asked, collections, make, readJson, states };
}
type Curator = Awaited<ReturnType<typeof makeCurator>>;

/** Send what waits, and return the activities of these types, by inbox. */
async function sentBy(
  owner: Curator,
  types: string[],
  docs: Record<string, Json | number> = {},
) {
  const sent = await owner.deliver(202, docs);
  return sent.filter(({ activity }) => types.includes(activity.type as string));
}

/** A collection of the owner that has Alice, who agreed. */
async function withAlice() {
  const owner = await makeCurator();
  const { id } = await owner.make([ALICE]);
  const [asked] = await sentBy(owner, ["FeatureRequest"]);
  const request = asked!.activity;
  const accept = {
    id: `${ALICE}#accepts/1`,
    type: "Accept",
    actor: ALICE,
    object: request.id,
    result: `${ALICE}/authorizations/1`,
  };
  return { owner, id, request, accept };
}

describe("a collection of the owner", () => {
  it("asks an account and shows it to others only after it agreed", async () => {
    const { owner, id, request, accept } = await withAlice();
    const address = `${owner.me}/featured_collections/${id}`;
    expect(request).toMatchObject({
      type: "FeatureRequest",
      actor: owner.me,
      object: ALICE,
      instrument: address,
    });
    expect(await owner.states(id)).toEqual({ [ALICE]: "pending" });
    expect((await owner.collections.get(id, false))!.items).toEqual([]);
    expect(await owner.readJson(address)).toMatchObject({
      type: "FeaturedCollection",
      totalItems: 0,
      orderedItems: [],
    });

    await owner.receive(accept);
    expect(await owner.states(id)).toEqual({ [ALICE]: "accepted" });
    const doc = (await owner.readJson(address)) as Json;
    expect(doc).toMatchObject({
      id: address,
      attributedTo: owner.me,
      name: "Bakers",
      summaryMap: { en: "Bread &amp; &lt;cake&gt;" },
      topic: { type: "Hashtag", name: "#Bread" },
      totalItems: 1,
      orderedItems: [
        {
          type: "FeaturedItem",
          featuredObject: ALICE,
          featureAuthorization: `${ALICE}/authorizations/1`,
        },
      ],
    });
    const [listed] = doc.orderedItems as Json[];
    expect(await owner.readJson(listed!.id as string)).toMatchObject(listed!);
    expect(
      await owner.readJson(`${owner.me}/featured_collections`),
    ).toMatchObject({ type: "Collection", totalItems: 1 });
    // The curator tells the account and the followers that it is in now.
    const [added] = await sentBy(owner, ["Add"]);
    expect(added).toMatchObject({
      inbox: `${ALICE}/in`,
      activity: { actor: owner.me, object: listed, target: address },
    });
  });

  it("tells the followers, the first time with the profile", async () => {
    const owner = await makeCurator();
    await owner.receive({
      id: `${BOB}#follow`,
      type: "Follow",
      actor: BOB,
      object: owner.me,
    });
    await owner.deliver();
    const { id } = await owner.make();
    const first = await sentBy(owner, ["Add", "Update"]);
    expect(first.map(({ inbox }) => inbox)).toEqual([`${BOB}/in`, `${BOB}/in`]);
    const profile = first.find(({ activity }) => activity.type === "Update")!;
    expect(profile.activity.object).toMatchObject({
      featuredCollections: `${owner.me}/featured_collections`,
      interactionPolicy: { canFeature: { automaticApproval: [PUBLIC] } },
    });
    const added = first.find(({ activity }) => activity.type === "Add")!;
    expect(added.activity).toMatchObject({
      to: [PUBLIC],
      object: { type: "FeaturedCollection", name: "Bakers" },
      target: `${owner.me}/featured_collections`,
    });
    // Nothing of it is in the public outbox.
    expect(await owner.outbox()).toEqual([]);

    await owner.make();
    expect(await sentBy(owner, ["Add", "Update"])).toHaveLength(1);

    await owner.collections.update(id, { name: "Cooks", tag: null });
    const [updated] = await sentBy(owner, ["Update"]);
    expect(updated!.activity.object).toMatchObject({ name: "Cooks" });
    expect(updated!.activity.object).not.toHaveProperty("topic");

    expect(await owner.collections.delete(id)).toBe(true);
    const [removed] = await sentBy(owner, ["Remove"]);
    expect(removed!.activity).toMatchObject({
      object: `${owner.me}/featured_collections/${id}`,
      target: `${owner.me}/featured_collections`,
    });
    expect(await owner.readJson(`${owner.me}/featured_collections/${id}`)).toBe(
      404,
    );
    expect(await owner.collections.delete(id)).toBe(false);
  });

  it("takes only the answer of the account that was asked", async () => {
    const { owner, id, request, accept } = await withAlice();
    await owner.receive({ ...accept, id: `${BOB}#1`, actor: BOB });
    await owner.receive({
      ...accept,
      id: `${ALICE}#2`,
      result: `${BOB}/authorizations/1`,
    });
    await owner.receive({ ...accept, id: `${ALICE}#3`, result: undefined });
    expect(await owner.states(id)).toEqual({ [ALICE]: "pending" });

    await owner.receive({
      id: `${ALICE}#rejects/1`,
      type: "Reject",
      actor: ALICE,
      object: { type: "FeatureRequest", id: request.id },
    });
    expect(await owner.states(id)).toEqual({});
    // Late, or a second time.
    await owner.receive(accept);
    expect(await owner.states(id)).toEqual({});
    expect(await owner.collections.add(id, ALICE)).toMatchObject({
      refused: 422,
    });
  });

  it("does not take the answer for the answer to a follow", async () => {
    const { owner, accept } = await withAlice();
    await owner.follow(ALICE);
    await owner.receive(accept);
    expect(await owner.relationship(ALICE)).toMatchObject({
      following: false,
      requested: true,
    });
    await owner.receive({
      id: `${ALICE}#accepts/2`,
      type: "Accept",
      actor: ALICE,
      object: { type: "Follow", actor: owner.me, object: ALICE },
    });
    expect(await owner.relationship(ALICE)).toMatchObject({ following: true });
  });

  it("takes out an account that does not want to be in it any more", async () => {
    const { owner, id, accept } = await withAlice();
    await owner.receive(accept);
    await owner.deliver();
    const revoke = {
      id: `${ALICE}/authorizations/1#delete`,
      type: "Delete",
      actor: BOB,
      object: {
        type: "FeatureAuthorization",
        id: `${ALICE}/authorizations/1`,
      },
    };
    await owner.receive(revoke);
    expect(await owner.states(id)).toEqual({ [ALICE]: "accepted" });
    await owner.receive({ ...revoke, id: `${ALICE}#d`, actor: ALICE });
    expect(await owner.states(id)).toEqual({});
    const [removed] = await sentBy(owner, ["Remove"]);
    expect(removed).toMatchObject({
      inbox: `${ALICE}/in`,
      activity: { target: `${owner.me}/featured_collections/${id}` },
    });
    expect(await owner.collections.add(id, ALICE)).toMatchObject({
      refused: 422,
    });
  });

  it("removes an account, and does not say who was only asked", async () => {
    const { owner, id } = await withAlice();
    await owner.receive({
      id: `${BOB}#follow`,
      type: "Follow",
      actor: BOB,
      object: owner.me,
    });
    await owner.deliver();
    expect(await owner.collections.remove(id, ALICE)).toBe(true);
    expect(await owner.collections.remove(id, ALICE)).toBe(false);
    const removed = await sentBy(owner, ["Remove"]);
    expect(removed.map(({ inbox }) => inbox)).toEqual([`${ALICE}/in`]);
    // The owner can ask again later.
    expect(await owner.collections.add(id, ALICE)).toMatchObject({
      state: "pending",
    });
    // Before it went out, there is nothing to take back but the request.
    expect(await owner.collections.remove(id, ALICE)).toBe(true);
    expect(await sentBy(owner, ["FeatureRequest"])).toEqual([]);
  });

  it("still tells an account that is out when the collection goes too", async () => {
    const { owner, id, accept } = await withAlice();
    await owner.receive(accept);
    await owner.deliver();
    await owner.collections.remove(id, ALICE);
    await owner.collections.delete(id);
    const address = `${owner.me}/featured_collections/${id}`;
    expect(await sentBy(owner, ["Remove"])).toMatchObject([
      { inbox: `${ALICE}/in`, activity: { target: address } },
    ]);
  });

  it("asks only accounts whose policy permits it", async () => {
    const carol = "https://carol.example/users/carol";
    const owner = await makeCurator({
      [ALICE]: person(ALICE),
      [BOB]: person(BOB, `${BOB}/followers`),
      [carol]: person(carol, carol),
    });
    const refusal = {
      refused: 403,
      message: "This account cannot be added to collections",
    };
    const { id } = await owner.make();
    for (const actor of [ALICE, BOB, carol]) {
      expect(await owner.collections.add(id, actor)).toEqual(refusal);
    }
    // All of them or no collection.
    expect(await owner.collections.create(settings, [null, ALICE])).toEqual(
      refusal,
    );
    expect(
      (await owner.collections.own({ offset: 0, limit: 9 }, true)).collections,
    ).toHaveLength(1);

    await owner.follow(BOB);
    await owner.accept(BOB);
    expect(await owner.collections.add(id, BOB)).toMatchObject({
      state: "pending",
    });
    await owner.backend.setBlocking!(BOB, true);
    expect(await owner.states(id)).toEqual({});
    expect(await owner.collections.add(id, BOB)).toEqual(refusal);
  });

  it("has a limit on collections and on accounts", async () => {
    const owner = await makeCurator();
    const many = Array.from(
      { length: 25 },
      (_, i) => `https://many.example/users/u${i}`,
    );
    for (const actor of many) owner.web[actor] = person(actor, PUBLIC);
    const { id } = await owner.make(many);
    expect(await owner.collections.add(id, BOB)).toMatchObject({
      refused: 422,
      message: "Validation failed: A collection can have at most 25 accounts",
    });
    const before = owner.asked.length;
    const more = [...many, ALICE, BOB].map((actor) => `${actor}2`);
    expect(await owner.collections.create(settings, more)).toMatchObject({
      refused: 422,
    });
    expect(owner.asked).toHaveLength(before);
    for (let i = 1; i < 10; i += 1) await owner.make();
    expect(await owner.collections.create(settings, [])).toMatchObject({
      refused: 422,
      message: "Validation failed: You can have at most 10 collections",
    });
  });

  it("can have the owner, who agrees at once", async () => {
    const owner = await makeCurator();
    const { id } = await owner.make([null]);
    const doc = (await owner.readJson(
      `${owner.me}/featured_collections/${id}`,
    )) as { orderedItems: Json[] };
    const proof = doc.orderedItems[0]!.featureAuthorization as string;
    expect(await owner.readJson(proof)).toMatchObject({
      id: proof,
      type: "FeatureAuthorization",
      interactingObject: `${owner.me}/featured_collections/${id}`,
      interactionTarget: owner.me,
    });
    const page = { offset: 0, limit: 5 };
    expect(await owner.collections.withOwner(page)).toMatchObject({
      collections: [{ id, curator: null, items: [{ profile: null }] }],
    });
    expect(await owner.collections.leave(id)).toBe(true);
    expect(await owner.states(id)).toEqual({});
    expect(await owner.readJson(proof)).toBe(404);
    expect(await owner.collections.add(id, null)).toMatchObject({
      profile: null,
      state: "accepted",
    });
    await owner.collections.delete(id);
    expect((await owner.collections.withOwner(page)).collections).toEqual([]);
  });

  it("shows a guest only what is on the profile", async () => {
    const owner = await makeCurator();
    const hidden = await owner.make([], { discoverable: false });
    const shown = await owner.make();
    const ids = async (forOwner: boolean, offset = 0, limit = 5) => {
      const page = await owner.collections.own({ offset, limit }, forOwner);
      return [...page.collections.map(({ id }) => id), page.hasMore];
    };
    expect(await ids(true)).toEqual([shown.id, hidden.id, false]);
    expect(await ids(true, 0, 1)).toEqual([shown.id, true]);
    expect(await ids(true, 1, 1)).toEqual([hidden.id, false]);
    expect(await ids(false)).toEqual([shown.id, false]);
    for (const id of ["0", "99", "x", "1/items/1"]) {
      expect(await owner.collections.get(id, true)).toBeNull();
    }
    for (const path of [
      "featured_collections/99",
      `featured_collections/${shown.id}/items/1`,
      `featured_collections/${shown.id}/other`,
      "feature_authorizations/",
      "feature_authorizations/1",
      "feature_authorizations/x",
    ]) {
      expect(await owner.readJson(`${owner.me}/${path}`)).toBe(404);
    }
  });
});

describe("a collection that wants the owner", () => {
  const request = (me: string, fields: Json = {}): Json => ({
    id: HER_REQUEST,
    type: "FeatureRequest",
    object: me,
    instrument: HERS,
    ...fields,
  });
  const PAGE = { offset: 0, limit: 10 };

  /** The owner is in the collection of Alice. Mastodon names no `actor`. */
  async function inHers(overrides: Parameters<typeof makeOwner>[0] = {}) {
    const owner = await makeCurator({}, overrides);
    await owner.receive(request(owner.me), ALICE);
    const [answer] = await sentBy(owner, ["Accept"], { [HERS]: collection() });
    const proof = answer!.activity.result as string;
    const listed = collection([item(HERS, owner.me, proof)]);
    return { owner, answer: answer!, proof, listed };
  }

  it("gets a yes that others can check", async () => {
    const { owner, answer, proof } = await inHers();
    expect(answer).toMatchObject({
      inbox: `${ALICE}/in`,
      activity: { actor: owner.me, object: HER_REQUEST },
    });
    // Nobody can find it, and so the collection, by a count.
    expect(proof.slice(owner.me.length)).toMatch(
      /^\/feature_authorizations\/[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/,
    );
    const counted = `${owner.me}/feature_authorizations/1`;
    expect(await owner.sql(`SELECT id FROM featured_in`)).toEqual([{ id: 1 }]);
    expect(await owner.readJson(counted)).toBe(404);
    expect(await owner.readJson(proof)).toMatchObject({
      id: proof,
      type: "FeatureAuthorization",
      interactingObject: HERS,
      interactionTarget: owner.me,
    });
    const { collections, hasMore } = await owner.collections.withOwner(PAGE);
    expect(hasMore).toBe(false);
    expect(collections).toMatchObject([
      {
        uri: HERS,
        url: "https://a.friend.example/@alice/1",
        curator: { actor: ALICE },
        name: "Friends of Alice",
        description: "<p>Hallo</p>",
        language: "de",
        tag: "Friends",
        items: [{ profile: null, state: "accepted" }],
      },
    ]);
  });

  it("gets a no when the owner does not want to be found", async () => {
    const owner = await makeOwner({
      actor: { username: "shy", discoverable: false },
    });
    await owner.receive(request(owner.me), ALICE);
    const sent = await owner.deliver(202, { [HERS]: collection() });
    expect(sent.map(({ activity }) => activity)).toMatchObject([
      { type: "Reject", object: HER_REQUEST },
    ]);
    const actor = await (await owner.read(owner.me)).json<Json>();
    expect(actor.interactionPolicy).toEqual({
      canFeature: { automaticApproval: [owner.me] },
    });
  });

  it("needs a follow when the owner approves followers", async () => {
    const owner = await makeCurator(
      {},
      { actor: { username: "locked", manuallyApprovesFollowers: true } },
    );
    await owner.receive(request(owner.me), ALICE);
    expect(await sentBy(owner, ["Accept", "Reject"])).toMatchObject([
      { activity: { type: "Reject" } },
    ]);
    await owner.sql(
      `INSERT INTO followers (actor, added_at, accepted_at) VALUES (?, 1, 1)`,
      ALICE,
    );
    await owner.receive(request(owner.me, { id: `${HER_REQUEST}2` }), ALICE);
    expect(
      await sentBy(owner, ["Accept", "Reject"], { [HERS]: collection() }),
    ).toMatchObject([{ activity: { type: "Accept" } }]);
  });

  it("must be a collection of the account that asks", async () => {
    const owner = await makeCurator();
    for (const [id, doc] of Object.entries({
      a: { type: "Note", attributedTo: ALICE },
      b: { attributedTo: `${ALICE}2` },
      c: { id: `${HERS}9` },
    })) {
      await owner.receive(request(owner.me, { id: `${ALICE}/${id}` }), ALICE);
      expect(
        await sentBy(owner, ["Accept", "Reject"], {
          [HERS]: collection([], doc),
        }),
      ).toMatchObject([{ activity: { type: "Reject" } }]);
    }
    // Not of another server, and not for someone else: no answer at all.
    await owner.receive(request(owner.me, { id: `${BOB}/1` }), BOB);
    await owner.receive(request(owner.me, { id: `${BOB}/2` }), ALICE);
    await owner.receive(request(BOB, { id: `${ALICE}/3` }), ALICE);
    expect(await owner.deliver(202, { [HERS]: collection() })).toEqual([]);
    expect((await owner.collections.withOwner(PAGE)).collections).toEqual([]);
  });

  it("waits when its server does not answer", async () => {
    const owner = await makeCurator();
    await owner.receive(request(owner.me), ALICE);
    expect(await owner.deliver(202, { [HERS]: 503 })).toEqual([]);
    expect(await owner.deliver(202, { [HERS]: collection() })).toMatchObject([
      { activity: { type: "Accept" } },
    ]);
  });

  it("follows the changes that its curator sends", async () => {
    const { owner, listed } = await inHers();
    const name = async () =>
      (await owner.collections.withOwner(PAGE)).collections.map(
        (each) => each.name,
      );
    const change = (type: string, fields: Json, actor = ALICE) =>
      owner.receive({
        id: `${actor}#${crypto.randomUUID()}`,
        type,
        actor,
        ...fields,
      });
    await change("Add", { object: item(HERS, owner.me), target: HERS });
    await owner.deliver(202, { [HERS]: listed });
    await change("Update", { object: { ...listed, name: "New" } });
    // What it says is read from its own address.
    expect(await name()).toEqual(["Friends of Alice"]);
    await owner.deliver(202, { [HERS]: { ...listed, name: "New" } });
    expect(await name()).toEqual(["New"]);
    // Not a post for the timeline.
    expect(await owner.sql(`SELECT 1 FROM inbox`)).toEqual([]);

    // Someone else cannot change or remove it.
    await change("Remove", { object: HERS, target: `${BOB}/list` }, BOB);
    expect(await name()).toEqual(["New"]);
    await change("Remove", { object: `${HERS}/items/1`, target: HERS });
    await owner.deliver(202, { [HERS]: collection() });
    expect(await name()).toEqual([]);
  });

  it("ends when its curator takes the owner out at once", async () => {
    const change = (type: string, object: Json | string) => ({
      id: `${ALICE}#${crypto.randomUUID()}`,
      type,
      actor: ALICE,
      object,
      target: HERS,
    });
    const orders = (me: string, proof: string) => {
      const mine = item(HERS, me, proof);
      const added = change("Add", mine);
      const removed = change("Remove", mine.id as string);
      return { inOrder: [added, removed], late: [removed, added] };
    };
    for (const order of ["inOrder", "late"] as const) {
      const { owner, proof } = await inHers();
      for (const activity of orders(owner.me, proof)[order]) {
        await owner.receive(activity);
      }
      await owner.deliver(202, { [HERS]: collection() });
      expect((await owner.collections.withOwner(PAGE)).collections).toEqual([]);
      expect(await owner.readJson(proof)).toBe(404);
    }

    // The document can be older than the `Add`, or someone else is taken out.
    const { owner, proof } = await inHers();
    await owner.receive(change("Remove", `${HERS}/items/9`));
    await owner.deliver(202, { [HERS]: collection() });
    await owner.receive(change("Add", item(HERS, owner.me, proof)));
    await owner.deliver(202, { [HERS]: collection() });
    expect(await owner.readJson(proof)).toMatchObject({ id: proof });
  });

  /** Rows of this many other collections, each of the curator that it gives. */
  const fill = (owner: Curator, count: number, curator: string) =>
    owner.sql(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO featured_in (token, collection, curator, request, state, created_at)
         SELECT 't' || i, ? || i, ${curator}, '', 'revoked', 1 FROM n`,
      count,
      `${ALICE}/more/`,
    );
  const ask = (owner: Curator, curator: string) =>
    owner.receive({
      id: `${curator}/${crypto.randomUUID()}`,
      type: "FeatureRequest",
      actor: curator,
      object: owner.me,
      instrument: `${curator}/list/1`,
    });

  it("does not let one account take all the room", async () => {
    const { owner } = await inHers();
    const other = `${ALICE}2`;
    await fill(owner, 19, `'${ALICE}'`);
    await ask(owner, ALICE);
    await ask(owner, other);
    const sent = await owner.deliver(202, {
      [`${other}/list/1`]: collection([], {
        id: `${other}/list/1`,
        attributedTo: other,
      }),
    });
    expect(
      sent.map(({ inbox, activity }) => [inbox, activity.type]).sort(),
    ).toEqual([
      [`${ALICE}/in`, "Reject"],
      [`${other}/in`, "Accept"],
    ]);
  });

  it("does not let one server take all the room", async () => {
    const { owner } = await inHers();
    await fill(owner, 199, `'${ALICE}-' || i`);
    await ask(owner, ALICE);
    await ask(owner, BOB);
    const sent = await owner.deliver(202, {
      [`${BOB}/list/1`]: collection([], {
        id: `${BOB}/list/1`,
        attributedTo: BOB,
      }),
    });
    expect(
      sent.map(({ inbox, activity }) => [inbox, activity.type]).sort(),
    ).toEqual([
      [`${ALICE}/in`, "Reject"],
      [`${BOB}/in`, "Accept"],
    ]);
  });

  it("goes with its curator, and when it is deleted", async () => {
    for (const activity of [
      { type: "Remove", object: HERS, target: LIST },
      { type: "Delete", object: ALICE },
    ]) {
      const { owner, proof } = await inHers();
      await owner.receive({ id: `${ALICE}#gone`, actor: ALICE, ...activity });
      expect((await owner.collections.withOwner(PAGE)).collections).toEqual([]);
      expect(await owner.readJson(proof)).toBe(404);
      expect(await owner.deliver()).toEqual([]);
    }
  });

  it("cannot have the owner again after the owner left", async () => {
    const { owner, proof } = await inHers();
    const [{ id }] = (await owner.collections.withOwner(PAGE)).collections as [
      BackendCollection,
    ];
    expect(await owner.collections.leave(id)).toBe(true);
    expect(await owner.collections.leave(id)).toBe(false);
    expect(await owner.readJson(proof)).toBe(404);
    expect(await owner.deliver()).toMatchObject([
      {
        inbox: `${ALICE}/in`,
        activity: {
          type: "Delete",
          actor: owner.me,
          object: { type: "FeatureAuthorization", id: proof },
        },
      },
    ]);
    await owner.receive(request(owner.me, { id: `${HER_REQUEST}2` }), ALICE);
    expect(await sentBy(owner, ["Accept", "Reject"])).toMatchObject([
      { activity: { type: "Reject" } },
    ]);
  });

  it("ends with a block, of the account or of its server", async () => {
    for (const block of [
      (owner: Curator) => owner.backend.setBlocking!(ALICE, true),
      (owner: Curator) => owner.backend.serverBlocks!.block("a.friend.example"),
    ]) {
      const { owner, proof } = await inHers();
      const { id } = await owner.make([ALICE]);
      // One that the owner left, and one that waits.
      await fill(owner, 1, `'${ALICE}'`);
      await ask(owner, ALICE);
      await ask(owner, BOB);
      await block(owner);
      // None of these takes room any more.
      expect(await owner.sql(`SELECT curator FROM featured_in`)).toEqual([
        { curator: BOB },
      ]);
      expect((await owner.collections.withOwner(PAGE)).collections).toEqual([]);
      expect(await owner.readJson(proof)).toBe(404);
      expect(await owner.states(id)).toEqual({});
      expect(
        (await sentBy(owner, ["Delete", "FeatureRequest"])).map(
          ({ activity }) => activity.type,
        ),
      ).toEqual(["Delete"]);
    }
  });
});

describe("the collections of another account", () => {
  const authorization = (actor: string, fields: Json = {}): Json => ({
    id: `${actor}/authorizations/1`,
    type: "FeatureAuthorization",
    interactingObject: HERS,
    interactionTarget: actor,
    ...fields,
  });
  const PAGE = { offset: 0, limit: 10 };

  it("lists them from its server, over pages", async () => {
    const other = `${ALICE}/featured/2`;
    const owner = await makeCurator({
      [LIST]: { id: LIST, type: "Collection", first: `${LIST}?page=1` },
      [`${LIST}?page=1`]: {
        type: "CollectionPage",
        items: [
          collection([item(HERS, BOB)], { totalItems: 7 }),
          collection([], { id: `${ALICE}/featured/3`, discoverable: false }),
          collection([], { id: `${BOB}/featured/1`, attributedTo: BOB }),
        ],
        next: `${LIST}?page=2`,
      },
      [`${LIST}?page=2`]: {
        type: "CollectionPage",
        items: other,
        next: `${LIST}?page=1`,
      },
      [other]: collection([], { id: other, name: "Two" }),
    });
    const page = await owner.collections.of(ALICE, PAGE);
    expect(page).toMatchObject({
      collections: [
        { uri: HERS, itemCount: 7, items: [], curator: { actor: ALICE } },
        { uri: other, name: "Two" },
      ],
      hasMore: false,
    });
    const before = owner.asked.length;
    expect(
      await owner.collections.of(ALICE, { offset: 1, limit: 1 }),
    ).toMatchObject({ collections: [{ uri: other }], hasMore: false });
    expect(owner.asked).toHaveLength(before);
  });

  it("is empty for an account without them, and asks once", async () => {
    const owner = await makeCurator({
      [ALICE]: { ...person(ALICE), featuredCollections: undefined },
    });
    for (let i = 0; i < 2; i += 1) {
      expect((await owner.collections.of(ALICE, PAGE)).collections).toEqual([]);
    }
    expect(owner.asked).toEqual([ALICE]);
  });

  it("shows only the accounts that agreed", async () => {
    const [carol, dave] = ["carol", "dave"].map(
      (name) => `https://${name}.example/users/${name}`,
    ) as [string, string];
    const owner = await makeCurator({
      [carol]: person(carol),
      [dave]: person(dave),
      [`${BOB}/authorizations/1`]: authorization(BOB),
      [`${carol}/authorizations/1`]: authorization(carol, {
        interactingObject: `${HERS}9`,
      }),
      [`${dave}/authorizations/1`]: authorization(dave),
    });
    owner.web[LIST] = { type: "Collection", items: [HERS] };
    owner.web[HERS] = collection([
      item(HERS, BOB),
      item(HERS, carol),
      item(HERS, dave),
      item(HERS, owner.me),
      item(HERS, `${ALICE}2`, `${BOB}/authorizations/1`),
    ]);
    const [{ id }] = (await owner.collections.of(ALICE, PAGE)).collections as [
      BackendCollection,
    ];
    await owner.backend.setBlocking!(dave, true);
    const opened = (await owner.collections.get(id, true))!;
    expect(opened.curator?.actor).toBe(ALICE);
    expect(opened.items.map(({ profile }) => profile?.actor)).toEqual([BOB]);
    expect(opened.itemCount).toBe(1);

    // A guest does not make the site ask another server.
    const before = owner.asked.length;
    expect(await owner.collections.get(id, false)).toBeNull();
    expect(await owner.collections.get(id, true)).toEqual(opened);
    expect(owner.asked).toHaveLength(before);
    await owner.backend.setBlocking!(ALICE, true);
    expect(await owner.collections.get(id, true)).toBeNull();
  });

  it("knows no collection for a wrong id", async () => {
    const owner = await makeCurator();
    const id = (address: string) => `c_${btoa(address).replace(/=+$/, "")}`;
    for (const wrong of [
      "c_",
      "c_%%%",
      id("http://a.example/1"),
      id("https://127.0.0.1/1"),
      id(`${owner.me}/featured_collections/1`),
      id("https://nothing.example/1"),
    ]) {
      expect(await owner.collections.get(wrong, true)).toBeNull();
      expect(await owner.collections.leave(wrong)).toBe(false);
    }
  });
});

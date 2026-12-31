import { env, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

import { forwardedConfig } from "./handler.js";
import { createActivityPub, listInteractions } from "./index.js";
import {
  INTERNAL_HEADERS,
  resolveConfig,
  type ActivityPubConfig,
  type ActivityPubEnv,
  type ResolvedConfig,
} from "./config.js";

/**
 * The backfeed seam: replies, likes and boosts of the actor's own posts,
 * withdrawn when the peer undoes or deletes them.
 */

const testEnv = env as unknown as ActivityPubEnv;
const ctx = {} as ExecutionContext;
const BASE = "https://social.example";
const ALICE = "https://remote.example/users/alice";
const BOB = "https://other.example/users/bob";

let publicKeyPem: string;
beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const spki = (await crypto.subtle.exportKey(
    "spki",
    pair.publicKey,
  )) as ArrayBuffer;
  const b64 = btoa(String.fromCharCode(...new Uint8Array(spki)));
  publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----\n`;
});

function setup() {
  const raw: ActivityPubConfig = {
    baseUrl: BASE,
    actor: { username: `int-${crypto.randomUUID().slice(0, 8)}` },
    publicKeyPem,
    publishToken: "s3cret",
  };
  const config = resolveConfig(raw);
  const handler = createActivityPub(raw);
  const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
  return { config, handler, stub };
}

async function publish(
  handler: ReturnType<typeof createActivityPub>,
  config: ResolvedConfig,
  body: Record<string, unknown>,
) {
  const res = await handler(
    new Request(`${config.iris.id}/publish?skipDelivery=1`, {
      method: "POST",
      headers: {
        authorization: "Bearer s3cret",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    testEnv,
    ctx,
  );
  return (await res.json()) as { id: string; object: { id: string } };
}

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";

/**
 * Deliver an activity to the inbox as if its HTTP signature verified as `signer`.
 * It is for the public when it names nobody.
 */
async function deliver(
  stub: DurableObjectStub,
  config: ResolvedConfig,
  activity: Record<string, unknown>,
  signer = activity.actor as string,
) {
  const res = await stub.fetch(
    new Request(config.iris.inbox, {
      method: "POST",
      headers: {
        "content-type": "application/activity+json",
        [INTERNAL_HEADERS.config]: JSON.stringify(forwardedConfig(config)),
        [INTERNAL_HEADERS.signedActor]: signer,
      },
      body: JSON.stringify({ to: [PUBLIC], ...activity }),
    }),
  );
  expect(res.status).toBeLessThan(300);
}

describe("listInteractions", () => {
  it("returns replies, likes and boosts of the actor's own posts, with cached authors", async () => {
    const { config, handler, stub } = setup();
    const post = await publish(handler, config, {
      kind: "note",
      content: "hi",
      url: "https://blog.example/p/1",
    });
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(
        `INSERT INTO actor_cache (actor, json, fetched_at) VALUES (?, ?, ?)`,
        ALICE,
        JSON.stringify({
          id: ALICE,
          name: "Alice",
          url: "https://remote.example/@alice",
          icon: { type: "Image", url: "https://remote.example/a.png" },
        }),
        Date.now(),
      );
    });
    await deliver(stub, config, {
      id: "https://remote.example/activities/r1",
      type: "Create",
      actor: ALICE,
      object: {
        id: "https://remote.example/notes/r1",
        type: "Note",
        attributedTo: ALICE,
        inReplyTo: post.object.id,
        content: "<p>Nice!</p>",
        url: "https://remote.example/@alice/r1",
        published: "2026-12-01T00:00:00Z",
      },
    });
    await deliver(stub, config, {
      id: "https://other.example/likes/1",
      type: "Like",
      actor: BOB,
      object: post.object.id,
    });
    await deliver(stub, config, {
      id: "https://other.example/boosts/1",
      type: "Announce",
      actor: BOB,
      object: post.object.id,
    });
    // Not about our posts: ignored.
    await deliver(stub, config, {
      id: "https://other.example/likes/2",
      type: "Like",
      actor: BOB,
      object: "https://elsewhere.example/n/1",
    });
    await deliver(stub, config, {
      id: "https://remote.example/activities/r2",
      type: "Create",
      actor: ALICE,
      object: {
        id: "https://remote.example/notes/r2",
        type: "Note",
        attributedTo: ALICE,
        content: "unrelated",
      },
    });

    const items = await listInteractions({ config, actor: testEnv.ACTOR });
    expect(items).toHaveLength(3);
    expect(items.find((i) => i.type === "reply")).toEqual({
      id: "https://remote.example/activities/r1",
      type: "reply",
      object: post.object.id,
      objectUrl: "https://blog.example/p/1",
      actor: {
        id: ALICE,
        name: "Alice",
        url: "https://remote.example/@alice",
        icon: "https://remote.example/a.png",
      },
      url: "https://remote.example/@alice/r1",
      content: "<p>Nice!</p>",
      published: "2026-12-01T00:00:00Z",
    });
    expect(items.find((i) => i.type === "like")).toMatchObject({
      id: "https://other.example/likes/1",
      object: post.object.id,
      actor: { id: BOB },
      url: "https://other.example/likes/1",
    });
    expect(items.find((i) => i.type === "repost")).toMatchObject({
      id: "https://other.example/boosts/1",
    });
  });

  it("drops undone likes and boosts and deleted replies, but only for their own actor", async () => {
    const { config, handler, stub } = setup();
    const post = await publish(handler, config, {
      kind: "note",
      content: "hi",
    });
    const reply = {
      id: "https://remote.example/activities/r1",
      type: "Create",
      actor: ALICE,
      object: {
        id: "https://remote.example/notes/r1",
        type: "Note",
        attributedTo: ALICE,
        inReplyTo: post.object.id,
        content: "x",
      },
    };
    await deliver(stub, config, reply);
    await deliver(stub, config, {
      id: "https://other.example/likes/1",
      type: "Like",
      actor: BOB,
      object: post.object.id,
    });
    await deliver(stub, config, {
      id: "https://other.example/boosts/1",
      type: "Announce",
      actor: BOB,
      object: post.object.id,
    });

    // Someone else can't withdraw them.
    await deliver(stub, config, {
      id: "https://evil.example/u1",
      type: "Undo",
      actor: "https://evil.example/u",
      object: "https://other.example/boosts/1",
    });
    await deliver(stub, config, {
      id: "https://evil.example/d1",
      type: "Delete",
      actor: "https://evil.example/u",
      object: "https://remote.example/notes/r1",
    });
    expect(
      await listInteractions({ config, actor: testEnv.ACTOR }),
    ).toHaveLength(3);

    await deliver(stub, config, {
      id: "https://other.example/u1",
      type: "Undo",
      actor: BOB,
      object: { id: "https://other.example/boosts/1", type: "Announce" },
    });
    await deliver(stub, config, {
      id: "https://other.example/u2",
      type: "Undo",
      actor: BOB,
      object: "https://other.example/likes/1",
    });
    await deliver(stub, config, {
      id: "https://remote.example/d1",
      type: "Delete",
      actor: ALICE,
      object: { id: "https://remote.example/notes/r1", type: "Tombstone" },
    });
    expect(await listInteractions({ config, actor: testEnv.ACTOR })).toEqual(
      [],
    );
  });

  it("leaves out an account that the owner blocked later", async () => {
    const { config, handler, stub } = setup();
    const post = await publish(handler, config, { kind: "note", content: "x" });
    for (const actor of [ALICE, BOB]) {
      await deliver(stub, config, {
        id: `${actor}/likes/1`,
        type: "Like",
        actor,
        object: post.object.id,
      });
    }
    const actors = async () =>
      (await listInteractions({ config, actor: testEnv.ACTOR })).map(
        ({ actor }) => actor.id,
      );
    expect(await actors()).toEqual([BOB, ALICE]);
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(
        `INSERT INTO blocked (actor, blocked_at) VALUES (?, 1)`,
        BOB,
      );
    });
    expect(await actors()).toEqual([ALICE]);
  });

  it("leaves out relayed rows still pending verification", async () => {
    const { config, handler, stub } = setup();
    const post = await publish(handler, config, {
      kind: "note",
      content: "hi",
    });
    await deliver(stub, config, {
      id: "https://remote.example/activities/forged",
      type: "Create",
      actor: ALICE,
      object: {
        id: "https://remote.example/notes/forged",
        type: "Note",
        attributedTo: ALICE,
        inReplyTo: post.object.id,
        content: "forged",
      },
    });
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(
        `UPDATE inbox SET verify_state = 'pending' WHERE id = ?`,
        "https://remote.example/activities/forged",
      );
    });
    expect(await listInteractions({ config, actor: testEnv.ACTOR })).toEqual(
      [],
    );
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(
        `UPDATE inbox SET verify_state = 'verified' WHERE id = ?`,
        "https://remote.example/activities/forged",
      );
    });
    expect(
      await listInteractions({ config, actor: testEnv.ACTOR }),
    ).toHaveLength(1);
  });

  it("drops interactions on a post the owner deleted", async () => {
    const { config, handler, stub } = setup();
    const post = await publish(handler, config, {
      kind: "note",
      content: "hi",
    });
    await deliver(stub, config, {
      id: "https://other.example/likes/1",
      type: "Like",
      actor: BOB,
      object: post.object.id,
    });
    expect(
      await listInteractions({ config, actor: testEnv.ACTOR }),
    ).toHaveLength(1);
    const res = await handler(
      new Request(config.iris.outbox, {
        method: "POST",
        headers: {
          authorization: "Bearer s3cret",
          "content-type": "application/activity+json",
        },
        body: JSON.stringify({ type: "Delete", object: post.object.id }),
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBeLessThan(300);
    expect(await listInteractions({ config, actor: testEnv.ACTOR })).toEqual(
      [],
    );
  });

  it("leaves out a reply that is not for the public", async () => {
    const { config, handler, stub } = setup();
    const post = await publish(handler, config, {
      kind: "note",
      content: "hi",
    });
    const me = config.iris.id;
    const followers = `${ALICE}/followers`;
    const reply = async (
      name: string,
      to: string[],
      cc: string[],
      type = "Create",
    ) =>
      deliver(stub, config, {
        id: `https://remote.example/activities/${name}/${type}`,
        type,
        actor: ALICE,
        to,
        cc,
        object: {
          id: `https://remote.example/notes/${name}`,
          type: "Note",
          attributedTo: ALICE,
          inReplyTo: post.object.id,
          content: name,
          to,
          cc,
        },
      });
    await reply("public", [PUBLIC], [followers, me]);
    await reply("unlisted", [followers], [PUBLIC, me]);
    await reply("followers-only", [followers], [me]);
    await reply("direct", [me], []);
    await reply("nobody", [], []);
    await reply("later-direct", [PUBLIC], [me]);
    await reply("later-direct", [me], [], "Update");

    const items = await listInteractions({ config, actor: testEnv.ACTOR });
    expect(items.map(({ content }) => content)).toEqual(["unlisted", "public"]);
    // One that is left out does not count for the limit.
    const two = await listInteractions({
      config,
      actor: testEnv.ACTOR,
      limit: 2,
    });
    expect(two).toEqual(items);
  });

  it("takes the readers of an edited reply from the edit", async () => {
    const { config, handler, stub } = setup();
    const post = await publish(handler, config, {
      kind: "note",
      content: "hi",
    });
    const me = config.iris.id;
    const followers = `${ALICE}/followers`;
    type Readers = Record<string, string[]>;
    // `{}`: the level has no addressing at all.
    const send = async (
      name: string,
      type: "Create" | "Update",
      activity: Readers,
      object: Readers,
    ) =>
      deliver(stub, config, {
        to: undefined,
        cc: undefined,
        ...activity,
        id: `https://remote.example/activities/${name}/${type}`,
        type,
        actor: ALICE,
        object: {
          id: `https://remote.example/notes/${name}`,
          type: "Note",
          attributedTo: ALICE,
          inReplyTo: post.object.id,
          content: `${name} ${type}`,
          ...object,
        },
      });
    const unlisted = { to: [followers], cc: [PUBLIC] };
    const open = { to: [PUBLIC], cc: [followers] };
    const direct = { to: [me] };
    const edits: Record<string, [Readers, Readers]> = {
      "no-cc": [direct, direct],
      "activity-only": [direct, {}],
      "object-only": [{}, direct],
      "names-nobody": [
        { to: [], cc: [] },
        { to: [], cc: [] },
      ],
      "audience-only": [{ audience: [followers] }, { audience: [followers] }],
      "no-addressing": [{}, {}],
      "direct-object": [open, direct],
      "direct-activity": [direct, open],
      "still-open": [unlisted, unlisted],
      "open-activity": [open, {}],
    };
    for (const [name, [activity, object]] of Object.entries(edits)) {
      await send(name, "Create", unlisted, unlisted);
      await send(name, "Update", activity, object);
    }

    const items = await listInteractions({ config, actor: testEnv.ACTOR });
    expect(items.map(({ content }) => content)).toEqual([
      "open-activity Update",
      "still-open Update",
    ]);
  });

  it("leaves out a followers-only boost", async () => {
    const { config, handler, stub } = setup();
    const post = await publish(handler, config, {
      kind: "note",
      content: "hi",
    });
    const boost = async (name: string, to: string[], cc: string[]) =>
      deliver(stub, config, {
        id: `https://remote.example/activities/${name}`,
        type: "Announce",
        actor: ALICE,
        object: post.object.id,
        to,
        cc,
      });
    await boost("open", [PUBLIC], [config.iris.id]);
    await boost("private", [`${ALICE}/followers`], [config.iris.id]);

    const items = await listInteractions({ config, actor: testEnv.ACTOR });
    expect(items.map(({ id }) => id)).toEqual([
      "https://remote.example/activities/open",
    ]);
  });

  it("shows a reply as its author last edited it", async () => {
    const { config, handler, stub } = setup();
    const post = await publish(handler, config, {
      kind: "note",
      content: "hi",
    });
    const note = {
      id: "https://remote.example/notes/r1",
      type: "Note",
      attributedTo: ALICE,
      inReplyTo: post.object.id,
      content: "v1",
    };
    await deliver(stub, config, {
      id: "https://remote.example/activities/r1",
      type: "Create",
      actor: ALICE,
      object: note,
    });
    await deliver(stub, config, {
      id: "https://remote.example/activities/r1-edit",
      type: "Update",
      actor: ALICE,
      object: { ...note, content: "v2" },
    });
    const [item] = await listInteractions({ config, actor: testEnv.ACTOR });
    expect(item).toMatchObject({ type: "reply", content: "v2" });
  });

  it("links only to the server of the remote author", async () => {
    const { config, handler, stub } = setup();
    const post = await publish(handler, config, {
      kind: "note",
      content: "hi",
    });
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec(
        `INSERT INTO actor_cache (actor, json, fetched_at) VALUES (?, ?, ?)`,
        ALICE,
        JSON.stringify({ id: ALICE, url: "https://other.example/@bob" }),
        Date.now(),
      );
    });
    for (const [n, url] of [
      "https://other.example/@bob/1",
      "https://remote.example/@alice/2",
    ].entries()) {
      await deliver(stub, config, {
        id: `https://remote.example/activities/r${n}`,
        type: "Create",
        actor: ALICE,
        object: {
          id: `https://remote.example/notes/r${n}`,
          type: "Note",
          attributedTo: ALICE,
          inReplyTo: post.object.id,
          content: "v1",
          url,
        },
      });
    }
    const items = await listInteractions({ config, actor: testEnv.ACTOR });
    expect(items.map(({ url }) => url).sort()).toEqual([
      "https://remote.example/@alice/2",
      "https://remote.example/notes/r0",
    ]);
    expect(items[0]!.actor.url).toBe(ALICE);
  });

  it("lists one like and one boost of an account for a post", async () => {
    const { config, handler, stub } = setup();
    const post = await publish(handler, config, {
      kind: "note",
      content: "hi",
    });
    for (const n of [1, 2, 3]) {
      for (const type of ["EmojiReact", "Like", "Announce"]) {
        await deliver(stub, config, {
          id: `https://other.example/${type}/${n}`,
          type,
          actor: BOB,
          object: post.object.id,
        });
      }
    }
    const items = await listInteractions({ config, actor: testEnv.ACTOR });
    expect(items.map(({ id }) => id).sort()).toEqual([
      "https://other.example/Announce/3",
      "https://other.example/Like/3",
    ]);
  });

  it("is not served to an outside request", async () => {
    const { config, stub } = setup();
    const res = await stub.fetch(
      new Request(`${config.iris.id}/__interactions`, {
        headers: {
          [INTERNAL_HEADERS.config]: JSON.stringify(forwardedConfig(config)),
        },
      }),
    );
    expect(res.status).toBe(404);
  });
});

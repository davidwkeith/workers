import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { resolveConfig, type ActivityPubEnv } from "./index.js";
import { buildMastodonBackend } from "./mastodon-api.js";

/**
 * Follow and unfollow from a Mastodon app: `setFollowing` through the real
 * Durable Object, with stubbed peers.
 */

const testEnv = env as unknown as ActivityPubEnv;
const BASE = "https://client.example";
// Hosts of their own: `object.test.ts` counts the log lines for some others.
const ALICE = "https://a.friend.example/users/alice";
const NEW_ALICE = "https://b.friend.example/users/alice";
const AS2 = { "content-type": "application/activity+json" };

type Json = Record<string, unknown>;

let privateKeyPem: string;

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
  const der = (await crypto.subtle.exportKey(
    "pkcs8",
    pair.privateKey,
  )) as ArrayBuffer;
  const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----`;
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function makeOwner() {
  const config = resolveConfig({
    baseUrl: BASE,
    actor: { username: `kim-${crypto.randomUUID().slice(0, 8)}` },
    publicKeyPem: "PUBLIC-PEM",
    privateKeyPem,
  });
  const me = config.iris.id;
  const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(me));
  // Only `deliver` runs the alarm, so that a test sees the state before it.
  await runInDurableObject(stub, async (_instance, state) => {
    vi.spyOn(state.storage, "setAlarm").mockResolvedValue();
  });
  const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
  const sql = <T>(query: string, ...args: unknown[]) =>
    runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql.exec(query, ...args).toArray() as T[],
    );
  return {
    me,
    sql,
    follow: (actor = ALICE) => backend.setFollowing!(actor, true),
    unfollow: (actor = ALICE) => backend.setFollowing!(actor, false),
    relationship: async (actor = ALICE) =>
      (await backend.relationships!([actor]))[0],
    /** Read the account from its server again, as an opened profile does. */
    refreshProfile: (actor: string) =>
      sql(
        `INSERT INTO actor_profile_queue (actor, attempts, next_at)
           VALUES (?, 0, 0)`,
        actor,
      ),
    accept: (actor = ALICE) =>
      sql(`UPDATE following SET state = 'accepted' WHERE actor = ?`, actor),
    /** The owner's activities in the outbox, oldest first. */
    outbox: async () =>
      (await sql<{ json: string }>(`SELECT json FROM outbox ORDER BY seq`)).map(
        (row) => JSON.parse(row.json) as Json,
      ),
    /**
     * One alarm pass, with every waiting row due. Returns what each peer got.
     * `answer` is the status of an inbox, and `docs` adds to an actor document.
     */
    deliver: async (
      answer: number = 202,
      docs: Record<string, Json> = {},
      onFetch: (url: string) => Promise<unknown> = async () => {},
    ) => {
      const sent: { inbox: string; activity: Json }[] = [];
      await runInDurableObject(stub, async (instance, state) => {
        for (const table of ["pending_accept", "delivery"]) {
          state.storage.sql.exec(`UPDATE ${table} SET next_at = 0`);
        }
        vi.stubGlobal(
          "fetch",
          async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            await onFetch(url);
            if (init?.method !== "POST") {
              const doc = {
                id: url,
                type: "Person",
                inbox: `${url}/in`,
                ...docs[url],
              };
              return new Response(JSON.stringify(doc), { headers: AS2 });
            }
            const body = await new Response(init.body).text();
            sent.push({ inbox: url, activity: JSON.parse(body) as Json });
            return new Response(null, { status: answer });
          },
        );
        try {
          await instance.alarm();
        } finally {
          vi.unstubAllGlobals();
        }
      });
      return sent;
    },
  };
}

describe("follow", () => {
  it("shows the follow as requested until the account accepts it", async () => {
    const owner = await makeOwner();
    expect(await owner.follow()).toMatchObject({
      following: false,
      requested: true,
    });
    const sent = await owner.deliver();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      inbox: `${ALICE}/in`,
      activity: { type: "Follow", actor: owner.me, object: ALICE },
    });

    await owner.accept();
    expect(await owner.relationship()).toMatchObject({
      following: true,
      requested: false,
    });
  });

  it("sends one Follow for two presses, together or later", async () => {
    const owner = await makeOwner();
    await Promise.all([owner.follow(), owner.follow()]);
    await owner.accept();
    expect(await owner.follow()).toMatchObject({ following: true });
    expect(await owner.outbox()).toHaveLength(1);
    expect(await owner.deliver()).toHaveLength(1);
  });

  it("sends nothing to a blocked account, the owner or an unsafe address", async () => {
    const owner = await makeOwner();
    await owner.sql(
      `INSERT INTO blocked (actor, blocked_at) VALUES (?, 1)`,
      ALICE,
    );
    expect(await owner.follow()).toMatchObject({
      blocking: true,
      following: false,
      requested: false,
    });
    for (const target of [owner.me, "https://127.0.0.1/users/x", "x"]) {
      expect(await owner.follow(target)).toMatchObject({
        following: false,
        requested: false,
      });
    }
    expect(await owner.outbox()).toEqual([]);
  });
});

describe("unfollow", () => {
  it("sends one Undo that names the Follow, for two presses", async () => {
    const owner = await makeOwner();
    await owner.follow();
    await owner.deliver();
    await owner.accept();

    const states = await Promise.all([owner.unfollow(), owner.unfollow()]);
    for (const state of states) {
      expect(state).toMatchObject({ following: false, requested: false });
    }
    const [follow, undo, ...rest] = await owner.outbox();
    expect(rest).toEqual([]);
    expect(undo).toMatchObject({
      type: "Undo",
      actor: owner.me,
      object: {
        id: follow!.id,
        type: "Follow",
        actor: owner.me,
        object: ALICE,
      },
    });
    expect(await owner.deliver()).toMatchObject([
      { inbox: `${ALICE}/in`, activity: { type: "Undo", id: undo!.id } },
    ]);
  });

  it("withdraws a follow that still waits for approval", async () => {
    const owner = await makeOwner();
    await owner.follow();
    await owner.deliver();
    expect(await owner.unfollow()).toMatchObject({ requested: false });
    expect(await owner.deliver()).toMatchObject([
      { activity: { type: "Undo" } },
    ]);
  });

  it("sends nothing for an account that is not followed", async () => {
    const owner = await makeOwner();
    expect(await owner.unfollow()).toMatchObject({ following: false });
    expect(await owner.outbox()).toEqual([]);
  });

  it("drops a Follow that still retries, so it cannot arrive after the Undo", async () => {
    const owner = await makeOwner();
    await owner.follow();
    expect(await owner.deliver(503)).toHaveLength(1);
    await owner.unfollow();
    expect(await owner.deliver()).toMatchObject([
      { activity: { type: "Undo" } },
    ]);
    expect(await owner.deliver()).toEqual([]);
  });

  it("drops an Undo that still retries when the owner follows again", async () => {
    const owner = await makeOwner();
    await owner.follow();
    await owner.deliver();
    await owner.unfollow();
    await owner.deliver(503);
    expect(await owner.follow()).toMatchObject({ requested: true });
    expect(await owner.deliver()).toMatchObject([
      { activity: { type: "Follow" } },
    ]);
    expect(await owner.deliver()).toEqual([]);
  });

  it("drops the Follow when the owner unfollows while the account is looked up", async () => {
    const owner = await makeOwner();
    await owner.follow();
    let pressed = false;
    const sent = await owner.deliver(202, {}, async (url) => {
      if (pressed || url !== ALICE) return;
      pressed = true;
      await owner.unfollow();
    });
    expect([...sent, ...(await owner.deliver())]).toMatchObject([
      { activity: { type: "Undo" } },
    ]);
  });
});

describe("an account that moved", () => {
  const docs = {
    [ALICE]: { movedTo: NEW_ALICE },
    [NEW_ALICE]: { alsoKnownAs: [ALICE] },
  };

  it("follows and unfollows the new address from the old profile", async () => {
    const owner = await makeOwner();
    await owner.follow();
    // The first pass finds the new address, and sends it the Follow.
    const sent = [
      ...(await owner.deliver(202, docs)),
      ...(await owner.deliver(202, docs)),
    ];
    const follow = sent.find(({ activity }) => activity.type === "Follow")!;
    expect(follow.inbox).toBe(`${NEW_ALICE}/in`);
    await owner.accept(NEW_ALICE);
    for (const address of [ALICE, NEW_ALICE]) {
      expect(await owner.relationship(address)).toMatchObject({
        actor: address,
        following: true,
      });
    }
    // The old profile shows the account as followed: nothing more to send.
    await owner.follow();
    expect(await owner.outbox()).toHaveLength(1);

    expect(await owner.unfollow()).toMatchObject({
      actor: ALICE,
      following: false,
    });
    expect(await owner.relationship(NEW_ALICE)).toMatchObject({
      following: false,
    });
    expect(await owner.deliver(202, docs)).toMatchObject([
      {
        inbox: `${NEW_ALICE}/in`,
        activity: {
          type: "Undo",
          object: { id: follow.activity.id, object: NEW_ALICE },
        },
      },
    ]);
  });

  it("drops an Undo that still retries when the old profile is followed again", async () => {
    const owner = await makeOwner();
    await owner.follow();
    await owner.deliver(202, docs);
    await owner.deliver(202, docs);
    await owner.unfollow();
    await owner.deliver(503, docs);
    await owner.follow();
    const sent = [
      ...(await owner.deliver(202, docs)),
      ...(await owner.deliver(202, docs)),
    ].filter(({ inbox }) => inbox === `${NEW_ALICE}/in`);
    expect(sent).toMatchObject([{ activity: { type: "Follow" } }]);
  });

  it("names the last Follow, not an older one for the same address", async () => {
    const owner = await makeOwner();
    await owner.follow(NEW_ALICE);
    await owner.deliver();
    await owner.unfollow(NEW_ALICE);
    await owner.deliver();
    await owner.follow();
    const sent = [
      ...(await owner.deliver(202, docs)),
      ...(await owner.deliver(202, docs)),
    ];
    const last = sent.find(({ activity }) => activity.type === "Follow")!;
    await owner.unfollow();
    expect((await owner.outbox()).at(-1)).toMatchObject({
      type: "Undo",
      object: { id: last.activity.id, object: NEW_ALICE },
    });
  });

  it("sends the Follow again when the first one was given up", async () => {
    const owner = await makeOwner();
    await owner.follow();
    // The new server refuses it for good.
    await owner.deliver(410, docs);
    await owner.deliver(410, docs);
    expect(await owner.relationship()).toMatchObject({
      following: false,
      requested: false,
    });
    expect(await owner.follow()).toMatchObject({ requested: true });
    const sent = [
      ...(await owner.deliver(202, docs)),
      ...(await owner.deliver(202, docs)),
    ].filter(({ inbox }) => inbox === `${NEW_ALICE}/in`);
    expect(sent).toMatchObject([{ activity: { type: "Follow" } }]);
    expect(await owner.relationship()).toMatchObject({ requested: true });
  });

  it("lets the owner follow the old account when it cancelled its move", async () => {
    const owner = await makeOwner();
    await owner.follow();
    await owner.deliver(202, docs);
    await owner.deliver(202, docs);
    await owner.accept(NEW_ALICE);

    await owner.refreshProfile(ALICE);
    await owner.deliver();
    expect(await owner.relationship()).toMatchObject({
      following: false,
      requested: false,
    });
    expect(await owner.follow()).toMatchObject({ requested: true });
    expect(await owner.deliver()).toMatchObject([
      { inbox: `${ALICE}/in`, activity: { type: "Follow", object: ALICE } },
    ]);
    // The two accounts are followed, and unfollowed, each on its own.
    expect(await owner.unfollow()).toMatchObject({ following: false });
    expect(await owner.unfollow()).toMatchObject({ following: false });
    expect(await owner.relationship(NEW_ALICE)).toMatchObject({
      following: true,
    });
  });

  it("stops at a loop of moved accounts", async () => {
    const owner = await makeOwner();
    await owner.sql(
      `INSERT INTO moved_follow (actor, target) VALUES (?1, ?2), (?2, ?1)`,
      ALICE,
      NEW_ALICE,
    );
    expect(await owner.relationship()).toMatchObject({ following: false });
    expect(await owner.unfollow()).toMatchObject({ following: false });
  });
});

import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createActivityPub,
  type ActivityPubConfig,
  type ActivityPubEnv,
} from "./index.js";
import { INTERNAL_HEADERS, resolveConfig } from "./config.js";
import { forwardedConfig } from "./handler.js";

/**
 * What happened to the owner's own follows (#646): `GET
 * <actor>/following/pending`, driven through the real front door and Durable
 * Object with a stubbed outbound `fetch`.
 */

const testEnv = env as unknown as ActivityPubEnv;
const ctx = {} as ExecutionContext;

const BASE = "https://social.example";
const TOKEN = "owner-token";
const ALICE = "https://one.example/users/alice";
const BOB = "https://two.example/users/bob";
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

let publicKeyPem: string;
let privateKeyPem: string;

function toPem(der: ArrayBuffer, label: string): string {
  const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  return `-----BEGIN ${label}-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----`;
}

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
  publicKeyPem = toPem(
    (await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer,
    "PUBLIC KEY",
  );
  privateKeyPem = toPem(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
    "PRIVATE KEY",
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Move the clock forward, so a retry or a removal becomes due. */
function advance(ms: number): void {
  const now = Date.now() + ms;
  vi.spyOn(Date, "now").mockReturnValue(now);
}

interface FollowItem {
  actor: string;
  state: string;
  addedAt: string;
  lastTriedAt: string | null;
  lastStatus: number | null;
  retrying: boolean;
  rejectedAt: string | null;
}

/** What a peer's inbox answers: a status, or no answer at all. */
type Answer = number | "no-answer";

async function makeOwner(overrides: Partial<ActivityPubConfig> = {}) {
  const username = `kim-${crypto.randomUUID().slice(0, 8)}`;
  const id = `${BASE}/users/${username}`;
  const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(id));
  // Only `runAlarm` runs the alarm: a real one could fire first, with no
  // network, and change the state before the test looks at it.
  await runInDurableObject(stub, async (_instance, state) => {
    vi.spyOn(state.storage, "setAlarm").mockResolvedValue();
  });
  let signer = "";
  const handler = createActivityPub({
    baseUrl: BASE,
    actor: { username, name: "Kim" },
    publicKeyPem,
    privateKeyPem,
    publishToken: TOKEN,
    verifyInboxSignature: () => ({ ok: true, actor: signer, keyId: signer }),
    ...overrides,
  });

  const send = async (path: string, body: unknown, headers = {}) => {
    const res = await handler(
      new Request(`${id}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
      testEnv,
      ctx,
    );
    expect(res.ok).toBe(true);
  };
  const publish = (activity: unknown) =>
    send("/outbox", activity, { authorization: `Bearer ${TOKEN}` });

  return {
    id,
    stub,
    handler,
    follow: (actor: string) => publish({ type: "Follow", object: actor }),
    unfollow: (actor: string) =>
      publish({ type: "Undo", object: { type: "Follow", object: actor } }),
    block: (actor: string) => publish({ type: "Block", object: actor }),

    /** The peer's `Accept` or `Reject` of the owner's follow. */
    answer: (type: "Accept" | "Reject", actor: string) => {
      signer = actor;
      return send("/inbox", {
        id: `${actor}#${type}/${crypto.randomUUID()}`,
        type,
        actor,
        object: { type: "Follow", actor: id, object: actor },
      });
    },

    /**
     * One alarm pass. Actor documents resolve unless `actorDocs` is false; an
     * object gives one actor more properties, or `null` to make it unreachable.
     */
    runAlarm: (
      answer: Answer = 202,
      actorDocs: boolean | Record<string, object | null> = true,
    ) =>
      runInDurableObject(stub, async (instance) => {
        vi.stubGlobal(
          "fetch",
          async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            if (init?.method !== "POST") {
              const extra = typeof actorDocs === "object" ? actorDocs[url] : {};
              return actorDocs && extra !== null
                ? Response.json({
                    id: url,
                    type: "Person",
                    inbox: `${url}/in`,
                    ...extra,
                  })
                : new Response("not found", { status: 404 });
            }
            if (answer === "no-answer") throw new TypeError("unreachable");
            return new Response(null, { status: answer });
          },
        );
        try {
          await instance.alarm();
        } finally {
          vi.unstubAllGlobals();
        }
      }),

    list: async (): Promise<FollowItem[]> => {
      const res = await handler(
        new Request(`${id}/following/pending`, {
          headers: { authorization: `Bearer ${TOKEN}` },
        }),
        testEnv,
        ctx,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { items: FollowItem[]; total: number };
      expect(body.total).toBe(body.items.length);
      return body.items;
    },
  };
}

describe("GET <actor>/following/pending", () => {
  it("shows a follow from the first try to the peer's Accept", async () => {
    const owner = await makeOwner();
    await owner.follow(ALICE);
    expect(await owner.list()).toEqual([
      {
        actor: ALICE,
        state: "undelivered",
        addedAt: expect.any(String) as string,
        lastTriedAt: null,
        lastStatus: null,
        retrying: true,
        rejectedAt: null,
      },
    ]);

    advance(1000);
    const triedAt = new Date(Date.now()).toISOString();
    await owner.runAlarm(202);
    expect(await owner.list()).toMatchObject([
      {
        actor: ALICE,
        state: "pending",
        lastTriedAt: triedAt,
        lastStatus: 202,
        retrying: false,
      },
    ]);

    await owner.answer("Accept", ALICE);
    expect(await owner.list()).toEqual([]);
  });

  it("tells a delivery that still retries from one that was given up", async () => {
    const owner = await makeOwner({ deliveryMaxAttempts: 2 });
    await owner.follow(ALICE);
    await owner.runAlarm(503);
    expect(await owner.list()).toMatchObject([
      { state: "undelivered", lastStatus: 503, retrying: true },
    ]);

    advance(DAY);
    await owner.runAlarm("no-answer");
    expect(await owner.list()).toMatchObject([
      {
        state: "undelivered",
        lastTriedAt: new Date(Date.now()).toISOString(),
        lastStatus: null,
        retrying: false,
      },
    ]);
  });

  it("still retries while a newer follow of the same account is queued", async () => {
    const owner = await makeOwner({ deliveryMaxAttempts: 3 });
    await owner.follow(ALICE);
    await owner.runAlarm(503);
    // The first is due again after 2 minutes, for its third and last try.
    advance(HOUR);
    await owner.runAlarm(503);
    await owner.follow(ALICE);
    await owner.runAlarm(503);
    advance(3 * 60_000);
    await runInDurableObject(owner.stub, async (_instance, state) => {
      // Keep the newer one waiting, so only the first is tried and dropped.
      state.storage.sql.exec(
        `UPDATE delivery SET next_at = ? WHERE attempts = 1`,
        Date.now() + HOUR,
      );
    });
    await owner.runAlarm(503);
    const queued = await runInDurableObject(owner.stub, (_instance, state) =>
      state.storage.sql
        .exec<{ attempts: number }>(`SELECT attempts FROM delivery`)
        .toArray(),
    );
    expect(queued).toEqual([{ attempts: 1 }]);
    expect(await owner.list()).toMatchObject([
      { state: "undelivered", lastStatus: 503, retrying: true },
    ]);

    advance(2 * HOUR);
    await owner.runAlarm(202);
    expect(await owner.list()).toMatchObject([
      { state: "pending", retrying: false },
    ]);
  });

  it("shows a server that refuses the delivery as undelivered, with its status", async () => {
    const owner = await makeOwner();
    await owner.follow(ALICE);
    await owner.runAlarm(403);
    expect(await owner.list()).toMatchObject([
      { state: "undelivered", lastStatus: 403, retrying: false },
    ]);
  });

  it("counts an actor document that cannot be read as a failed try", async () => {
    const owner = await makeOwner({ deliveryMaxAttempts: 1 });
    await owner.follow(ALICE);
    await owner.runAlarm(202, false);
    expect(await owner.list()).toMatchObject([
      {
        state: "undelivered",
        lastTriedAt: expect.any(String) as string,
        lastStatus: null,
        retrying: false,
      },
    ]);
  });

  it("keeps a rejected follow for 30 days, out of /following", async () => {
    const owner = await makeOwner();
    await owner.follow(ALICE);
    await owner.runAlarm();
    await owner.answer("Reject", ALICE);
    expect(await owner.list()).toMatchObject([
      {
        actor: ALICE,
        state: "rejected",
        lastTriedAt: expect.any(String) as string,
        lastStatus: 202,
        retrying: false,
        rejectedAt: expect.any(String) as string,
      },
    ]);
    const following = await owner.handler(
      new Request(`${owner.id}/following`),
      testEnv,
      ctx,
    );
    expect(await following.json()).toMatchObject({ totalItems: 0 });

    advance(29 * DAY);
    await owner.runAlarm();
    expect(await owner.list()).toHaveLength(1);
    advance(2 * DAY);
    await owner.runAlarm();
    expect(await owner.list()).toEqual([]);
  });

  it("shows a peer that ends an accepted follow, but no Reject of nothing", async () => {
    const owner = await makeOwner();
    await owner.answer("Reject", BOB);
    expect(await owner.list()).toEqual([]);

    await owner.follow(ALICE);
    await owner.runAlarm();
    await owner.answer("Accept", ALICE);
    await owner.answer("Reject", ALICE);
    expect(await owner.list()).toMatchObject([
      { actor: ALICE, state: "rejected" },
    ]);
  });

  it("replaces a rejection when the owner follows again, and drops it on unfollow or block", async () => {
    const owner = await makeOwner();
    const reject = async (actor: string) => {
      await owner.follow(actor);
      await owner.runAlarm();
      await owner.answer("Reject", actor);
    };
    await reject(ALICE);
    await owner.follow(ALICE);
    expect(await owner.list()).toMatchObject([
      { actor: ALICE, state: "undelivered", rejectedAt: null },
    ]);

    await owner.runAlarm();
    await owner.answer("Reject", ALICE);
    await owner.unfollow(ALICE);
    expect(await owner.list()).toEqual([]);

    await reject(BOB);
    await owner.block(BOB);
    expect(await owner.list()).toEqual([]);
  });

  it("keeps a delivered follow pending when a second one fails", async () => {
    const owner = await makeOwner();
    await owner.follow(ALICE);
    await owner.runAlarm(202);
    await owner.follow(ALICE);
    await owner.runAlarm(404);
    expect(await owner.list()).toMatchObject([
      { state: "pending", lastStatus: 404 },
    ]);
  });

  it("does not count another delivery to the same actor as a try", async () => {
    const owner = await makeOwner();
    await owner.follow(ALICE);
    await owner.runAlarm(202);
    await runInDurableObject(owner.stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO delivery (inbox, json, attempts, next_at) VALUES (?, ?, 0, 0)`,
        `${ALICE}/in`,
        JSON.stringify({
          type: "Undo",
          object: { type: "Follow", object: ALICE },
        }),
      );
    });
    await owner.runAlarm(404);
    expect(await owner.list()).toMatchObject([
      { state: "pending", lastStatus: 202 },
    ]);
  });

  it("says unknown for a follow sent before the result was stored", async () => {
    const owner = await makeOwner();
    await runInDurableObject(owner.stub, async (_instance, state) => {
      const { sql } = state.storage;
      for (const column of ["delivery", "tried_at", "try_status"]) {
        sql.exec(`ALTER TABLE following DROP COLUMN ${column}`);
      }
      // One whose inbox was found, and one whose actor never resolved.
      sql.exec(
        `INSERT INTO following (actor, state, added_at, actor_type, inbox)
           VALUES (?, 'pending', 2, 'Person', ?), (?, 'pending', 1, 'Unknown', NULL)`,
        ALICE,
        `${ALICE}/in`,
        BOB,
      );
    });
    await evictDurableObject(owner.stub);
    expect(await owner.list()).toMatchObject([
      { actor: ALICE, state: "unknown", lastTriedAt: null, retrying: false },
      { actor: BOB, state: "undelivered", lastTriedAt: null, retrying: false },
    ]);

    // Still queued at the upgrade: one waits for its delivery, and one for its
    // actor document.
    await runInDurableObject(owner.stub, async (_instance, state) => {
      const follow = (object: string) =>
        JSON.stringify({ type: "Follow", actor: owner.id, object });
      const later = Date.now() + HOUR;
      state.storage.sql.exec(
        `INSERT INTO delivery (inbox, json, attempts, next_at) VALUES (?, ?, 1, ?)`,
        `${ALICE}/in`,
        follow(ALICE),
        later,
      );
      state.storage.sql.exec(
        `INSERT INTO pending_accept (kind, actor, json, attempts, next_at)
           VALUES ('deliver', ?, ?, 1, ?)`,
        BOB,
        follow(BOB),
        later,
      );
    });
    expect(await owner.list()).toMatchObject([
      { actor: ALICE, state: "undelivered", retrying: true },
      { actor: BOB, state: "undelivered", retrying: true },
    ]);
  });

  it("answers only the owner", async () => {
    const owner = await makeOwner();
    const ask = async (init?: RequestInit, to = owner) => {
      const url = `${to.id}/following/pending`;
      return (await to.handler(new Request(url, init), testEnv, ctx)).status;
    };
    const auth = (token: string) => ({ authorization: `Bearer ${token}` });
    expect(await ask()).toBe(401);
    expect(await ask({ headers: auth("wrong") })).toBe(401);
    // A wrong verb is 404, not 405: it must not confirm the route.
    expect(await ask({ method: "DELETE", headers: auth(TOKEN) })).toBe(404);
    const open = await makeOwner({ publishToken: undefined });
    expect(await ask({ headers: auth(TOKEN) }, open)).toBe(404);

    // Reached without the front door's owner check, the DO refuses it too.
    const config = resolveConfig({
      baseUrl: BASE,
      actor: { username: owner.id.split("/").pop()! },
      publicKeyPem,
    });
    const direct = await owner.stub.fetch(`${owner.id}/following/pending`, {
      headers: {
        [INTERNAL_HEADERS.config]: JSON.stringify(forwardedConfig(config)),
      },
    });
    expect(direct.status).toBe(404);
  });

  it("shows a follow of a moved account while the new address is checked (#645)", async () => {
    const owner = await makeOwner();
    await owner.follow(ALICE);
    await owner.runAlarm(202, { [ALICE]: { movedTo: BOB }, [BOB]: null });
    const [waiting, ...rest] = await owner.list();
    expect(rest).toEqual([]);
    expect(waiting).toMatchObject({
      actor: ALICE,
      state: "undelivered",
      lastStatus: null,
      retrying: true,
    });
    expect(waiting?.lastTriedAt).not.toBeNull();

    advance(HOUR);
    await owner.runAlarm(202, {
      [ALICE]: { movedTo: BOB },
      [BOB]: { alsoKnownAs: [ALICE] },
    });
    expect(await owner.list()).toMatchObject([
      { actor: BOB, state: "pending", lastStatus: 202, retrying: false },
    ]);
  });
});

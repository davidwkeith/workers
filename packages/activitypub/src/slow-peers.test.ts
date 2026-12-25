import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";

import {
  INTERNAL_HEADERS,
  deriveIris,
  type ActivityPubEnv,
  type ForwardedConfig,
} from "./config.js";

/**
 * Peers that answer, but do not end the answer. In a file of its own: with the
 * timers replaced, the alarms of other tests in a file would wait for ever.
 */

const testEnv = env as unknown as ActivityPubEnv;
const FRIEND = "https://friend.example/inbox";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("sends the deliveries although the actor documents do not end", async () => {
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
  const key = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
  );
  const iris = deriveIris("https://social.example", "slow");
  const config: ForwardedConfig = {
    iris,
    actorName: "slow",
    actorType: "Person",
    manuallyApprovesFollowers: false,
    manuallyApprovesJoins: false,
    verifyRelayedObjects: "tiered",
    moderators: [],
    pageSize: 50,
    deliveryMaxAttempts: 8,
    deliveryBaseDelayMs: 60_000,
    reportRetentionMs: 1000,
    keyId: iris.keyId,
    userAgent: "test-ua/1.0",
    privateKeyPem: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...key))}\n-----END PRIVATE KEY-----`,
  };
  const delivered: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      delivered.push(String(input));
      return new Response(null, { status: 202 });
    }
    // The headers come at once, and the body never ends.
    return new Response(new ReadableStream());
  });
  const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));
  await runInDurableObject(stub, async (instance, state) => {
    // Only this test runs the alarm.
    vi.spyOn(state.storage, "setAlarm").mockResolvedValue();
    for (let i = 0; i < 8; i++) {
      const actor = `https://remote.example/u/${i}`;
      await instance.fetch(
        new Request(iris.inbox, {
          method: "POST",
          headers: {
            "content-type": "application/activity+json",
            [INTERNAL_HEADERS.config]: JSON.stringify(config),
            [INTERNAL_HEADERS.signedActor]: actor,
          },
          body: JSON.stringify({
            id: `https://remote.example/f/${i}`,
            type: "Follow",
            actor,
            object: iris.id,
          }),
        }),
      );
    }
    const { sql } = state.storage;
    sql.exec(
      `INSERT INTO delivery (inbox, json, attempts, next_at) VALUES (?, '{}', 0, 0)`,
      FRIEND,
    );
    vi.useFakeTimers({
      now: Date.now() + 1000,
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    let ended = false;
    const alarm = instance.alarm().then(() => (ended = true));
    for (let second = 0; second < 300 && !ended; second++) {
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(ended).toBe(true);
    await alarm;
    expect(delivered).toEqual([FRIEND]);
    // The lookups stop at their budget. The rest is still due.
    expect(
      sql
        .exec<{ attempts: number; n: number }>(
          `SELECT attempts, COUNT(*) AS n FROM pending_accept
             GROUP BY attempts ORDER BY attempts`,
        )
        .toArray(),
    ).toEqual([
      { attempts: 0, n: 2 },
      { attempts: 1, n: 6 },
    ]);
  });
});

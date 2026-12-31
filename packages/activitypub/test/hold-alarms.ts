/**
 * No actor alarm fires by itself in a test: a test runs the alarm that it needs.
 *
 * All tests of a file share one global `fetch`, and the alarm of an actor fires
 * about a second after a test queued work. On a slow runner that is in the
 * middle of a later test. There it adds its requests to those that the test
 * counts, or takes a row from the queue that the test fills.
 *
 * So each alarm here is for one day later than the object asks. It is still
 * armed: `runDurableObjectAlarm` runs it at once, and `clear-alarms.ts` deletes
 * it. The class of the storage is not a global, so this gets it from an object.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { beforeAll } from "vitest";

import type { ActivityPubEnv } from "../src/config.js";

const DAY_MS = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  const { ACTOR } = env as unknown as ActivityPubEnv;
  const any = ACTOR.get(ACTOR.idFromName("https://hold-alarms.example/"));
  await runInDurableObject(any, (_instance, { storage }) => {
    const prototype = Object.getPrototypeOf(storage) as DurableObjectStorage;
    const { setAlarm } = prototype;
    prototype.setAlarm = function (at, options) {
      return setAlarm.call(this, Number(at) + DAY_MS, options);
    };
  });
});

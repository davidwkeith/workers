/**
 * Leave no actor alarm armed when a test file ends (#604).
 *
 * Tests queue outbound work (deliveries, auto-`Accept`s, verifications), and
 * each queue arms the actor DO's alarm. With no network in tests
 * (`test/no-network.ts` at the repo root) every attempt fails, so the alarm
 * re-arms itself `deliveryBaseDelayMs` (60 s) later. An alarm still armed at
 * the end of the run keeps the pool open until it fires: the run then takes
 * about 65 s instead of about 9 s, and an alarm that fires during shutdown
 * logs `Closing rpc while "resolve" was pending`.
 *
 * After each file, empty the queues of every actor DO first, so an alarm that
 * is running now finds nothing to re-arm, then delete the alarm. This file is
 * outside `src/`, so it is never built or published.
 */
import { env, listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { afterAll } from "vitest";

/** The tables `#armAlarm` (`src/object.ts`) reads `next_at` from. */
const QUEUES = [
  "delivery",
  "pending_accept",
  "verify_queue",
  "actor_profile_queue",
  "report_prune",
];

afterAll(async () => {
  const namespace = (env as { ACTOR: DurableObjectNamespace }).ACTOR;
  for (const id of await listDurableObjectIds(namespace)) {
    await runInDurableObject(namespace.get(id), async (_instance, state) => {
      for (const table of QUEUES)
        state.storage.sql.exec(`DELETE FROM ${table}`);
      await state.storage.deleteAlarm();
    });
  }
});

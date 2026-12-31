/**
 * Stop the queued work of every actor DO of this test file. `clear-alarms.ts`
 * calls it at the end of each file.
 */
import { env, listDurableObjectIds, runInDurableObject } from "cloudflare:test";

import type { ActivityPubEnv } from "../src/config.js";
import { ALARM_QUEUES } from "../src/object.js";

export async function clearActorAlarms(): Promise<void> {
  const namespace = (env as unknown as ActivityPubEnv).ACTOR;
  for (const id of await listDurableObjectIds(namespace)) {
    await runInDurableObject(namespace.get(id), async (_instance, state) => {
      for (const table of ALARM_QUEUES)
        state.storage.sql.exec(`DELETE FROM ${table}`);
      await state.storage.deleteAlarm();
    });
  }
}

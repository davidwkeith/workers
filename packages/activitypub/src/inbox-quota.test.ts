import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";

import type { ActivityPubEnv } from "./config.js";
import {
  HOST_QUOTA_BYTES,
  InboxQuota,
  TOTAL_QUOTA_BYTES,
} from "./inbox-quota.js";

const { ACTOR } = env as unknown as ActivityPubEnv;
const DAY = 24 * 60 * 60 * 1000;

it("counts for each server, for all together, and for each day", async () => {
  await runInDurableObject(ACTOR.get(ACTOR.newUniqueId()), (_, state) => {
    const quota = new InboxQuota(state.storage.sql);
    const half = HOST_QUOTA_BYTES / 2;
    expect(quota.take("a.example", half, DAY)).toBe(true);
    // The rows cost something too, so two halves are too much.
    expect(quota.take("a.example", half, DAY)).toBe(false);
    expect(quota.take("a.example", 100, DAY)).toBe(true);
    expect(quota.take("b.example", half, DAY)).toBe(true);

    quota.add("c.example", TOTAL_QUOTA_BYTES, DAY);
    expect(quota.take("d.example", 1, DAY)).toBe(false);

    expect(quota.take("a.example", half, 2 * DAY)).toBe(true);
    expect(
      state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM inbox_quota`)
        .one().n,
    ).toBe(2);
  });
});

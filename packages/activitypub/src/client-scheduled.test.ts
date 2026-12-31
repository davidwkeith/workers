import { runInDurableObject } from "cloudflare:test";
import {
  MIN_SCHEDULE_MS,
  SCHEDULED_TOO_SOON,
  type BackendPublishInput,
  type BackendScheduledStatus,
} from "@dwk/mastodon-api";
import { describe, expect, it, vi } from "vitest";

import { ALICE, makeOwner, type Json } from "../test/owner.js";
import { INTERNAL_HEADERS, type ActivityPubEnv } from "./config.js";
import { forwardedConfig } from "./handler.js";
import type { ActivityPubObject } from "./object.js";

/**
 * Posts from a Mastodon app that go out later, through the real Durable Object,
 * with stubbed peers.
 */

const FOLLOWER = "https://c.friend.example/users/carol";
const HOUR = 60 * 60 * 1000;
const tooSoon = { refused: 422, message: SCHEDULED_TOO_SOON };

/** An owner with one follower. */
async function makeWriter() {
  const owner = await makeOwner();
  const scheduled = owner.backend.scheduled!;
  await owner.sql(
    `INSERT INTO followers (actor, inbox, added_at, accepted_at)
       VALUES (?, ?, 1, 1)`,
    FOLLOWER,
    `${FOLLOWER}/in`,
  );
  await owner.sql(
    `INSERT INTO actor_cache (actor, json, fetched_at) VALUES (?, ?, ?)`,
    ALICE,
    JSON.stringify({ id: ALICE, preferredUsername: "Alice" }),
    Date.now(),
  );
  return {
    ...owner,
    scheduled,
    schedule: async (
      input: Partial<BackendPublishInput> = {},
      at = Date.now() + HOUR,
    ): Promise<BackendScheduledStatus> => {
      const post = await scheduled.create({ status: "later", ...input }, at);
      if ("refused" in post) throw new Error(post.message);
      return post;
    },
    /** The time of every scheduled post comes, before its next alarm. */
    arrive: () => owner.sql(`UPDATE scheduled_post SET next_at = 1`),
    ids: async () =>
      (await scheduled.page({ limit: 40 })).entries.map(({ id }) => id),
  };
}

const texts = (activities: readonly Json[]) =>
  activities.map(({ object }) => (object as Json).content);

describe("a scheduled post", () => {
  it("is nowhere until its time, and then goes out once", async () => {
    const owner = await makeWriter();
    const before = Date.now();
    const { id } = await owner.schedule({ status: "hi #web" });
    expect(await owner.deliver()).toEqual([]);
    expect(await owner.outbox()).toEqual([]);
    expect((await owner.backend.account()).counts.statuses).toBe(0);

    await owner.arrive();
    const sent = await owner.deliver();
    expect(sent.map(({ inbox }) => inbox)).toEqual([`${FOLLOWER}/in`]);
    const [activity] = await owner.outbox();
    expect(sent[0]!.activity.id).toBe(activity!.id);
    // The time of the post is when it went out.
    expect(Date.parse(activity!.published as string)).toBeGreaterThanOrEqual(
      before,
    );
    expect(await owner.scheduled.get(id)).toBeNull();

    // The alarm runs again.
    expect(await owner.deliver()).toEqual([]);
    expect(await owner.outbox()).toHaveLength(1);
  });

  it("is an app post like any other once it is out", async () => {
    const owner = await makeWriter();
    await owner.schedule({
      status: "hi",
      spoilerText: "careful",
      sensitive: true,
      visibility: "unlisted",
    });
    await owner.arrive();
    await owner.deliver();
    const { entries } = await owner.backend.timeline({ limit: 5 });
    expect(entries).toMatchObject([
      { activity: { object: { summary: "careful", sensitive: true } } },
    ]);
    const { id } = entries[0]!;
    expect(await owner.backend.statusSource!(id)).toEqual({
      text: "hi",
      spoilerText: "careful",
    });
    expect(await owner.backend.deleteStatus!(id)).toMatchObject({ id });
  });

  it("goes to the same people as a post that goes out now", async () => {
    const owner = await makeWriter();
    const parent = await owner.hold(ALICE);
    await owner.schedule({ status: "yes", inReplyToId: parent.status });
    await owner.schedule({
      status: "psst @alice@a.friend.example",
      visibility: "direct",
    });
    await owner.arrive();
    const sent = [...(await owner.deliver()), ...(await owner.deliver())];
    expect(
      sent.map(({ inbox, activity }) => [inbox, texts([activity])[0]]),
    ).toEqual(
      expect.arrayContaining([
        [`${FOLLOWER}/in`, "<p>yes</p>"],
        [`${ALICE}/in`, "<p>yes</p>"],
        [`${ALICE}/in`, expect.stringContaining("psst")],
      ]),
    );
    expect(sent).toHaveLength(3);
    // Only the reply is there for anyone who asks.
    const page = await owner.read(`${owner.config.iris.outbox}?page=1`);
    expect(await page.text()).not.toContain("psst");
  });

  it("goes out from an alarm on a cold isolate, with its poll", async () => {
    const owner = await makeWriter();
    await owner.schedule({
      poll: {
        options: ["a", "b"],
        expiresIn: 300,
        multiple: false,
        hideTotals: false,
      },
    });
    await owner.arrive();
    vi.stubGlobal("fetch", async () => new Response(null, { status: 202 }));
    try {
      await runInDurableObject(owner.stub, async (instance, state) => {
        const cold = new (instance.constructor as typeof ActivityPubObject)(
          state,
          {} as ActivityPubEnv,
        );
        await cold.alarm();
      });
    } finally {
      vi.unstubAllGlobals();
    }
    const [activity] = await owner.outbox();
    expect(texts([activity!])).toEqual(["<p>later</p>"]);
    // The time to vote starts when the post goes out.
    const endTime = Date.parse(activity!.published as string) + 300_000;
    expect(activity!.object).toMatchObject({
      type: "Question",
      endTime: new Date(endTime).toISOString(),
    });
    expect(await owner.sql(`SELECT next_at FROM poll_update`)).toEqual([
      { next_at: endTime },
    ]);
  });

  it("arms the alarm for the first of them", async () => {
    const owner = await makeWriter();
    const at = Date.now() + HOUR;
    const alarms = () =>
      runInDurableObject(owner.stub, async (_instance, state) =>
        vi.mocked(state.storage.setAlarm).mock.calls.at(-1),
      );
    const { id } = await owner.schedule({ status: "one" }, at);
    expect(await alarms()).toEqual([at]);
    await owner.schedule({ status: "two" }, at + HOUR);
    expect(await alarms()).toEqual([at]);
    await owner.scheduled.reschedule(id, at + 2 * HOUR);
    expect(await alarms()).toEqual([at + HOUR]);
  });

  it("waits for another try when it cannot be stored, alone", async () => {
    const owner = await makeWriter();
    await owner.schedule({ status: "bad" });
    await owner.schedule({ status: "good" });
    await owner.arrive();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // The row has left the table by then, and must be back in it. The tags are
    // there because the random id of the other post can have "bad" in it.
    await owner.sql(
      `CREATE TRIGGER full BEFORE INSERT ON outbox WHEN NEW.json LIKE '%<p>bad</p>%'
         BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
    );
    await owner.deliver();
    expect(warn.mock.calls.join()).toContain("scheduled_post.failed");
    await owner.sql(`DROP TRIGGER full`);
    const waiting = await owner.sql<{ input: string; next_at: number }>(
      `SELECT input, next_at FROM scheduled_post`,
    );
    expect(waiting).toMatchObject([{ input: expect.stringContaining("bad") }]);
    expect(waiting[0]!.next_at).toBeGreaterThan(Date.now());
    expect(await owner.outbox()).toHaveLength(1);

    await owner.arrive();
    await owner.deliver();
    expect(texts(await owner.outbox()).sort()).toEqual([
      "<p>bad</p>",
      "<p>good</p>",
    ]);
  });
});

describe("a request to schedule", () => {
  it("is refused when the post could not go out now either", async () => {
    const owner = await makeWriter();
    const at = Date.now() + HOUR;
    expect(
      await owner.scheduled.create({ status: "x", inReplyToId: "1" }, at),
    ).toMatchObject({ refused: 404 });
    expect(
      await owner.scheduled.create({ status: "x", visibility: "direct" }, at),
    ).toMatchObject({ refused: 422 });
    expect(await owner.ids()).toEqual([]);
  });

  it("needs a time that is more than 5 minutes away", async () => {
    const owner = await makeWriter();
    for (const at of [0, Date.now(), Date.now() + MIN_SCHEDULE_MS - 1000]) {
      expect(await owner.scheduled.create({ status: "x" }, at)).toEqual(
        tooSoon,
      );
    }
    const { id } = await owner.schedule({}, Date.now() + MIN_SCHEDULE_MS + 5e3);
    expect(await owner.scheduled.reschedule(id, Date.now())).toEqual(tooSoon);
  });

  it("answers a repeat with the first one, also when it is late", async () => {
    const owner = await makeWriter();
    const at = Date.now() + HOUR;
    const input = { status: "x", idempotencyKey: "k" };
    const [first, second] = await Promise.all([
      owner.schedule(input, at),
      owner.schedule(input, at),
    ]);
    expect(second).toEqual(first);
    // Without a key, only the same post at the same time is a repeat.
    const plain = await owner.schedule({ status: "y" }, at);
    expect(await owner.schedule({ status: "y" }, at)).toEqual(plain);
    const other = await owner.schedule({ status: "y" }, at + 1);
    expect(other.id).not.toBe(plain.id);

    // Too near now, but the app only asks what became of its request.
    vi.spyOn(Date, "now").mockReturnValue(at - 1000);
    await owner.sql(`UPDATE client_post SET until = ?`, at + HOUR);
    expect(await owner.schedule(input, at)).toEqual(first);
    vi.restoreAllMocks();

    await owner.arrive();
    await owner.deliver();
    expect(await owner.scheduled.create(input, at)).toMatchObject({
      refused: 422,
      message: expect.stringContaining("already out"),
    });
    expect(await owner.outbox()).toHaveLength(3);
  });

  it("does not stand for a post that goes out now", async () => {
    const owner = await makeWriter();
    await owner.schedule({ idempotencyKey: "k" });
    expect(
      await owner.backend.publishStatus!({
        status: "now",
        idempotencyKey: "k",
      }),
    ).toMatchObject({ activity: { object: { content: "<p>now</p>" } } });
  });

  it("is refused when 300 posts wait", async () => {
    const owner = await makeWriter();
    await owner.sql(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
       INSERT INTO scheduled_post (next_at, activity_id, input, post)
         SELECT ${Date.now() + HOUR}, i, '{}', '{}' FROM n`,
    );
    expect(
      await owner.scheduled.create({ status: "x" }, Date.now() + HOUR),
    ).toMatchObject({
      refused: 422,
      message: expect.stringContaining("limit of 300"),
    });
  });

  it("needs the markers of the front door", async () => {
    const owner = await makeWriter();
    const send = (method: string, headers: Record<string, string>) =>
      owner.stub.fetch(`${owner.me}/__client/scheduled`, {
        method,
        headers: {
          [INTERNAL_HEADERS.config]: JSON.stringify(
            forwardedConfig(owner.config),
          ),
          ...headers,
        },
        ...(method === "GET" ? {} : { body: "{}" }),
      });
    expect((await send("GET", {})).status).toBe(404);
    for (const method of ["POST", "PUT", "DELETE"]) {
      const answer = await send(method, { [INTERNAL_HEADERS.internal]: "1" });
      expect(answer.status, method).toBe(403);
    }
  });
});

describe("the list of scheduled posts", () => {
  it("has what the app sent, the latest first, in pages", async () => {
    const owner = await makeWriter();
    const at = Date.now() + HOUR;
    const input = {
      status: "a <b> @x",
      spoilerText: "cw",
      visibility: "private",
    } as const;
    const first = await owner.schedule(input, at);
    expect(first).toEqual({ id: "1", scheduledAt: at, input });
    expect(await owner.scheduled.get("1")).toEqual(first);
    await owner.schedule({ status: "two" });
    await owner.schedule({ status: "three" });

    const page = await owner.scheduled.page({ limit: 2 });
    expect(page).toMatchObject({
      entries: [{ id: "3" }, { id: "2" }],
      firstCursor: "3",
      lastCursor: "2",
    });
    expect(await owner.scheduled.page({ limit: 2, maxId: "2" })).toMatchObject({
      entries: [first],
    });
  });

  it("does not have a cancelled post, which never goes out", async () => {
    const owner = await makeWriter();
    const at = Date.now() + HOUR;
    const post = await owner.schedule({}, at);
    expect(await owner.scheduled.cancel(post.id)).toEqual(post);
    expect(await owner.scheduled.cancel(post.id)).toBeNull();
    expect(await owner.scheduled.reschedule(post.id, at + HOUR)).toBeNull();
    await owner.arrive();
    expect(await owner.deliver()).toEqual([]);
    expect(await owner.outbox()).toEqual([]);
    // The same post again is a new one.
    expect((await owner.schedule({}, at)).id).not.toBe(post.id);
  });

  it("takes another time", async () => {
    const owner = await makeWriter();
    const { id, input } = await owner.schedule();
    const at = Date.now() + 3 * HOUR;
    const moved = { id, scheduledAt: at, input };
    expect(await owner.scheduled.reschedule(id, at)).toEqual(moved);
    expect(await owner.scheduled.get(id)).toEqual(moved);
  });

  it("knows no other ids", async () => {
    const { scheduled } = await makeWriter();
    for (const id of ["9", "x", "1 OR 1=1", "9".repeat(30)]) {
      expect(await scheduled.get(id)).toBeNull();
      expect(await scheduled.cancel(id)).toBeNull();
      expect(await scheduled.reschedule(id, Date.now() + HOUR)).toBeNull();
    }
  });
});

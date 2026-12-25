import { describe, expect, it } from "vitest";

import {
  ALICE,
  NEW_ALICE as BOB,
  makeOwner,
  type Json,
} from "../test/owner.js";

/**
 * Reports from a Mastodon app: `report` through the real Durable Object, with
 * stubbed peers.
 */

async function makeReporter(overrides: Parameters<typeof makeOwner>[0] = {}) {
  const owner = await makeOwner(overrides);
  return {
    ...owner,
    report: (input: Json = {}) =>
      owner.backend.report!({
        actor: ALICE,
        statusIds: [],
        comment: "Sells pills",
        category: "spam",
        forward: true,
        ...input,
      }),
    kept: () => owner.sql<Json>(`SELECT * FROM client_report ORDER BY id`),
  };
}

/** A server that has one inbox for all of its accounts. */
const SHARED = {
  [ALICE]: { endpoints: { sharedInbox: "https://a.friend.example/shared" } },
};

describe("a report from an app", () => {
  it("goes to the server of the account, and to no other", async () => {
    const owner = await makeReporter();
    // Someone who must not get it.
    await owner.sql(
      `INSERT INTO followers (actor, inbox, added_at, accepted_at)
         VALUES (?, ?, 1, 1)`,
      BOB,
      `${BOB}/in`,
    );
    const [first, second] = [await owner.hold(ALICE), await owner.hold(ALICE)];
    const answer = await owner.report({
      statusIds: [first.status, second.status],
    });
    expect(answer).toEqual({ id: "1", createdAt: expect.any(Number) });

    const sent = await owner.deliver(202, SHARED);
    // The whole activity: what is not here is not told, as the category.
    expect(sent).toEqual([
      {
        inbox: `${ALICE}/in`,
        activity: {
          "@context": "https://www.w3.org/ns/activitystreams",
          id: expect.stringMatching(`^${owner.me}#reports/`),
          type: "Flag",
          actor: owner.me,
          content: "Sells pills",
          object: [ALICE, first.iri, second.iri],
        },
      },
    ]);
    expect(await owner.deliver()).toEqual([]);
  });

  it("is not public", async () => {
    const owner = await makeReporter();
    await owner.report();
    await owner.deliver();
    expect(await owner.outbox()).toEqual([]);
    const outbox = await owner.read(`${owner.config.iris.outbox}?page=1`);
    expect(outbox.status).toBe(200);
    expect(await outbox.text()).not.toContain("Flag");
  });

  it("is kept, and sent to nobody, without forward", async () => {
    const owner = await makeReporter();
    const { iri, status } = await owner.hold(ALICE);
    expect(
      await owner.report({ statusIds: [status], forward: false }),
    ).toMatchObject({ id: "1" });
    // Not even a request for the profile of the account.
    const asked: string[] = [];
    const sent = await owner.deliver(202, {}, async (url) => {
      asked.push(url);
    });
    expect(sent).toEqual([]);
    expect(asked).toEqual([]);
    expect(await owner.kept()).toMatchObject([
      {
        actor: ALICE,
        posts: JSON.stringify([iri]),
        comment: "Sells pills",
        category: "spam",
        forwarded: 0,
      },
    ]);
  });

  it("is deleted after the time for reports, and its id is not used again", async () => {
    const owner = await makeReporter({ reportRetentionDays: 7 });
    for (const forward of [true, false]) await owner.report({ forward });
    await owner.deliver();
    const day = 24 * 60 * 60 * 1000;
    expect(
      (await owner.kept()).map(
        (row) => Number(row.next_at) - Number(row.created_at),
      ),
    ).toEqual([7 * day, 7 * day]);
    await owner.sql(`UPDATE client_report SET next_at = 1`);
    await owner.deliver();
    expect(await owner.kept()).toEqual([]);
    expect(await owner.report()).toMatchObject({ id: "3" });
  });

  it("goes to the old address when the account moved", async () => {
    const owner = await makeReporter();
    await owner.report();
    const sent = await owner.deliver(202, { [ALICE]: { movedTo: BOB } });
    expect(sent.map(({ inbox }) => inbox)).toEqual([`${ALICE}/in`]);
  });

  it("is sent again when the server does not answer", async () => {
    const owner = await makeReporter();
    await owner.report();
    const [first] = await owner.deliver(503);
    const [second] = await owner.deliver();
    expect(second).toEqual(first);
    expect(await owner.deliver()).toEqual([]);
  });

  it("names a boost by the address of the boost", async () => {
    const owner = await makeReporter();
    const { status } = await owner.hold(ALICE);
    const id = `${ALICE}/boost`;
    await owner.sql(
      `UPDATE inbox SET id = ?1, json = ?2`,
      id,
      JSON.stringify({ id, type: "Announce", actor: ALICE, object: BOB }),
    );
    await owner.report({ statusIds: [status] });
    expect(await owner.deliver()).toMatchObject([
      { activity: { object: [ALICE, id] } },
    ]);
  });

  it("can name a post that a group relayed, for the group or the author", async () => {
    const owner = await makeReporter();
    const { iri, status } = await owner.hold(ALICE);
    await owner.sql(`UPDATE inbox SET relayed_by = ?`, BOB);
    for (const actor of [ALICE, BOB]) {
      await owner.report({ actor, statusIds: [status] });
    }
    expect(await owner.deliver()).toMatchObject([
      { inbox: `${ALICE}/in`, activity: { object: [ALICE, iri] } },
      { inbox: `${BOB}/in`, activity: { object: [BOB, iri] } },
    ]);
  });

  it("does nothing when a post is not one of the account", async () => {
    const owner = await makeReporter();
    const own = await owner.backend.publishStatus!({ status: "Mine" });
    const alice = await owner.hold(ALICE);
    const bob = await owner.hold(BOB);
    await owner.deliver();
    for (const id of [bob.status, (own as { id: string }).id, "1", "nope"]) {
      expect(await owner.report({ statusIds: [alice.status, id] })).toBeNull();
    }
    expect(await owner.kept()).toEqual([]);
    expect(await owner.deliver()).toEqual([]);
  });

  it("does nothing for the owner or an address that is not safe", async () => {
    const owner = await makeReporter();
    for (const actor of [
      owner.me,
      "http://a.friend.example/users/alice",
      "https://127.0.0.1/users/x",
      "nope",
    ]) {
      expect(await owner.report({ actor })).toBeNull();
    }
    expect(await owner.kept()).toEqual([]);
  });
});

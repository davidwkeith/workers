import { evictDurableObject } from "cloudflare:test";
import type { BackendEntry, BackendRefusal } from "@dwk/mastodon-api";
import { readPoll } from "@dwk/mastodon-api";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ALICE,
  NEW_ALICE as BOB,
  makeOwner,
  type Json,
} from "../test/owner.js";

/** Polls in a Mastodon app, through the real Durable Object. */

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const CAROL = "https://c.friend.example/users/carol";
const HOUR = 3_600_000;

afterEach(() => {
  vi.useRealTimers();
});

const posted = (entry: BackendEntry | BackendRefusal | null): BackendEntry => {
  if (!entry || "refused" in entry) throw new Error(entry?.message ?? "none");
  return entry;
};
const objectOf = (entry: BackendEntry | null) => entry!.activity.object as Json;

/** Options as another server sends them. */
const options = (votes: Record<string, number | null>) =>
  Object.entries(votes).map(([name, totalItems]) => ({
    type: "Note",
    name,
    replies: { type: "Collection", totalItems },
  }));

async function makeVoter() {
  const owner = await makeOwner();
  await owner.follow(ALICE);
  await owner.deliver();
  await owner.accept(ALICE);
  const receive = async (type: string, actor: string, fields: Json) => {
    const response = await owner.receive({
      id: `${actor}/${crypto.randomUUID()}`,
      type,
      actor,
      to: [PUBLIC],
      ...fields,
    });
    expect(response.ok, await response.text()).toBe(true);
  };
  const question = (id: string, fields: Json = {}): Json => ({
    id,
    type: "Question",
    attributedTo: ALICE,
    content: "<p>Tea?</p>",
    to: [PUBLIC],
    oneOf: options({ Yes: 3, No: 1 }),
    votersCount: 4,
    endTime: new Date(Date.now() + HOUR).toISOString(),
    ...fields,
  });
  const home = async () =>
    (await owner.backend.timeline({ limit: 40 })).entries;
  return {
    ...owner,
    arrive: receive,
    /** The body of a public address. */
    page: async (url: string) => (await owner.read(url)).text(),
    home,
    question,
    /** A poll of Alice arrives; its address and its id in the app. */
    poll: async (fields: Json = {}) => {
      const iri = `${ALICE}/${crypto.randomUUID()}`;
      await receive("Create", ALICE, { object: question(iri, fields) });
      const entry = (await home()).find((item) => objectOf(item).id === iri);
      return { iri, id: entry!.id };
    },
    read: async (id: string) => {
      const entry = await owner.backend.entry(id);
      return {
        ...readPoll(objectOf(entry)),
        chosen: entry!.viewer!.pollVotes,
      };
    },
  };
}

describe("a poll of someone else", () => {
  it("is in the home timeline", async () => {
    const owner = await makeVoter();
    const { id } = await owner.poll();
    expect((await owner.home()).map((entry) => entry.id)).toEqual([id]);
    expect(await owner.read(id)).toMatchObject({
      multiple: false,
      options: [
        { title: "Yes", votes: 3 },
        { title: "No", votes: 1 },
      ],
      voters: 4,
      chosen: [],
    });
  });

  it("takes a vote when some options make no sense", async () => {
    const owner = await makeVoter();
    const { id } = await owner.poll({
      oneOf: [null, "Maybe", ...options({ Yes: 3, No: 1 })],
    });
    posted(await owner.backend.vote!(id, [0]));
    expect(await owner.read(id)).toMatchObject({
      options: [{ votes: 4 }, { votes: 1 }],
      chosen: ["Yes"],
    });
    expect(await owner.deliver()).toHaveLength(1);
  });

  it("sends a vote to the author alone, and counts it", async () => {
    const owner = await makeVoter();
    await owner.sql(
      `INSERT INTO followers (actor, inbox, added_at, accepted_at)
         VALUES (?, ?, 1, 1)`,
      CAROL,
      `${CAROL}/in`,
    );
    const { id, iri } = await owner.poll();
    const before = await owner.outbox();
    const entry = posted(await owner.backend.vote!(id, [1]));
    expect(entry.id).toBe(id);
    expect(entry.viewer!.pollVotes).toEqual(["No"]);
    expect(readPoll(objectOf(entry))).toMatchObject({
      options: [{ votes: 3 }, { votes: 2 }],
      voters: 5,
    });

    const sent = await owner.deliver();
    expect(sent).toEqual([
      { inbox: `${ALICE}/in`, activity: expect.anything() as Json },
    ]);
    const { activity } = sent[0]!;
    expect(activity).toMatchObject({
      type: "Create",
      actor: owner.me,
      to: [ALICE],
      object: {
        type: "Note",
        name: "No",
        inReplyTo: iri,
        attributedTo: owner.me,
        to: [ALICE],
      },
    });
    expect(activity.object).not.toHaveProperty("content");
    expect(await owner.outbox()).toEqual(before);
    const outbox = await owner.page(`${owner.me}/outbox?page=1`);
    expect(outbox).not.toContain("votes/");
  });

  it("refuses a second vote, also when two presses arrive together", async () => {
    const owner = await makeVoter();
    const { id } = await owner.poll();
    const answers = await Promise.all([
      owner.backend.vote!(id, [0]),
      owner.backend.vote!(id, [0]),
    ]);
    const refusal = {
      refused: 422,
      message: "Validation failed: You have already voted on this poll",
    };
    expect(answers.filter((answer) => "refused" in answer!)).toEqual([refusal]);
    expect(await owner.backend.vote!(id, [1])).toEqual(refusal);
    expect(await owner.read(id)).toMatchObject({
      options: [{ votes: 4 }, { votes: 1 }],
      chosen: ["Yes"],
    });
    expect(await owner.deliver()).toHaveLength(1);
  });

  it("refuses a vote after the end, and one that the poll does not have", async () => {
    const owner = await makeVoter();
    const ended = [
      { endTime: "2026-01-01T00:00:00Z" },
      { closed: "2026-01-01T00:00:00Z" },
      { closed: true },
    ];
    for (const fields of ended) {
      const { id } = await owner.poll(fields);
      expect(await owner.backend.vote!(id, [0])).toMatchObject({
        refused: 422,
        message: "Validation failed: The poll has already ended",
      });
    }
    const { id } = await owner.poll();
    expect(await owner.backend.vote!(id, [2])).toMatchObject({
      message: "Validation failed: The chosen vote option does not exist",
    });
    expect(await owner.backend.vote!(id, [-1])).toMatchObject({ refused: 422 });
    expect(await owner.backend.vote!(id, [0, 1])).toMatchObject({
      message: "Validation failed: You can choose only one option",
    });
    const note = await owner.hold(ALICE);
    expect(await owner.backend.vote!(note.status, [0])).toBeNull();
    expect(await owner.backend.vote!("12345678", [0])).toBeNull();
    expect(await owner.deliver()).toEqual([]);
    expect(await owner.read(id)).toMatchObject({ voters: 4, chosen: [] });
  });

  it("takes more than one choice where the poll does", async () => {
    const owner = await makeVoter();
    const { id } = await owner.poll({
      oneOf: undefined,
      anyOf: options({ Red: 2, Green: 0, Blue: null }),
    });
    posted(await owner.backend.vote!(id, [0, 1]));
    expect(await owner.read(id)).toMatchObject({
      multiple: true,
      options: [{ votes: 3 }, { votes: 1 }, { votes: null }],
      voters: 5,
      chosen: ["Green", "Red"],
    });
    expect(await owner.backend.vote!(id, [1, 2])).toMatchObject({
      refused: 422,
    });
    posted(await owner.backend.vote!(id, [2]));
    expect(await owner.read(id)).toMatchObject({ voters: 5 });
    const names = (await owner.deliver()).map(
      ({ activity }) => (activity.object as Json).name,
    );
    expect(names.sort()).toEqual(["Blue", "Green", "Red"]);
  });

  it("shows new results in the same post", async () => {
    const owner = await makeVoter();
    const { id, iri } = await owner.poll();
    posted(await owner.backend.vote!(id, [0]));
    const closed = new Date(Date.now() - 1000).toISOString();
    await owner.arrive("Update", ALICE, {
      object: owner.question(iri, {
        oneOf: options({ Yes: 10, No: 5 }),
        votersCount: 15,
        closed,
      }),
    });
    expect((await owner.home()).map((entry) => entry.id)).toEqual([id]);
    expect(await owner.read(id)).toMatchObject({
      options: [{ votes: 10 }, { votes: 5 }],
      voters: 15,
      endsAt: Date.parse(closed),
      chosen: ["Yes"],
    });
    expect(await owner.backend.statusHistory!(id)).toHaveLength(1);
  });

  it("takes results only from the author, and of a poll that is held", async () => {
    const owner = await makeVoter();
    const { id, iri } = await owner.poll();
    const forged = { oneOf: options({ Yes: 99, No: 99 }) };
    await expect(
      owner.arrive("Update", BOB, {
        object: owner.question(iri, { ...forged, attributedTo: BOB }),
      }),
    ).rejects.toThrow("not on the server");
    await owner.arrive("Update", ALICE, {
      object: owner.question(`${ALICE}/unknown`, forged),
    });
    expect(await owner.read(id)).toMatchObject({ voters: 4 });
    const shown = (await owner.home()).filter(
      (entry) => entry.activity.actor === ALICE,
    );
    expect(shown.map((entry) => entry.id)).toEqual([id]);
  });

  it("lets the owner vote again when the options change", async () => {
    const owner = await makeVoter();
    const { id, iri } = await owner.poll();
    posted(await owner.backend.vote!(id, [0]));
    await owner.arrive("Update", ALICE, {
      object: owner.question(iri, {
        oneOf: options({ Coffee: 0, No: 0 }),
        updated: new Date().toISOString(),
      }),
    });
    const [edited] = await owner.home();
    expect(edited!.viewer!.pollVotes).toEqual([]);
    expect(await owner.backend.statusHistory!(id)).toHaveLength(2);
    posted(await owner.backend.vote!(id, [0]));
    expect((await owner.deliver()).at(-1)!.activity.object).toMatchObject({
      name: "Coffee",
    });
  });

  it("forgets the vote with the post", async () => {
    const owner = await makeVoter();
    const { id, iri } = await owner.poll();
    posted(await owner.backend.vote!(id, [0]));
    await owner.arrive("Delete", ALICE, { object: iri });
    expect(await owner.sql(`SELECT * FROM poll_vote`)).toEqual([]);
  });

  it("puts the results that an older version stored into the post", async () => {
    const owner = await makeVoter();
    const { id, iri } = await owner.poll();
    const store = (object: Json) =>
      owner.sql(
        `INSERT INTO inbox (id, json, received_at, object_type, type)
           VALUES (?, ?, ?, 'Question', 'Update')`,
        crypto.randomUUID(),
        JSON.stringify({ type: "Update", actor: ALICE, to: [PUBLIC], object }),
        Date.now(),
      );
    await store(owner.question(iri, { oneOf: options({ Yes: 5, No: 1 }) }));
    await store(owner.question(iri, { content: "<p>Really, tea?</p>" }));
    await store(owner.question(iri, { oneOf: options({ Yes: 8, No: 2 }) }));
    await store(owner.question(`${ALICE}/unknown`));
    await owner.sql(`DELETE FROM kv WHERE k = 'pollUpdatesFolded'`);
    await owner.restart();
    // The edits stay: one changes the text, and one changes it back.
    expect(
      (await owner.backend.statusHistory!(id))!.map(
        (version) => objectOf(version).content,
      ),
    ).toEqual(["<p>Tea?</p>", "<p>Really, tea?</p>", "<p>Tea?</p>"]);
    expect(await owner.read(id)).toMatchObject({
      options: [{ votes: 8 }, { votes: 2 }],
    });
    const rows = await owner.sql(
      `SELECT seq FROM inbox WHERE object_type = 'Question'`,
    );
    expect(rows).toHaveLength(3);
  });
});

describe("a poll of the owner", () => {
  /** An owner with one follower, and a poll that is open for an hour. */
  async function makeAsker(
    input: {
      multiple?: boolean;
      hideTotals?: boolean;
      visibility?: "public" | "private" | "direct";
    } = {},
  ) {
    const owner = await makeVoter();
    await owner.sql(
      `INSERT INTO followers (actor, inbox, added_at, accepted_at)
         VALUES (?, ?, 1, 1)`,
      CAROL,
      `${CAROL}/in`,
    );
    const { visibility = "public", ...poll } = input;
    const entry = posted(
      await owner.backend.publishStatus!({
        status: "Lunch?",
        visibility,
        poll: {
          options: ["Soup", "Salad"],
          expiresIn: 3600,
          multiple: false,
          hideTotals: false,
          ...poll,
        },
      }),
    );
    const iri = objectOf(entry).id as string;
    const vote = (actor: string, name: string, fields: Json = {}) => {
      const id = `${actor}#votes/${crypto.randomUUID()}`;
      return owner.arrive("Create", actor, {
        id: `${id}/activity`,
        to: [owner.me],
        object: {
          id,
          type: "Note",
          name,
          attributedTo: actor,
          inReplyTo: iri,
          to: owner.me,
          ...fields,
        },
      });
    };
    return {
      ...owner,
      id: entry.id,
      iri,
      vote,
      created: await owner.deliver(),
      /** Make the results that wait due, and send them. */
      results: async () => {
        await owner.sql(`UPDATE poll_update SET next_at = 0`);
        const sent = await owner.deliver();
        return sent.filter(({ activity }) => activity.type === "Update");
      },
      queued: async () =>
        (
          await owner.sql<{ next_at: number }>(
            `SELECT next_at FROM poll_update`,
          )
        )
          .map(({ next_at: at }) => at - Date.now())
          .at(0),
    };
  }

  it("goes out as a Question", async () => {
    const owner = await makeAsker();
    expect(owner.created).toHaveLength(1);
    const { activity } = owner.created[0]!;
    const object = activity.object as Json;
    expect(activity.type).toBe("Create");
    expect(JSON.stringify(activity["@context"])).toContain("votersCount");
    expect(object).toMatchObject({
      type: "Question",
      content: "<p>Lunch?</p>",
      oneOf: options({ Soup: 0, Salad: 0 }),
      votersCount: 0,
    });
    expect(object).not.toHaveProperty("anyOf");
    expect(
      Date.parse(object.endTime as string) -
        Date.parse(object.published as string),
    ).toBe(HOUR);
    expect((await owner.home())[0]!.id).toBe(owner.id);
    expect(await owner.backend.vote!(owner.id, [0])).toEqual({
      refused: 422,
      message: "Validation failed: You cannot vote in your own polls",
    });
  });

  it("counts one vote for each person, and makes no post of it", async () => {
    const owner = await makeAsker();
    await owner.vote(ALICE, "Soup");
    await owner.vote(ALICE, "Salad");
    await owner.vote(ALICE, "Soup");
    await owner.vote(BOB, "Soup");
    expect(await owner.read(owner.id)).toMatchObject({
      options: [{ votes: 2 }, { votes: 0 }],
      voters: 2,
    });
    const { entries } = await owner.backend.notifications({ limit: 40 });
    expect(entries).toEqual([]);
    const { interactions } = (await owner.backend.entry(owner.id))!;
    expect(interactions).toMatchObject({ replies: 0 });
    // Anyone who reads the post gets the results, and not who voted.
    const page = await owner.page(owner.iri);
    expect(JSON.parse(page)).toMatchObject({
      votersCount: 2,
      oneOf: options({ Soup: 2, Salad: 0 }),
    });
    expect(page).not.toContain(ALICE);
  });

  it("counts each option once in a poll with more choices", async () => {
    const owner = await makeAsker({ multiple: true });
    await owner.vote(ALICE, "Soup");
    await owner.vote(ALICE, "Salad");
    await owner.vote(ALICE, "Soup");
    expect(await owner.read(owner.id)).toMatchObject({
      multiple: true,
      options: [{ votes: 1 }, { votes: 1 }],
      voters: 1,
    });
  });

  it("keeps a reply that is not a vote", async () => {
    const owner = await makeAsker();
    await owner.vote(ALICE, "Soup", { content: "<p>With bread</p>" });
    await owner.vote(ALICE, "Pizza");
    const { entries } = await owner.backend.notifications({ limit: 40 });
    expect(entries).toHaveLength(2);
    expect(await owner.read(owner.id)).toMatchObject({ voters: 0 });
  });

  it("sends the results to the readers and the voters, some time after a vote", async () => {
    const owner = await makeAsker();
    expect(await owner.queued()).toBeGreaterThan(HOUR - 60_000);
    await owner.vote(ALICE, "Soup");
    await owner.vote(CAROL, "Salad");
    expect(await owner.queued()).toBeLessThanOrEqual(180_000);
    expect(await owner.deliver()).toEqual([]);
    const before = await owner.outbox();
    const sent = await owner.results();
    expect(sent.map(({ inbox }) => inbox).sort()).toEqual([
      `${ALICE}/in`,
      `${CAROL}/in`,
    ]);
    const { activity } = sent[0]!;
    expect(activity).toMatchObject({ actor: owner.me, to: [PUBLIC] });
    expect(activity.object).toMatchObject({
      id: owner.iri,
      type: "Question",
      content: "<p>Lunch?</p>",
      votersCount: 2,
      oneOf: options({ Soup: 1, Salad: 1 }),
    });
    expect(activity.object).not.toHaveProperty("closed");
    // Mastodon takes an `updated` as an edit of the text.
    expect(activity.object).not.toHaveProperty("updated");
    expect(await owner.outbox()).toEqual(before);
    // The end still waits.
    expect(await owner.queued()).toBeGreaterThan(HOUR - 60_000);
  });

  it("closes at the end, also with no request to the site", async () => {
    const owner = await makeAsker();
    await owner.vote(ALICE, "Soup");
    vi.useFakeTimers({ now: Date.now() + HOUR + 1000, toFake: ["Date"] });
    await owner.vote(BOB, "Soup");
    // The alarm can start with no request, and so with no configuration.
    await evictDurableObject(owner.stub);
    const sent = await owner.results();
    expect(sent.map(({ inbox }) => inbox).sort()).toEqual([
      `${ALICE}/in`,
      `${CAROL}/in`,
    ]);
    const object = sent[0]!.activity.object as Json;
    expect(object).toMatchObject({
      closed: object.endTime,
      votersCount: 1,
      oneOf: options({ Soup: 1, Salad: 0 }),
    });
    for (const table of ["poll_vote", "poll_update"]) {
      expect(await owner.sql(`SELECT * FROM ${table}`)).toEqual([]);
    }
    expect(await owner.read(owner.id)).toMatchObject({ voters: 1 });
  });

  it("hides the results until the end when the owner asks for it", async () => {
    const owner = await makeAsker({ hideTotals: true });
    const hidden = options({ Soup: null, Salad: null });
    expect(owner.created[0]!.activity.object).toMatchObject({ oneOf: hidden });
    await owner.vote(ALICE, "Soup");
    expect(await owner.queued()).toBeGreaterThan(HOUR - 60_000);
    expect(JSON.parse(await owner.page(owner.iri))).toMatchObject({
      oneOf: hidden,
      votersCount: 1,
    });
    vi.useFakeTimers({ now: Date.now() + HOUR + 1000, toFake: ["Date"] });
    expect((await owner.results())[0]!.activity.object).toMatchObject({
      oneOf: options({ Soup: 1, Salad: 0 }),
    });
  });

  it("counts only the votes of people who can read it", async () => {
    const owner = await makeAsker({ visibility: "private" });
    await owner.vote(ALICE, "Soup");
    await owner.vote(CAROL, "Soup");
    expect(await owner.read(owner.id)).toMatchObject({ voters: 1 });
    const sent = await owner.results();
    expect(sent.map(({ inbox }) => inbox)).toEqual([`${CAROL}/in`]);
    expect(sent[0]!.activity.to).toEqual([`${owner.me}/followers`]);
    expect((await owner.page(owner.iri)).includes("Soup")).toBe(false);
  });

  it("keeps the votes through an edit, and tells the voters", async () => {
    const owner = await makeAsker();
    await owner.vote(ALICE, "Soup");
    posted(await owner.backend.editStatus!(owner.id, { status: "Dinner?" }));
    const sent = await owner.deliver();
    expect(sent.map(({ inbox }) => inbox).sort()).toEqual([
      `${ALICE}/in`,
      `${CAROL}/in`,
    ]);
    expect(sent[0]!.activity.object).toMatchObject({
      type: "Question",
      content: "<p>Dinner?</p>",
      votersCount: 1,
      oneOf: options({ Soup: 1, Salad: 0 }),
    });
    await owner.vote(BOB, "Salad");
    expect(await owner.read(owner.id)).toMatchObject({
      options: [{ votes: 1 }, { votes: 1 }],
    });
    expect((await owner.results())[0]!.activity.object).toMatchObject({
      content: "<p>Dinner?</p>",
      votersCount: 2,
    });
  });

  it("is gone for the voters too when the owner deletes it", async () => {
    const owner = await makeAsker();
    await owner.vote(ALICE, "Soup");
    posted(await owner.backend.deleteStatus!(owner.id));
    const sent = await owner.deliver();
    expect(
      sent.map(({ inbox, activity }) => [inbox, activity.type]).sort(),
    ).toEqual([
      [`${ALICE}/in`, "Delete"],
      [`${CAROL}/in`, "Delete"],
    ]);
    // This one was on its way. It must not look like a reply.
    await owner.vote(BOB, "Soup");
    for (const table of ["poll_vote", "poll_update", "inbox"]) {
      expect(await owner.sql(`SELECT * FROM ${table}`)).toEqual([]);
    }
    const { entries } = await owner.backend.notifications({ limit: 5 });
    expect(entries).toEqual([]);
  });
});

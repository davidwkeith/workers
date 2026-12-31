import { runInDurableObject } from "cloudflare:test";
import type { BackendEntry, BackendRefusal } from "@dwk/mastodon-api";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ALICE,
  NEW_ALICE as BOB,
  makeOwner,
  type Json,
} from "../test/owner.js";

import { INTERNAL_HEADERS } from "./config.js";
import { forwardedConfig } from "./handler.js";

/** Quotes in a Mastodon app, through the real Durable Object. */

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";

afterEach(() => {
  vi.useRealTimers();
});

const posted = (entry: BackendEntry | BackendRefusal | null): BackendEntry => {
  if (!entry || "refused" in entry) throw new Error(entry?.message ?? "none");
  return entry;
};
const objectOf = (entry: BackendEntry | null) => entry!.activity.object as Json;
const canQuote = (...automaticApproval: string[]) => ({
  interactionPolicy: { canQuote: { automaticApproval } },
});
/** What an app sees of the quote in a post. */
const quoteIn = (entry: BackendEntry | null) => [
  entry!.quoteState ?? (entry!.quote ? "accepted" : null),
  entry!.quote?.object.id,
];

async function makeQuoter() {
  const owner = await makeOwner();
  const { backend } = owner;
  const arrive = async (type: string, actor: string, fields: Json) => {
    const response = await owner.receive({
      id: `${actor}/${crypto.randomUUID()}`,
      type,
      actor,
      to: [PUBLIC],
      ...fields,
    });
    expect(response.ok, await response.text()).toBe(true);
  };
  const home = async () => (await backend.timeline({ limit: 40 })).entries;
  /** The entry of a post by its address, wherever it is; an edit has its own. */
  const find = async (iri: string, version: "first" | "last" = "first") => {
    const [row] = await owner.sql<{ seq: number; received_at: number }>(
      `SELECT seq, received_at FROM inbox
         WHERE json_extract(json, '$.object.id') = ? 
         ORDER BY seq ${version === "first" ? "ASC" : "DESC"} LIMIT 1`,
      iri,
    );
    return row
      ? backend.entry(
          String(BigInt(row.received_at) * 65536n + BigInt(row.seq % 32768)),
        )
      : null;
  };
  const note = (actor: string, fields: Json = {}): Json => ({
    id: `${actor}/${crypto.randomUUID()}`,
    type: "Note",
    attributedTo: actor,
    content: "<p>Look at this</p>",
    to: [PUBLIC],
    ...fields,
  });
  return {
    ...owner,
    arrive,
    home,
    find,
    note,
    /** A post of the owner from an app. */
    post: async (fields: Json = {}) => {
      const entry = posted(
        await backend.publishStatus!({
          status: `Post ${crypto.randomUUID()}`,
          ...fields,
        }),
      );
      return { id: entry.id, iri: objectOf(entry).id as string, entry };
    },
    /** Someone's server asks to quote a post, and its post arrives too. */
    ask: async (actor: string, quoted: string, fields: Json = {}) => {
      const post = note(actor, { quote: quoted, quoteUri: quoted });
      const request = {
        id: `${actor}#requests/${crypto.randomUUID()}`,
        object: quoted,
        instrument: post,
        ...fields,
      };
      await arrive("QuoteRequest", actor, request);
      await arrive("Create", actor, { object: post });
      const iri = post.id as string;
      return { iri, post, request, id: (await find(iri))!.id };
    },
    notifications: async (types?: ("quote" | "mention")[]) =>
      (await backend.notifications({ limit: 40, ...(types ? { types } : {}) }))
        .entries,
    /** The document at a public address, or its status. */
    fetch: async (url: string) => {
      const response = await owner.read(url);
      return response.ok ? ((await response.json()) as Json) : response.status;
    },
  };
}

/**
 * One alarm pass with every check due. Each address answers with its document in
 * `docs`, or with that status or response; `503` for all others.
 */
async function alarmWith(
  owner: Awaited<ReturnType<typeof makeOwner>>,
  docs: Record<string, Json | number | Response>,
): Promise<void> {
  await runInDurableObject(owner.stub, async (instance, state) => {
    state.storage.sql.exec(
      `UPDATE quote SET next_at = 0 WHERE next_at IS NOT NULL`,
    );
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const doc = docs[String(input)] ?? 503;
      if (doc instanceof Response) return doc;
      return typeof doc === "number"
        ? new Response(null, { status: doc })
        : Response.json(doc, {
            headers: { "content-type": "application/activity+json" },
          });
    });
    try {
      await instance.alarm();
    } finally {
      vi.unstubAllGlobals();
    }
  });
}

describe("someone quotes a post of the owner", () => {
  it("gets the permission at once, which anyone can read", async () => {
    const owner = await makeQuoter();
    const { id, iri } = await owner.post();
    await owner.deliver();
    const quote = await owner.ask(ALICE, iri);

    const [answer, ...rest] = await owner.deliver();
    expect(rest).toEqual([]);
    expect(answer!.inbox).toBe(`${ALICE}/in`);
    expect(answer!.activity).toMatchObject({
      type: "Accept",
      actor: owner.me,
      object: {
        type: "QuoteRequest",
        id: quote.request.id,
        actor: ALICE,
        object: iri,
        instrument: quote.iri,
      },
    });
    const approval = answer!.activity.result as string;
    expect(await owner.fetch(approval)).toMatchObject({
      id: approval,
      type: "QuoteAuthorization",
      attributedTo: owner.me,
      interactingObject: quote.iri,
      interactionTarget: iri,
    });
    expect(await owner.fetch(`${owner.me}/quote_authorizations/x`)).toBe(404);

    const page = await owner.backend.quotes!(id, { limit: 20 });
    expect(page!.entries.map((entry) => entry.id)).toEqual([quote.id]);
    expect(quoteIn(page!.entries[0]!)).toEqual(["accepted", iri]);
    expect((await owner.backend.entry(id))!.interactions!.quotes).toBe(1);
  });

  it("gives the same answer to the same question", async () => {
    const owner = await makeQuoter();
    const { iri, id } = await owner.post();
    const { request, post } = await owner.ask(ALICE, iri);
    // A repeat has an id of its own. A new policy does not end the old permission.
    await owner.backend.setQuotePolicy!(id, "nobody");
    await owner.arrive("QuoteRequest", ALICE, {
      ...request,
      id: `${ALICE}#requests/again`,
      instrument: post.id,
    });
    const answers = (await owner.deliver())
      .map(({ activity }) => activity)
      .filter(({ result }) => result);
    expect(answers).toHaveLength(2);
    expect(answers[0]!.result).toBe(answers[1]!.result);
  });

  it("follows the policy of the post", async () => {
    const owner = await makeQuoter();
    await owner.sql(
      `INSERT INTO followers (actor, inbox, added_at, accepted_at)
         VALUES (?, ?, 1, 1)`,
      BOB,
      `${BOB}/in`,
    );
    const followers = await owner.post({ quotePolicy: "followers" });
    const nobody = await owner.post({ quotePolicy: "nobody" });
    await owner.deliver();
    const answerTo = async (actor: string, iri: string) => {
      const { iri: quoting } = await owner.ask(actor, iri);
      const [sent] = await owner.deliver();
      return [sent!.activity.type, ...quoteIn(await owner.find(quoting))];
    };
    expect(await answerTo(BOB, followers.iri)).toEqual([
      "Accept",
      "accepted",
      followers.iri,
    ]);
    expect(await answerTo(ALICE, followers.iri)).toEqual([
      "Reject",
      "rejected",
      undefined,
    ]);
    expect((await answerTo(BOB, nobody.iri))[0]).toBe("Reject");
    const page = await owner.backend.quotes!(followers.id, { limit: 20 });
    expect(page!.entries).toHaveLength(1);
  });

  it("does not answer for a post that not everyone can read, or a forged request", async () => {
    const owner = await makeQuoter();
    const secret = await owner.post({ visibility: "private" });
    const open = await owner.post();
    await owner.deliver();
    await owner.ask(ALICE, secret.iri);
    await owner.ask(ALICE, `${owner.me}/outbox/unknown/object`);
    // The post is Bob's, or quotes something else, or the request is not Alice's.
    await owner.ask(ALICE, open.iri, { instrument: `${BOB}/note` });
    await owner.ask(ALICE, open.iri, {
      instrument: owner.note(ALICE, { quote: secret.iri }),
    });
    await owner.ask(ALICE, open.iri, { id: `${BOB}#requests/1` });
    expect(await owner.deliver()).toEqual([]);
    const page = await owner.backend.quotes!(open.id, { limit: 20 });
    expect(page!.entries).toEqual([]);
    expect(await owner.notifications()).toEqual([]);
  });

  it("must come from the account that signed it, as each answer must", async () => {
    const owner = await makeQuoter();
    const { iri } = await owner.post();
    await owner.deliver();
    const post = owner.note(ALICE, { quote: iri });
    for (const type of ["QuoteRequest", "Accept", "Reject", "Delete"]) {
      for (const actor of [undefined, [ALICE], BOB]) {
        const response = await owner.receive(
          {
            id: `${ALICE}#${crypto.randomUUID()}`,
            type,
            ...(actor === undefined ? {} : { actor }),
            object: iri,
            instrument: post,
          },
          ALICE,
        );
        expect([type, actor, response.status]).toEqual([type, actor, 403]);
      }
    }
    expect(await owner.deliver()).toEqual([]);
    expect(await owner.sql(`SELECT * FROM quote`)).toEqual([]);
  });

  it("is a notification, and not in the home timeline of who does not follow", async () => {
    const owner = await makeQuoter();
    const { iri } = await owner.post();
    const quote = await owner.ask(ALICE, iri);
    const isHere = async () =>
      (await owner.home()).some(({ id }) => id === quote.id);
    expect(await isHere()).toBe(false);
    expect((await owner.notifications()).map(({ id }) => id)).toEqual([
      quote.id,
    ]);
    expect(await owner.notifications(["mention"])).toEqual([]);
    expect(await owner.notifications(["quote"])).toHaveLength(1);
    expect(
      await owner.backend.unreadNotifications!({ limit: 9, types: ["quote"] }),
    ).toBe(1);
    const groups = await owner.backend.notificationGroups!({ limit: 9 });
    expect(groups.entries.map(({ key }) => key)).toEqual([
      `ungrouped-${quote.id}`,
    ]);

    await owner.follow(ALICE);
    await owner.accept(ALICE);
    expect(await isHere()).toBe(true);
  });

  it("is a notification when it names only a page on the site", async () => {
    const owner = await makeQuoter();
    const page = "https://client.example/blog/new";
    const response = await owner.stub.fetch(
      new Request(owner.config.iris.outbox, {
        method: "POST",
        headers: {
          [INTERNAL_HEADERS.config]: JSON.stringify(
            forwardedConfig(owner.config),
          ),
          [INTERNAL_HEADERS.publish]: "1",
        },
        body: JSON.stringify({
          type: "Create",
          object: {
            id: page,
            type: "Article",
            content: "Text",
            to: [PUBLIC],
            ...canQuote(PUBLIC),
          },
        }),
      }),
    );
    expect(response.ok, await response.text()).toBe(true);
    const { id, post } = await owner.ask(ALICE, page);
    // It names nothing of the owner that is under the actor's address.
    expect(await owner.notifications()).toEqual([]);
    // The server of the author then puts our permission in the post.
    const [sent] = (await owner.deliver()).filter(
      ({ activity }) => activity.type === "Accept",
    );
    const quoteAuthorization = sent!.activity.result;
    expect(String(quoteAuthorization)).toContain(owner.me);
    await owner.arrive("Update", ALICE, {
      object: { ...post, quoteAuthorization },
    });
    expect((await owner.notifications(["quote"])).map((n) => n.id)).toEqual([
      id,
    ]);
  });

  it("waits for the request when the post comes first", async () => {
    const owner = await makeQuoter();
    const { iri } = await owner.post();
    const post = owner.note(ALICE, { quote: iri });
    await owner.arrive("Create", ALICE, { object: post });
    expect(quoteIn(await owner.find(post.id as string))).toEqual([
      "pending",
      undefined,
    ]);
    expect(await owner.notifications()).toEqual([]);
    await owner.arrive("QuoteRequest", ALICE, {
      object: iri,
      instrument: post,
    });
    expect(quoteIn(await owner.find(post.id as string))).toEqual([
      "accepted",
      iri,
    ]);
    expect(await owner.notifications()).toHaveLength(1);
  });

  it("answers the author also after another account asked for the same post", async () => {
    const owner = await makeQuoter();
    const { id, iri } = await owner.post();
    const other = await owner.post();
    await owner.deliver();
    const mallory = "https://a.friend.example/mallory";
    const post = owner.note(ALICE, { quote: iri });
    const ask = async (actor: string, object: string) => {
      await owner.arrive("QuoteRequest", actor, {
        object,
        instrument: post.id,
      });
      return (await owner.deliver()).map(({ activity }) => activity);
    };
    await ask(mallory, other.iri);
    await owner.arrive("Create", ALICE, { object: post });
    const quote = async () => quoteIn(await owner.find(post.id as string));
    expect(await quote()).toEqual(["pending", undefined]);
    expect((await ask(ALICE, iri))[0]).toMatchObject({
      type: "Accept",
      to: [ALICE],
    });
    expect(await quote()).toEqual(["accepted", iri]);

    // A later one changes nothing for the author, and shows the quote no second time.
    await ask(mallory, other.iri);
    expect(await quote()).toEqual(["accepted", iri]);
    const [permission] = await ask(mallory, iri);
    const page = await owner.backend.quotes!(id, { limit: 20 });
    expect(page!.entries).toHaveLength(1);
    expect((await owner.backend.entry(id))!.interactions!.quotes).toBe(1);

    // Both permissions name the same two posts, so both end.
    await owner.backend.revokeQuote!(id, page!.entries[0]!.id);
    expect(await quote()).toEqual(["revoked", undefined]);
    expect(await owner.fetch(permission!.result as string)).toBe(404);
    expect((await ask(mallory, iri)).at(-1)!.type).toBe("Reject");
  });

  it("does not believe a post that names its own permission", async () => {
    const owner = await makeQuoter();
    const { iri } = await owner.post({ quotePolicy: "nobody" });
    const post = owner.note(ALICE, {
      quote: iri,
      quoteAuthorization: `${owner.me}/quote_authorizations/made-up`,
    });
    await owner.arrive("Create", ALICE, { object: post });
    await alarmWith(owner, {});
    expect(quoteIn(await owner.find(post.id as string))[0]).toBe("pending");
  });
});

describe("a quote that the owner takes back", () => {
  it("does not show the post any more, here and elsewhere", async () => {
    const owner = await makeQuoter();
    const { id, iri } = await owner.post();
    const quote = await owner.ask(ALICE, iri);
    const approval = (await owner.deliver()).at(-1)!.activity.result as string;

    const entry = posted(await owner.backend.revokeQuote!(id, quote.id));
    expect([entry.id, ...quoteIn(entry)]).toEqual([
      quote.id,
      "revoked",
      undefined,
    ]);
    expect(await owner.fetch(approval)).toBe(404);
    const [sent, ...rest] = await owner.deliver();
    expect(rest).toEqual([]);
    expect(sent).toMatchObject({
      inbox: `${ALICE}/in`,
      activity: {
        type: "Delete",
        actor: owner.me,
        to: [PUBLIC],
        object: {
          id: approval,
          type: "QuoteAuthorization",
          interactingObject: quote.iri,
          interactionTarget: iri,
        },
      },
    });
    expect((await owner.outbox()).map(({ type }) => type)).toEqual(["Create"]);
    const page = await owner.backend.quotes!(id, { limit: 20 });
    expect(page!.entries).toEqual([]);
    expect(await owner.notifications()).toEqual([]);
    expect(await owner.backend.revokeQuote!(id, quote.id)).toBeNull();
  });

  it("stays away, whatever the other server sends", async () => {
    const owner = await makeQuoter();
    const { id, iri } = await owner.post();
    const quote = await owner.ask(ALICE, iri);
    const approval = (await owner.deliver()).at(-1)!.activity.result as string;
    await owner.backend.revokeQuote!(id, quote.id);
    await owner.deliver();
    await owner.arrive("QuoteRequest", ALICE, {
      object: iri,
      instrument: quote.iri,
    });
    const sent = await owner.deliver();
    expect(sent.map(({ activity }) => activity.type)).toEqual(["Reject"]);
    await owner.arrive("Update", ALICE, {
      object: {
        ...quote.post,
        content: "<p>!</p>",
        quoteAuthorization: approval,
      },
    });
    await alarmWith(owner, {});
    expect(quoteIn(await owner.find(quote.iri))[0]).toBe("revoked");
  });

  it("stays away when the post quotes something else for a while", async () => {
    const owner = await makeQuoter();
    const { id, iri } = await owner.post();
    const other = await owner.post();
    const { post, iri: quoting, ...quote } = await owner.ask(ALICE, iri);
    await owner.backend.revokeQuote!(id, quote.id);
    await owner.deliver();
    const request = async (quoted: string) => {
      await owner.arrive("QuoteRequest", ALICE, {
        object: quoted,
        instrument: quoting,
      });
      const [sent] = await owner.deliver();
      return sent!.activity.type;
    };
    const state = async () => quoteIn(await owner.find(quoting, "last"));
    const edit = (type: string, content: string, fields: Json) =>
      owner.arrive(type, ALICE, {
        object: { ...post, quote: undefined, content, ...fields },
      });

    expect(await request(other.iri)).toBe("Accept");
    // The post still quotes the first one, and only the other one is permitted.
    expect(await state()).toEqual(["revoked", undefined]);
    expect(await request(iri)).toBe("Reject");

    await edit("Update", "<p>1</p>", { quote: other.iri });
    expect(await state()).toEqual(["accepted", other.iri]);
    await edit("Update", "<p>2</p>", { quote: iri });
    expect(await state()).toEqual(["revoked", undefined]);
    // Also in the form that asks nobody, and after an edit with no quote.
    await edit("Update", "<p>3</p>", { quoteUri: undefined });
    await edit("Update", "<p>4</p>", { quoteUri: iri });
    expect(await state()).toEqual(["revoked", undefined]);

    await owner.arrive("Delete", ALICE, { object: quoting });
    expect(await request(iri)).toBe("Reject");
    await edit("Create", "<p>5</p>", { quote: iri });
    expect(await state()).toEqual(["revoked", undefined]);
    const page = await owner.backend.quotes!(id, { limit: 20 });
    expect(page!.entries).toEqual([]);
  });

  it("does not permit one quote with the permission for another one", async () => {
    const owner = await makeQuoter();
    const closed = await owner.post({ quotePolicy: "nobody" });
    const open = await owner.post();
    const { iri } = await owner.ask(ALICE, closed.iri);
    await owner.arrive("QuoteRequest", ALICE, {
      object: open.iri,
      instrument: iri,
    });
    expect(quoteIn(await owner.find(iri))).toEqual(["pending", undefined]);
  });

  it("must be a quote of that post, with a permission", async () => {
    const owner = await makeQuoter();
    const { id, iri } = await owner.post();
    const other = await owner.post();
    const quote = await owner.ask(ALICE, iri);
    expect(await owner.backend.revokeQuote!(other.id, quote.id)).toBeNull();
    expect(await owner.backend.revokeQuote!(id, other.id)).toBeNull();
    expect(await owner.backend.revokeQuote!("1", quote.id)).toBeNull();

    // Misskey asks nobody, and would not know what the `Delete` is.
    const misskey = owner.note(BOB, { _misskey_quote: iri });
    await owner.arrive("Create", BOB, { object: misskey });
    const legacy = await owner.find(misskey.id as string);
    expect(quoteIn(legacy)).toEqual(["accepted", iri]);
    expect(await owner.backend.revokeQuote!(id, legacy!.id)).toMatchObject({
      refused: 422,
      message: expect.stringContaining("other server") as string,
    });
    const own = await owner.post({ quotedStatusId: id });
    expect(await owner.backend.revokeQuote!(id, own.id)).toMatchObject({
      refused: 422,
      message: expect.stringContaining("your own quote") as string,
    });
  });
});

describe("who can quote a post of the owner", () => {
  it("is everyone, for an open post from an app that says nothing", async () => {
    const owner = await makeQuoter();
    const approval = async (fields: Json) =>
      (await owner.post(fields)).entry.quoteApproval;
    expect(await approval({})).toEqual({
      automatic: ["public"],
      manual: [],
      currentUser: "automatic",
    });
    expect(
      await approval({ visibility: "unlisted", quotePolicy: "followers" }),
    ).toMatchObject({ automatic: ["followers"] });
    expect(
      await approval({ visibility: "private", quotePolicy: "public" }),
    ).toMatchObject({ automatic: [], currentUser: "automatic" });
  });

  it("changes in the post itself, and reaches those who have it", async () => {
    const owner = await makeQuoter();
    await owner.sql(
      `INSERT INTO followers (actor, inbox, added_at, accepted_at)
         VALUES (?, ?, 1, 1)`,
      ALICE,
      `${ALICE}/in`,
    );
    const { id, iri } = await owner.post();
    await owner.deliver();
    const before = await owner.outbox();
    const entry = await owner.backend.setQuotePolicy!(id, "nobody");
    expect(entry!.id).toBe(id);
    expect(entry!.quoteApproval).toMatchObject({ automatic: [] });
    const [sent, ...rest] = await owner.deliver();
    expect(rest).toEqual([]);
    expect(sent!.activity).toMatchObject({
      type: "Update",
      object: { id: iri, ...canQuote(owner.me) },
    });
    expect(sent!.activity.object).not.toHaveProperty("updated");
    expect(await owner.outbox()).toHaveLength(before.length);
    expect(await owner.fetch(iri)).toMatchObject(canQuote(owner.me));
    expect(await owner.backend.statusHistory!(id)).toHaveLength(1);

    // Nothing to change, nothing to send.
    await owner.backend.setQuotePolicy!(id, "nobody");
    expect(await owner.deliver()).toEqual([]);
  });

  it("is nobody for a post from the site, until the owner says so", async () => {
    const owner = await makeQuoter();
    const publish = async (activity: Json) =>
      (await (
        await owner.stub.fetch(
          new Request(owner.config.iris.outbox, {
            method: "POST",
            headers: {
              [INTERNAL_HEADERS.config]: JSON.stringify(
                forwardedConfig(owner.config),
              ),
              [INTERNAL_HEADERS.publish]: "1",
            },
            body: JSON.stringify(activity),
          }),
        )
      ).json()) as Json;
    const { object } = await publish({ type: "Note", content: "<p>Hi</p>" });
    const { id: iri } = object as Json;
    const [entry] = (await owner.backend.ownStatuses!({ limit: 5 })).entries;
    await owner.ask(ALICE, iri as string);
    expect((await owner.deliver()).at(-1)!.activity.type).toBe("Reject");

    await owner.backend.setQuotePolicy!(entry!.id, "public");
    expect(await owner.fetch(iri as string)).toMatchObject({
      content: "<p>Hi</p>",
      ...canQuote(PUBLIC),
    });
    // The site edits the post, and knows nothing of the policy.
    const edit = await publish({
      type: "Update",
      object: { id: iri, type: "Note", content: "<p>Hello</p>" },
    });
    expect(edit.object).toMatchObject(canQuote(PUBLIC));
    await owner.deliver();
    await owner.ask(BOB, iri as string);
    expect((await owner.deliver()).at(-1)!.activity.type).toBe("Accept");
  });

  it("is not for an app to say about the post of someone else", async () => {
    const owner = await makeQuoter();
    const { status } = await owner.hold(ALICE);
    expect(await owner.backend.setQuotePolicy!(status, "public")).toBeNull();
    expect(
      await owner.backend.setQuotePolicy!("nonsense", "public"),
    ).toBeNull();
  });
});

describe("the owner quotes a post", () => {
  const APPROVAL = `${ALICE}/approvals/1`;

  async function quoteAlice() {
    const owner = await makeQuoter();
    await owner.sql(
      `INSERT INTO followers (actor, inbox, added_at, accepted_at)
         VALUES (?, ?, 1, 1)`,
      BOB,
      `${BOB}/in`,
    );
    const theirs = await owner.hold(ALICE, {
      ...canQuote(PUBLIC),
      url: "https://a.friend.example/@alice/1",
      content: "<p>Quote me</p>",
    });
    const post = await owner.post({ quotedStatusId: theirs.status });
    const sent = await owner.deliver();
    const request = sent.find(
      ({ activity }) => activity.type === "QuoteRequest",
    )!.activity;
    const answer = (type: string, fields: Json = {}, actor = ALICE) =>
      owner.arrive(type, actor, { object: request, ...fields });
    return { ...owner, theirs, post, sent, request, answer };
  }

  it("asks the author, and waits", async () => {
    const { theirs, post, sent, request, ...owner } = await quoteAlice();
    expect(quoteIn(post.entry)).toEqual(["pending", undefined]);
    expect(objectOf(post.entry)).toMatchObject({
      quote: theirs.iri,
      quoteUri: theirs.iri,
      _misskey_quote: theirs.iri,
      content: expect.stringMatching(
        /^<p class="quote-inline">RE: <a href="https:\/\/a\.friend\.example\/@alice\/1"/,
      ) as string,
    });
    expect(request).toMatchObject({
      actor: owner.me,
      object: theirs.iri,
      instrument: { id: post.iri, type: "Note", quote: theirs.iri },
    });
    // The author gets the post as well.
    expect(
      sent.map(({ inbox, activity }) => [inbox, activity.type]).sort(),
    ).toEqual([
      [`${ALICE}/in`, "Create"],
      [`${ALICE}/in`, "QuoteRequest"],
      [`${BOB}/in`, "Create"],
    ]);
  });

  it("shows the quote when the author permits it, also elsewhere", async () => {
    const { theirs, post, answer, ...owner } = await quoteAlice();
    const before = await owner.outbox();
    await answer("Accept", { result: APPROVAL });
    const entry = await owner.backend.entry(post.id);
    expect(quoteIn(entry)).toEqual(["accepted", theirs.iri]);
    expect(objectOf(entry).quoteAuthorization).toBe(APPROVAL);
    const sent = await owner.deliver();
    expect(sent.map(({ inbox }) => inbox).sort()).toEqual([
      `${ALICE}/in`,
      `${BOB}/in`,
    ]);
    expect(sent[0]!.activity).toMatchObject({
      type: "Update",
      object: { id: post.iri, quoteAuthorization: APPROVAL },
    });
    expect(await owner.fetch(post.iri)).toMatchObject({
      quoteAuthorization: APPROVAL,
    });
    expect(await owner.outbox()).toHaveLength(before.length);
    const page = await owner.backend.quotes!(theirs.status, { limit: 20 });
    expect(page!.entries.map(({ id }) => id)).toEqual([post.id]);
  });

  it("takes an answer only from the author, for a question that was asked", async () => {
    const { post, answer, request, ...owner } = await quoteAlice();
    await owner.follow(ALICE);
    await owner.deliver();
    await answer("Accept", { result: `${BOB}/approvals/1` }, BOB);
    await answer("Accept", { result: `${BOB}/approvals/1` });
    await answer("Accept");
    await answer("Accept", {
      result: APPROVAL,
      object: { ...request, id: `${owner.me}#quote_requests/other` },
    });
    await answer("Reject", {}, BOB);
    expect(quoteIn(await owner.backend.entry(post.id))[0]).toBe("pending");
    // None of these is an answer to the follow.
    expect(await owner.relationship(ALICE)).toMatchObject({
      following: false,
      requested: true,
    });
  });

  it("shows nothing when the author refuses", async () => {
    const { post, answer, ...owner } = await quoteAlice();
    await answer("Reject");
    expect(quoteIn(await owner.backend.entry(post.id))[0]).toBe("rejected");
    expect(await owner.deliver()).toEqual([]);
    await answer("Accept", { result: APPROVAL });
    expect(quoteIn(await owner.backend.entry(post.id))[0]).toBe("rejected");
  });

  it("ends when the author takes the permission back", async () => {
    const { post, answer, ...owner } = await quoteAlice();
    await answer("Accept", { result: APPROVAL });
    await owner.deliver();
    await owner.arrive("Delete", BOB, { object: APPROVAL });
    expect(quoteIn(await owner.backend.entry(post.id))[0]).toBe("accepted");
    await owner.arrive("Delete", ALICE, {
      object: { id: APPROVAL, type: "QuoteAuthorization" },
    });
    const entry = await owner.backend.entry(post.id);
    expect(quoteIn(entry)[0]).toBe("revoked");
    const [sent] = await owner.deliver();
    expect(sent!.activity.type).toBe("Update");
    expect(sent!.activity.object).not.toHaveProperty("quoteAuthorization");
  });

  it("keeps the quote in an edit, and sends the permission with it", async () => {
    const { theirs, post, answer, ...owner } = await quoteAlice();
    const editTo = async (status: string) =>
      objectOf(posted(await owner.backend.editStatus!(post.id, { status })));
    const link = /RE: <a href="https:\/\/a\.friend\.example\/@alice\/1"/;
    expect((await editTo("Now")).content).toMatch(link);
    await answer("Accept", { result: APPROVAL });
    const edited = await editTo("Then");
    expect(edited).toMatchObject({
      quote: theirs.iri,
      quoteAuthorization: APPROVAL,
      ...canQuote(PUBLIC),
    });
    expect(edited.content).toMatch(link);
    expect(await owner.backend.statusSource!(post.id)).toMatchObject({
      text: "Then",
    });
    // The text can go, because the quote stays.
    expect((await editTo("")).content).toMatch(link);
  });

  it("has one link to the quoted post, also when the text has it", async () => {
    const owner = await makeQuoter();
    const theirs = await owner.hold(ALICE, {
      ...canQuote(PUBLIC),
      url: "https://a.friend.example/@alice/1",
    });
    const url = "https://a.friend.example/@alice/1";
    const contentOf = (entry: BackendEntry | BackendRefusal | null) =>
      objectOf(posted(entry)).content as string;
    const { id, entry } = await owner.post({
      status: `See ${url}`,
      quotedStatusId: theirs.status,
    });
    expect(contentOf(entry)).not.toContain("RE:");
    const editTo = async (status: string) =>
      contentOf(await owner.backend.editStatus!(id, { status }));
    expect(await editTo(`Now see ${url}`)).not.toContain("RE:");
    expect(await owner.backend.statusSource!(id)).toEqual({
      text: `Now see ${url}`,
      spoilerText: "",
    });
    // A longer address is another post.
    const link = `RE: <a href="${url}"`;
    expect(await editTo(`See ${url}2`)).toContain(link);
    const longer = await owner.post({
      status: `See ${url}2`,
      quotedStatusId: theirs.status,
    });
    expect(contentOf(longer.entry)).toContain(link);
  });

  it("needs no question for the owner's own post", async () => {
    const owner = await makeQuoter();
    const first = await owner.post();
    await owner.deliver();
    const second = await owner.post({ quotedStatusId: first.id, status: "" });
    expect(quoteIn(second.entry)).toEqual(["accepted", first.iri]);
    expect(await owner.deliver()).toEqual([]);
    posted(await owner.backend.deleteStatus!(first.id));
    expect(quoteIn(await owner.backend.entry(second.id))[0]).toBe("deleted");
  });

  it("shows a quote of a private post to no more people", async () => {
    const owner = await makeQuoter();
    const secret = await owner.post({ visibility: "private" });
    const { entry } = await owner.post({ quotedStatusId: secret.id });
    expect(entry.activity.to).toEqual([`${owner.me}/followers`]);
    expect(entry.activity.cc).toEqual([]);
  });

  it("is refused where the author does not permit it", async () => {
    const owner = await makeQuoter();
    const quote = (quotedStatusId: string, fields: Json = {}) =>
      owner.backend.publishStatus!({
        status: "Hm",
        quotedStatusId,
        ...fields,
      });
    const missing = {
      refused: 404,
      message: "The post you are trying to quote does not appear to exist.",
    };
    const denied = {
      refused: 404,
      message: "The post you are trying to quote does not allow quoting.",
    };
    expect(await quote("123")).toEqual(missing);
    const { status: nobody } = await owner.hold(ALICE, canQuote(ALICE));
    expect(await quote(nobody)).toEqual(denied);
    const { status: followers } = await owner.hold(
      ALICE,
      canQuote(`${ALICE}/followers`),
    );
    expect(await quote(followers)).toEqual(denied);
    await owner.follow(ALICE);
    await owner.accept(ALICE);
    expect((await owner.backend.entry(followers))!.quoteApproval).toEqual({
      automatic: ["followers"],
      manual: [],
      currentUser: "automatic",
    });
    expect(posted(await quote(followers)).quoteState).toBe("pending");
    // A server that says nothing may not answer, but the owner can ask.
    const { status: silent } = await owner.hold(ALICE);
    expect((await owner.backend.entry(silent))!.quoteApproval).toEqual({
      automatic: [],
      manual: [],
      currentUser: "unknown",
    });
    posted(await quote(silent));
    expect(
      await quote(silent, {
        status: "@x@nowhere.example",
        visibility: "direct",
      }),
    ).toMatchObject({ refused: 422 });
    expect(await owner.outbox()).toHaveLength(3);
  });

  it("goes out with a scheduled post", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const owner = await makeQuoter();
    const { status, iri } = await owner.hold(ALICE, canQuote(PUBLIC));
    const waiting = await owner.backend.scheduled!.create(
      { status: "", quotedStatusId: status, quotePolicy: "nobody" },
      Date.now() + 600_000,
    );
    expect(waiting).toMatchObject({ input: { quotedStatusId: status } });
    expect(await owner.outbox()).toEqual([]);
    vi.setSystemTime(Date.now() + 700_000);
    const sent = await owner.deliver();
    expect(sent.map(({ activity }) => activity.type).sort()).toEqual([
      "Create",
      "QuoteRequest",
    ]);
    const [post] = await owner.outbox();
    expect(post!.object).toMatchObject({ quote: iri, ...canQuote(owner.me) });
  });
});

describe("someone quotes someone else", () => {
  const APPROVAL = `${ALICE}/approvals/1`;

  async function quoteByBob(fields: Json = {}) {
    const owner = await makeQuoter();
    const { iri } = await owner.hold(ALICE);
    const post = owner.note(BOB, {
      quote: iri,
      quoteAuthorization: APPROVAL,
      ...fields,
    });
    await owner.arrive("Create", BOB, { object: post });
    const state = async () => quoteIn(await owner.find(post.id as string))[0];
    const doc = {
      id: APPROVAL,
      type: "QuoteAuthorization",
      attributedTo: ALICE,
      interactingObject: post.id,
      interactionTarget: iri,
    };
    return { ...owner, iri, post, state, doc };
  }

  it("shows the quote after the author's server confirms it", async () => {
    const { state, doc, ...owner } = await quoteByBob();
    expect(await state()).toBe("pending");
    await alarmWith(owner, { [APPROVAL]: 503 });
    expect(await state()).toBe("pending");
    await alarmWith(owner, { [APPROVAL]: doc });
    expect(await state()).toBe("accepted");
    await owner.arrive("Delete", ALICE, { object: APPROVAL });
    expect(await state()).toBe("revoked");
  });

  it.each([
    ["another post", { interactingObject: `${BOB}/other` }],
    ["another quoted post", { interactionTarget: `${ALICE}/other` }],
    ["another author", { attributedTo: BOB }],
    ["another type", { type: "Note" }],
    ["another id", { id: `${ALICE}/approvals/2` }],
  ])("does not take a permission for %s", async (_what, wrong) => {
    const { state, doc, ...owner } = await quoteByBob();
    await alarmWith(owner, { [APPROVAL]: { ...doc, ...wrong } });
    expect(await state()).toBe("pending");
    expect(
      await owner.sql(`SELECT 1 FROM quote WHERE next_at IS NOT NULL`),
    ).toEqual([]);
  });

  it("shows nothing when the permission is gone, or was never there", async () => {
    const gone = await quoteByBob();
    await alarmWith(gone, { [APPROVAL]: 404 });
    expect(await gone.state()).toBe("revoked");
    const none = await quoteByBob({ quoteAuthorization: undefined });
    await alarmWith(none, {});
    expect(await none.state()).toBe("pending");
    // On another server than the quoted post, so nobody asks there.
    const forged = await quoteByBob({
      quoteAuthorization: `${BOB}/approvals/1`,
    });
    expect(
      await forged.sql(`SELECT 1 FROM quote WHERE next_at IS NOT NULL`),
    ).toEqual([]);
  });

  it("does not take a permission from a file, or from another server", async () => {
    const elsewhere = "https://files.example/approval";
    const file = await quoteByBob();
    for (const type of ["application/json", "application/ld+json"]) {
      await file.sql(`UPDATE quote SET next_at = 0`);
      await alarmWith(file, {
        [APPROVAL]: Response.json(file.doc, {
          headers: { "content-type": type },
        }),
      });
      expect([type, await file.state()]).toEqual([type, "pending"]);
    }
    const redirect = () =>
      new Response(null, { status: 302, headers: { location: elsewhere } });
    const moved = await quoteByBob();
    await alarmWith(moved, {
      [APPROVAL]: redirect(),
      [elsewhere]: moved.doc,
    });
    expect(await moved.state()).toBe("pending");
    // The other server cannot say either that the permission is gone.
    const lost = await quoteByBob();
    await alarmWith(lost, { [APPROVAL]: redirect(), [elsewhere]: 404 });
    expect(await lost.state()).toBe("pending");
    const near = await quoteByBob();
    await alarmWith(near, {
      [APPROVAL]: new Response(null, {
        status: 302,
        headers: { location: `${ALICE}/approvals/moved` },
      }),
      [`${ALICE}/approvals/moved`]: near.doc,
    });
    expect(await near.state()).toBe("accepted");
  });

  it("stops the check after some tries", async () => {
    const { state, ...owner } = await quoteByBob();
    for (let i = 0; i < 9; i += 1) await alarmWith(owner, {});
    expect(await state()).toBe("pending");
    expect(await owner.sql(`SELECT attempts, next_at FROM quote`)).toEqual([
      { attempts: 8, next_at: null },
    ]);
  });

  it("takes a later permission into the same post", async () => {
    const { state, post, doc, ...owner } = await quoteByBob({
      quoteAuthorization: undefined,
    });
    const update = { ...post, quoteAuthorization: APPROVAL };
    await owner.arrive("Update", BOB, { object: update });
    await alarmWith(owner, { [APPROVAL]: doc });
    expect(await state()).toBe("accepted");
    // The post of Alice and this one: the new permission is no post.
    expect(await owner.sql(`SELECT seq FROM inbox`)).toHaveLength(2);
    // An edit of the text is a version of its own, and the quote stays.
    await owner.arrive("Update", BOB, {
      object: { ...update, content: "<p>Edited</p>" },
    });
    expect(await state()).toBe("accepted");
    // Now it quotes nothing.
    await owner.arrive("Update", BOB, {
      object: owner.note(BOB, { id: post.id, content: "<p>Bye</p>" }),
    });
    expect(await owner.sql(`SELECT * FROM quote`)).toEqual([]);
  });

  it("does not make a stored post larger than the inbox permits", async () => {
    const { state, post, doc, ...owner } = await quoteByBob({
      quoteAuthorization: undefined,
      content: `<p>${"a".repeat(150_000)}</p>`,
    });
    const names = Array.from({ length: 5000 }, (_, i) => `${BOB}/friends/${i}`);
    await owner.arrive("Update", BOB, {
      object: { ...post, quoteAuthorization: APPROVAL, ...canQuote(...names) },
    });
    const [stored] = await owner.sql<{ n: number }>(
      `SELECT MAX(length(json)) AS n FROM inbox`,
    );
    expect(stored!.n).toBeLessThan(200_000);
    // The permission counts all the same.
    await alarmWith(owner, { [APPROVAL]: doc });
    expect(await state()).toBe("accepted");
  });

  it("lets an author quote their own post", async () => {
    const owner = await makeQuoter();
    const { iri } = await owner.hold(ALICE);
    const post = owner.note(ALICE, { quote: iri });
    await owner.arrive("Create", ALICE, { object: post });
    const entry = await owner.find(post.id as string);
    expect(quoteIn(entry)).toEqual(["accepted", iri]);
    await owner.arrive("Delete", ALICE, { object: iri });
    expect(quoteIn(await owner.find(post.id as string))[0]).toBe("deleted");
  });

  it("does not show the post of an account that the owner hides", async () => {
    const owner = await makeQuoter();
    const { iri } = await owner.hold(ALICE);
    const post = owner.note(BOB, { quoteUrl: iri });
    await owner.arrive("Create", BOB, { object: post });
    const state = async () => quoteIn(await owner.find(post.id as string))[0];
    expect(await state()).toBe("accepted");
    await owner.backend.setMuting!(ALICE, true);
    expect(await state()).toBe("muted_account");
    await owner.backend.setBlocking!(ALICE, true);
    expect(await state()).toBe("blocked_account");
    await owner.backend.setBlocking!(ALICE, false);
    await owner.backend.serverBlocks!.block("a.friend.example");
    expect(await state()).toBe("blocked_domain");
  });

  it("knows the quotes that an older version stored", async () => {
    const owner = await makeQuoter();
    const { iri, status } = await owner.hold(ALICE);
    const legacy = await owner.hold(BOB, { quoteUrl: iri });
    await owner.hold(BOB, { quoteUrl: `${ALICE}/liked` });
    // As an older version of the site can have it: a like with the post in it.
    await owner.sql(
      `INSERT INTO outbox (id, json, published_at) VALUES ('like', ?, 1)`,
      JSON.stringify({ type: "Like", object: { id: `${ALICE}/liked` } }),
    );
    const fep = await owner.hold(BOB, { quote: iri });
    await owner.sql(`DELETE FROM kv WHERE k IN ('quotesIndexed', 'iris')`);
    await owner.restart();
    const page = await owner.backend.quotes!(status, { limit: 20 });
    expect(page!.entries.map(({ id }) => id)).toEqual([legacy.status]);
    expect(quoteIn(await owner.backend.entry(fep.status))[0]).toBe("pending");
  });
});

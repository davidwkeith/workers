import { env, runInDurableObject } from "cloudflare:test";
import type { BackendSearchQuery } from "@dwk/mastodon-api";
import { beforeEach, describe, expect, it } from "vitest";

import {
  INTERNAL_HEADERS,
  resolveConfig,
  type ActivityPubEnv,
} from "./config.js";
import { forwardedConfig } from "./handler.js";
import { buildMastodonBackend } from "./mastodon-api.js";

/**
 * The search behind the Mastodon client API, over the real Durable Object with
 * a stubbed outbound `fetch`.
 */

const testEnv = env as unknown as ActivityPubEnv;
const HOME = "https://home.example";
const AS2 = "application/activity+json";

type Answer = { type: string; body: unknown } | (() => Response);
let answers: Record<string, Answer>;
let requests: string[];

const peers = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const { url } = new Request(input as RequestInfo, init);
  requests.push(url);
  const answer = answers[url];
  if (!answer) return new Response("not found", { status: 404 });
  return typeof answer === "function"
    ? answer()
    : new Response(JSON.stringify(answer.body), {
        headers: { "content-type": answer.type },
      });
}) as typeof fetch;

const person = (iri: string, name: string, extra: object = {}) => ({
  id: iri,
  type: "Person",
  preferredUsername: new URL(iri).pathname.split("/").pop(),
  name,
  inbox: `${iri}/inbox`,
  ...extra,
});

beforeEach(() => {
  answers = {};
  requests = [];
});

function site() {
  const config = resolveConfig({
    baseUrl: HOME,
    actor: { username: `kim-${crypto.randomUUID().slice(0, 8)}` },
    publicKeyPem: "PUBLIC-PEM",
    fetch: peers,
  });
  const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
  const sql = <T>(run: (sql: SqlStorage) => T) =>
    runInDurableObject(stub, (_instance, state) => run(state.storage.sql));
  const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
  let count = 0;

  /** Deliver an activity to the inbox, as after the signature check. */
  const receive = async (activity: Record<string, unknown>) => {
    count += 1;
    const response = await stub.fetch(
      new Request(config.iris.inbox, {
        method: "POST",
        headers: {
          "content-type": AS2,
          [INTERNAL_HEADERS.config]: JSON.stringify(forwardedConfig(config)),
          [INTERNAL_HEADERS.signedActor]: activity["actor"] as string,
        },
        body: JSON.stringify({
          "@context": "https://www.w3.org/ns/activitystreams",
          id: `${String(activity["actor"])}/activities/${count}`,
          ...activity,
        }),
      }),
    );
    expect(response.status).toBe(202);
  };
  const post = (
    actor: string,
    name: string,
    content: string,
    extra: object = {},
    type = "Create",
  ) =>
    receive({
      type,
      actor,
      object: { id: `${actor}/${name}`, type: "Note", content, ...extra },
    });
  const publish = (name: string, content: string, type = "Create") =>
    sql((db) => {
      const id = `${config.iris.id}/posts/${name}`;
      db.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
        `${id}#${type}`,
        JSON.stringify({
          type,
          actor: config.iris.id,
          object: type === "Delete" ? id : { id, type: "Note", content },
        }),
        Date.now(),
      );
    });
  const know = (iri: string, name: string, extra: object = {}) =>
    sql((db) => {
      db.exec(
        `INSERT INTO actor_cache (actor, json, fetched_at, counted_at) VALUES (?, ?, 0, ?)`,
        iri,
        JSON.stringify(person(iri, name, extra)),
        Date.now(),
      );
    });
  const follow = (iri: string) =>
    sql((db) => {
      db.exec(
        `INSERT INTO following (actor, state, added_at) VALUES (?, 'accepted', 0)`,
        iri,
      );
    });

  const search = (query: BackendSearchQuery) => backend.search!(query);
  const accounts = async (
    q: string,
    options: Partial<NonNullable<BackendSearchQuery["accounts"]>> = {},
  ) =>
    (
      await search({
        q,
        accounts: {
          limit: 20,
          offset: 0,
          following: false,
          resolve: false,
          ...options,
        },
      })
    ).accounts.map((profile) => profile.actor);
  const statuses = async (
    q: string,
    options: Partial<NonNullable<BackendSearchQuery["statuses"]>> = {},
  ) =>
    (
      await search({ q, statuses: { limit: 20, offset: 0, ...options } })
    ).statuses.map((entry) => {
      const { id } = entry.activity["object"] as { id: string };
      return id.split("/").pop();
    });
  return {
    config,
    stub,
    sql,
    receive,
    post,
    publish,
    know,
    follow,
    search,
    accounts,
    statuses,
  };
}

const ANN = "https://friend.example/users/ann";
const ANNA = "https://other.example/users/anna";
const BOB = "https://friend.example/users/bob";

describe("search of known accounts", () => {
  it("finds followed accounts, followers and cached profiles, best first", async () => {
    const { know, follow, receive, config, accounts } = site();
    await know(ANNA, "Anna Berg");
    await know(BOB, "Bob, friend of Ann");
    await follow(ANN); // no cached profile
    await receive({
      type: "Follow",
      actor: "https://third.example/users/joann",
      object: config.iris.id,
    });
    expect(await accounts("ann")).toEqual([
      ANN, // the whole username
      ANNA, // the start of one
      BOB, // a part of the name
      "https://third.example/users/joann",
    ]);
    expect(await accounts("@anna@other.example")).toEqual([ANNA]);
    expect(await accounts("ann", { following: true })).toEqual([ANN]);
    expect(await accounts("ann", { limit: 2, offset: 1 })).toEqual([ANNA, BOB]);
    expect(await accounts("nobody")).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("gives the cached profile with the account", async () => {
    const { know, search } = site();
    await know(ANNA, "Anna Berg", { summary: "hello" });
    const { accounts } = await search({
      q: "anna",
      accounts: { limit: 5, offset: 0, following: false, resolve: false },
    });
    expect(accounts[0]).toMatchObject({ name: "Anna Berg", summary: "hello" });
  });
});

describe("lookup of an account that is not known", () => {
  const webfinger =
    "https://friend.example/.well-known/webfinger?resource=acct%3Abob%40friend.example";
  const web = "https://friend.example/@bob";
  const bob = person(BOB, "Bob", { url: web, summary: "<p>baker</p>" });

  beforeEach(() => {
    answers[webfinger] = {
      type: "application/jrd+json",
      body: { links: [{ rel: "self", type: AS2, href: BOB }] },
    };
    answers[BOB] = { type: AS2, body: bob };
    answers[web] = { type: AS2, body: bob };
  });

  it.each(["@bob@friend.example", "bob@friend.example", web, BOB])(
    "finds %s, and keeps the profile",
    async (q) => {
      const { accounts, sql, search } = site();
      expect(await accounts(q)).toEqual([]);
      expect(requests).toEqual([]);

      expect(await accounts(q, { resolve: true })).toEqual([BOB]);
      const asked = requests.length;
      expect(asked).toBeGreaterThan(0);
      // Now it is known: no second lookup, and it opens with its profile.
      expect(await accounts(q, { resolve: true })).toEqual([BOB]);
      expect(requests).toHaveLength(asked);
      const again = await search({
        q: "bob",
        accounts: { limit: 1, offset: 0, following: false, resolve: false },
      });
      expect(again.accounts[0]).toMatchObject({
        name: "Bob",
        summary: "<p>baker</p>",
      });
      const queued = await sql((db) =>
        db.exec(`SELECT actor FROM actor_profile_queue`).toArray(),
      );
      expect(queued).toEqual([{ actor: BOB }]);
    },
  );

  it("finds an account whose handle has another host than its address", async () => {
    answers[
      "https://bob.example/.well-known/webfinger?resource=acct%3Abob%40bob.example"
    ] = answers[webfinger]!;
    const { accounts } = site();
    expect(await accounts("@bob@bob.example", { resolve: true })).toEqual([
      BOB,
    ]);
  });

  it("asks no server for words, a half-typed handle, this site or http:", async () => {
    const { accounts, config } = site();
    for (const q of [
      "bob",
      "@bob",
      "@bob@friend",
      "bob baker",
      `@${config.actor.username}@home.example`,
      `${HOME}/about`,
      "http://friend.example/@bob",
    ]) {
      expect(await accounts(q, { resolve: true }), q).toEqual([]);
    }
    expect(requests).toEqual([]);
  });

  it("asks no private address", async () => {
    const { accounts } = site();
    for (const q of [
      "https://127.0.0.1/users/x",
      "https://[::1]/users/x",
      "https://localhost/users/x",
      "x@169.254.169.254",
    ]) {
      expect(await accounts(q, { resolve: true }), q).toEqual([]);
    }
    expect(requests).toEqual([]);
  });

  it("does not look up for a search in followed accounts, or for posts alone", async () => {
    const { accounts, statuses } = site();
    expect(await accounts(web, { resolve: true, following: true })).toEqual([]);
    expect(await statuses(web)).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("trusts a profile only from the server that owns its id", async () => {
    answers["https://evil.example/@bob"] = { type: AS2, body: bob };
    answers[BOB] = () => new Response("gone", { status: 410 });
    const { accounts } = site();
    expect(
      await accounts("https://evil.example/@bob", { resolve: true }),
    ).toEqual([]);
    expect(await accounts("bob")).toEqual([]);
  });

  it("does not take a known account that claims the address of another", async () => {
    const impostor = "https://evil.example/users/x";
    const { accounts, know } = site();
    await know(impostor, "Bob", { url: web });
    expect(await accounts(web)).toEqual([]);
    expect(await accounts(web, { resolve: true })).toEqual([BOB]);
  });

  it("answers what is known when the server does not answer", async () => {
    answers = {};
    const { accounts, know } = site();
    await know("https://friend.example/users/bobby", "Bobby");
    expect(await accounts("bob@friend.example", { resolve: true })).toEqual([]);
    expect(await accounts("bob", { resolve: true })).toEqual([
      "https://friend.example/users/bobby",
    ]);
  });

  it("refuses the internal routes without the marker", async () => {
    const { config, stub } = site();
    for (const [path, method] of [
      ["search?q=a&accounts_limit=5", "GET"],
      ["actor", "POST"],
    ] as const) {
      const response = await stub.fetch(
        new Request(`${config.iris.id}/__client/${path}`, {
          method,
          headers: {
            [INTERNAL_HEADERS.config]: JSON.stringify(forwardedConfig(config)),
          },
          ...(method === "POST" ? { body: JSON.stringify(bob) } : {}),
        }),
      );
      expect(response.status).toBe(404);
    }
  });
});

describe("search of held posts", () => {
  it("finds posts with every word, newest first, with the owner's own", async () => {
    const { post, publish, statuses } = site();
    await post(ANN, "1", "<p>Fig jam &amp; bread</p>");
    await post(BOB, "2", "<p>Plum jam</p>");
    await publish("own", "<p>My fig <b>JAM</b></p>");
    await post(ANN, "3", "<p>No match</p>", { summary: "fig" });
    expect(await statuses("fig")).toHaveLength(3);
    expect((await statuses("jam FIG")).sort()).toEqual(["1", "own"]);
    expect(await statuses("fig", { limit: 1, offset: 3 })).toEqual([]);
    expect(await statuses("fig", { author: ANN })).toEqual(["3", "1"]);
    expect(await statuses("fig", { author: "owner" })).toEqual(["own"]);
    // `Create` and `content` are in the stored JSON, not in the text.
    expect(await statuses("Create content")).toEqual([]);
  });

  it("takes a query of many words", async () => {
    const { post, statuses } = site();
    const words = Array.from({ length: 200 }, (_, i) => `w${i}`).join(" ");
    await post(ANN, "1", `<p>${words}</p>`);
    await post(ANN, "2", "<p>w1 w2</p>");
    expect(await statuses(words)).toEqual(["1"]);
  });

  it("finds a hashtag and a word that is not ASCII", async () => {
    const { post, statuses } = site();
    await post(
      ANN,
      "1",
      '<a href="https://x.example">#<span>Baking</span></a>',
    );
    await post(ANN, "2", "<p>Éclair</p>");
    expect(await statuses("#baking")).toEqual(["1"]);
    expect(await statuses("éclair")).toEqual(["2"]);
  });

  it("finds the post at a web address or an id, with no request", async () => {
    const { post, statuses } = site();
    const url = "https://friend.example/@ann/1";
    await post(ANN, "1", "<p>one</p>", { url });
    await post(ANN, "2", `<p>see ${url}</p>`);
    expect(await statuses(url)).toEqual(["1"]);
    expect(await statuses(`${ANN}/1`)).toEqual(["1"]);
    expect(requests).toEqual([]);
  });

  it("does not let a post claim the address of another one", async () => {
    const { post, statuses } = site();
    const url = "https://friend.example/@ann/1";
    await post(ANN, "real", "<p>one</p>", { url });
    await post("https://evil.example/users/x", "fake", "<p>two</p>", { url });
    expect(await statuses(url)).toEqual(["real"]);
  });

  it("finds an author's post behind many newer ones by others", async () => {
    const { post, sql, statuses } = site();
    await post(ANN, "1", "<p>jam</p>");
    await sql((db) => {
      for (let i = 0; i < 501; i += 1) {
        db.exec(
          `INSERT INTO inbox (id, json, received_at, type) VALUES (?, ?, ?, 'Create')`,
          `${BOB}/activities/bulk-${i}`,
          JSON.stringify({
            type: "Create",
            actor: BOB,
            object: { id: `${BOB}/bulk-${i}`, type: "Note", content: "jam" },
          }),
          Date.now() + 1000,
        );
      }
    });
    expect(await statuses("jam", { author: ANN })).toEqual(["1"]);
    expect(await statuses("jam", { author: "owner" })).toEqual([]);
  });

  it("finds a long link that Mastodon cut in two", async () => {
    const { post, statuses } = site();
    await post(
      ANN,
      "1",
      '<a href="https://blog.example/fig-jam-recipe"><span class="invisible">https://</span><span class="ellipsis">blog.example/fig-j</span><span class="invisible">am-recipe</span></a>',
    );
    expect(await statuses("fig-jam-recipe")).toEqual(["1"]);
  });

  it("shows only the last version of a post", async () => {
    const { post, publish, statuses } = site();
    await post(ANN, "1", "<p>old text</p>");
    await post(ANN, "1", "<p>new text</p>", {}, "Update");
    expect(await statuses("old")).toEqual([]);
    expect(await statuses("text")).toEqual(["1"]);
    await publish("mine", "<p>first words</p>");
    await publish("mine", "<p>second words</p>", "Update");
    expect(await statuses("first")).toEqual([]);
    expect(await statuses("words")).toEqual(["mine"]);
    await publish("gone", "<p>secret</p>");
    expect(await statuses("secret")).toEqual(["gone"]);
    await publish("gone", "", "Delete");
    expect(await statuses("secret")).toEqual([]);
  });

  it("does not show a post under an id that its author does not own", async () => {
    const { receive, statuses } = site();
    await expect(
      receive({
        type: "Create",
        actor: BOB,
        object: { id: `${ANNA}/1`, type: "Note", content: "forged" },
      }),
    ).rejects.toThrow("403");
    expect(await statuses("forged")).toEqual([]);
  });

  it("does not list likes, boosts or follows", async () => {
    const { receive, statuses, config } = site();
    const object = { id: `${ANN}/1`, type: "Note", content: "jam" };
    await receive({ type: "Like", actor: BOB, object });
    await receive({ type: "Announce", actor: BOB, object });
    await receive({ type: "Follow", actor: BOB, object: config.iris.id });
    expect(await statuses("jam")).toEqual([]);
  });

  it("gives an entry that statuses/:id can open", async () => {
    const { post, search, config } = site();
    await post(ANN, "1", "<p>jam</p>");
    const { statuses } = await search({
      q: "jam",
      statuses: { limit: 1, offset: 0 },
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
    const entry = await backend.entry(statuses[0]!.id);
    expect(entry?.activity).toEqual(statuses[0]!.activity);
  });
});

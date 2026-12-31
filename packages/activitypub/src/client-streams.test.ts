/**
 * Live updates from the actor's Durable Object to an open Mastodon app: which
 * events go out, to whom, and that a connection stays while the object sleeps.
 * The protocol itself is tested in `@dwk/mastodon-api`.
 */
import {
  env,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { emptyMastodonTables } from "../test/auth-db.js";
import {
  INTERNAL_HEADERS,
  resolveConfig,
  type ActivityPubConfig,
  type ResolvedConfig,
  type WebPushEnv,
} from "./config.js";
import { forwardedConfig } from "./handler.js";
import { createActivitypubMastodonApi } from "./mastodon-api.js";

const testEnv = env as unknown as WebPushEnv;
const ALICE = "https://remote.example/users/alice";
const BOB = "https://remote.example/users/bob";
const GROUP = "https://group.example/c/cats";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";

type Json = Record<string, unknown>;

interface LiveEvent {
  readonly stream: string[];
  readonly event: string;
  readonly payload: string;
}

/** An open connection, as an app has it. */
class App {
  readonly #received: string[] = [];
  closed: CloseEvent | null = null;

  constructor(readonly socket: WebSocket) {
    socket.addEventListener("message", ({ data }) => {
      this.#received.push(String(data));
    });
    socket.addEventListener("close", (event) => {
      this.closed = event;
    });
    socket.accept();
  }

  /** Ask for something, and wait until that is done. */
  async ask(type: string, stream: string): Promise<void> {
    this.socket.send(JSON.stringify({ type, stream }));
    // Only an error has an answer, so ask for one next.
    this.socket.send(JSON.stringify({ type, stream: "public" }));
    expect(await this.next()).toEqual({
      error: "Unknown stream type",
      status: 400,
    });
  }

  /** The next message, which must come. */
  async next(): Promise<LiveEvent> {
    await vi.waitFor(() => expect(this.#received).not.toEqual([]), 4_000);
    return JSON.parse(this.#received.shift()!) as LiveEvent;
  }

  /** The next message is this event: `[event, stream, the post or its id]`. */
  async nextIs(event: string, stream = "user"): Promise<Json> {
    const message = await this.next();
    expect([message.event, message.stream]).toEqual([event, [stream]]);
    return event === "delete"
      ? { id: message.payload }
      : (JSON.parse(message.payload) as Json);
  }
}

class Site {
  readonly config: ResolvedConfig;
  readonly iri: string;
  readonly #api: ReturnType<typeof createActivitypubMastodonApi>;

  constructor(extra: Partial<ActivityPubConfig> = {}) {
    this.config = resolveConfig({
      baseUrl: "https://owner.example",
      actor: {
        username: `owner-${crypto.randomUUID().slice(0, 8)}`,
        name: "The owner",
        // Not the defaults, so that a live event without them differs from REST.
        manuallyApprovesFollowers: true,
        discoverable: false,
      },
      publicKeyPem: "PUBLIC-PEM",
      ...extra,
    });
    this.iri = this.config.iris.id;
    this.#api = createActivitypubMastodonApi({
      config: this.config,
      actor: testEnv.ACTOR,
      mastodonConfig: {
        baseUrl: this.config.baseUrl,
        instance: { title: "t" },
        allowWrites: true,
        account: { username: this.config.actor.username },
        approveAuthorization: async () => ({ approved: true }),
      },
    });
  }

  get stub() {
    return testEnv.ACTOR.get(testEnv.ACTOR.idFromName(this.iri));
  }

  api(
    method: string,
    path: string,
    token = "",
    body?: Record<string, string>,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    return this.#api(
      new Request(`https://owner.example${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...headers,
        },
        ...(body ? { body: new URLSearchParams(body) } : {}),
      }),
      testEnv,
      {} as ExecutionContext,
    );
  }

  /** An app that signed in; the answer is its token and its own keys. */
  async signIn(scope = "read write follow") {
    const post = async (path: string, body: Record<string, string>) =>
      (await (await this.api("POST", path, "", body)).json()) as Record<
        string,
        string
      >;
    const redirect_uri = "icecubesapp://";
    const { client_id = "", client_secret = "" } = await post("/api/v1/apps", {
      client_name: "Ice Cubes",
      redirect_uris: redirect_uri,
      scopes: scope,
    });
    const query = new URLSearchParams({
      redirect_uri,
      client_id,
      scope,
      response_type: "code",
    });
    const approved = await this.api("GET", `/oauth/authorize?${query}`);
    const location = new URL(approved.headers.get("location") ?? "");
    const { access_token: token = "" } = await post("/oauth/token", {
      redirect_uri,
      client_id,
      client_secret,
      grant_type: "authorization_code",
      code: location.searchParams.get("code") ?? "",
    });
    return { token, client_id, client_secret };
  }

  /** Connect as Ice Cubes does: the token is the subprotocol. */
  async connect(token: string, query = "?stream=user"): Promise<App> {
    const response = await this.api(
      "GET",
      `/api/v1/streaming${query}`,
      "",
      undefined,
      { upgrade: "websocket", "sec-websocket-protocol": token },
    );
    expect(response.status).toBe(101);
    expect(response.headers.get("sec-websocket-protocol")).toBe(token);
    return new App(response.webSocket!);
  }

  async internal(url: string, body: Json = {}): Promise<void> {
    const response = await this.stub.fetch(
      new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [INTERNAL_HEADERS.config]: JSON.stringify(
            forwardedConfig(this.config),
          ),
          [INTERNAL_HEADERS.internal]: "1",
          [INTERNAL_HEADERS.publish]: "1",
          ...(body.actor
            ? { [INTERNAL_HEADERS.signedActor]: `${body.actor}` }
            : {}),
        },
        body: JSON.stringify(body),
      }),
    );
    expect(response.ok, await response.text()).toBe(true);
  }

  receive(activity: Json): Promise<void> {
    return this.internal(this.config.iris.inbox, {
      id: `https://remote.example/activities/${crypto.randomUUID()}`,
      actor: ALICE,
      ...activity,
    });
  }

  sql(query: string, ...params: SqlStorageValue[]): Promise<Json[]> {
    return runInDurableObject(this.stub, (_object, state) =>
      state.storage.sql.exec(query, ...params).toArray(),
    );
  }

  /** The owner follows these accounts, and their profiles are here. */
  async follow(...actors: string[]): Promise<void> {
    for (const actor of actors) {
      await this.sql(
        `INSERT INTO following (actor, added_at, state) VALUES (?, 1, 'accepted')`,
        actor,
      );
      await this.cache(actor);
    }
  }

  async cache(actor: string): Promise<void> {
    const preferredUsername = actor.split("/").at(-1);
    await this.sql(
      `INSERT INTO actor_cache (actor, json, fetched_at, first_seen_at)
         VALUES (?, ?, ?, 1)`,
      actor,
      JSON.stringify({
        id: actor,
        preferredUsername,
        name: `Name of ${preferredUsername}`,
      }),
      Date.now(),
    );
  }

  async list(path: string, token: string): Promise<Json[]> {
    return (await (await this.api("GET", path, token)).json()) as Json[];
  }
}

const note = (content = "Hello", fields: Json = {}): Json => ({
  id: `https://remote.example/notes/${crypto.randomUUID()}`,
  type: "Note",
  attributedTo: ALICE,
  to: [PUBLIC],
  content: `<p>${content}</p>`,
  ...fields,
});

/** A new site whose owner follows Alice, with an app that listens. */
async function start(
  scope?: string,
  query?: string,
  extra?: Partial<ActivityPubConfig>,
) {
  const site = new Site(extra);
  await site.follow(ALICE);
  const { token, ...keys } = await site.signIn(scope);
  return { site, token, keys, app: await site.connect(token, query) };
}

const HOME = "/api/v1/timelines/home";
const NOTIFICATIONS = "/api/v1/notifications";

beforeEach(async () => {
  await emptyMastodonTables(testEnv.AUTH_DB);
});

describe("live updates", () => {
  it("sends a new post as the home timeline has it", async () => {
    const { site, token, app } = await start();
    await site.receive({ type: "Create", object: note() });
    const status = await app.nextIs("update");
    expect(status).toEqual((await site.list(HOME, token))[0]);
    expect(status).toMatchObject({
      content: "<p>Hello</p>",
      account: { display_name: "Name of alice" },
    });
  });

  it("sends a notification as the list has it, and a mention also as a post", async () => {
    const { site, token, app } = await start();
    const mention = [{ type: "Mention", href: site.iri }];
    await site.receive({ type: "Follow", object: site.iri });
    const follow = await app.nextIs("notification");
    expect(follow).toEqual((await site.list(NOTIFICATIONS, token))[0]);
    // Ice Cubes puts it in the group of its list that has this key.
    expect(follow).toMatchObject({
      group_key: expect.stringMatching(/^follow-\d+$/),
    });
    await site.receive({
      type: "Create",
      object: note("Hi", { tag: mention }),
    });
    const seen = [await app.next(), await app.next()].map(({ event }) => event);
    expect(seen).toEqual(["update", "notification"]);
  });

  it("sends a quote when it is permitted, and when that ends", async () => {
    const { site, token, app } = await start();
    const publish = async (body: Record<string, string>) => {
      const response = await site.api("POST", "/api/v1/statuses", token, body);
      return (await response.json()) as Json;
    };
    const own = await publish({ status: "Quote me" });
    await app.nextIs("update");
    const post = note("Look", { quote: own.uri });
    const request = {
      id: `${ALICE}#requests/1`,
      type: "QuoteRequest",
      object: own.uri,
      instrument: post,
    };
    await site.receive({ type: "Create", object: post });
    const waiting = await app.nextIs("update");
    expect(waiting.quote).toEqual({ state: "pending", quoted_status: null });
    await site.receive(request);
    const permitted = await app.nextIs("status.update");
    expect(permitted).toMatchObject({
      id: waiting.id,
      quote: { state: "accepted", quoted_status: { id: own.id } },
    });
    expect(await app.nextIs("notification")).toMatchObject({
      type: "quote",
      status: { id: waiting.id },
    });
    const revoke = `/api/v1/statuses/${own.id}/quotes/${waiting.id}/revoke`;
    expect((await site.api("POST", revoke, token)).status).toBe(200);
    const ended = await app.nextIs("status.update");
    expect(ended.quote).toEqual({ state: "revoked", quoted_status: null });

    // The owner quotes Alice, and she answers.
    await site.receive({ type: "Create", object: note("My post") });
    const theirs = await app.nextIs("update");
    const quoting = await publish({
      status: "",
      quoted_status_id: theirs.id as string,
    });
    expect((await app.nextIs("update")).quote).toMatchObject({
      state: "pending",
    });
    const [asked] = await site.sql(
      `SELECT request FROM quote ORDER BY seq DESC`,
    );
    await site.receive({
      type: "Accept",
      object: asked!.request,
      result: `${ALICE}/approvals/1`,
    });
    expect(await app.nextIs("status.update")).toMatchObject({
      id: quoting.id,
      quote: { state: "accepted", quoted_status: { id: theirs.id } },
    });
  });

  it("sends a quote that the alarm confirms, also after a sleep", async () => {
    const { site, app } = await start();
    await site.follow(BOB);
    const theirs = note("Quote me", { attributedTo: BOB });
    await site.receive({ type: "Create", actor: BOB, object: theirs });
    await app.nextIs("update");
    const approval = `${BOB}/approvals/1`;
    const post = note("Look", {
      quote: theirs.id,
      quoteAuthorization: approval,
    });
    await site.receive({ type: "Create", object: post });
    expect((await app.nextIs("update")).quote).toMatchObject({
      state: "pending",
    });
    await evictDurableObject(site.stub);
    await site.sql(`UPDATE quote SET next_at = 1`);
    vi.stubGlobal("fetch", async () =>
      Response.json(
        {
          id: approval,
          type: "QuoteAuthorization",
          attributedTo: BOB,
          interactingObject: post.id,
          interactionTarget: theirs.id,
        },
        { headers: { "content-type": "application/activity+json" } },
      ),
    );
    try {
      await runDurableObjectAlarm(site.stub);
    } finally {
      vi.unstubAllGlobals();
    }
    expect((await app.nextIs("status.update")).quote).toMatchObject({
      state: "accepted",
      quoted_status: { uri: theirs.id },
    });
  });

  it.each([
    ["after a sleep", true],
    ["before the first request after the upgrade", false],
  ])(
    "sends a quote that an older version stored, when the alarm confirms it %s",
    async (_when, hasRequest) => {
      const { site, token, app } = await start();
      await site.follow(BOB);
      const theirs = note("Quote me", { attributedTo: BOB });
      await site.receive({ type: "Create", actor: BOB, object: theirs });
      await app.nextIs("update");
      const approval = `${BOB}/approvals/1`;
      const post = note("Look", {
        quote: theirs.id,
        quoteAuthorization: approval,
      });
      await site.receive({ type: "Create", object: post });
      await app.nextIs("update");
      // The older version knew no quotes.
      await site.sql(`DELETE FROM quote`);
      await site.sql(`DELETE FROM kv WHERE k IN ('quotesIndexed', 'iris')`);
      // It stored the address of the key, as each actor has that signs.
      await site.sql(
        `INSERT OR REPLACE INTO kv (k, v) VALUES ('keyId', ?)`,
        site.config.iris.keyId,
      );
      await evictDurableObject(site.stub);
      // The new one finds the quote before it has a configuration.
      if (hasRequest) await site.list(HOME, token);
      expect(await site.sql(`SELECT state FROM quote`)).toEqual([
        { state: "pending" },
      ]);
      await evictDurableObject(site.stub);
      await site.sql(`UPDATE quote SET next_at = 1`);
      vi.stubGlobal("fetch", async () =>
        Response.json(
          {
            id: approval,
            type: "QuoteAuthorization",
            attributedTo: BOB,
            interactingObject: post.id,
            interactionTarget: theirs.id,
          },
          { headers: { "content-type": "application/activity+json" } },
        ),
      );
      try {
        await runDurableObjectAlarm(site.stub);
      } finally {
        vi.unstubAllGlobals();
      }
      expect((await app.nextIs("status.update")).quote).toMatchObject({
        state: "accepted",
      });
    },
  );

  it("keeps the connection while the object sleeps", async () => {
    const { site, app } = await start(undefined, "");
    await app.ask("subscribe", "user");
    await site.receive({ type: "Create", object: note("Before") });
    await app.nextIs("update");
    for (const text of ["First", "Second"]) {
      await evictDurableObject(site.stub);
      await site.receive({ type: "Create", object: note(text) });
      expect((await app.nextIs("update")).content).toBe(`<p>${text}</p>`);
    }
    // A message wakes it too.
    await evictDurableObject(site.stub);
    await app.ask("unsubscribe", "user");
    await evictDurableObject(site.stub);
    await app.ask("subscribe", "user:notification");
    await site.receive({ type: "Create", object: note("Not this") });
    await site.receive({ type: "Follow", object: site.iri });
    await app.nextIs("notification", "user:notification");
  });

  it("sends only what the token may read", async () => {
    const { site, app: noPosts } = await start("read:notifications");
    expect(await noPosts.next()).toEqual({
      error: "Access token does not have the required scopes",
      status: 401,
    });
    await noPosts.ask("subscribe", "user:notification");
    const { token } = await site.signIn("read:statuses");
    const noNotifications = await site.connect(token);
    const like = { type: "Like", object: `${site.iri}/outbox/1` };
    await site.receive({ type: "Create", object: note("One") });
    await site.receive(like);
    await site.receive({ type: "Create", object: note("Two") });
    // The notifications between the posts did not come, and the other way round.
    expect((await noNotifications.nextIs("update")).content).toBe("<p>One</p>");
    expect((await noNotifications.nextIs("update")).content).toBe("<p>Two</p>");
    await noPosts.nextIs("notification", "user:notification");
  });

  it("sends nothing of a muted or a blocked account", async () => {
    const { site, app } = await start();
    await site.follow(BOB);
    await site.sql(
      `INSERT INTO muted (actor, notifications) VALUES (?, 1)`,
      BOB,
    );
    const mention = (actor: string) => ({
      type: "Create",
      actor,
      object: note("No", {
        id: `${actor}/${crypto.randomUUID()}`,
        attributedTo: actor,
        tag: [{ type: "Mention", href: site.iri }],
      }),
    });
    const muted = mention(BOB);
    await site.receive(muted);
    await site.receive({ ...muted, type: "Update" });
    await site.receive({
      type: "Delete",
      actor: BOB,
      object: muted.object.id,
    });
    await site.sql(`DELETE FROM muted`);
    await site.sql(
      `INSERT INTO blocked (actor, blocked_at) VALUES (?, 1)`,
      BOB,
    );
    await site.receive(mention(BOB)).catch(() => undefined);
    await site.receive({ type: "Create", object: note("Yes") });
    expect((await app.nextIs("update")).content).toBe("<p>Yes</p>");
  });

  it("sends an edit with the id of the post, and a delete", async () => {
    const { site, token, app } = await start();
    const object = note("Old");
    await site.receive({ type: "Create", object });
    const { id } = await app.nextIs("update");
    // The same version again is not an edit for anyone to see twice.
    const edit = { ...object, content: "<p>New</p>", updated: "2026-12-24" };
    await site.receive({ type: "Update", object: edit });
    const status = await app.nextIs("status.update");
    expect(status).toMatchObject({ id, content: "<p>New</p>" });
    expect(
      (await site.api("GET", `/api/v1/statuses/${id}`, token)).status,
    ).toBe(200);
    await site.receive({ type: "Delete", object: object.id });
    const deleted = [await app.nextIs("delete"), await app.nextIs("delete")];
    expect(deleted).toContainEqual({ id });
  });

  it("sends what the owner writes, edits and deletes in another app", async () => {
    const { site, token, app } = await start(undefined, undefined, {
      editableProfile: true,
    });
    const send = async (method: string, path: string, text?: string) =>
      (await (
        await site.api(
          method,
          `/api/v1/statuses${path}`,
          token,
          text ? { status: text } : undefined,
        )
      ).json()) as Json;
    const sent = await send("POST", "", "Mine");
    expect(await app.nextIs("update")).toEqual(sent);
    expect(sent).toMatchObject({ account: { display_name: "The owner" } });
    const edited = await send("PUT", `/${sent.id}`, "Better");
    expect(await app.nextIs("status.update")).toEqual(edited);
    expect(edited.id).toBe(sent.id);
    await send("DELETE", `/${sent.id}`);
    expect(await app.nextIs("delete")).toEqual({ id: sent.id });
  });

  it("sends the results of a poll", async () => {
    const { site, token, app } = await start();
    const post = (path: string, form: Record<string, string>) =>
      site.api("POST", `/api/v1/${path}`, token, form);
    const question = (votes: number): Json => ({
      ...note("Tea?", { id: "https://remote.example/notes/poll" }),
      type: "Question",
      oneOf: ["Yes", "No"].map((name) => ({
        type: "Note",
        name,
        replies: { type: "Collection", totalItems: votes },
      })),
    });
    const votes = (status: Json) => (status.poll as Json).votes_count;
    await site.receive({ type: "Create", object: question(1) });
    const { id } = await app.nextIs("update");
    // The owner votes, perhaps in another app.
    await post(`polls/${id}/votes`, { "choices[]": "0" });
    const voted = await app.nextIs("status.update");
    expect(voted).toEqual((await site.list(HOME, token))[0]);
    expect(votes(voted)).toBe(3);
    await site.receive({ type: "Update", object: question(4) });
    const later = await app.nextIs("status.update");
    expect([later.id, votes(later), later.edited_at]).toEqual([id, 8, null]);

    await post("statuses", {
      status: "Soup?",
      "poll[options][0]": "Yes",
      "poll[options][1]": "No",
      "poll[expires_in]": "300",
    });
    const mine = await app.nextIs("update");
    await site.receive({
      type: "Create",
      object: {
        id: "https://remote.example/votes/1",
        type: "Note",
        name: "Yes",
        inReplyTo: mine.uri,
      },
    });
    await evictDurableObject(site.stub);
    await site.sql(`UPDATE poll_update SET next_at = 1`);
    await runDurableObjectAlarm(site.stub);
    const counted = await app.nextIs("status.update");
    expect([counted.id, votes(counted)]).toEqual([mine.id, 1]);
  });

  it("sends a direct message, and the answer of the owner", async () => {
    const { site, token, app } = await start(undefined, undefined, {
      editableProfile: true,
    });
    await site.receive({
      type: "Create",
      object: note("Psst", {
        to: [site.iri],
        tag: [{ type: "Mention", href: site.iri }],
      }),
    });
    await app.nextIs("update");
    const { status } = (await app.nextIs("notification")) as { status: Json };
    expect(status).toMatchObject({
      content: "<p>Psst</p>",
      visibility: "direct",
    });
    const [conversation] = await site.list("/api/v1/conversations", token);
    expect(conversation?.last_status).toEqual(status);

    const answer = await site.api("POST", "/api/v1/statuses", token, {
      status: "@alice@remote.example Yes?",
      visibility: "direct",
      in_reply_to_id: String(status.id),
    });
    expect(answer.status).toBe(200);
    expect(await app.nextIs("update")).toEqual(await answer.json());
  });

  it("sends a scheduled post when it goes out, also after a sleep", async () => {
    const { site, token, app } = await start(undefined, undefined, {
      editableProfile: true,
    });
    const send = (body: Record<string, string>) =>
      site.api("POST", "/api/v1/statuses", token, body);
    const { id } = (await (await send({ status: "First" })).json()) as Json;
    await app.nextIs("update");
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const scheduled = await send({
      status: "Later",
      in_reply_to_id: String(id),
      scheduled_at: later,
    });
    expect(scheduled.status).toBe(200);
    await evictDurableObject(site.stub);
    await site.sql(`UPDATE scheduled_post SET next_at = 1`);
    // As at the hour itself: no request came before, so there is no config.
    await runDurableObjectAlarm(site.stub);
    const status = await app.nextIs("update");
    expect(status).toMatchObject({
      content: "<p>Later</p>",
      in_reply_to_id: id,
      account: { display_name: "The owner" },
    });
    expect(status).toEqual((await site.list(HOME, token))[0]);
  });

  it("waits for the name of an account that is new here", async () => {
    const { site, app } = await start();
    await site.sql(
      `INSERT INTO following (actor, added_at, state) VALUES (?, 1, 'accepted')`,
      GROUP,
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({ id: GROUP, name: "Cats" })) as typeof fetch;
    try {
      await site.receive({
        type: "Create",
        actor: GROUP,
        object: note("Meow", {
          id: "https://group.example/1",
          attributedTo: GROUP,
        }),
      });
      await site.sql(`UPDATE actor_profile_queue SET next_at = 1`);
      await runDurableObjectAlarm(site.stub);
      expect(await app.nextIs("update")).toMatchObject({
        content: "<p>Meow</p>",
        account: { display_name: "Cats" },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("sends no notification that the policy filters", async () => {
    const { site, token, app } = await start();
    await site.cache(BOB);
    await site.api("PATCH", "/api/v2/notifications/policy", token, {
      for_not_following: "filter",
    });
    await site.receive({ type: "Follow", actor: BOB, object: site.iri });
    await site.receive({ type: "Follow", object: site.iri });
    expect(await app.nextIs("notification")).toEqual(
      (await site.list(NOTIFICATIONS, token))[0],
    );
    expect(await site.list(NOTIFICATIONS, token)).toHaveLength(1);
  });

  it("sends a notification that waits for the age of its account once, when it is known", async () => {
    const { site, token, app } = await start();
    await site.api("PATCH", "/api/v2/notifications/policy", token, {
      for_new_accounts: "filter",
    });
    const readProfiles = async () => {
      await site.sql(`UPDATE actor_profile_queue SET next_at = 1`);
      await runDurableObjectAlarm(site.stub);
    };
    const fetches = vi.spyOn(globalThis, "fetch");
    const answer = (actor: string) =>
      fetches.mockImplementation(async () =>
        Response.json({
          id: actor,
          name: "Old",
          published: "2020-01-01T00:00:00Z",
        }),
      );
    try {
      answer(BOB);
      await site.receive({ type: "Follow", actor: BOB, object: site.iri });
      await readProfiles();
      const isOld = { type: "follow", account: { display_name: "Old" } };
      expect(await app.nextIs("notification")).toMatchObject(isOld);

      fetches.mockImplementation(
        async () => new Response(null, { status: 503 }),
      );
      await site.receive({ type: "Follow", actor: GROUP, object: site.iri });
      await readProfiles();
      expect(await site.list(NOTIFICATIONS, token)).toHaveLength(1);
      answer(GROUP);
      await readProfiles();
      expect(await app.nextIs("notification")).toMatchObject(isOld);
    } finally {
      fetches.mockRestore();
    }
    // Nothing came two times.
    await site.receive({ type: "Create", object: note() });
    await app.nextIs("update");
  });

  it("takes back a post of a group that its origin does not have", async () => {
    const { site, app } = await start();
    await site.follow(GROUP);
    await site.sql(
      `UPDATE following SET actor_type = 'Group' WHERE actor = ?`,
      GROUP,
    );
    const tag = [{ type: "Hashtag", name: "#cats" }];
    await site.receive({
      type: "Announce",
      actor: GROUP,
      object: {
        id: `https://remote.example/activities/${crypto.randomUUID()}`,
        type: "Create",
        actor: ALICE,
        object: note("False", { tag }),
      },
    });
    const { id } = await app.nextIs("update");
    // The row in the queue has another number than the post, as on a real site.
    await site.sql(`UPDATE verify_queue SET seq = 77, next_at = 1`);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(null, { status: 404 })) as typeof fetch;
    try {
      await site.internal(`${site.iri}/__deliver`);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(await app.nextIs("delete")).toEqual({ id });
    expect(await site.sql(`SELECT * FROM post_tag`)).toEqual([]);
  });

  it("closes the connection when the token is revoked", async () => {
    const { site, token, keys, app } = await start();
    const other = await site.connect((await site.signIn()).token);
    const revoked = await site.api("POST", "/oauth/revoke", "", {
      ...keys,
      token,
    });
    expect(revoked.status).toBe(200);
    await vi.waitFor(() => expect(app.closed?.code).toBe(1008));
    await site.receive({ type: "Create", object: note() });
    await other.nextIs("update");
  });

  it("closes it at the next event when nobody said that the token is revoked", async () => {
    const { site, app } = await start();
    await testEnv.AUTH_DB.exec(`UPDATE mastodon_tokens SET revoked = 1`);
    await site.receive({ type: "Create", object: note() });
    await vi.waitFor(() => expect(app.closed?.code).toBe(1008));
  });

  it("keeps a post whose event cannot be prepared", async () => {
    const { site, token } = await start();
    await site.sql(`UPDATE kv SET v = 'not JSON' WHERE k = 'streams'`);
    await site.receive({ type: "Create", object: note() });
    expect(await site.list(HOME, token)).toHaveLength(1);
  });

  it("opens no connection when the object has no AUTH_DB", async () => {
    const { site, token } = await start();
    await runInDurableObject(site.stub, (object) => {
      Object.assign(object, { env: { ...testEnv, AUTH_DB: undefined } });
    });
    const logged = vi.spyOn(console, "error").mockReturnValue();
    const response = await site.api(
      "GET",
      "/api/v1/streaming",
      token,
      undefined,
      { upgrade: "websocket" },
    );
    expect(response.status).toBe(500);
    expect(String(logged.mock.calls[0]?.[1])).toContain("binding AUTH_DB");
    logged.mockRestore();
  });

  it("closes a connection that sends binary data or says goodbye", async () => {
    const { site, token, app } = await start();
    app.socket.send(new Uint8Array([1]));
    await vi.waitFor(() => expect(app.closed?.code).toBe(1003));
    const other = await site.connect(token);
    other.socket.close(1000, "bye");
    await vi.waitFor(() => expect(other.closed?.code).toBe(1000));
  });
});

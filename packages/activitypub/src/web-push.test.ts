/**
 * Web Push from the actor's Durable Object: which stored activities send one,
 * to whom, and what happens when that does not work. The message itself is
 * tested in `@dwk/mastodon-api`.
 */
import {
  env,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import type { WebPushConfig } from "@dwk/mastodon-api";
import { decodeSnowflake } from "@dwk/mastodon-api";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  createPushApp,
  createPushService,
  createVapidKey,
  type PushApp,
  type PushedRequest,
} from "../../../test/push-app.js";
import { emptyMastodonTables } from "../test/auth-db.js";
import {
  INTERNAL_HEADERS,
  resolveConfig,
  type ActivityPubConfig,
  type ResolvedConfig,
  type WebPushEnv,
} from "./config.js";
import { createActivityPub, forwardedConfig } from "./handler.js";
import { createActivitypubMastodonApi } from "./mastodon-api.js";

const testEnv = env as unknown as WebPushEnv;
const ctx = {} as ExecutionContext;
const ALICE = "https://remote.example/users/alice";
const GROUP = "https://group.example/c/cats";

let webPush: WebPushConfig;
let app: PushApp;

beforeAll(async () => {
  webPush = {
    privateKey: await createVapidKey(),
    contact: "mailto:owner@owner.example",
  };
  app = await createPushApp();
});

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(async () => {
  await emptyMastodonTables(testEnv.AUTH_DB);
});

function freshConfig(
  extra: Partial<ActivityPubConfig> = {},
): ActivityPubConfig {
  return {
    baseUrl: "https://owner.example",
    actor: { username: `owner-${crypto.randomUUID().slice(0, 8)}` },
    publicKeyPem: "PUBLIC-PEM",
    webPush,
    ...extra,
  };
}

/** One actor, and an app that signed in and subscribed. */
class Site {
  readonly config: ResolvedConfig;
  readonly iri: string;
  readonly #api: ReturnType<typeof createActivitypubMastodonApi>;
  token = "";

  constructor(config: ActivityPubConfig) {
    this.config = resolveConfig(config);
    this.iri = this.config.iris.id;
    this.#api = createActivitypubMastodonApi({
      config: this.config,
      actor: testEnv.ACTOR,
      mastodonConfig: {
        baseUrl: this.config.baseUrl,
        instance: { title: "t" },
        account: { username: this.config.actor.username },
        approveAuthorization: async () => ({ approved: true }),
      },
    });
  }

  api(
    method: string,
    path: string,
    params: Record<string, string> = {},
  ): Promise<Response> {
    const url = `https://owner.example${path}?${new URLSearchParams(params)}`;
    return this.#api(
      new Request(url, {
        method,
        headers: this.token ? { authorization: `Bearer ${this.token}` } : {},
      }),
      testEnv,
      ctx,
    );
  }

  async signIn(): Promise<void> {
    const post = async (path: string, body: Record<string, string>) =>
      (await (
        await this.#api(
          new Request(`https://owner.example${path}`, {
            method: "POST",
            body: new URLSearchParams(body),
          }),
          testEnv,
          ctx,
        )
      ).json()) as Record<string, string>;
    const redirect = { redirect_uri: "icecubesapp://" };
    const { client_id = "", client_secret = "" } = await post("/api/v1/apps", {
      client_name: "Ice Cubes",
      redirect_uris: redirect.redirect_uri,
      scopes: "read write follow push",
    });
    const approved = await this.api("GET", "/oauth/authorize", {
      ...redirect,
      client_id,
      response_type: "code",
    });
    const location = new URL(approved.headers.get("location") ?? "");
    const { access_token = "" } = await post("/oauth/token", {
      ...redirect,
      client_id,
      client_secret,
      grant_type: "authorization_code",
      code: location.searchParams.get("code") ?? "",
    });
    this.token = access_token;
  }

  async subscribe(
    alerts: readonly string[] = [
      "mention",
      "quote",
      "favourite",
      "reblog",
      "follow",
    ],
    policy = "all",
    device = "device",
  ): Promise<void> {
    await this.signIn();
    const response = await this.api("POST", "/api/v1/push/subscription", {
      "subscription[endpoint]": `https://relay.example/${device}`,
      "subscription[keys][p256dh]": app.keys.p256dh,
      "subscription[keys][auth]": app.keys.auth,
      "data[policy]": policy,
      ...Object.fromEntries(
        alerts.map((type) => [`data[alerts][${type}]`, "true"]),
      ),
    });
    expect(response.status).toBe(200);
  }

  #stub() {
    return testEnv.ACTOR.get(testEnv.ACTOR.idFromName(this.iri));
  }

  /** The Durable Object's own routes, as the front door calls them. */
  async internal(url: string, body?: unknown, signer = ""): Promise<void> {
    const response = await this.#stub().fetch(
      new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [INTERNAL_HEADERS.config]: JSON.stringify(
            forwardedConfig(this.config),
          ),
          [INTERNAL_HEADERS.internal]: "1",
          [INTERNAL_HEADERS.publish]: "1",
          ...(signer ? { [INTERNAL_HEADERS.signedActor]: signer } : {}),
        },
        body: JSON.stringify(body ?? {}),
      }),
    );
    expect(response.ok, await response.text()).toBe(true);
  }

  async receive(activity: Record<string, unknown>): Promise<void> {
    const received = {
      id: `https://remote.example/activities/${crypto.randomUUID()}`,
      actor: ALICE,
      ...activity,
    };
    await this.internal(
      this.config.iris.inbox,
      received,
      received.actor as string,
    );
  }

  sql<T extends Record<string, SqlStorageValue>>(
    query: string,
    ...params: SqlStorageValue[]
  ): Promise<T[]> {
    return runInDurableObject(this.#stub(), (_object, state) =>
      state.storage.sql.exec<T>(query, ...params).toArray(),
    );
  }

  /**
   * Do the queued work, as if its time had come, in `passes` at once. The clock
   * goes forward and the queue does not go back: with a time in the past, the
   * real alarm runs too, and takes a part of the work from this pass.
   */
  async work(passes = 1): Promise<void> {
    const due = Date.now() + 5_000;
    await this.sql(`UPDATE push_queue SET next_at = ?`, due);
    const clock = vi.spyOn(Date, "now").mockReturnValue(due + 1);
    try {
      await Promise.all(
        Array.from({ length: passes }, () =>
          this.internal(`${this.iri}/__deliver`),
        ),
      );
    } finally {
      clock.mockRestore();
    }
  }

  /** The same from an alarm that wakes the object, with no request before it. */
  async workAfterSleep(): Promise<void> {
    await evictDurableObject(this.#stub());
    await this.sql(`UPDATE push_queue SET next_at = 1`);
    await runDurableObjectAlarm(this.#stub());
  }

  queue(): Promise<{ attempts: number; subscription: number | null }[]> {
    return this.sql(`SELECT attempts, subscription FROM push_queue`);
  }
}

/** Answers the relay with `status`, and gives no other server an answer. */
function relay(status: number | (() => number) = 201): PushedRequest[] {
  const service = createPushService(status);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://relay.example/")) throw new TypeError(url);
    return service.fetch(input, init);
  }) as typeof fetch;
  return service.requests;
}

async function read(request?: PushedRequest): Promise<Record<string, unknown>> {
  if (!request) throw new Error("no push was sent");
  return JSON.parse(await app.decrypt(request.headers, request.body)) as Record<
    string,
    unknown
  >;
}

const note = (fields: Record<string, unknown> = {}) => ({
  id: `https://remote.example/notes/${crypto.randomUUID()}`,
  type: "Note",
  attributedTo: ALICE,
  content: "<p>Hello</p>",
  ...fields,
});

describe("Web Push", () => {
  it("sends each kind of notification, with the id that the list has", async () => {
    const site = new Site(freshConfig());
    await site.subscribe();
    const requests = relay();
    const post = `${site.iri}/outbox/1`;
    await site.sql(
      `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, 1)`,
      `${post}#create`,
      JSON.stringify({
        type: "Create",
        object: { id: post, type: "Note", content: "<p>My post</p>" },
      }),
    );
    await site.sql(
      `INSERT INTO actor_cache (actor, json, fetched_at) VALUES (?, ?, 1)`,
      ALICE,
      JSON.stringify({ name: "Alice", summary: "<p>I am Alice</p>" }),
    );

    const seen: unknown[] = [];
    for (const activity of [
      { type: "Create", object: note({ inReplyTo: post }) },
      {
        type: "Create",
        object: note({ tag: [{ type: "Mention", href: site.iri }] }),
      },
      {
        type: "Create",
        object: note({
          content: `<p class="quote-inline">RE: <a href="${post}">${post}</a></p><p>Look</p>`,
          _misskey_quote: post,
        }),
      },
      { type: "Like", object: post },
      { type: "Announce", object: post },
      { type: "Follow", object: site.iri },
    ]) {
      await site.receive(activity);
      await site.work();
      const { title, body, notification_type, notification_id, access_token } =
        await read(requests.at(-1));
      expect(access_token).toBe(site.token);
      const list = (await (
        await site.api("GET", "/api/v1/notifications")
      ).json()) as { id: string; type: string }[];
      expect(list[0]?.type).toBe(notification_type);
      // The number in the message loses digits in JavaScript, not in an app.
      expect(Number(list[0]?.id)).toBe(notification_id);
      seen.push([title, body]);
    }
    expect(seen).toEqual([
      ["You were mentioned by Alice", "Hello"],
      ["You were mentioned by Alice", "Hello"],
      ["Alice quoted your post", "Look"],
      ["Alice favorited your post", "My post"],
      ["Alice boosted your post", "My post"],
      ["Alice is now following you", "I am Alice"],
    ]);
    expect(requests).toHaveLength(6);
    expect(await site.queue()).toEqual([]);
  });

  it("sends a quote also from an alarm that wakes the object", async () => {
    const site = new Site(freshConfig());
    await site.subscribe();
    const requests = relay();
    const post = `${site.iri}/outbox/1`;
    await site.sql(
      `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, 1)`,
      `${post}#create`,
      JSON.stringify({ type: "Create", object: { id: post, type: "Note" } }),
    );
    await site.receive({
      type: "Create",
      object: note({ _misskey_quote: post }),
    });
    await site.workAfterSleep();
    expect(await site.queue()).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it("sends nothing for what is no notification", async () => {
    const site = new Site(freshConfig());
    await site.subscribe();
    const requests = relay();
    const reply = note({ inReplyTo: `${site.iri}/outbox/1` });
    await site.receive({ type: "Create", object: note() });
    await site.receive({ type: "Announce", object: "https://b.example/1" });
    await site.receive({ type: "Update", object: reply });
    expect(await site.queue()).toEqual([]);
    // The same activity again.
    const like = {
      id: "https://remote.example/likes/1",
      type: "Like",
      object: `${site.iri}/outbox/1`,
    };
    await site.receive(like);
    await site.receive(like);
    await site.work();
    expect(requests).toHaveLength(1);
  });

  it("leaves out likes of other people's posts, and what the owner did", async () => {
    const site = new Site(freshConfig());
    await site.subscribe();
    const requests = relay();
    const foreign = "https://b.example/posts/1";
    await site.receive({ type: "Like", object: foreign });
    await site.receive({ type: "EmojiReact", object: { id: foreign } });
    // A group sends the owner's own reply and like back.
    const own = `${site.iri}/outbox/1`;
    await site.receive({
      type: "Create",
      actor: site.iri,
      object: note({
        id: `${site.iri}/outbox/2`,
        inReplyTo: own,
        attributedTo: site.iri,
      }),
    });
    await site.receive({ type: "Like", actor: site.iri, object: own });
    // Or it announces the whole activity, which is no boost of a post.
    await site.receive({
      type: "Announce",
      actor: GROUP,
      object: {
        id: own,
        type: "Create",
        actor: site.iri,
        object: note({ attributedTo: site.iri }),
      },
    });
    expect(await site.sql(`SELECT seq FROM inbox`)).toHaveLength(5);
    expect(await site.queue()).toEqual([]);
    await site.work();
    expect(requests).toEqual([]);
    // The list has the same rule.
    const list = await site.api("GET", "/api/v1/notifications");
    expect(await list.json()).toEqual([]);
  });

  it("gives an id with which the app opens the post", async () => {
    const site = new Site(freshConfig());
    await site.subscribe();
    const requests = relay();
    const post = `${site.iri}/outbox/1`;
    await site.sql(
      `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, 1790000000000)`,
      `${post}#create`,
      JSON.stringify({
        type: "Create",
        object: { id: post, type: "Note", content: "<p>My post</p>" },
      }),
    );
    for (const activity of [
      { type: "Like", object: post },
      { type: "Announce", object: post },
      { type: "Create", object: note({ inReplyTo: post }) },
    ]) {
      await site.receive(activity);
      await site.work();
      // As Ice Cubes does after a tap. It reads each digit of the number, which
      // `JSON.parse` does not.
      const text = await app.decrypt(
        requests.at(-1)!.headers,
        requests.at(-1)!.body,
      );
      const id = /"notification_id":(\d+)/.exec(text)?.[1];
      const opened = await site.api("GET", `/api/v1/notifications/${id}`);
      expect(opened.status).toBe(200);
      const { status } = (await opened.json()) as {
        status: { id: string; content: string };
      };
      expect(status.content).toBe(
        activity.type === "Create" ? "<p>Hello</p>" : "<p>My post</p>",
      );
      const thread = `/api/v1/statuses/${status.id}`;
      expect((await site.api("GET", thread)).status).toBe(200);
      expect((await site.api("GET", `${thread}/context`)).status).toBe(200);
    }
  });

  it("sends nothing for what the owner dismissed before the push", async () => {
    const site = new Site(freshConfig());
    await site.subscribe();
    const requests = relay();
    await site.receive({ type: "Like", object: `${site.iri}/outbox/1` });
    expect(await site.queue()).toHaveLength(1);
    await site.internal(`${site.iri}/__client/dismiss?all=1`);
    await site.work();
    expect(requests).toEqual([]);
    expect(await site.queue()).toEqual([]);
  });

  it("sends nothing for what the notification policy keeps back", async () => {
    const site = new Site(freshConfig());
    await site.subscribe();
    const requests = relay();
    const setPolicy = (policy: Record<string, string>) =>
      site.sql(
        `INSERT OR REPLACE INTO kv (k, v) VALUES ('notificationPolicy', ?)`,
        JSON.stringify(policy),
      );
    const like = { type: "Like", object: `${site.iri}/outbox/1` };
    for (const notFollowing of ["filter", "drop"]) {
      await setPolicy({ notFollowing });
      await site.receive(like);
      await site.work();
      expect(await site.queue()).toEqual([]);
    }
    expect(requests).toEqual([]);

    // The age of the account decides, so this one waits for its profile.
    await setPolicy({ newAccounts: "filter" });
    await site.receive(like);
    await site.work();
    expect(requests).toEqual([]);
    expect(await site.queue()).toHaveLength(1);
    await site.sql(
      `INSERT INTO actor_cache (actor, json, fetched_at) VALUES (?, ?, 1)`,
      ALICE,
      JSON.stringify({ name: "Alice", published: "2020-01-01T00:00:00Z" }),
    );
    await site.sql(`DELETE FROM actor_profile_queue`);
    await site.work();
    expect(requests).toHaveLength(1);
  });

  it("sends nothing for a follow that ended before the push", async () => {
    const site = new Site(freshConfig());
    await site.subscribe();
    const requests = relay();
    const follow = { type: "Follow", object: site.iri };
    await site.receive(follow);
    await site.receive({ type: "Undo", object: { ...follow, actor: ALICE } });
    expect(await site.queue()).toHaveLength(1);
    await site.work();
    expect(requests).toEqual([]);
    expect(await site.queue()).toEqual([]);
  });

  it("says that an account asks to follow, and not that it follows", async () => {
    const base = freshConfig();
    const site = new Site({
      ...base,
      actor: { ...base.actor, manuallyApprovesFollowers: true },
    });
    await site.subscribe(["follow", "follow_request"]);
    const requests = relay();
    await site.receive({ type: "Follow", object: site.iri });
    await site.work();
    expect(requests).toHaveLength(1);
    expect(await read(requests[0])).toMatchObject({
      notification_type: "follow_request",
      title: "alice has requested to follow you",
    });

    // The owner answers a request before its push goes out.
    const bob = "https://remote.example/users/bob";
    await site.receive({ type: "Follow", actor: bob, object: site.iri });
    await site.sql(`UPDATE followers SET accepted_at = 1 WHERE actor = ?`, bob);
    await site.work();
    expect(requests).toHaveLength(1);
  });

  it("sends only the alerts that the app asked for", async () => {
    const site = new Site(freshConfig());
    await site.subscribe(["mention"]);
    const requests = relay();
    await site.receive({ type: "Like", object: `${site.iri}/outbox/1` });
    await site.work();
    expect(requests).toEqual([]);
    expect(await site.queue()).toEqual([]);
  });

  it("sends only from whom the app asked for", async () => {
    const site = new Site(freshConfig());
    await site.subscribe(["favourite"], "follower", "from-followers");
    await site.subscribe(["favourite"], "followed", "from-followed");
    await site.subscribe(["favourite"], "none", "from-nobody");
    const requests = relay();
    const like = { type: "Like", object: `${site.iri}/outbox/1` };
    await site.receive(like);
    await site.work();
    expect(requests).toEqual([]);

    await site.sql(
      `INSERT INTO followers (actor, added_at, accepted_at) VALUES (?, 1, 1)`,
      ALICE,
    );
    await site.receive(like);
    await site.work();
    expect(requests.map(({ url }) => url)).toEqual([
      "https://relay.example/from-followers",
    ]);

    await site.sql(
      `INSERT INTO following (actor, state, added_at) VALUES (?, 'accepted', 1)`,
      ALICE,
    );
    await site.receive(like);
    await site.work();
    expect(requests).toHaveLength(3);
  });

  it("sends nothing that was undone, or from an account muted since", async () => {
    const site = new Site(freshConfig());
    await site.subscribe();
    const requests = relay();
    const like = { type: "Like", object: `${site.iri}/outbox/1` };
    const id = "https://remote.example/likes/1";
    await site.receive({ ...like, id });
    await site.receive({ type: "Undo", object: { ...like, id, actor: ALICE } });
    await site.receive({ ...like, actor: "https://remote.example/users/bob" });
    await site.sql(
      `INSERT INTO muted (actor, notifications) VALUES (?, 1)`,
      "https://remote.example/users/bob",
    );
    expect(await site.queue()).toHaveLength(2);
    await site.work();
    expect(requests).toEqual([]);
    expect(await site.queue()).toEqual([]);
  });

  it("waits until the origin confirms what a group relayed", async () => {
    const site = new Site(freshConfig());
    await site.subscribe();
    await site.sql(
      `INSERT INTO following (actor, state, added_at, actor_type)
         VALUES (?, 'accepted', 1, 'Group')`,
      GROUP,
    );
    const requests = relay();
    const reply = note({
      inReplyTo: `${site.iri}/outbox/1`,
      audience: GROUP,
    });
    await site.receive({
      id: `${GROUP}/announce/1`,
      type: "Announce",
      actor: GROUP,
      object: {
        id: "https://remote.example/activities/1",
        type: "Create",
        actor: ALICE,
        audience: GROUP,
        object: reply,
      },
    });
    await site.work();
    expect(requests).toEqual([]);
    expect(await site.queue()).toEqual([{ attempts: 1, subscription: null }]);

    await site.sql(`UPDATE inbox SET verify_state = 'verified'`);
    await site.work();
    expect(requests).toHaveLength(1);
  });

  it.each([
    ["only its author's copy", false],
    ["both copies", true],
  ])("sends one push when %s answer the owner", async (_name, isInBoth) => {
    const site = new Site(freshConfig());
    await site.subscribe();
    await site.sql(
      `INSERT INTO following (actor, state, added_at, actor_type)
         VALUES (?, 'accepted', 1, 'Group')`,
      GROUP,
    );
    const requests = relay();
    const plain = note({});
    const reply = { ...plain, inReplyTo: `${site.iri}/outbox/1` };
    const create = {
      id: "https://remote.example/activities/1",
      type: "Create",
      actor: ALICE,
    };
    await site.receive({
      id: `${GROUP}/announce/1`,
      type: "Announce",
      actor: GROUP,
      object: { ...create, object: isInBoth ? reply : plain },
    });
    await site.receive({ ...create, object: reply });
    expect(await site.queue()).toHaveLength(1);
    await site.work();
    expect(requests).toHaveLength(1);
  });

  it("tries again after a failure, and never for a device that got it", async () => {
    const site = new Site(freshConfig());
    await site.subscribe(["favourite"], "all", "good");
    await site.subscribe(["favourite"], "all", "bad");
    const service = createPushService();
    let isDown = true;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      // The profile of the account, which the alarm can read in the same pass.
      if (!String(input).startsWith("https://relay.example/")) {
        throw new TypeError(String(input));
      }
      const isBad = String(input).endsWith("/bad");
      const response = await service.fetch(input, init);
      return isBad && isDown ? new Response(null, { status: 503 }) : response;
    }) as typeof fetch;
    const urls = () => service.requests.map(({ url }) => url.split("/").pop());

    await site.receive({ type: "Like", object: `${site.iri}/outbox/1` });
    await site.work();
    expect(urls().sort()).toEqual(["bad", "good"]);
    expect(await site.queue()).toEqual([
      { attempts: 1, subscription: expect.any(Number) },
    ]);
    const [due] = await site.sql<{ next_at: number }>(
      `SELECT next_at FROM push_queue`,
    );
    expect(due!.next_at).toBeGreaterThan(Date.now() + 30_000);

    isDown = false;
    await site.work();
    expect(urls().sort()).toEqual(["bad", "bad", "good"]);
    expect(await site.queue()).toEqual([]);
  });

  it("gives up after the last try", async () => {
    const site = new Site(freshConfig({ deliveryMaxAttempts: 2 }));
    await site.subscribe();
    const requests = relay(500);
    await site.receive({ type: "Like", object: `${site.iri}/outbox/1` });
    await site.work();
    await site.work();
    await site.work();
    expect(requests).toHaveLength(2);
    expect(await site.queue()).toEqual([]);
  });

  it("deletes a subscription that the push service refuses", async () => {
    const site = new Site(freshConfig());
    await site.subscribe();
    const requests = relay(410);
    const like = { type: "Like", object: `${site.iri}/outbox/1` };
    await site.receive(like);
    await site.work();
    await site.receive(like);
    await site.work();
    expect(requests).toHaveLength(1);
    const answer = await site.api("GET", "/api/v1/push/subscription");
    expect(answer.status).toBe(404);
  });

  it("does not send a push twice when two passes run at once", async () => {
    const site = new Site(freshConfig());
    await site.subscribe();
    const requests = relay();
    await site.receive({ type: "Like", object: `${site.iri}/outbox/1` });
    await site.work(2);
    expect(requests).toHaveLength(1);
  });

  it("sends no old news", async () => {
    const site = new Site(freshConfig());
    await site.subscribe();
    const requests = relay();
    await site.receive({ type: "Like", object: `${site.iri}/outbox/1` });
    await site.sql(
      `UPDATE inbox SET received_at = ?`,
      Date.now() - 49 * 60 * 60 * 1000,
    );
    await site.work();
    expect(requests).toEqual([]);
    expect(await site.queue()).toEqual([]);
  });

  it("queues nothing without a key, and forgets a key that is gone", async () => {
    const config = freshConfig();
    const site = new Site(config);
    await site.subscribe();
    const requests = relay();
    const like = { type: "Like", object: `${site.iri}/outbox/1` };
    await site.receive(like);
    const { webPush: _key, ...withoutKey } = config;
    const after = new Site(withoutKey);
    await after.receive(like);
    expect(await after.queue()).toHaveLength(1);
    await after.work();
    expect(requests).toEqual([]);
    expect(await after.queue()).toEqual([]);
    expect(await after.sql(`SELECT v FROM kv WHERE k = 'webPush'`)).toEqual([]);
    const answer = await after.api("GET", "/api/v1/push/subscription");
    expect(answer.status).toBe(404);
  });

  it("fails loudly for a bad key, and without the database", async () => {
    expect(() =>
      resolveConfig(freshConfig({ webPush: { ...webPush, contact: "me" } })),
    ).toThrow(/webPush\.contact/);
    const handler = createActivityPub(freshConfig());
    await expect(
      handler(
        new Request("https://owner.example/.well-known/nodeinfo"),
        { ACTOR: testEnv.ACTOR },
        ctx,
      ),
    ).rejects.toThrow(/AUTH_DB/);
  });

  it("gives an id that fits a 64-bit number", async () => {
    const site = new Site(freshConfig());
    await site.subscribe();
    const requests = relay();
    await site.receive({ type: "Follow", object: site.iri });
    await site.work();
    const text = await app.decrypt(requests[0]!.headers, requests[0]!.body);
    const id = /"notification_id":(\d+),/.exec(text)?.[1] ?? "";
    expect(BigInt(id) < 2n ** 63n).toBe(true);
    expect(decodeSnowflake(id)?.source).toBe(0);
  });
});

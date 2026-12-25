import { env, runInDurableObject } from "cloudflare:test";
import type { MastodonApiEnv } from "@dwk/mastodon-api";
import {
  decodeSnowflake,
  encodeSnowflake,
  remoteAccountEntity,
} from "@dwk/mastodon-api";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { objectId, type JsonValue } from "./as2.js";
import {
  INTERNAL_HEADERS,
  resolveConfig,
  type ActivityPubEnv,
  type ResolvedConfig,
} from "./config.js";
import { forwardedConfig } from "./handler.js";
import {
  buildMastodonBackend,
  createActivitypubMastodonApi,
} from "./mastodon-api.js";

const testEnv = env as unknown as ActivityPubEnv & MastodonApiEnv;
const testCtx = {} as ExecutionContext;

/** A fresh actor config, isolated per test via a random username (⇒ a fresh DO). */
function freshConfig(extra: { privateKeyPem?: string } = {}): ResolvedConfig {
  return resolveConfig({
    baseUrl: "https://owner.example",
    actor: { username: `owner-${crypto.randomUUID().slice(0, 8)}` },
    publicKeyPem: "PUBLIC-PEM",
    ...extra,
  });
}

// A real signing key, for the one test that counts queued `delivery` rows:
// without a signer, the DO's alarm — armed for `now` by the publish itself —
// DROPS every queued delivery ("we can never deliver"), so the count races
// the alarm and loses on a slow runner. With a signer the alarm's attempt is
// an unresolvable-host fetch: retryable, so the row deterministically stays.
let privateKeyPem: string;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
  );
  let binary = "";
  for (const b of der) binary += String.fromCharCode(b);
  const b64 =
    btoa(binary)
      .match(/.{1,64}/g)
      ?.join("\n") ?? "";
  privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`;
});

/** Have the owner follow this account: the home timeline has its posts. */
async function follow(
  config: ResolvedConfig,
  actor = "https://remote.example/users/bob",
): Promise<void> {
  await runInDurableObject(
    testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id)),
    (_instance, state) => {
      state.storage.sql.exec(
        `INSERT OR IGNORE INTO following (actor, state, added_at)
           VALUES (?, 'accepted', ?)`,
        actor,
        Date.now(),
      );
    },
  );
}

/** Deliver an activity straight into the actor's inbox via the DO's own `fetch`, bypassing HTTP signature verification (only the front door checks it). */
async function seedActivity(
  config: ResolvedConfig,
  activity: Record<string, unknown>,
): Promise<void> {
  const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
  const response = await stub.fetch(
    new Request(config.iris.inbox, {
      method: "POST",
      headers: {
        "content-type": "application/activity+json",
        [INTERNAL_HEADERS.config]: JSON.stringify(forwardedConfig(config)),
        [INTERNAL_HEADERS.signedActor]: objectId(
          activity["actor"] as JsonValue,
        )!,
      },
      body: JSON.stringify(activity),
    }),
  );
  if (response.status !== 200 && response.status !== 202) {
    throw new Error(
      `seedActivity: unexpected ${response.status} ${await response.text()}`,
    );
  }
}

let counter = 0;
/** A Create/Note timeline-shaped activity (no `inReplyTo`). */
function createNote(_config: ResolvedConfig): Record<string, unknown> {
  counter += 1;
  return {
    "@context": "https://www.w3.org/ns/activitystreams",
    id: `https://remote.example/activities/note-${counter}`,
    type: "Create",
    actor: "https://remote.example/users/bob",
    object: {
      id: `https://remote.example/objects/note-${counter}`,
      type: "Note",
      content: `hello ${counter}`,
    },
  };
}

/** A Create/Note mention (`inReplyTo` addresses this actor) — a notification, not a timeline row. */
function createMention(config: ResolvedConfig): Record<string, unknown> {
  counter += 1;
  return {
    "@context": "https://www.w3.org/ns/activitystreams",
    id: `https://remote.example/activities/mention-${counter}`,
    type: "Create",
    actor: "https://remote.example/users/carol",
    object: {
      id: `https://remote.example/objects/mention-${counter}`,
      type: "Note",
      content: `hi @owner ${counter}`,
      inReplyTo: `${config.iris.id}/posts/${counter}`,
    },
  };
}

/** A Like — a favourite notification. */
function likeActivity(config: ResolvedConfig): Record<string, unknown> {
  counter += 1;
  return {
    "@context": "https://www.w3.org/ns/activitystreams",
    id: `https://remote.example/activities/like-${counter}`,
    type: "Like",
    actor: "https://remote.example/users/dana",
    object: `${config.iris.id}/outbox/${counter}`,
  };
}

/** Directly seed the `outbox`/`followers` tables `__stats` counts, bypassing the publish/follow flows (out of scope here). */
async function seedStatsRows(
  config: ResolvedConfig,
  counts: { posts: number; followers: number },
): Promise<void> {
  const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
  await runInDurableObject(stub, async (_instance, state) => {
    for (let i = 0; i < counts.posts; i++) {
      state.storage.sql.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
        `${config.iris.id}/outbox/post-${i}`,
        JSON.stringify({ type: "Create", object: { type: "Note" } }),
        Date.now(),
      );
    }
    for (let i = 0; i < counts.followers; i++) {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        `https://remote.example/users/follower-${i}`,
        `https://remote.example/users/follower-${i}/inbox`,
        Date.now(),
      );
    }
  });
}

interface AppResponse {
  readonly client_id: string;
  readonly client_secret: string;
}

/**
 * Inline the app-registration → authorize → token exchange
 * (`packages/mastodon-api/src/test-harness.ts`'s `registerApp`/
 * `obtainAccessToken`, ~15 lines) pointed at our composed `handler` — the
 * mastodon-api test-harness itself is excluded from the published build, so
 * it can't be imported cross-package.
 */
async function obtainAccessToken(
  handler: (
    request: Request,
    env: ActivityPubEnv & MastodonApiEnv,
    ctx: ExecutionContext,
  ) => Promise<Response>,
): Promise<string> {
  const appRes = await handler(
    new Request("https://owner.example/api/v1/apps", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Tusky",
        redirect_uris: "app://oauth-callback",
        scopes: "read write follow push",
      }),
    }),
    testEnv,
    testCtx,
  );
  if (appRes.status !== 200) {
    throw new Error(`registerApp: unexpected ${appRes.status}`);
  }
  const app = (await appRes.json()) as AppResponse;

  const authorize = new URL("https://owner.example/oauth/authorize");
  authorize.searchParams.set("client_id", app.client_id);
  authorize.searchParams.set("redirect_uri", "app://oauth-callback");
  authorize.searchParams.set("response_type", "code");
  const redirect = await handler(
    new Request(authorize.toString()),
    testEnv,
    testCtx,
  );
  const code = new URL(redirect.headers.get("location") ?? "").searchParams.get(
    "code",
  );
  if (!code) throw new Error("obtainAccessToken: authorize minted no code");

  const tokenRes = await handler(
    new Request("https://owner.example/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: app.client_id,
        client_secret: app.client_secret,
        redirect_uri: "app://oauth-callback",
        code,
      }),
    }),
    testEnv,
    testCtx,
  );
  if (tokenRes.status !== 200) {
    throw new Error(`obtainAccessToken: unexpected ${tokenRes.status}`);
  }
  return ((await tokenRes.json()) as { access_token: string }).access_token;
}

async function resetAuthDb(): Promise<void> {
  for (const table of [
    "mastodon_apps",
    "mastodon_codes",
    "mastodon_tokens",
    "mastodon_markers",
  ]) {
    await testEnv.AUTH_DB.exec(`DROP TABLE IF EXISTS ${table}`);
  }
}

describe("createActivitypubMastodonApi", () => {
  beforeEach(resetAuthDb);

  it("wires the composed handler so account() reflects live __stats through verify_credentials", async () => {
    const config = freshConfig();
    await seedStatsRows(config, { posts: 5, followers: 2 });

    const handler = createActivitypubMastodonApi({
      config,
      actor: testEnv.ACTOR,
      mastodonConfig: {
        baseUrl: config.baseUrl,
        instance: { title: "t" },
        account: { username: config.actor.username },
        approveAuthorization: async () => ({ approved: true }),
      },
    });

    const token = await obtainAccessToken(handler);
    const res = await handler(
      new Request("https://owner.example/api/v1/accounts/verify_credentials", {
        headers: { authorization: `Bearer ${token}` },
      }),
      testEnv,
      testCtx,
    );
    expect(res.status).toBe(200);
    const account = (await res.json()) as Record<string, unknown>;
    expect(account["followers_count"]).toBe(2);
    expect(account["statuses_count"]).toBe(5);
  });

  it("404s an unrouted path through the composed handler (still @dwk/mastodon-api's router)", async () => {
    const config = freshConfig();
    const handler = createActivitypubMastodonApi({
      config,
      actor: testEnv.ACTOR,
      mastodonConfig: {
        baseUrl: config.baseUrl,
        instance: { title: "t" },
        account: { username: config.actor.username },
        approveAuthorization: async () => ({ approved: true }),
      },
    });
    const res = await handler(
      new Request("https://owner.example/api/v1/does-not-exist"),
      testEnv,
      testCtx,
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Record not found" });
  });
});

describe("buildMastodonBackend", () => {
  it("account() reads live counts from __stats", async () => {
    const config = freshConfig();
    await seedStatsRows(config, { posts: 3, followers: 1 });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    const account = await backend.account();
    expect(account.counts).toEqual({
      followers: 1,
      following: 0,
      statuses: 3,
    });
  });

  it("account() gives the settings of the actor document", async () => {
    const config = freshConfig();
    const settings = async (
      actor: Partial<ResolvedConfig["actor"]> = {},
    ): Promise<unknown> =>
      (
        await buildMastodonBackend({
          config: { ...config, actor: { ...config.actor, ...actor } },
          actor: testEnv.ACTOR,
        }).account()
      ).settings;
    expect(await settings()).toEqual({
      locked: false,
      discoverable: true,
      featureApproval: {
        automatic: ["public"],
        manual: [],
        currentUser: "automatic",
      },
    });
    expect(
      await settings({
        manuallyApprovesFollowers: true,
        discoverable: false,
        showFeatured: true,
        showMedia: false,
        showRepliesInMedia: false,
      }),
    ).toEqual({
      locked: true,
      discoverable: false,
      featureApproval: { automatic: [], manual: [], currentUser: "denied" },
      showFeatured: true,
      showMedia: false,
      showMediaReplies: false,
    });
  });

  it("timeline() lists Create/Note rows newest-first as snowflake-id BackendEntry rows", async () => {
    const config = freshConfig();
    await follow(config);
    const first = createNote(config);
    const second = createNote(config);
    await seedActivity(config, first);
    await seedActivity(config, second);
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    const page = await backend.timeline({ limit: 10 });
    expect(page.entries.map((e) => e.activity["id"])).toEqual([
      second["id"],
      first["id"],
    ]);
    expect(page.entries[0]?.objectType).toBe("Note");
    expect(page.entries[0]?.relayedBy).toBeNull();
    // ids round-trip through the snowflake codec (receivedAtMs is a safe integer).
    const decoded = decodeSnowflake(page.entries[0]!.id);
    expect(decoded).not.toBeNull();
    expect(decoded!.receivedAtMs).toBe(page.entries[0]!.receivedAt);
  });

  it("timeline() merges the owner's outbox posts with source-bit-1 ids", async () => {
    const config = freshConfig();
    await seedActivity(config, createNote(config));
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
        `${config.iris.outbox}/local-1`,
        JSON.stringify({
          id: `${config.iris.outbox}/local-1`,
          type: "Create",
          actor: config.iris.id,
          object: {
            id: `${config.iris.outbox}/local-1/object`,
            type: "Note",
            content: "local post",
          },
        }),
        Date.now() + 1,
      );
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    const page = await backend.timeline({ limit: 10 });
    const local = page.entries.find(
      (entry) => entry.activity["id"] === `${config.iris.outbox}/local-1`,
    );
    expect(local?.source).toBe(1);
    expect(decodeSnowflake(local!.id)?.source).toBe(1);
  });

  it("ownStatuses() lists only the owner's outbox posts, excluding inbox rows", async () => {
    const config = freshConfig();
    await seedActivity(config, createNote(config));
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
    const publishedAt = Date.now() + 1;
    await runInDurableObject(stub, async (_instance, state) => {
      for (const [suffix, offset] of [
        ["own-1", 0],
        ["own-2", 1],
      ] as const) {
        state.storage.sql.exec(
          `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
          `${config.iris.outbox}/${suffix}`,
          JSON.stringify({
            id: `${config.iris.outbox}/${suffix}`,
            type: "Create",
            actor: config.iris.id,
            object: {
              id: `${config.iris.outbox}/${suffix}/object`,
              type: "Note",
              content: suffix,
            },
          }),
          publishedAt + offset,
        );
      }
      // A non-post outbox activity (a Like) must not surface as a status.
      state.storage.sql.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
        `${config.iris.outbox}/own-like`,
        JSON.stringify({
          id: `${config.iris.outbox}/own-like`,
          type: "Like",
          actor: config.iris.id,
          object: "https://remote.example/notes/1",
        }),
        publishedAt + 2,
      );
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    expect(backend.ownStatuses).toBeDefined();
    const page = await backend.ownStatuses!({ limit: 10 });
    expect(page.entries.map((entry) => entry.activity["id"])).toEqual([
      `${config.iris.outbox}/own-2`,
      `${config.iris.outbox}/own-1`,
    ]);
    for (const entry of page.entries) {
      expect(entry.source).toBe(1);
      expect(decodeSnowflake(entry.id)?.source).toBe(1);
    }

    const next = await backend.ownStatuses!({
      limit: 10,
      maxId: page.entries[0]!.id,
    });
    expect(next.entries.map((entry) => entry.activity["id"])).toEqual([
      `${config.iris.outbox}/own-1`,
    ]);
  });

  it("pages from an owner-post cursor to same-millisecond inbox entries", async () => {
    const config = freshConfig();
    const timestamp = Date.now();
    const inboxActivity = {
      id: `https://remote.example/activities/same-millisecond-inbox`,
      type: "Create",
      actor: "https://remote.example/users/bob",
      object: {
        id: "https://remote.example/objects/same-millisecond-inbox",
        type: "Note",
        content: "inbox post",
      },
    };
    const outboxActivity = {
      id: `${config.iris.outbox}/same-millisecond-outbox`,
      type: "Create",
      actor: config.iris.id,
      object: {
        id: `${config.iris.outbox}/same-millisecond-outbox/object`,
        type: "Note",
        content: "owner post",
      },
    };
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO inbox (id, json, received_at, object_type)
           VALUES (?, ?, ?, 'Note')`,
        inboxActivity.id,
        JSON.stringify(inboxActivity),
        timestamp,
      );
      state.storage.sql.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
        outboxActivity.id,
        JSON.stringify(outboxActivity),
        timestamp,
      );
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    const first = await backend.timeline({ limit: 1 });
    expect(first.entries[0]?.source).toBe(1);

    const next = await backend.timeline({
      limit: 10,
      maxId: first.entries[0]!.id,
    });
    expect(next.entries.map((entry) => entry.activity["id"])).toEqual([
      inboxActivity.id,
    ]);
  });

  it("fills an outbox page past non-post activities", async () => {
    const config = freshConfig();
    const timestamp = Date.now();
    const ownerPost = {
      id: `${config.iris.outbox}/older-owner-post`,
      type: "Create",
      actor: config.iris.id,
      object: {
        id: `${config.iris.outbox}/older-owner-post/object`,
        type: "Note",
        content: "owner post",
      },
    };
    const ownerLike = {
      id: `${config.iris.outbox}/newer-owner-like`,
      type: "Like",
      actor: config.iris.id,
      object: "https://remote.example/objects/1",
    };
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
        ownerPost.id,
        JSON.stringify(ownerPost),
        timestamp,
      );
      state.storage.sql.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
        ownerLike.id,
        JSON.stringify(ownerLike),
        timestamp + 1,
      );
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    const page = await backend.timeline({ limit: 1 });
    expect(page.entries.map((entry) => entry.activity["id"])).toEqual([
      ownerPost.id,
    ]);
  });

  it("caps the outbox scan instead of exhausting a like-dominated table", async () => {
    const config = freshConfig();
    const timestamp = Date.now();
    // limit:1 => BATCH = max(1*4, 40) = 40; MAX_OUTBOX_SCAN_BATCHES = 25, so
    // the scan gives up after 1000 rows. Bury a real owner post behind 1000
    // newer non-post rows so it falls just past that cap.
    const buriedPost = {
      id: `${config.iris.outbox}/buried-owner-post`,
      type: "Create",
      actor: config.iris.id,
      object: {
        id: `${config.iris.outbox}/buried-owner-post/object`,
        type: "Note",
        content: "buried owner post",
      },
    };
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
        buriedPost.id,
        JSON.stringify(buriedPost),
        timestamp,
      );
      for (let i = 0; i < 1000; i++) {
        const like = {
          id: `${config.iris.outbox}/scan-cap-like-${i}`,
          type: "Like",
          actor: config.iris.id,
          object: `https://remote.example/objects/${i}`,
        };
        state.storage.sql.exec(
          `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
          like.id,
          JSON.stringify(like),
          timestamp + i + 1,
        );
      }
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    const page = await backend.timeline({ limit: 1 });
    expect(
      page.entries.some((entry) => entry.activity["id"] === buriedPost.id),
    ).toBe(false);
  });

  it("serves cached actor profile fields without an outbound request", async () => {
    const config = freshConfig();
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO actor_cache (actor, json, fetched_at) VALUES (?, ?, ?)`,
        "https://remote.example/users/bob",
        JSON.stringify({
          preferredUsername: "bob",
          name: "Bob Example",
          summary: "<p>bio</p>",
          icon: { url: "https://remote.example/avatar.png" },
        }),
        Date.now(),
      );
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
    expect(
      await backend.actorProfile?.("https://remote.example/users/bob"),
    ).toMatchObject({
      name: "Bob Example",
      icon: "https://remote.example/avatar.png",
    });
  });

  describe("remote profiles", () => {
    const BOB = "https://remote.example/users/bob";
    const realFetch = globalThis.fetch;
    afterEach(() => {
      globalThis.fetch = realFetch;
    });

    const stubFor = (config: ResolvedConfig) =>
      testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));

    /** Answer `docs[url]` as JSON, `404` for anything else; log each URL. */
    function serve(docs: Record<string, unknown>): string[] {
      const requested: string[] = [];
      globalThis.fetch = async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        requested.push(url);
        return url in docs
          ? Response.json(docs[url])
          : new Response(null, { status: 404 });
      };
      return requested;
    }

    const bobDocs = {
      [BOB]: {
        id: BOB,
        type: "Person",
        preferredUsername: "bob",
        published: "2022-04-26T00:00:00Z",
        manuallyApprovesFollowers: true,
        attachment: [
          { type: "PropertyValue", name: "Blog", value: "bob.example" },
          { type: "Note", name: "not a field", value: "x" },
        ],
        followers: `${BOB}/followers`,
        following: `${BOB}/following`,
        // Another origin: never asked for a count.
        outbox: "https://elsewhere.example/outbox",
      },
      [`${BOB}/followers`]: { type: "OrderedCollection", totalItems: 12 },
      [`${BOB}/following`]: { type: "OrderedCollection", totalItems: "34" },
      "https://elsewhere.example/outbox": { totalItems: 56 },
    };

    it("reads the join date, fields and counts in the background", async () => {
      const config = freshConfig();
      const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
      const requested = serve(bobDocs);
      await seedActivity(config, createNote(config));
      await runInDurableObject(stubFor(config), async (instance, state) => {
        state.storage.sql.exec(`UPDATE actor_profile_queue SET next_at = 1`);
        await instance.alarm();
      });
      expect(requested.sort()).toEqual([
        BOB,
        `${BOB}/followers`,
        `${BOB}/following`,
      ]);
      const profile = await backend.actorProfile?.(BOB);
      expect(profile).toMatchObject({
        published: "2022-04-26T00:00:00Z",
        locked: true,
        bot: false,
        fields: [{ name: "Blog", value: "bob.example" }],
      });
      expect(profile?.counts).toEqual({ followers: 12 });
    });

    it("dates an account whose server sends no join date from the first contact", async () => {
      const config = freshConfig();
      const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
      serve({ [BOB]: { ...bobDocs[BOB], published: undefined } });
      const before = Date.now();
      await follow(config);
      await seedActivity(config, createNote(config));
      // Before its document is read: from the post that it sent.
      const first = (await backend.actorProfile?.(BOB))?.firstSeenAt;
      expect(first).toBeGreaterThanOrEqual(before);
      const [entry] = (await backend.timeline({ limit: 1 })).entries;
      expect(entry?.actorProfiles?.[BOB]).toEqual({
        actor: BOB,
        firstSeenAt: first,
      });

      const readDocument = () =>
        runInDurableObject(stubFor(config), async (instance, state) => {
          state.storage.sql.exec(
            `INSERT INTO actor_profile_queue (actor, attempts, next_at)
               VALUES (?, 0, 1) ON CONFLICT(actor) DO UPDATE SET next_at = 1`,
            BOB,
          );
          await instance.alarm();
        });
      await readDocument();
      const profile = await backend.actorProfile?.(BOB);
      expect(profile?.preferredUsername).toBe("bob");
      expect(profile?.firstSeenAt).toBe(first);

      expect(
        await backend.actorProfile?.("https://remote.example/users/stranger"),
      ).toBeNull();
    });

    it("keeps the date of the first contact when the follow ends, for any date that cannot be used", async () => {
      const config = freshConfig();
      const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
      // `Date.parse` reads this one, but the client API does not.
      const published = "April 26, 2022";
      serve({ [BOB]: { ...bobDocs[BOB], published } });
      const readDocument = (before: string, ...bindings: unknown[]) =>
        runInDurableObject(stubFor(config), async (instance, state) => {
          const { sql } = state.storage;
          sql.exec(before, ...bindings);
          sql.exec(
            `INSERT INTO actor_profile_queue (actor, attempts, next_at)
               VALUES (?, 0, 1) ON CONFLICT(actor) DO UPDATE SET next_at = 1`,
            BOB,
          );
          await instance.alarm();
        });
      await readDocument(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, NULL, 500)`,
        BOB,
      );
      await readDocument(`DELETE FROM followers`);
      const profile = await backend.actorProfile?.(BOB);
      expect(profile).toMatchObject({ published, firstSeenAt: 500 });
      expect(remoteAccountEntity(BOB, profile).created_at).toBe(
        "1970-01-01T00:00:00.500Z",
      );
    });

    it("does not read the counts again with each activity", async () => {
      const config = freshConfig();
      const requested = serve(bobDocs);
      for (let i = 0; i < 2; i++) {
        await seedActivity(config, createNote(config));
        await runInDurableObject(stubFor(config), async (instance, state) => {
          state.storage.sql.exec(`UPDATE actor_profile_queue SET next_at = 1`);
          await instance.alarm();
        });
      }
      expect(requested.filter((url) => url === BOB)).toHaveLength(2);
      expect(
        requested.filter((url) => url === `${BOB}/followers`),
      ).toHaveLength(1);
    });

    it("refreshes the counts of a few actors per alarm, and keeps the rest due", async () => {
      const config = freshConfig();
      await seedActivity(config, createNote(config));
      serve({});
      await runInDurableObject(stubFor(config), async (instance, state) => {
        const { sql } = state.storage;
        // Only this test runs the alarm: the object's own one would take the
        // rows that are still due between the two runs.
        await state.storage.deleteAlarm();
        const setAlarm = vi
          .spyOn(state.storage, "setAlarm")
          .mockResolvedValue(undefined);
        sql.exec(`DELETE FROM actor_profile_queue`);
        const docs: Record<string, unknown> = {};
        for (let i = 0; i < 7; i++) {
          const actor = `https://remote.example/users/u${i}`;
          docs[actor] = { id: actor, type: "Person" };
          sql.exec(
            `INSERT INTO actor_profile_queue (actor, attempts, next_at) VALUES (?, 0, 1)`,
            actor,
          );
        }
        serve(docs);
        const queued = () =>
          sql
            .exec<{ n: number }>(
              `SELECT COUNT(*) AS n FROM actor_profile_queue`,
            )
            .one().n;
        await instance.alarm();
        expect(queued()).toBe(2);
        expect(setAlarm).toHaveBeenLastCalledWith(1);
        await instance.alarm();
        expect(queued()).toBe(0);
        setAlarm.mockRestore();
      });
    });

    it("queues a refresh for a known actor on a read, never for an unknown one", async () => {
      const config = freshConfig();
      const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
      const requested = serve({});
      await backend.actorProfile?.(BOB);
      await runInDurableObject(stubFor(config), async (_instance, state) => {
        state.storage.sql.exec(
          `INSERT INTO following (actor, state, added_at) VALUES (?, 'accepted', 0)`,
          BOB,
        );
      });
      await backend.actorProfile?.("https://remote.example/users/stranger");
      const queue = () =>
        runInDurableObject(stubFor(config), (_instance, state) =>
          state.storage.sql
            .exec<{ actor: string }>(`SELECT actor FROM actor_profile_queue`)
            .toArray()
            .map((row) => row.actor),
        );
      expect(await queue()).toEqual([]);
      await backend.actorProfile?.(BOB);
      expect(await queue()).toEqual([BOB]);
      expect(requested).toEqual([]);
    });

    it("relationships() reads the follow, follower and block state", async () => {
      const config = freshConfig();
      const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
      const user = (name: string) => `https://remote.example/users/${name}`;
      await backend.account();
      await runInDurableObject(stubFor(config), async (_instance, state) => {
        const { sql } = state.storage;
        sql.exec(
          `INSERT INTO following (actor, state, added_at, delivery)
             VALUES (?, 'accepted', 0, NULL), (?, 'pending', 0, 'delivered'),
                    (?, 'pending', 0, 'undelivered'),
                    (?, 'pending', 0, 'undelivered')`,
          user("friend"),
          user("asked"),
          user("retrying"),
          user("unreached"),
        );
        sql.exec(
          `INSERT INTO delivery (inbox, json, attempts, next_at)
             VALUES (?, ?, 1, ?)`,
          `${user("retrying")}/inbox`,
          JSON.stringify({ type: "Follow", object: user("retrying") }),
          Date.now() + 60_000,
        );
        sql.exec(
          `INSERT INTO followers (actor, added_at, accepted_at)
             VALUES (?, 0, 1), (?, 0, NULL)`,
          user("friend"),
          user("asking"),
        );
        sql.exec(
          `INSERT INTO blocked (actor, blocked_at) VALUES (?, 0)`,
          user("blocked"),
        );
      });
      const none = {
        following: false,
        requested: false,
        followedBy: false,
        requestedBy: false,
        blocking: false,
        blockingServer: false,
        muting: false,
        mutingNotifications: false,
        endorsed: false,
        note: "",
      };
      expect(
        await backend.relationships?.(
          [
            "friend",
            "asked",
            "retrying",
            "unreached",
            "asking",
            "blocked",
            "stranger",
          ].map(user),
        ),
      ).toEqual([
        { ...none, actor: user("friend"), following: true, followedBy: true },
        { ...none, actor: user("asked"), requested: true },
        { ...none, actor: user("retrying"), requested: true },
        // The delivery was given up, so no one was asked.
        { ...none, actor: user("unreached") },
        { ...none, actor: user("asking"), requestedBy: true },
        { ...none, actor: user("blocked"), blocking: true },
        { ...none, actor: user("stranger") },
      ]);
    });

    describe("accountStatuses()", () => {
      const by = (
        id: string,
        object: Record<string, unknown> | string,
        extra: Record<string, unknown> = {},
      ) => ({
        "@context": "https://www.w3.org/ns/activitystreams",
        id: `https://remote.example/activities/${id}`,
        type: "Create",
        actor: BOB,
        object:
          typeof object === "string"
            ? object
            : { id: `${BOB}/statuses/${id}`, type: "Note", ...object },
        ...extra,
      });

      async function seeded() {
        const config = freshConfig();
        const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
        await seedActivity(config, createMention(config)); // carol's
        await seedActivity(config, by("post", { content: "post" }));
        await seedActivity(
          config,
          by("thread", { inReplyTo: `${BOB}/statuses/post` }),
        );
        await seedActivity(
          config,
          by("reply", { inReplyTo: "https://other.example/notes/1" }),
        );
        await seedActivity(
          config,
          by("to-owner", { inReplyTo: `${config.iris.id}/posts/1` }),
        );
        await seedActivity(
          config,
          by("photo", {
            attachment: [
              { type: "Document", url: "https://remote.example/1.png" },
            ],
          }),
        );
        await seedActivity(
          config,
          by("preview", {
            attachment: [{ type: "Link", href: "https://blog.example" }],
          }),
        );
        await seedActivity(
          config,
          by("boost", `${BOB}/statuses/post`, { type: "Announce" }),
        );
        await seedActivity(
          config,
          by("empty-boost", "https://other.example/notes/2", {
            type: "Announce",
          }),
        );
        const ids = async (
          filter?: Parameters<NonNullable<typeof backend.accountStatuses>>[2],
          actor = BOB,
        ) =>
          (
            await backend.accountStatuses?.(actor, { limit: 20 }, filter)
          )?.entries.map((entry) =>
            String(entry.activity["id"]).split("/").pop(),
          );
        return { config, backend, ids };
      }

      it("lists one actor's held posts, without boosts that have no content", async () => {
        const { ids } = await seeded();
        expect(await ids()).toEqual([
          "boost",
          "preview",
          "photo",
          "to-owner",
          "reply",
          "thread",
          "post",
        ]);
        expect(await ids({}, "https://remote.example/users/dana")).toEqual([]);
      });

      it("applies the filters, and keeps the author's own threads", async () => {
        const { ids } = await seeded();
        expect(
          await ids({ excludeReplies: true, excludeReblogs: true }),
        ).toEqual(["preview", "photo", "thread", "post"]);
        expect(await ids({ onlyMedia: true })).toEqual(["photo"]);
      });

      it("keeps a thread whose ids are not under the author's IRI", async () => {
        const config = freshConfig();
        const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
        const notes = "https://remote.example/notes";
        await seedActivity(config, by("a", { id: `${notes}/a` }));
        await seedActivity(
          config,
          by("b", { id: `${notes}/b`, inReplyTo: `${notes}/a` }),
        );
        await seedActivity(
          config,
          by("c", { id: `${notes}/c`, inReplyTo: `${notes}/not-held` }),
        );
        const page = await backend.accountStatuses?.(
          BOB,
          { limit: 20 },
          { excludeReplies: true },
        );
        expect(
          page?.entries.map(
            (entry) => (entry.activity["object"] as { id: string }).id,
          ),
        ).toEqual([`${notes}/b`, `${notes}/a`]);
      });

      it("pages with a cursor", async () => {
        const { backend } = await seeded();
        const first = await backend.accountStatuses?.(BOB, { limit: 3 });
        const rest = await backend.accountStatuses?.(BOB, {
          limit: 10,
          maxId: first?.entries[2]?.id,
        });
        expect(first?.entries).toHaveLength(3);
        expect(rest?.entries).toHaveLength(4);
      });

      it("shows a relayed post only once its origin confirmed it", async () => {
        const { config, ids } = await seeded();
        const setState = (state: string) =>
          runInDurableObject(stubFor(config), async (_instance, ctx) => {
            ctx.storage.sql.exec(
              `UPDATE inbox SET relayed_by = 'https://group.example/g', verify_state = ?
                 WHERE id LIKE '%/photo'`,
              state,
            );
          });
        await setState("pending");
        expect(await ids()).not.toContain("photo");
        const group = "https://group.example/g";
        expect(await ids({}, group)).toEqual([]);
        await setState("verified");
        expect(await ids()).toContain("photo");
        // On the group's own profile it is a boost by the group.
        const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
        const page = await backend.accountStatuses?.(group, { limit: 20 });
        expect(page?.entries.map((entry) => entry.relayedBy)).toEqual([group]);
        expect(await ids({ excludeReblogs: true }, group)).toEqual([]);
      });
    });
  });

  it("timeline() excludes mentions/favourites/reblogs (notification-shaped rows)", async () => {
    const config = freshConfig();
    await follow(config);
    await seedActivity(config, createNote(config));
    await seedActivity(config, createMention(config));
    await seedActivity(config, likeActivity(config));
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    const page = await backend.timeline({ limit: 10 });
    expect(page.entries).toHaveLength(1);
  });

  it("derives reply, favourite, and reblog counts from stored inbox activity", async () => {
    const config = freshConfig();
    await follow(config);
    const post = createNote(config);
    const target = (post["object"] as { id: string }).id;
    await seedActivity(config, post);
    await seedActivity(config, {
      id: `https://remote.example/activities/like-count`,
      type: "Like",
      actor: "https://remote.example/users/like",
      object: target,
    });
    await seedActivity(config, {
      id: `https://remote.example/activities/reblog-count`,
      type: "Announce",
      actor: "https://remote.example/users/reblog",
      object: target,
    });
    await seedActivity(config, {
      id: `https://remote.example/activities/reply-count`,
      type: "Create",
      actor: "https://remote.example/users/reply",
      object: {
        id: `https://remote.example/objects/reply-count`,
        type: "Note",
        inReplyTo: target,
      },
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
    const entry = (await backend.timeline({ limit: 10 })).entries.find(
      (candidate) => candidate.activity["id"] === post["id"],
    );
    expect(entry?.interactions).toEqual({
      replies: 1,
      favourites: 1,
      reblogs: 1,
      quotes: 0,
    });
  });

  describe("quote posts", () => {
    const QUOTER = "https://remote.example/users/quoter";
    const entryFor = async (
      config: ResolvedConfig,
      activity: Record<string, unknown>,
    ) => {
      const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
      return (await backend.timeline({ limit: 10 })).entries.find(
        (candidate) => candidate.activity["id"] === activity["id"],
      );
    };
    const quoting = (quoted: string, field = "quoteUrl") => {
      counter += 1;
      return {
        id: `https://remote.example/activities/quote-${counter}`,
        type: "Create",
        actor: QUOTER,
        object: {
          id: `https://remote.example/objects/quote-${counter}`,
          type: "Note",
          content: `<p>look at this</p><p>RE: ${quoted}</p>`,
          [field]: quoted,
        },
      };
    };

    it.each(["quoteUri", "quoteUrl", "_misskey_quote"])(
      "hydrates a held post quoted via %s",
      async (field) => {
        const config = freshConfig();
        await follow(config, QUOTER);
        const original = createNote(config);
        const quotedIri = (original["object"] as { id: string }).id;
        await seedActivity(config, original);
        const post = quoting(quotedIri, field);
        await seedActivity(config, post);

        const entry = await entryFor(config, post);
        expect(entry?.quote?.object).toMatchObject({
          id: quotedIri,
          content: (original["object"] as { content: string }).content,
        });
        expect(entry?.quote?.authorIri).toBe(original["actor"]);
        expect(entry?.quote?.authorIsOwner).toBe(false);
      },
    );

    describe("only trusts the author's own Create/Update of the quoted post", () => {
      const ALICE = "https://alice.example/users/alice";
      const ALICE_NOTE = "https://alice.example/objects/1";
      const aliceCreate = (content: string, type = "Create") => {
        counter += 1;
        return {
          id: `https://alice.example/activities/${type.toLowerCase()}-${counter}`,
          type,
          actor: ALICE,
          object: { id: ALICE_NOTE, type: "Note", content },
        };
      };
      const embedding = (type: string, actor: string, content: string) => {
        counter += 1;
        return {
          id: `${actor}/activities/${type.toLowerCase()}-${counter}`,
          type,
          actor,
          object: { id: ALICE_NOTE, type: "Note", content },
        };
      };

      it("ignores a Like from another origin that embeds a forged copy", async () => {
        const config = freshConfig();
        await seedActivity(
          config,
          embedding("Like", "https://evil.example/users/eve", "forged words"),
        );
        const post = quoting(ALICE_NOTE);
        await seedActivity(config, post);
        expect((await entryFor(config, post))?.quote).toBeUndefined();
      });

      it("ignores a Create from another origin claiming the post's id", async () => {
        const config = freshConfig();
        await expect(
          seedActivity(
            config,
            embedding(
              "Create",
              "https://evil.example/users/eve",
              "forged words",
            ),
          ),
        ).rejects.toThrow("403");
        const post = quoting(ALICE_NOTE);
        await seedActivity(config, post);
        expect((await entryFor(config, post))?.quote).toBeUndefined();
      });

      it("attributes the quote to the author, not an earlier booster", async () => {
        const config = freshConfig();
        await follow(config, QUOTER);
        await seedActivity(
          config,
          embedding("Announce", "https://booster.example/users/bo", "copy"),
        );
        await seedActivity(config, aliceCreate("the original"));
        const post = quoting(ALICE_NOTE);
        await seedActivity(config, post);

        const quote = (await entryFor(config, post))?.quote;
        expect(quote?.authorIri).toBe(ALICE);
        expect(quote?.object).toMatchObject({ content: "the original" });
      });

      it("shows the latest Update of the quoted post", async () => {
        const config = freshConfig();
        await follow(config, QUOTER);
        await seedActivity(config, aliceCreate("before the edit"));
        await seedActivity(config, aliceCreate("after the edit", "Update"));
        const post = quoting(ALICE_NOTE);
        await seedActivity(config, post);

        const quote = (await entryFor(config, post))?.quote;
        expect(quote?.object).toMatchObject({ content: "after the edit" });
      });
    });

    it("leaves a quote of an unheld post absent", async () => {
      const config = freshConfig();
      await follow(config, QUOTER);
      const post = quoting("https://elsewhere.example/notes/unheld");
      await seedActivity(config, post);

      const entry = await entryFor(config, post);
      expect(entry).toBeDefined();
      expect(entry?.quote).toBeUndefined();
    });
  });

  describe("emoji reactions and undone reactions", () => {
    const favouritesOf = async (
      config: ResolvedConfig,
      post: Record<string, unknown>,
    ) => {
      const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
      const entry = (await backend.timeline({ limit: 10 })).entries.find(
        (candidate) => candidate.activity["id"] === post["id"],
      );
      return entry?.interactions?.favourites;
    };
    const reaction = (
      target: string,
      type: "Like" | "EmojiReact",
      actor = "https://remote.example/users/erin",
    ) => {
      counter += 1;
      return {
        id: `https://remote.example/activities/react-${counter}`,
        type,
        actor,
        object: target,
        ...(type === "EmojiReact" ? { content: "🔥" } : {}),
      };
    };

    it("counts an EmojiReact as a favourite and notifies it", async () => {
      const config = freshConfig();
      await follow(config);
      const post = createNote(config);
      const target = (post["object"] as { id: string }).id;
      await seedActivity(config, post);
      const react = reaction(target, "EmojiReact");
      await seedActivity(config, react);

      expect(await favouritesOf(config, post)).toBe(1);
      // Only a reaction to the owner's own post is a notification.
      const own = reaction(`${config.iris.id}/posts/1`, "EmojiReact");
      await seedActivity(config, own);
      const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
      const page = await backend.notifications({ limit: 10 });
      expect(page.entries.map((e) => e.activity["id"])).toEqual([own.id]);
    });

    it.each([
      ["an embedded Like", "Like", true],
      ["a Like by bare id", "Like", false],
      ["an embedded EmojiReact", "EmojiReact", true],
      ["an EmojiReact by bare id", "EmojiReact", false],
    ] as const)(
      "removes the reaction on Undo of %s",
      async (_label, type, embedded) => {
        const config = freshConfig();
        await follow(config);
        const post = createNote(config);
        const target = (post["object"] as { id: string }).id;
        await seedActivity(config, post);
        const react = reaction(target, type);
        await seedActivity(config, react);
        expect(await favouritesOf(config, post)).toBe(1);

        await seedActivity(config, {
          id: `${react.id}/undo`,
          type: "Undo",
          actor: react.actor,
          object: embedded ? react : react.id,
        });

        expect(await favouritesOf(config, post)).toBe(0);
      },
    );

    it("removes a reaction stored with an embedded actor object", async () => {
      const config = freshConfig();
      await follow(config);
      const post = createNote(config);
      const target = (post["object"] as { id: string }).id;
      await seedActivity(config, post);
      const react = reaction(target, "Like");
      await seedActivity(config, {
        ...react,
        actor: { id: react.actor, type: "Person" },
      });
      expect(await favouritesOf(config, post)).toBe(1);

      await seedActivity(config, {
        id: `${react.id}/undo`,
        type: "Undo",
        actor: react.actor,
        object: react.id,
      });

      expect(await favouritesOf(config, post)).toBe(0);
    });

    it("ignores an Undo of someone else's reaction", async () => {
      const config = freshConfig();
      await follow(config);
      const post = createNote(config);
      const target = (post["object"] as { id: string }).id;
      await seedActivity(config, post);
      const react = reaction(target, "Like");
      await seedActivity(config, react);

      await seedActivity(config, {
        id: `${react.id}/forged-undo`,
        type: "Undo",
        actor: "https://remote.example/users/mallory",
        object: react.id,
      });

      expect(await favouritesOf(config, post)).toBe(1);
    });
  });

  it("notifications() surfaces mentions and favourites, not plain timeline posts", async () => {
    const config = freshConfig();
    await seedActivity(config, createNote(config));
    const mention = createMention(config);
    await seedActivity(config, mention);
    const like = likeActivity(config);
    await seedActivity(config, like);
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    const page = await backend.notifications({ limit: 10 });
    expect(page.entries).toHaveLength(2);
    expect(page.entries.map((e) => e.activity["id"]).sort()).toEqual(
      [mention["id"], like["id"]].sort(),
    );
  });

  it("notifications() surfaces a new follower's Follow once — a re-Follow is not a fresh notification", async () => {
    // manuallyApprovesFollowers avoids an outbound actor fetch in this DO.
    const config = resolveConfig({
      baseUrl: "https://owner.example",
      actor: {
        username: `owner-${crypto.randomUUID().slice(0, 8)}`,
        manuallyApprovesFollowers: true,
      },
      publicKeyPem: "PUBLIC-PEM",
    });
    const follow = (id: string) => ({
      "@context": "https://www.w3.org/ns/activitystreams",
      id: `https://remote.example/activities/${id}`,
      type: "Follow",
      actor: "https://remote.example/users/frank",
      object: config.iris.id,
    });
    await seedActivity(config, follow("follow-1"));
    // A distinct re-Follow (fresh id, so not caught by activity dedup) from
    // the same, still-recorded follower is not a new notification.
    await seedActivity(config, follow("follow-2"));
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    const page = await backend.notifications({ limit: 10 });
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]?.activity["type"]).toBe("Follow");

    // After an unfollow, following again is a genuinely new follower — and a
    // fresh notification alongside the historical one.
    await seedActivity(config, {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: "https://remote.example/activities/unfollow-1",
      type: "Undo",
      actor: "https://remote.example/users/frank",
      object: follow("follow-1"),
    });
    await seedActivity(config, follow("follow-3"));
    const after = await backend.notifications({ limit: 10 });
    expect(after.entries).toHaveLength(2);
  });

  it("notifications() excludes a misaddressed Follow (never recorded)", async () => {
    const config = resolveConfig({
      baseUrl: "https://owner.example",
      actor: {
        username: `owner-${crypto.randomUUID().slice(0, 8)}`,
        manuallyApprovesFollowers: true,
      },
      publicKeyPem: "PUBLIC-PEM",
    });
    await seedActivity(config, {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: "https://remote.example/activities/misaddressed",
      type: "Follow",
      actor: "https://remote.example/users/frank",
      object: "https://someone-else.example/users/other",
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
    const page = await backend.notifications({ limit: 10 });
    expect(page.entries).toHaveLength(0);
  });

  describe("a post that only tags the owner", () => {
    const AUTHOR = "https://remote.example/users/bob";
    const mentionTag = (href: string) => ({
      type: "Mention",
      href,
      name: "@owner@owner.example",
    });
    /** `createNote` with a `tag`, which names the owner unless told otherwise. */
    const taggedNote = (
      config: ResolvedConfig,
      tag: unknown = [mentionTag(config.iris.id)],
    ): Record<string, unknown> => {
      const note = createNote(config);
      return {
        ...note,
        object: { ...(note["object"] as Record<string, unknown>), tag },
      };
    };
    const idsOf = (page: {
      entries: readonly { activity: Record<string, unknown> }[];
    }) => page.entries.map((entry) => entry.activity["id"]);
    const follow = async (config: ResolvedConfig, state: string) => {
      const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
      await runInDurableObject(stub, (_instance, { storage }) => {
        storage.sql.exec(
          `INSERT INTO following (actor, state, added_at) VALUES (?, ?, 0)`,
          AUTHOR,
          state,
        );
      });
    };

    it("is a mention, and stays in the timeline when the owner follows the author", async () => {
      const config = freshConfig();
      const note = taggedNote(config);
      await seedActivity(config, note);
      const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
      expect(idsOf(await backend.notifications({ limit: 10 }))).toEqual([
        note["id"],
      ]);
      expect(idsOf(await backend.timeline({ limit: 10 }))).toEqual([]);
      expect(
        idsOf(await backend.accountStatuses!(AUTHOR, { limit: 10 })),
      ).toEqual([note["id"]]);

      await follow(config, "accepted");
      expect(idsOf(await backend.timeline({ limit: 10 }))).toEqual([
        note["id"],
      ]);
      expect(idsOf(await backend.notifications({ limit: 10 }))).toEqual([
        note["id"],
      ]);
    });

    it("counts one tag that is not in a list, and no tag for someone else", async () => {
      const config = freshConfig();
      await follow(config, "accepted");
      const single = taggedNote(config, mentionTag(config.iris.id));
      await seedActivity(config, single);
      for (const tag of [
        [mentionTag("https://remote.example/users/dana")],
        [mentionTag(`${config.iris.id}-2`)],
        [{ type: "Hashtag", href: config.iris.id, name: "#owner" }],
        [null, "x"],
      ]) {
        await seedActivity(config, taggedNote(config, tag));
      }
      const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
      expect(idsOf(await backend.notifications({ limit: 10 }))).toEqual([
        single["id"],
      ]);
      expect((await backend.timeline({ limit: 10 })).entries).toHaveLength(5);
    });

    it("gives no second notification for an edit", async () => {
      const config = freshConfig();
      const note = taggedNote(config);
      await seedActivity(config, note);
      await seedActivity(config, {
        ...note,
        id: `${note["id"] as string}#update`,
        type: "Update",
      });
      const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
      expect(idsOf(await backend.notifications({ limit: 10 }))).toEqual([
        note["id"],
      ]);
    });

    // One scan reads at most 1000 rows for a page of one (MAX_SCAN_BATCHES).
    it.each([
      ["likes", ["mention"], (id: string) => `${id}/outbox/1`, "Like"],
      [
        "boosts of other people's posts",
        undefined,
        () => "https://remote.example/objects/theirs",
        "Announce",
      ],
      ["boosts", ["mention"], (id: string) => `${id}/outbox/1`, "Announce"],
    ] as const)(
      "is found behind more newer %s than one scan reads",
      async (_name, types, target, type) => {
        const config = freshConfig();
        const note = taggedNote(config);
        await seedActivity(config, note);
        const object = target(config.iris.id);
        const stub = testEnv.ACTOR.get(
          testEnv.ACTOR.idFromName(config.iris.id),
        );
        await runInDurableObject(stub, (_instance, { storage }) => {
          for (let i = 0; i < 1100; i++) {
            const id = `https://remote.example/activities/newer-${i}`;
            storage.sql.exec(
              `INSERT INTO inbox (id, json, received_at, type, target)
                 VALUES (?, ?, ?, ?, ?)`,
              id,
              JSON.stringify({ id, type, actor: AUTHOR, object }),
              Date.now() + i + 1,
              type,
              object,
            );
          }
        });
        const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
        expect(idsOf(await backend.notifications({ limit: 1, types }))).toEqual(
          [note["id"]],
        );
        expect(
          idsOf(await backend.notifications({ limit: 1, types: ["follow"] })),
        ).toEqual([]);
      },
    );
  });

  it("finds a mention behind more plain posts than one scan reads", async () => {
    const config = freshConfig();
    const timestamp = Date.now();
    // limit:1 => BATCH = max(1*4, 40) = 40; MAX_SCAN_BATCHES = 25, so one scan
    // reads at most 1000 rows. Posts that do not name the owner must not count.
    const buriedMention = createMention(config);
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO inbox (id, json, received_at, object_type)
           VALUES (?, ?, ?, 'Note')`,
        buriedMention["id"] as string,
        JSON.stringify(buriedMention),
        timestamp,
      );
      for (let i = 0; i < 1000; i++) {
        // `createNote` gives the activity an id under the owner's address.
        const note = {
          ...createNote(config),
          id: `https://remote.example/activities/plain-${i}`,
        };
        state.storage.sql.exec(
          `INSERT INTO inbox (id, json, received_at, object_type)
             VALUES (?, ?, ?, 'Note')`,
          note.id,
          JSON.stringify(note),
          timestamp + i + 1,
        );
      }
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    const page = await backend.notifications({ limit: 1 });
    expect(
      page.entries.some(
        (entry) => entry.activity["id"] === buriedMention["id"],
      ),
    ).toBe(true);
  });

  it("timeline() maxId cursor translates to max_received_at/tie_seq and excludes newer rows", async () => {
    const config = freshConfig();
    await follow(config);
    const first = createNote(config);
    const second = createNote(config);
    const third = createNote(config);
    await seedActivity(config, first);
    await seedActivity(config, second);
    await seedActivity(config, third);
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    const fullPage = await backend.timeline({ limit: 10 });
    expect(fullPage.entries.map((e) => e.activity["id"])).toEqual([
      third["id"],
      second["id"],
      first["id"],
    ]);
    const newestId = fullPage.entries[0]!.id;

    const olderPage = await backend.timeline({ limit: 10, maxId: newestId });
    expect(olderPage.entries.map((e) => e.activity["id"])).toEqual([
      second["id"],
      first["id"],
    ]);
  });

  it("timeline() minId cursor still returns entries newest-first (DO returns oldest-first for min_id-style queries; the adapter must normalize)", async () => {
    const config = freshConfig();
    await follow(config);
    const first = createNote(config);
    const second = createNote(config);
    const third = createNote(config);
    await seedActivity(config, first);
    await seedActivity(config, second);
    await seedActivity(config, third);
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    const fullPage = await backend.timeline({ limit: 10 });
    expect(fullPage.entries.map((e) => e.activity["id"])).toEqual([
      third["id"],
      second["id"],
      first["id"],
    ]);
    const oldestId = fullPage.entries[fullPage.entries.length - 1]!.id;

    // A minId query walks forward from the oldest row: the DO's own
    // #listClientEntries deliberately returns matches ASC (oldest-first) in
    // this case, so the adapter must reverse before handing back
    // BackendPage.entries, whose contract is "always newest-first"
    // regardless of which cursor selected the page.
    const newerPage = await backend.timeline({ limit: 10, minId: oldestId });
    expect(newerPage.entries.map((e) => e.activity["id"])).toEqual([
      third["id"],
      second["id"],
    ]);
  });

  it("timeline() minId selects the nearest unseen owner post before normalizing its order", async () => {
    const config = freshConfig();
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
    const publishedAt = Date.now();
    await runInDurableObject(stub, async (_instance, state) => {
      for (const offset of [0, 1, 2]) {
        state.storage.sql.exec(
          `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
          `${config.iris.outbox}/local-min-${offset}`,
          JSON.stringify({
            id: `${config.iris.outbox}/local-min-${offset}`,
            type: "Create",
            actor: config.iris.id,
            object: {
              id: `${config.iris.outbox}/local-min-${offset}/object`,
              type: "Note",
              content: `local ${offset}`,
            },
          }),
          publishedAt + offset,
        );
      }
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
    const all = await backend.timeline({ limit: 10 });
    const oldest = all.entries[all.entries.length - 1]!;

    const next = await backend.timeline({ limit: 1, minId: oldest.id });
    expect(next.entries.map((entry) => entry.activity["id"])).toEqual([
      `${config.iris.outbox}/local-min-1`,
    ]);
  });

  it("timeline() with an undecodable minId does NOT reverse the page (min_received_at never reached the DO request, so the DO's own default newest-first order must pass through unchanged)", async () => {
    const config = freshConfig();
    await follow(config);
    const first = createNote(config);
    const second = createNote(config);
    await seedActivity(config, first);
    await seedActivity(config, second);
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    // "not-a-number" fails decodeSnowflake's `/^\d+$/` check, so
    // cursorParams's bound() helper silently no-ops and never sets
    // min_received_at on the outgoing DO request. The DO therefore takes its
    // default (non-minId) branch and returns rows already newest-first; the
    // adapter must NOT reverse this page. Keying the reversal off the raw
    // `query.minId !== undefined` presence (the bug this test guards
    // against) would incorrectly flip it to oldest-first.
    const page = await backend.timeline({ limit: 10, minId: "not-a-number" });
    expect(page.entries.map((e) => e.activity["id"])).toEqual([
      second["id"],
      first["id"],
    ]);
  });

  it("entry() decodes a snowflake id and fetches the exact row by received_at + seq_low", async () => {
    const config = freshConfig();
    await follow(config);
    await seedActivity(config, createNote(config));
    const target = createNote(config);
    await seedActivity(config, target);
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    const page = await backend.timeline({ limit: 10 });
    const wanted = page.entries.find((e) => e.activity["id"] === target["id"]);
    expect(wanted).toBeDefined();

    const fetched = await backend.entry(wanted!.id);
    expect(fetched).not.toBeNull();
    expect(fetched!.activity["id"]).toBe(target["id"]);
    expect(fetched!.receivedAt).toBe(wanted!.receivedAt);
  });

  it("publishStatus() escapes HTML metacharacters in both content and the CW summary", async () => {
    // The signer keeps the queued-delivery count below deterministic — see
    // the `privateKeyPem` note at the top of this file.
    const config = freshConfig({ privateKeyPem });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        "https://remote.example/users/bob",
        "https://remote.example/users/bob/inbox",
        1,
      );
    });
    const entry = await backend.publishStatus!({
      status: "a <b> & c",
      spoilerText: "cw <x> & y",
      sensitive: true,
    });
    if ("refused" in entry) throw new Error(entry.message);
    const object = (entry.activity as { object: Record<string, unknown> })
      .object;
    // The federated Note carries escaped HTML in content and summary alike, so
    // a `<`/`&` never becomes literal markup on a receiving instance.
    expect(object.content).toBe("<p>a &lt;b&gt; &amp; c</p>");
    expect(object.summary).toBe("cw &lt;x&gt; &amp; y");
    expect(entry.source).toBe(1);
    // #clientPublish never sets skipDelivery, so live posting still fans out
    // to existing followers (guards against a future default-parameter slip).
    await runInDurableObject(stub, async (_instance, state) => {
      const queued = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delivery`)
        .one().n;
      expect(queued).toBe(1);
    });
  });

  it("followRequests() lists pending followers (accepted_at IS NULL), oldest first", async () => {
    const config = freshConfig();
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at) VALUES (?, NULL, ?, NULL)`,
        "https://remote.example/users/newer",
        20,
      );
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at) VALUES (?, NULL, ?, NULL)`,
        "https://remote.example/users/older",
        10,
      );
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at) VALUES (?, ?, ?, ?)`,
        "https://remote.example/users/confirmed",
        "https://remote.example/users/confirmed/inbox",
        5,
        999,
      );
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    const requests = await backend.followRequests!();
    expect(requests.map((r) => r.actor)).toEqual([
      "https://remote.example/users/older",
      "https://remote.example/users/newer",
    ]);
    expect(requests[0]?.addedAt).toBe(10);
  });

  it("respondToFollowRequest(actor, 'authorize') delivers Accept(Follow) to that follower alone, once the alarm resolves their inbox", async () => {
    // With a signing key: when the real alarm (armed by the external DO stub
    // `respondToFollowRequest` goes through) wins the race below, its
    // delivery pass POSTs the Accept through the fetch stub, where the
    // assertions can see it. Without one, `#processDeliveries` drops the row
    // as undeliverable and leaves no trace at all.
    const config = freshConfig({ privateKeyPem });
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
    const follower = "https://remote.example/users/pending";
    await runInDurableObject(stub, async (_instance, state) => {
      // A manually-approved follower: recorded, but with no resolved inbox
      // yet (exactly the state #onFollow leaves under
      // manuallyApprovesFollowers — only the auto-accept path resolves the
      // inbox inline).
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at) VALUES (?, NULL, ?, NULL)`,
        follower,
        1,
      );
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    // Stub the actor-document fetch *before* triggering the Accept:
    // `respondToFollowRequest` goes through the real external DO stub (same
    // as production), which arms a genuinely-due alarm that this
    // single-isolate test environment can fire on its own schedule — so the
    // stub needs to already be in place for whichever gets to the pending
    // `kind = 'follow'` row first, our own explicit `/__resolve` drive below
    // or the real alarm.
    // The stub also records every POST to the follower's inbox: when the real
    // alarm wins the race, it drains the queued `Accept` through this stub in
    // the same pass (a 202 deletes the `delivery` row), so the only trace of
    // the delivery left for the assertions below is what the stub saw.
    const original = globalThis.fetch;
    const inboxPosts: { inbox: string; json: string }[] = [];
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const request = new Request(input, init);
      if (request.url === follower) {
        return new Response(
          JSON.stringify({ id: follower, inbox: `${follower}/inbox` }),
          { status: 200 },
        );
      }
      if (request.method === "POST") {
        inboxPosts.push({ inbox: request.url, json: await request.text() });
      }
      return new Response(null, { status: 202 });
    }) as unknown as typeof fetch;
    try {
      await backend.respondToFollowRequest!(follower, "authorize");

      await runInDurableObject(stub, async (instance, state) => {
        const row = state.storage.sql
          .exec<{ accepted_at: number | null }>(
            `SELECT accepted_at FROM followers WHERE actor = ?`,
            follower,
          )
          .one();
        expect(row.accepted_at).not.toBeNull();

        // Routed through the same `kind = 'follow'` pending-accept queue
        // #onFollow's own auto-accept uses — drive the alarm-equivalent
        // `/__resolve` pass explicitly (mirrors object.test.ts's
        // `resolvePendingFollowAccept`; idempotent if the real alarm above
        // already got there first), so the follower's inbox is resolved and
        // persisted, and the queued `Accept` is handed off to the ordinary
        // delivery queue.
        await instance.fetch(
          new Request(`${config.iris.id}/__resolve`, {
            headers: {
              [INTERNAL_HEADERS.config]: JSON.stringify(
                forwardedConfig(config),
              ),
            },
          }),
        );

        expect(
          state.storage.sql
            .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM pending_accept`)
            .one().n,
        ).toBe(0);
        // The resolved inbox is persisted, so every future `WHERE inbox IS
        // NOT NULL` fan-out query reaches this follower — this is the #473
        // final-review fix: this adapter's "authorize" path reaches the
        // same corrected `object.ts` branch as raw `POST <actor>/outbox`,
        // and must produce the same end state (inbox resolved + persisted),
        // not just a one-time delivery.
        const resolvedFollower = state.storage.sql
          .exec<{ inbox: string | null }>(
            `SELECT inbox FROM followers WHERE actor = ?`,
            follower,
          )
          .one();
        expect(resolvedFollower.inbox).toBe(`${follower}/inbox`);

        // Exactly one `Accept` reached this follower's inbox and nobody
        // else's — either still queued in `delivery` (our `/__resolve` drive
        // got there first) or already POSTed through the stub (the real alarm
        // did, and its 202 removed the row). Which one is alarm-scheduling
        // luck; the end state is not. The alarm can also be mid-delivery:
        // the stub has recorded its POST, but the 202 has not yet deleted
        // the row. Then the same `Accept` shows in both lists, so count each
        // activity `id` once.
        const delivered = [
          ...new Map(
            [
              ...state.storage.sql
                .exec<{ inbox: string; json: string }>(
                  `SELECT inbox, json FROM delivery`,
                )
                .toArray(),
              ...inboxPosts,
            ].map((d) => [
              `${d.inbox}\n${(JSON.parse(d.json) as { id?: string }).id ?? d.json}`,
              d,
            ]),
          ).values(),
        ];
        expect(delivered).toHaveLength(1);
        expect(delivered[0]?.inbox).toBe(`${follower}/inbox`);
        const deliveredActivity = JSON.parse(delivered[0]!.json) as {
          type: string;
          actor: string;
          object: { actor: string };
        };
        expect(deliveredActivity.type).toBe("Accept");
        expect(deliveredActivity.actor).toBe(config.iris.id);
        expect(deliveredActivity.object.actor).toBe(follower);
      });
    } finally {
      globalThis.fetch = original;
    }
  });

  it("respondToFollowRequest(actor, 'reject') drops the follower and delivers Reject(Follow)", async () => {
    // Signing key for the same reason as the 'authorize' case above: a real
    // alarm's delivery attempt then fails retryably (no fetch stub here, and
    // `remote.example` does not resolve) and keeps the row, instead of
    // dropping it as undeliverable.
    const config = freshConfig({ privateKeyPem });
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
    const follower = "https://remote.example/users/pending2";
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at) VALUES (?, ?, ?, NULL)`,
        follower,
        `${follower}/inbox`,
        1,
      );
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });

    await backend.respondToFollowRequest!(follower, "reject");

    await runInDurableObject(stub, async (_instance, state) => {
      const remaining = state.storage.sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM followers WHERE actor = ?`,
          follower,
        )
        .one().n;
      expect(remaining).toBe(0);
      // The `Reject` is queued as a `kind = 'deliver'` pending-accept row; the
      // real alarm (armed by the same external DO stub as production) may
      // already have promoted it into `delivery` — and, with no fetch stub
      // here, its POST to `remote.example` fails DNS and leaves the row for
      // retry — so count it wherever the alarm left it.
      const queued = [
        ...state.storage.sql
          .exec<{ json: string }>(
            `SELECT json FROM pending_accept WHERE kind = 'deliver'`,
          )
          .toArray(),
        ...state.storage.sql
          .exec<{ json: string }>(
            `SELECT json FROM delivery WHERE inbox = ?`,
            `${follower}/inbox`,
          )
          .toArray(),
      ];
      expect(queued).toHaveLength(1);
      expect((JSON.parse(queued[0]!.json) as { type: string }).type).toBe(
        "Reject",
      );
    });
  });

  it("resolves inReplyTo to the owner's outbox post (in_reply_to snowflake + owner author)", async () => {
    const config = freshConfig();
    const ownerPost = `${config.iris.outbox}/reply-target/object`;
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
        `${config.iris.outbox}/reply-target`,
        JSON.stringify({
          id: `${config.iris.outbox}/reply-target`,
          type: "Create",
          actor: config.iris.id,
          object: { id: ownerPost, type: "Note", content: "owner post" },
        }),
        Date.now(),
      );
    });
    // A remote reply addressing that owner post lands as a notification-shaped
    // inbox Create (inReplyTo targets our actor's post).
    await seedActivity(config, {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: "https://remote.example/activities/reply-to-owner",
      type: "Create",
      actor: "https://remote.example/users/carol",
      object: {
        id: "https://remote.example/objects/reply-to-owner",
        type: "Note",
        content: "nice post",
        inReplyTo: ownerPost,
      },
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
    const page = await backend.notifications({ limit: 10 });
    const reply = page.entries.find(
      (e) =>
        e.activity["id"] === "https://remote.example/activities/reply-to-owner",
    );
    expect(reply?.inReplyTo).toBeDefined();
    expect(reply?.inReplyTo?.authorIsOwner).toBe(true);
    expect(reply?.inReplyTo?.authorIri).toBe(config.iris.id);
    expect(decodeSnowflake(reply!.inReplyTo!.id)?.source).toBe(1);
  });

  it("leaves inReplyTo undefined when the reply target is not held locally", async () => {
    const config = freshConfig();
    await seedActivity(config, {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: "https://remote.example/activities/orphan-reply",
      type: "Create",
      actor: "https://remote.example/users/carol",
      object: {
        id: "https://remote.example/objects/orphan-reply",
        type: "Note",
        content: "reply to nobody we have",
        inReplyTo: "https://elsewhere.example/notes/999",
      },
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
    // This reply targets our actor only nominally; it won't classify as a
    // notification (inReplyTo isn't our actor id prefix), so read it via the
    // timeline is also wrong (it's a reply). Fetch it directly by id.
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
    let receivedAt = 0;
    let seq = 0;
    await runInDurableObject(stub, async (_instance, state) => {
      const row = state.storage.sql
        .exec<{ received_at: number; seq: number }>(
          `SELECT received_at, seq FROM inbox WHERE id = ?`,
          "https://remote.example/activities/orphan-reply",
        )
        .toArray()[0]!;
      receivedAt = row.received_at;
      seq = row.seq;
    });
    const fetched = await backend.entry(encodeSnowflake(receivedAt, seq, 0));
    expect(fetched).not.toBeNull();
    expect(fetched?.inReplyTo).toBeUndefined();
  });

  it("hydrates a bare-IRI Announce of the owner's post via boost", async () => {
    const config = freshConfig();
    const ownerPost = `${config.iris.outbox}/boosted/object`;
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
        `${config.iris.outbox}/boosted`,
        JSON.stringify({
          id: `${config.iris.outbox}/boosted`,
          type: "Create",
          actor: config.iris.id,
          object: { id: ownerPost, type: "Note", content: "boost me" },
        }),
        Date.now(),
      );
    });
    // A remote bare-IRI boost of the owner's post arrives on the timeline.
    await seedActivity(config, {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: "https://remote.example/activities/boost-owner",
      type: "Announce",
      actor: "https://remote.example/users/booster",
      object: ownerPost,
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
    // An inbound Announce classifies as a `reblog` notification, so read the
    // entry (carrying the hydrated `boost`) from the notifications page.
    const page = await backend.notifications({ limit: 10 });
    const boost = page.entries.find(
      (e) =>
        e.activity["id"] === "https://remote.example/activities/boost-owner",
    );
    expect(boost?.boost).toBeDefined();
    expect(boost?.boost?.authorIsOwner).toBe(true);
    expect(
      (boost?.boost?.object as { content?: string } | undefined)?.content,
    ).toBe("boost me");
    expect(decodeSnowflake(boost!.boost!.id)?.source).toBe(1);
  });

  it("includes the boosted post author's cached profile in a hydrated boost's actorProfiles", async () => {
    const config = freshConfig();
    const author = "https://remote.example/users/bob";
    const boostedNote = "https://remote.example/objects/boosted-note";
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO actor_cache (actor, json, fetched_at) VALUES (?, ?, ?)`,
        author,
        JSON.stringify({ preferredUsername: "bob", name: "Bob Example" }),
        Date.now(),
      );
    });
    // The boosted post itself, held in our inbox, authored by the cached actor.
    await seedActivity(config, {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: "https://remote.example/activities/boosted-create",
      type: "Create",
      actor: author,
      object: { id: boostedNote, type: "Note", content: "hi" },
    });
    // A bare-IRI boost of it by someone else.
    await seedActivity(config, {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: "https://remote.example/activities/boost-remote",
      type: "Announce",
      actor: "https://remote.example/users/booster",
      object: boostedNote,
    });
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
    // A boost of someone else's post is not a notification, so read it from the
    // booster's profile.
    const page = await backend.accountStatuses!(
      "https://remote.example/users/booster",
      { limit: 10 },
    );
    const boost = page.entries.find(
      (e) =>
        e.activity["id"] === "https://remote.example/activities/boost-remote",
    );
    expect(boost?.boost?.authorIri).toBe(author);
    // The fix: the boosted author's cached profile is a free DO-local read, so
    // it must be present for the reblog account to render enriched.
    expect(boost?.actorProfiles?.[author]).toMatchObject({
      name: "Bob Example",
    });
  });

  describe("context()", () => {
    const post = (name: string, parent?: string, extra = {}) => {
      const user = `https://${name}.example/users/${name}`;
      return {
        "@context": "https://www.w3.org/ns/activitystreams",
        id: `${user}/activities/${crypto.randomUUID()}`,
        type: "Create",
        actor: user,
        object: {
          id: `${user}/posts/1`,
          type: "Note",
          content: name,
          ...(parent
            ? { inReplyTo: `https://${parent}.example/users/${parent}/posts/1` }
            : {}),
        },
        ...extra,
      };
    };

    async function contextOf(
      config: ResolvedConfig,
      name: string,
    ): Promise<{ ancestors: unknown[]; descendants: unknown[] } | null> {
      const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
      const page = await backend.accountStatuses?.(
        `https://${name}.example/users/${name}`,
        { limit: 1 },
      );
      const context = await backend.context?.(page!.entries[0]!.id);
      const content = (entry: { activity: Record<string, unknown> }) =>
        (entry.activity["object"] as { content?: unknown }).content;
      return context
        ? {
            ancestors: context.ancestors.map(content),
            descendants: context.descendants.map(content),
          }
        : null;
    }

    it("returns the thread above and below, with each reply's own replies after it", async () => {
      const config = freshConfig();
      await seedActivity(config, post("b", "a")); // `a` is not held
      await seedActivity(config, post("c", "b"));
      await seedActivity(config, post("d", "c"));
      await seedActivity(config, post("e", "c"));
      await seedActivity(config, post("f", "d"));
      await seedActivity(config, post("other"));
      expect(await contextOf(config, "c")).toEqual({
        ancestors: ["b"],
        descendants: ["d", "f", "e"],
      });
      expect(await contextOf(config, "other")).toEqual({
        ancestors: [],
        descendants: [],
      });
    });

    it("includes the owner's own reply", async () => {
      const config = freshConfig();
      await seedActivity(config, post("b"));
      const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id));
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
          `${config.iris.id}/outbox/1`,
          JSON.stringify({
            type: "Create",
            actor: config.iris.id,
            object: {
              id: `${config.iris.id}/posts/1`,
              type: "Note",
              content: "mine",
              inReplyTo: "https://b.example/users/b/posts/1",
            },
          }),
          Date.now(),
        );
      });
      expect(await contextOf(config, "b")).toEqual({
        ancestors: [],
        descendants: ["mine"],
      });
    });

    it("shows an edited reply once, with its newest text", async () => {
      const config = freshConfig();
      await seedActivity(config, post("b"));
      const reply = post("c", "b");
      await seedActivity(config, reply);
      await seedActivity(config, {
        ...reply,
        id: `${reply.id}-edit`,
        type: "Update",
        object: { ...reply.object, content: "edited" },
      });
      expect(await contextOf(config, "b")).toEqual({
        ancestors: [],
        descendants: ["edited"],
      });
    });

    it("ends for a thread that is a loop", async () => {
      const config = freshConfig();
      await seedActivity(config, post("b", "c"));
      await seedActivity(config, post("c", "b"));
      expect(await contextOf(config, "b")).toEqual({
        ancestors: ["c"],
        descendants: [],
      });
    });

    it("returns null for an id that no row has", async () => {
      const config = freshConfig();
      const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
      expect(await backend.context?.(encodeSnowflake(1, 1))).toBeNull();
      expect(await backend.context?.("nonsense")).toBeNull();
    });
  });

  it("entry() returns null for an unparseable id", async () => {
    const config = freshConfig();
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
    expect(await backend.entry("not-a-snowflake")).toBeNull();
  });

  it("entry() returns null when no row matches the decoded cursor", async () => {
    const config = freshConfig();
    const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
    // A syntactically valid snowflake (decodes cleanly) for a `receivedAtMs`
    // (epoch millisecond 1) that was never stored — real rows are seeded
    // with `Date.now()`, ~1.7e12.
    const phantom = await backend.entry(encodeSnowflake(1, 0));
    expect(phantom).toBeNull();
  });
});

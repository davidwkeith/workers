import { env, runInDurableObject } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createActivityPub,
  type ActivityPubConfig,
  type ActivityPubEnv,
} from "./index.js";
import { INTERNAL_HEADERS, type ForwardedConfig } from "./config.js";
import { deriveIris } from "./config.js";
import { ActivityPubLogEvent } from "./log.js";
import { clearActorAlarms } from "../test/actor-alarms.js";

/**
 * End-to-end tests over the real ActivityPub front door + per-actor Durable
 * Object: the actor document, NodeInfo, paged collections, signed inbox with
 * dedup, the owner publish endpoint, and the signed `Accept`-on-`Follow`
 * delivery path (driven inside the DO with a stubbed outbound `fetch`).
 */

const testEnv = env as unknown as ActivityPubEnv;
const ctx = {} as ExecutionContext;

const BASE = "https://social.example";
const REMOTE = "https://remote.example/users/alice";

const RSA = {
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256",
} as const;

let publicKeyPem: string;
let privateKeyPem: string;

function toPem(der: ArrayBuffer, label: string): string {
  const bytes = new Uint8Array(der);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  const b64 =
    btoa(binary)
      .match(/.{1,64}/g)
      ?.join("\n") ?? "";
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----`;
}

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(RSA, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  publicKeyPem = toPem(
    (await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer,
    "PUBLIC KEY",
  );
  privateKeyPem = toPem(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
    "PRIVATE KEY",
  );
});

/** A config whose unique username maps to a fresh, isolated Durable Object. */
function makeConfig(
  overrides: Partial<ActivityPubConfig> = {},
): ActivityPubConfig {
  const username = `bob-${crypto.randomUUID().slice(0, 8)}`;
  return {
    baseUrl: BASE,
    actor: { username, name: "Bob" },
    publicKeyPem,
    privateKeyPem,
    ...overrides,
  };
}

function actorUrl(config: ActivityPubConfig): string {
  return `${BASE}/users/${config.actor.username}`;
}

/** Verify-bypass that accepts every inbox POST as signed by REMOTE. */
const acceptAll: ActivityPubConfig["verifyInboxSignature"] = () => ({
  ok: true,
  keyId: `${REMOTE}#main-key`,
  actor: REMOTE,
});

describe("actor document", () => {
  it("serves the Person actor as activity+json", async () => {
    const config = makeConfig();
    const handler = createActivityPub(config);
    const res = await handler(new Request(actorUrl(config)), testEnv, ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("activity+json");
    // The actor's inbox is also advertised via LDN discovery so a plain Linked
    // Data Notifications sender can find it from the Link header.
    expect(res.headers.get("link")).toBe(
      `<${actorUrl(config)}/inbox>; rel="http://www.w3.org/ns/ldp#inbox"`,
    );
    const doc = (await res.json()) as Record<string, unknown>;
    expect(doc.type).toBe("Person");
    expect(doc.id).toBe(actorUrl(config));
    expect(doc.inbox).toBe(`${actorUrl(config)}/inbox`);
    expect((doc.publicKey as Record<string, unknown>).publicKeyPem).toBe(
      publicKeyPem,
    );
  });

  it("federates the FEP-2c59 webfinger handle derived from the base URL", async () => {
    const config = makeConfig();
    const handler = createActivityPub(config);
    const res = await handler(new Request(actorUrl(config)), testEnv, ctx);
    const doc = (await res.json()) as Record<string, unknown>;
    // Host of BASE (`social.example`) + the actor's username.
    expect(doc.webfinger).toBe(`acct:${config.actor.username}@social.example`);
  });

  it("honours an explicit acctDomain for the webfinger handle", async () => {
    const config = makeConfig({ acctDomain: "example.com" });
    const handler = createActivityPub(config);
    const res = await handler(new Request(actorUrl(config)), testEnv, ctx);
    const doc = (await res.json()) as Record<string, unknown>;
    expect(doc.webfinger).toBe(`acct:${config.actor.username}@example.com`);
  });

  it("links the profile page via url, defaulting to the base URL root", async () => {
    const config = makeConfig();
    const handler = createActivityPub(config);
    const res = await handler(new Request(actorUrl(config)), testEnv, ctx);
    const doc = (await res.json()) as Record<string, unknown>;
    // Not the actor `id` — that is this JSON document, which is what every
    // platform's "open original profile" fell back to without a `url`.
    expect(doc.url).toBe(`${BASE}/`);
  });

  it("rejects a write to the actor IRI", async () => {
    const config = makeConfig();
    const handler = createActivityPub(config);
    const res = await handler(
      new Request(actorUrl(config), { method: "DELETE" }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(405);
  });

  it("advertises a shared inbox endpoint by default", async () => {
    const config = makeConfig();
    const handler = createActivityPub(config);
    const res = await handler(new Request(actorUrl(config)), testEnv, ctx);
    const doc = (await res.json()) as Record<string, unknown>;
    expect(doc.endpoints).toEqual({ sharedInbox: `${BASE}/inbox` });
  });

  it("omits the shared inbox when disabled", async () => {
    const config = makeConfig({ sharedInbox: false });
    const handler = createActivityPub(config);
    const res = await handler(new Request(actorUrl(config)), testEnv, ctx);
    const doc = (await res.json()) as Record<string, unknown>;
    expect(doc.endpoints).toBeUndefined();
  });

  it("content-negotiates the JSON-LD profile variant", async () => {
    const config = makeConfig();
    const handler = createActivityPub(config);
    const res = await handler(
      new Request(actorUrl(config), {
        headers: {
          accept:
            'application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
        },
      }),
      testEnv,
      ctx,
    );
    expect(res.headers.get("content-type")).toContain("application/ld+json");
    expect(res.headers.get("content-type")).toContain("activitystreams");
  });
});

describe("NodeInfo", () => {
  it("serves discovery and a 2.1 doc with live usage", async () => {
    const config = makeConfig();
    const handler = createActivityPub(config);

    const discovery = await handler(
      new Request(`${BASE}/.well-known/nodeinfo`),
      testEnv,
      ctx,
    );
    expect(discovery.status).toBe(200);
    const links = ((await discovery.json()) as { links: unknown[] }).links;
    expect(links).toHaveLength(2);

    const doc = await handler(
      new Request(`${BASE}/nodeinfo/2.1`),
      testEnv,
      ctx,
    );
    const body = (await doc.json()) as Record<string, unknown>;
    expect(body.protocols).toEqual(["activitypub"]);
    expect((body.usage as Record<string, unknown>).localPosts).toBe(0);
  });

  it("also serves the 2.0 document for consumers that request it", async () => {
    const config = makeConfig();
    const handler = createActivityPub(config);
    const res = await handler(
      new Request(`${BASE}/nodeinfo/2.0`),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.version).toBe("2.0");
    expect(body.protocols).toEqual(["activitypub"]);
  });
});

describe("collections", () => {
  it("an unfollowed actor has empty collections", async () => {
    const config = makeConfig();
    const handler = createActivityPub(config);
    const res = await handler(
      new Request(`${actorUrl(config)}/followers`),
      testEnv,
      ctx,
    );
    const col = (await res.json()) as Record<string, unknown>;
    expect(col.type).toBe("OrderedCollection");
    expect(col.totalItems).toBe(0);
    expect(col.first).toBeUndefined();
  });
});

// The DO cannot call the injected Metrics seam across the isolate boundary,
// so alarm-driven delivery counters accumulate in its SQLite and ride out to
// the front door — where the seam IS wired — on the next forwarded request
// (issue #336). These drive the full loop: deltas seeded in the DO, replayed
// into the injected `metrics` by the front door, header stripped, drained
// exactly once.
describe("delivery metrics relay", () => {
  it("replays drained DO counter deltas into the injected metrics and strips the header", async () => {
    const counts: { event: string; fields: unknown }[] = [];
    const config = makeConfig({
      metrics: {
        count: (event, fields) => counts.push({ event, fields }),
        observe: () => {},
      },
    });
    const handler = createActivityPub(config);
    // Seed accumulated alarm-work deltas directly in this actor's DO, as a
    // delivery pass would have left them (see object.test.ts for that half).
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(actorUrl(config)));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO pending_metrics (event, fields, n)
           VALUES ('activitypub.delivery.succeeded', '{"status":202,"targetHost":"remote.example"}', 2)`,
      );
    });

    const res = await handler(
      new Request(`${actorUrl(config)}/followers`),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ap-metrics")).toBeNull();
    expect(counts).toEqual([
      {
        event: "activitypub.delivery.succeeded",
        fields: { status: 202, targetHost: "remote.example" },
      },
      {
        event: "activitypub.delivery.succeeded",
        fields: { status: 202, targetHost: "remote.example" },
      },
    ]);

    // Drained once: a second forwarded request replays nothing further.
    counts.length = 0;
    await handler(new Request(`${actorUrl(config)}/followers`), testEnv, ctx);
    expect(counts).toEqual([]);
  });
});

describe("inbox", () => {
  it("rejects an unsigned POST with 401", async () => {
    const config = makeConfig();
    const handler = createActivityPub(config);
    const res = await handler(
      new Request(`${actorUrl(config)}/inbox`, {
        method: "POST",
        body: JSON.stringify({ type: "Follow" }),
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(401);
  });

  it("rejects an oversized POST with 413 before verifying the signature", async () => {
    const config = makeConfig({
      // If the body cap didn't apply first, this would run and accept it.
      verifyInboxSignature: acceptAll,
    });
    const handler = createActivityPub(config);
    const oversized = "x".repeat(256 * 1024 + 1); // over the 256 KB cap
    const res = await handler(
      new Request(`${actorUrl(config)}/inbox`, {
        method: "POST",
        headers: { "content-length": String(oversized.length) },
        body: oversized,
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(413);
  });

  it("answers 503 + Retry-After when the signer key cannot be resolved", async () => {
    // A temporary failure (the signer's server was briefly unreachable, so the
    // key did not resolve) must ask the peer to redeliver, not drop with 401.
    const config = makeConfig({
      verifyInboxSignature: () => ({ ok: false, reason: "key_unresolved" }),
    });
    const handler = createActivityPub(config);
    const res = await handler(
      new Request(`${actorUrl(config)}/inbox`, {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body: JSON.stringify({
          id: "https://remote.example/1",
          type: "Follow",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("60");
  });

  describe("an unresolved key on a Delete", () => {
    const ACTOR = "https://remote.example/users/slow";

    async function deliver(activity: Record<string, unknown>) {
      const events: Array<{ level: string; event: string; fields?: unknown }> =
        [];
      const record =
        (level: string) => (event: string, fields?: Record<string, unknown>) =>
          events.push({ level, event, fields });
      const config = makeConfig({
        verifyInboxSignature: () => ({ ok: false, reason: "key_unresolved" }),
        logger: {
          debug: record("debug"),
          info: record("info"),
          warn: record("warn"),
          error: record("error"),
        },
      });
      const res = await createActivityPub(config)(
        new Request(`${actorUrl(config)}/inbox`, {
          method: "POST",
          headers: { "content-type": "application/activity+json" },
          body: JSON.stringify(activity),
        }),
        testEnv,
        ctx,
      );
      return { res, events };
    }

    it("answers 202, without processing, when the account deletes itself", async () => {
      // A deleted account's server can be slow to answer for it, so its key
      // fetch times out instead of answering 410. 503 would make the peer
      // redeliver for days; the activity is dropped unprocessed either way.
      const { res, events } = await deliver({
        id: `${ACTOR}#delete`,
        type: "Delete",
        actor: { id: ACTOR, type: "Person" },
        object: ACTOR,
      });
      expect(res.status).toBe(202);
      expect(res.headers.get("retry-after")).toBeNull();
      expect(events).toContainEqual({
        level: "info",
        event: ActivityPubLogEvent.SignatureRejected,
        fields: {
          reason: "key_unresolved",
          activityType: "Delete",
          outcome: "dropped",
        },
      });
      expect(
        events.some((e) => e.event === ActivityPubLogEvent.SignatureAccepted),
      ).toBe(false);
    });

    it("still answers 503 when the Delete names another object", async () => {
      const { res } = await deliver({
        id: `${ACTOR}/statuses/1#delete`,
        type: "Delete",
        actor: ACTOR,
        object: { id: `${ACTOR}/statuses/1`, type: "Tombstone" },
      });
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("60");
    });

    it("still answers 503 when the body is not JSON", async () => {
      const config = makeConfig({
        verifyInboxSignature: () => ({ ok: false, reason: "key_unresolved" }),
      });
      const res = await createActivityPub(config)(
        new Request(`${actorUrl(config)}/inbox`, {
          method: "POST",
          headers: { "content-type": "application/activity+json" },
          body: "not json",
        }),
        testEnv,
        ctx,
      );
      expect(res.status).toBe(503);
    });
  });

  it("answers 202, without processing, when the signer key is gone", async () => {
    // A deleted account's `Delete` arrives signed by a key whose document now
    // answers 410. It can never verify; 202 stops the peer redelivering it,
    // where 503 (and, before Mastodon 4.6, 401) would be retried. The DO also
    // answers 202 for an activity it accepts, so the status alone can't show
    // the drop: `SignatureAccepted` is emitted just before the activity is
    // forwarded to the DO, so its absence shows it never was.
    const events: Array<{ level: string; event: string; fields?: unknown }> =
      [];
    const record =
      (level: string) => (event: string, fields?: Record<string, unknown>) =>
        events.push({ level, event, fields });
    const config = makeConfig({
      verifyInboxSignature: () => ({ ok: false, reason: "key_gone" }),
      logger: {
        debug: record("debug"),
        info: record("info"),
        warn: record("warn"),
        error: record("error"),
      },
    });
    const handler = createActivityPub(config);
    const res = await handler(
      new Request(`${actorUrl(config)}/inbox`, {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body: JSON.stringify({
          id: "https://remote.example/users/gone#delete",
          type: "Delete",
          actor: "https://remote.example/users/gone",
          object: "https://remote.example/users/gone",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(202);
    expect(res.headers.get("retry-after")).toBeNull();
    expect(events).toContainEqual({
      level: "info",
      event: ActivityPubLogEvent.SignatureRejected,
      fields: { reason: "key_gone" },
    });
    expect(
      events.some((e) => e.event === ActivityPubLogEvent.SignatureAccepted),
    ).toBe(false);
  });

  describe("a gone signer that is a follower", () => {
    const GONE = "https://remote.example/users/gone";

    function deleteRequest(config: ActivityPubConfig): Request {
      return new Request(`${actorUrl(config)}/inbox`, {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body: JSON.stringify({
          id: `${GONE}#delete`,
          type: "Delete",
          actor: GONE,
          object: GONE,
        }),
      });
    }

    async function seedFollowers(
      config: ActivityPubConfig,
      ...actors: string[]
    ) {
      const stub = testEnv.ACTOR.get(
        testEnv.ACTOR.idFromName(actorUrl(config)),
      );
      await runInDurableObject(stub, async (_instance, state) => {
        for (const actor of actors) {
          state.storage.sql.exec(
            `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
            actor,
            `${actor}/inbox`,
            Date.now(),
          );
        }
      });
      return stub;
    }

    async function goneRows(
      stub: DurableObjectStub,
    ): Promise<Array<{ actor: string }>> {
      return runInDurableObject(stub, async (_instance, state) =>
        state.storage.sql
          .exec<{
            actor: string;
          }>(`SELECT actor FROM pending_accept WHERE kind = 'gone'`)
          .toArray(),
      );
    }

    it("answers 202 and queues the follower's check in the background", async () => {
      const config = makeConfig({
        verifyInboxSignature: () => ({
          ok: false,
          reason: "key_gone",
          goneActor: GONE,
        }),
      });
      const stub = await seedFollowers(config, GONE);
      const background: Promise<unknown>[] = [];
      const waitCtx = {
        waitUntil: (promise: Promise<unknown>) => background.push(promise),
        passThroughOnException: () => {},
      } as unknown as ExecutionContext;
      const res = await createActivityPub(config)(
        deleteRequest(config),
        testEnv,
        waitCtx,
      );
      expect(res.status).toBe(202);
      // The report to the DO runs through `waitUntil`, not before the 202,
      // beside the isolate's first profile report.
      expect(background).toHaveLength(2);
      await Promise.all(background);
      expect(await goneRows(stub)).toEqual([{ actor: GONE }]);
    });

    it("does not queue anything when the verifier names no gone actor", async () => {
      const config = makeConfig({
        verifyInboxSignature: () => ({ ok: false, reason: "key_gone" }),
      });
      const stub = await seedFollowers(config, GONE);
      const res = await createActivityPub(config)(
        deleteRequest(config),
        testEnv,
        ctx,
      );
      expect(res.status).toBe(202);
      expect(await goneRows(stub)).toEqual([]);
    });

    it("does not queue anything for a gone actor that is not a follower", async () => {
      const config = makeConfig({
        verifyInboxSignature: () => ({
          ok: false,
          reason: "key_gone",
          goneActor: GONE,
        }),
      });
      const stub = await seedFollowers(config, REMOTE);
      // No `waitUntil` on this context: the handler awaits the report.
      const res = await createActivityPub(config)(
        deleteRequest(config),
        testEnv,
        ctx,
      );
      expect(res.status).toBe(202);
      expect(await goneRows(stub)).toEqual([]);
    });
  });

  describe("a self-Delete whose key does not resolve, from a follower", () => {
    const SLOW = "https://remote.example/users/slow";

    function selfDelete(config: ActivityPubConfig): Request {
      return new Request(`${actorUrl(config)}/inbox`, {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body: JSON.stringify({
          id: `${SLOW}#delete`,
          type: "Delete",
          actor: SLOW,
          object: SLOW,
        }),
      });
    }

    async function seed(config: ActivityPubConfig, actor: string) {
      const stub = testEnv.ACTOR.get(
        testEnv.ACTOR.idFromName(actorUrl(config)),
      );
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
          actor,
          `${actor}/inbox`,
          Date.now(),
        );
      });
      return stub;
    }

    async function goneRows(stub: DurableObjectStub) {
      return runInDurableObject(stub, async (_instance, state) =>
        state.storage.sql
          .exec<{
            actor: string;
          }>(`SELECT actor FROM pending_accept WHERE kind = 'gone'`)
          .toArray(),
      );
    }

    it("answers 202 and queues the follower's gone check in the background", async () => {
      // The 202 ends redelivery, so this is the only request on which the
      // follower can be reported; the DO's own 410 check decides removal.
      const config = makeConfig({
        verifyInboxSignature: () => ({
          ok: false,
          reason: "key_unresolved",
          keyId: `${SLOW}#main-key`,
        }),
      });
      const stub = await seed(config, SLOW);
      const background: Promise<unknown>[] = [];
      const waitCtx = {
        waitUntil: (promise: Promise<unknown>) => background.push(promise),
        passThroughOnException: () => {},
      } as unknown as ExecutionContext;
      const res = await createActivityPub(config)(
        selfDelete(config),
        testEnv,
        waitCtx,
      );
      expect(res.status).toBe(202);
      // The gone report, and the isolate's first profile report.
      expect(background).toHaveLength(2);
      await Promise.all(background);
      expect(await goneRows(stub)).toEqual([{ actor: SLOW }]);
    });

    it("reports nothing when the keyId has another origin than the actor", async () => {
      const config = makeConfig({
        verifyInboxSignature: () => ({
          ok: false,
          reason: "key_unresolved",
          keyId: "https://elsewhere.example/users/slow#main-key",
        }),
      });
      const stub = await seed(config, SLOW);
      const res = await createActivityPub(config)(
        selfDelete(config),
        testEnv,
        ctx,
      );
      expect(res.status).toBe(202);
      expect(await goneRows(stub)).toEqual([]);
    });

    it("reports nothing when the verifier names no keyId", async () => {
      const config = makeConfig({
        verifyInboxSignature: () => ({ ok: false, reason: "key_unresolved" }),
      });
      const stub = await seed(config, SLOW);
      const res = await createActivityPub(config)(
        selfDelete(config),
        testEnv,
        ctx,
      );
      expect(res.status).toBe(202);
      expect(await goneRows(stub)).toEqual([]);
    });
  });

  it("keeps 401 for a permanent (cryptographic) signature failure", async () => {
    const config = makeConfig({
      verifyInboxSignature: () => ({ ok: false, reason: "signature_invalid" }),
    });
    const handler = createActivityPub(config);
    const res = await handler(
      new Request(`${actorUrl(config)}/inbox`, {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body: JSON.stringify({
          id: "https://remote.example/2",
          type: "Follow",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(401);
  });

  it("refuses an activity whose actor is not the verified signer", async () => {
    // acceptAll reports REMOTE as the signer; the activity claims a different
    // actor → impersonation, blocked by the DO.
    const config = makeConfig({ verifyInboxSignature: acceptAll });
    const handler = createActivityPub(config);
    const res = await handler(
      new Request(`${actorUrl(config)}/inbox`, {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body: JSON.stringify({
          id: "https://evil.example/1",
          type: "Follow",
          actor: "https://evil.example/users/mallory",
          object: actorUrl(config),
        }),
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(403);
  });

  it("accepts a signed Follow on the shared inbox for the single actor", async () => {
    const config = makeConfig({
      verifyInboxSignature: acceptAll,
      actor: {
        username: `bob-${crypto.randomUUID().slice(0, 8)}`,
        manuallyApprovesFollowers: true,
      },
    });
    const handler = createActivityPub(config);
    const res = await handler(
      new Request(`${BASE}/inbox`, {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body: JSON.stringify({
          "@context": "https://www.w3.org/ns/activitystreams",
          id: "https://remote.example/activities/shared-1",
          type: "Follow",
          actor: REMOTE,
          object: actorUrl(config),
        }),
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(202);

    // The shared inbox routes to the single actor's DO, so the follower lands
    // in that actor's followers collection.
    const followers = (await (
      await handler(new Request(`${actorUrl(config)}/followers`), testEnv, ctx)
    ).json()) as Record<string, unknown>;
    expect(followers.totalItems).toBe(1);
  });

  it("rejects a GET on the shared inbox with 405", async () => {
    const config = makeConfig();
    const handler = createActivityPub(config);
    const res = await handler(new Request(`${BASE}/inbox`), testEnv, ctx);
    expect(res.status).toBe(405);
  });

  it("refuses a Create whose embedded object is attributed to another actor", async () => {
    const config = makeConfig({ verifyInboxSignature: acceptAll });
    const handler = createActivityPub(config);
    const res = await handler(
      new Request(`${actorUrl(config)}/inbox`, {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body: JSON.stringify({
          id: "https://remote.example/activities/spoof",
          type: "Create",
          actor: REMOTE,
          object: {
            id: "https://remote.example/notes/1",
            type: "Note",
            attributedTo: "https://evil.example/users/mallory",
            content: "not mine",
          },
        }),
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(403);
  });

  it("refuses an attributedTo spoof wrapped in arrays (object/attributedTo)", async () => {
    const config = makeConfig({ verifyInboxSignature: acceptAll });
    const handler = createActivityPub(config);
    const res = await handler(
      new Request(`${actorUrl(config)}/inbox`, {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body: JSON.stringify({
          id: "https://remote.example/activities/spoof-array",
          type: "Create",
          actor: REMOTE,
          // Both `object` and `attributedTo` are arrays: a naive check that
          // bails on arrays would let the spoofed actor through.
          object: [
            {
              id: "https://remote.example/notes/3",
              type: "Note",
              attributedTo: [REMOTE, "https://evil.example/users/mallory"],
              content: "smuggled",
            },
          ],
        }),
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(403);
  });

  it("accepts a Create whose embedded object is attributed to its actor", async () => {
    const config = makeConfig({ verifyInboxSignature: acceptAll });
    const handler = createActivityPub(config);
    const res = await handler(
      new Request(`${actorUrl(config)}/inbox`, {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body: JSON.stringify({
          id: "https://remote.example/activities/ok",
          type: "Create",
          actor: REMOTE,
          object: {
            id: "https://remote.example/notes/2",
            type: "Note",
            attributedTo: REMOTE,
            content: "mine",
          },
        }),
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(202);
  });

  it("accepts a signed Follow, records the follower, and dedups by id", async () => {
    // manuallyApprovesFollowers avoids an outbound actor fetch in this DO.
    const config = makeConfig({
      verifyInboxSignature: acceptAll,
      actor: {
        username: `bob-${crypto.randomUUID().slice(0, 8)}`,
        manuallyApprovesFollowers: true,
      },
    });
    const handler = createActivityPub(config);
    const follow = {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: "https://remote.example/activities/1",
      type: "Follow",
      actor: REMOTE,
      object: actorUrl(config),
    };
    const post = () =>
      handler(
        new Request(`${actorUrl(config)}/inbox`, {
          method: "POST",
          headers: { "content-type": "application/activity+json" },
          body: JSON.stringify(follow),
        }),
        testEnv,
        ctx,
      );

    const first = await post();
    expect(first.status).toBe(202);
    const second = await post(); // same id → deduped, still one follower
    expect(second.status).toBe(202);

    const followers = (await (
      await handler(
        new Request(`${actorUrl(config)}/followers?page=1`),
        testEnv,
        ctx,
      )
    ).json()) as Record<string, unknown>;
    expect(followers.totalItems).toBe(1);
    expect(followers.orderedItems).toEqual([REMOTE]);
  });

  it("does not unfollow on an Undo of a non-Follow activity", async () => {
    const config = makeConfig({
      verifyInboxSignature: acceptAll,
      actor: {
        username: `bob-${crypto.randomUUID().slice(0, 8)}`,
        manuallyApprovesFollowers: true,
      },
    });
    const handler = createActivityPub(config);
    const send = (activity: Record<string, unknown>) =>
      handler(
        new Request(`${actorUrl(config)}/inbox`, {
          method: "POST",
          headers: { "content-type": "application/activity+json" },
          body: JSON.stringify(activity),
        }),
        testEnv,
        ctx,
      );
    const followers = async () =>
      (
        (await (
          await handler(
            new Request(`${actorUrl(config)}/followers`),
            testEnv,
            ctx,
          )
        ).json()) as Record<string, unknown>
      ).totalItems;

    await send({
      id: "https://remote.example/act/follow",
      type: "Follow",
      actor: REMOTE,
      object: actorUrl(config),
    });
    expect(await followers()).toBe(1);

    // An Undo of a Like, with the liked object as a bare string IRI, must not
    // be mistaken for an unfollow.
    await send({
      id: "https://remote.example/act/undo-like",
      type: "Undo",
      actor: REMOTE,
      object: "https://remote.example/likes/1",
    });
    expect(await followers()).toBe(1);

    // An Undo carrying an embedded Follow is a genuine unfollow.
    await send({
      id: "https://remote.example/act/undo-follow",
      type: "Undo",
      actor: REMOTE,
      object: { type: "Follow", actor: REMOTE, object: actorUrl(config) },
    });
    expect(await followers()).toBe(0);
  });
});

describe("a second follow with the id of the first", () => {
  /** An actor that takes follows from its inbox, and who follows it. */
  function followable() {
    const config = makeConfig({
      verifyInboxSignature: (request) => {
        const actor = request.headers.get("x-signer") ?? REMOTE;
        return { ok: true, keyId: `${actor}#main-key`, actor };
      },
      actor: {
        username: `bob-${crypto.randomUUID().slice(0, 8)}`,
        manuallyApprovesFollowers: true,
      },
    });
    const handler = createActivityPub(config);
    const me = actorUrl(config);
    const send = (activity: Record<string, unknown>) =>
      handler(
        new Request(`${me}/inbox`, {
          method: "POST",
          headers: {
            "content-type": "application/activity+json",
            "x-signer": activity.actor as string,
          },
          body: JSON.stringify(activity),
        }),
        testEnv,
        ctx,
      );
    const followers = async () => {
      const res = await handler(
        new Request(`${me}/followers?page=1`),
        testEnv,
        ctx,
      );
      const page = (await res.json()) as { orderedItems?: string[] };
      return page.orderedItems ?? [];
    };
    return { me, send, followers };
  }

  const FOLLOW_ID = "https://remote.example/activity/contact-7";
  const OTHER = "https://other.example/users/carol";

  it("counts after an Undo of the first, as Friendica sends it", async () => {
    const { me, send, followers } = followable();
    const follow = { id: FOLLOW_ID, type: "Follow", actor: REMOTE, object: me };
    await send(follow);
    expect(await followers()).toEqual([REMOTE]);

    await send({
      id: "https://remote.example/activity/undo-1",
      type: "Undo",
      actor: REMOTE,
      object: follow,
    });
    expect(await followers()).toEqual([]);

    expect((await send(follow)).status).toBe(202);
    expect(await followers()).toEqual([REMOTE]);
  });

  it("does not free the id of a follow of someone else", async () => {
    const { me, send, followers } = followable();
    const theirs = {
      id: "https://other.example/activity/9",
      type: "Follow",
      actor: OTHER,
      object: me,
    };
    await send(theirs);
    await send({ id: FOLLOW_ID, type: "Follow", actor: REMOTE, object: me });
    // The `Undo` ends the follow of its sender, and names the one of `OTHER`.
    await send({
      id: "https://remote.example/activity/undo-2",
      type: "Undo",
      actor: REMOTE,
      object: theirs,
    });
    expect(await followers()).toEqual([OTHER]);

    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(me));
    const seen = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.sql
        .exec<{ id: string }>("SELECT id FROM seen")
        .toArray()
        .map(({ id }) => id),
    );
    expect(seen).toContain(theirs.id);
    expect(seen).not.toContain(FOLLOW_ID);
  });
});

describe("outbox items through the front door", () => {
  it("hands a browser the object's redirect instead of following it", async () => {
    const config = makeConfig({ publishToken: "s3cret" });
    const handler = createActivityPub(config);
    const created = (await (
      await handler(
        new Request(`${actorUrl(config)}/publish`, {
          method: "POST",
          headers: {
            authorization: "Bearer s3cret",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            kind: "note",
            content: "hi",
            url: "https://blog.example/posts/hi",
          }),
        }),
        testEnv,
        ctx,
      )
    ).json()) as { object: { id: string } };

    for (const accept of ["text/html", undefined]) {
      const res = await handler(
        new Request(created.object.id, {
          ...(accept ? { headers: { accept } } : {}),
          redirect: "manual",
        }),
        testEnv,
        ctx,
      );
      expect(res.status, accept).toBe(302);
      expect(res.headers.get("location")).toBe("https://blog.example/posts/hi");
    }
    const as2 = await handler(
      new Request(created.object.id, {
        headers: { accept: "application/activity+json" },
      }),
      testEnv,
      ctx,
    );
    expect(await as2.json()).toMatchObject({
      id: created.object.id,
      url: "https://blog.example/posts/hi",
    });
  });
});

describe("publish endpoint", () => {
  it("is 404 when no publish token is configured", async () => {
    const config = makeConfig();
    const handler = createActivityPub(config);
    const res = await handler(
      new Request(`${actorUrl(config)}/outbox`, {
        method: "POST",
        body: "{}",
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(404);
  });

  it("requires the bearer token and publishes a Create to the outbox", async () => {
    const config = makeConfig({ publishToken: "s3cret" });
    const handler = createActivityPub(config);

    const unauthorized = await handler(
      new Request(`${actorUrl(config)}/outbox`, {
        method: "POST",
        headers: { authorization: "Bearer wrong" },
        body: JSON.stringify({ type: "Note", content: "hi" }),
      }),
      testEnv,
      ctx,
    );
    expect(unauthorized.status).toBe(401);

    const created = await handler(
      new Request(`${actorUrl(config)}/outbox`, {
        method: "POST",
        headers: {
          authorization: "Bearer s3cret",
          "content-type": "application/activity+json",
        },
        body: JSON.stringify({ type: "Note", content: "hello world" }),
      }),
      testEnv,
      ctx,
    );
    expect(created.status).toBe(201);
    const activity = (await created.json()) as Record<string, unknown>;
    expect(activity.type).toBe("Create");
    expect((activity.object as Record<string, unknown>).content).toBe(
      "hello world",
    );

    const outbox = (await (
      await handler(
        new Request(`${actorUrl(config)}/outbox?page=1`),
        testEnv,
        ctx,
      )
    ).json()) as Record<string, unknown>;
    expect(outbox.totalItems).toBe(1);
  });

  it("skipDelivery inserts into the outbox without queuing follower delivery", async () => {
    const config = makeConfig({ publishToken: "s3cret" });
    const handler = createActivityPub(config);
    const iris = deriveIris(config.baseUrl, config.actor.username);
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        REMOTE,
        `${REMOTE}/inbox`,
        1,
      );
    });

    const created = await handler(
      new Request(`${actorUrl(config)}/outbox?skipDelivery=1`, {
        method: "POST",
        headers: {
          authorization: "Bearer s3cret",
          "content-type": "application/activity+json",
        },
        body: JSON.stringify({
          type: "Note",
          content: "backfilled post",
          published: "2019-03-01T12:00:00.000Z",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(created.status).toBe(201);
    const activity = (await created.json()) as Record<string, unknown>;
    expect(activity.published).toBe("2019-03-01T12:00:00.000Z");

    await runInDurableObject(stub, async (_instance, state) => {
      const outboxCount = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM outbox`)
        .one().n;
      expect(outboxCount).toBe(1);
      const deliveryCount = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delivery`)
        .one().n;
      expect(deliveryCount).toBe(0);
    });
  });

  it("400s an unrecognized skipDelivery value instead of silently publishing live", async () => {
    const config = makeConfig({ publishToken: "s3cret" });
    const handler = createActivityPub(config);
    const res = await handler(
      new Request(`${actorUrl(config)}/outbox?skipDelivery=true`, {
        method: "POST",
        headers: {
          authorization: "Bearer s3cret",
          "content-type": "application/activity+json",
        },
        body: JSON.stringify({ type: "Note", content: "x" }),
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(400);
    const outbox = (await (
      await handler(
        new Request(`${actorUrl(config)}/outbox?page=1`),
        testEnv,
        ctx,
      )
    ).json()) as Record<string, unknown>;
    expect(outbox.totalItems).toBe(0);
  });

  it("skipDelivery on /publish inserts a shaped post without queuing follower delivery", async () => {
    const config = makeConfig({ publishToken: "s3cret" });
    const handler = createActivityPub(config);
    const iris = deriveIris(config.baseUrl, config.actor.username);
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        REMOTE,
        `${REMOTE}/inbox`,
        1,
      );
    });

    const created = await handler(
      new Request(`${actorUrl(config)}/publish?skipDelivery=1`, {
        method: "POST",
        headers: {
          authorization: "Bearer s3cret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: "note",
          content: "backfilled post",
          published: "2019-03-01T12:00:00.000Z",
        }),
      }),
      testEnv,
      ctx,
    );
    expect(created.status).toBe(201);
    const activity = (await created.json()) as Record<string, unknown>;
    expect(activity.published).toBe("2019-03-01T12:00:00.000Z");

    await runInDurableObject(stub, async (_instance, state) => {
      const outboxCount = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM outbox`)
        .one().n;
      expect(outboxCount).toBe(1);
      const deliveryCount = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delivery`)
        .one().n;
      expect(deliveryCount).toBe(0);
    });
  });

  it("rejects an oversized publish body with 413", async () => {
    const config = makeConfig({ publishToken: "s3cret" });
    const handler = createActivityPub(config);
    const oversized = "x".repeat(3 * 1024 * 1024); // over the 2 MB cap
    const res = await handler(
      new Request(`${actorUrl(config)}/outbox`, {
        method: "POST",
        headers: {
          authorization: "Bearer s3cret",
          "content-length": String(oversized.length),
        },
        body: oversized,
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(413);
  });
});

describe("owner follower control (#447)", () => {
  it("removes a follower through the owner publish seam and lists the block", async () => {
    const config = makeConfig({ publishToken: "s3cret" });
    const handler = createActivityPub(config);
    const iris = deriveIris(config.baseUrl, config.actor.username);
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        REMOTE,
        `${REMOTE}/inbox`,
        1,
      );
    });

    // Outbound delivery is alarm-driven, so the stub is in place from the
    // moment the Block is published: whichever pass runs it, the only body
    // that leaves is the Block, addressed to the blocked actor's inbox.
    const posted: { url: string; body: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const href = typeof url === "string" ? url : url.toString();
      if (href === REMOTE) {
        return new Response(
          JSON.stringify({
            id: REMOTE,
            inbox: `${REMOTE}/inbox`,
            publicKey: { publicKeyPem, owner: REMOTE },
          }),
          { headers: { "content-type": "application/activity+json" } },
        );
      }
      posted.push({
        url: href,
        body: new TextDecoder().decode(init?.body as ArrayBufferView),
      });
      return new Response(null, { status: 202 });
    }) as unknown as typeof fetch;
    try {
      const blocked = await handler(
        new Request(`${actorUrl(config)}/outbox`, {
          method: "POST",
          headers: {
            authorization: "Bearer s3cret",
            "content-type": "application/activity+json",
          },
          body: JSON.stringify({ type: "Block", object: REMOTE }),
        }),
        testEnv,
        ctx,
      );
      expect(blocked.status).toBe(202);

      await runInDurableObject(stub, async (instance) => {
        await instance.fetch(
          new Request(`${iris.id}/__deliver`, {
            headers: {
              [INTERNAL_HEADERS.config]: forwardedHeader(config.actor.username),
            },
          }),
        );
      });
    } finally {
      globalThis.fetch = original;
    }
    // Not an exact count: the alarm and the explicit `__deliver` pass above can
    // both pick up the same queued row across its outbound-fetch window, so the
    // queue is at-least-once (harmless — peers dedup on the activity `id`). The
    // invariants that matter are that something was delivered, that everything
    // delivered was this one Block, and that it went nowhere but the blocked
    // actor's inbox — a fan-out would show up here as an extra recipient.
    expect(posted.length).toBeGreaterThan(0);
    const bodies = posted.map(
      (sent) => JSON.parse(sent.body) as Record<string, unknown>,
    );
    expect(posted.map((sent) => sent.url)).toEqual(
      posted.map(() => `${REMOTE}/inbox`),
    );
    expect(bodies.map((body) => body.type)).toEqual(bodies.map(() => "Block"));
    expect(new Set(bodies.map((body) => body.id)).size).toBe(1);

    // The follower is gone from the public collection, and the Block never
    // appears in the public outbox.
    const followers = (await (
      await handler(
        new Request(`${actorUrl(config)}/followers?page=1`),
        testEnv,
        ctx,
      )
    ).json()) as Record<string, unknown>;
    expect(followers.orderedItems).toEqual([]);
    const outbox = (await (
      await handler(new Request(`${actorUrl(config)}/outbox`), testEnv, ctx)
    ).json()) as Record<string, unknown>;
    expect(outbox.totalItems).toBe(0);

    const list = await handler(
      new Request(`${actorUrl(config)}/blocked`, {
        headers: { authorization: "Bearer s3cret" },
      }),
      testEnv,
      ctx,
    );
    expect(list.status).toBe(200);
    const body = (await list.json()) as { items: { actor: string }[] };
    expect(body.items.map((item) => item.actor)).toEqual([REMOTE]);
  });

  it("keeps the blocklist behind the owner token", async () => {
    const config = makeConfig({ publishToken: "s3cret" });
    const handler = createActivityPub(config);

    const anonymous = await handler(
      new Request(`${actorUrl(config)}/blocked`),
      testEnv,
      ctx,
    );
    expect(anonymous.status).toBe(401);

    const wrongToken = await handler(
      new Request(`${actorUrl(config)}/blocked`, {
        headers: { authorization: "Bearer wrong" },
      }),
      testEnv,
      ctx,
    );
    expect(wrongToken.status).toBe(401);

    // A non-GET verb is 404, not 405: the route never confirms its existence
    // to anything but an authorized read.
    const written = await handler(
      new Request(`${actorUrl(config)}/blocked`, {
        method: "DELETE",
        headers: { authorization: "Bearer s3cret" },
      }),
      testEnv,
      ctx,
    );
    expect(written.status).toBe(404);

    // With no publish token configured the route does not exist at all.
    const openConfig = makeConfig();
    const noToken = createActivityPub(openConfig);
    const disabled = await noToken(
      new Request(`${actorUrl(openConfig)}/blocked`, {
        headers: { authorization: "Bearer s3cret" },
      }),
      testEnv,
      ctx,
    );
    expect(disabled.status).toBe(404);
  });

  it("lists pending followers behind the owner token (#487)", async () => {
    const config = makeConfig({ publishToken: "s3cret" });
    const handler = createActivityPub(config);
    const iris = deriveIris(config.baseUrl, config.actor.username);
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at) VALUES (?, NULL, ?, NULL)`,
        REMOTE,
        1,
      );
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at) VALUES (?, ?, ?, ?)`,
        "https://remote.example/users/already-confirmed",
        "https://remote.example/users/already-confirmed/inbox",
        2,
        999,
      );
    });

    const res = await handler(
      new Request(`${actorUrl(config)}/follow_requests`, {
        headers: { authorization: "Bearer s3cret" },
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      items: { actor: string; addedAt: string }[];
      total: number;
    };
    expect(body.total).toBe(1);
    expect(body.items.map((item) => item.actor)).toEqual([REMOTE]);
    // Normalized like `/blocked`'s `blockedAt`: camelCase, ISO string — not
    // the raw storage row's snake_case epoch ms.
    expect(Number.isNaN(Date.parse(body.items[0]?.addedAt ?? ""))).toBe(false);
  });

  it("keeps the follow-requests list behind the owner token (#487)", async () => {
    const config = makeConfig({ publishToken: "s3cret" });
    const handler = createActivityPub(config);

    const anonymous = await handler(
      new Request(`${actorUrl(config)}/follow_requests`),
      testEnv,
      ctx,
    );
    expect(anonymous.status).toBe(401);

    const wrongToken = await handler(
      new Request(`${actorUrl(config)}/follow_requests`, {
        headers: { authorization: "Bearer wrong" },
      }),
      testEnv,
      ctx,
    );
    expect(wrongToken.status).toBe(401);

    // A non-GET verb is 404, not 405: the route never confirms its existence
    // to anything but an authorized read.
    const written = await handler(
      new Request(`${actorUrl(config)}/follow_requests`, {
        method: "DELETE",
        headers: { authorization: "Bearer s3cret" },
      }),
      testEnv,
      ctx,
    );
    expect(written.status).toBe(404);

    // With no publish token configured the route does not exist at all.
    const openConfig = makeConfig();
    const noToken = createActivityPub(openConfig);
    const disabled = await noToken(
      new Request(`${actorUrl(openConfig)}/follow_requests`, {
        headers: { authorization: "Bearer s3cret" },
      }),
      testEnv,
      ctx,
    );
    expect(disabled.status).toBe(404);
  });

  it("lists open reports behind the owner token, paginated (#489)", async () => {
    const config = makeConfig({ publishToken: "s3cret" });
    const handler = createActivityPub(config);
    const iris = deriveIris(config.baseUrl, config.actor.username);
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO inbox (id, json, received_at, type) VALUES (?, ?, ?, ?)`,
        "https://remote.example/flags/1",
        JSON.stringify({
          id: "https://remote.example/flags/1",
          type: "Flag",
          actor: REMOTE,
          object: iris.id,
          content: "spam",
        }),
        1,
        "Flag",
      );
    });

    const res = await handler(
      new Request(`${actorUrl(config)}/reports`, {
        headers: { authorization: "Bearer s3cret" },
      }),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      items: { id: string }[];
      total: number;
    };
    expect(body.total).toBe(1);
    expect(body.items[0]?.id).toBe("https://remote.example/flags/1");
  });

  it("keeps the reports list behind the owner token (#489)", async () => {
    const config = makeConfig({ publishToken: "s3cret" });
    const handler = createActivityPub(config);

    const anonymous = await handler(
      new Request(`${actorUrl(config)}/reports`),
      testEnv,
      ctx,
    );
    expect(anonymous.status).toBe(401);

    const wrongToken = await handler(
      new Request(`${actorUrl(config)}/reports`, {
        headers: { authorization: "Bearer wrong" },
      }),
      testEnv,
      ctx,
    );
    expect(wrongToken.status).toBe(401);

    const written = await handler(
      new Request(`${actorUrl(config)}/reports`, {
        method: "DELETE",
        headers: { authorization: "Bearer s3cret" },
      }),
      testEnv,
      ctx,
    );
    expect(written.status).toBe(404);

    const openConfig = makeConfig();
    const noToken = createActivityPub(openConfig);
    const disabled = await noToken(
      new Request(`${actorUrl(openConfig)}/reports`, {
        headers: { authorization: "Bearer s3cret" },
      }),
      testEnv,
      ctx,
    );
    expect(disabled.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Delivery path, driven inside the DO with a stubbed outbound `fetch`.
// ---------------------------------------------------------------------------

/** The forwarded-config header the front door would set, for direct DO calls. */
function forwardedHeader(
  username: string,
  overrides: Partial<ForwardedConfig> = {},
): string {
  const iris = deriveIris(BASE, username);
  const config: ForwardedConfig = {
    iris,
    actorName: username,
    actorType: "Person",
    manuallyApprovesFollowers: false,
    manuallyApprovesJoins: overrides.manuallyApprovesJoins ?? false,
    verifyRelayedObjects: "tiered",
    moderators: [],
    pageSize: 50,
    deliveryMaxAttempts: overrides.deliveryMaxAttempts ?? 8,
    deliveryBaseDelayMs: 60_000,
    reportRetentionMs: 30 * 24 * 60 * 60 * 1000,
    keyId: iris.keyId,
    privateKeyPem,
    userAgent: "test-ua/1.0",
    ...(overrides.integrityKey ? { integrityKey: overrides.integrityKey } : {}),
  };
  return JSON.stringify(config);
}

describe("Accept-on-Follow delivery", () => {
  it("resolves the follower inbox and delivers a signed Accept", async () => {
    const username = `bob-${crypto.randomUUID().slice(0, 8)}`;
    const iris = deriveIris(BASE, username);
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));

    await runInDurableObject(stub, async (instance, _state) => {
      const original = globalThis.fetch;
      const seen: { url: string; init?: RequestInit }[] = [];
      // Stub outbound fetch: serve the remote actor doc, capture the Accept POST.
      globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
        const href = typeof url === "string" ? url : url.toString();
        seen.push({ url: href, init });
        if (href === REMOTE) {
          return new Response(
            JSON.stringify({
              id: REMOTE,
              inbox: `${REMOTE}/inbox`,
              publicKey: {
                id: `${REMOTE}#main-key`,
                owner: REMOTE,
                publicKeyPem,
              },
            }),
            { headers: { "content-type": "application/activity+json" } },
          );
        }
        return new Response(null, { status: 202 });
      }) as unknown as typeof fetch;

      try {
        const follow = {
          "@context": "https://www.w3.org/ns/activitystreams",
          id: "https://remote.example/activities/42",
          type: "Follow",
          actor: REMOTE,
          object: iris.id,
        };
        const res = await instance.fetch(
          new Request(iris.inbox, {
            method: "POST",
            headers: {
              "content-type": "application/activity+json",
              [INTERNAL_HEADERS.signedActor]: REMOTE,
              [INTERNAL_HEADERS.config]: forwardedHeader(username),
            },
            body: JSON.stringify(follow),
          }),
        );
        expect(res.status).toBe(202);

        // Delivery is alarm-driven (not inline); drive the queue deterministically.
        await instance.fetch(
          new Request(`${iris.id}/__deliver`, {
            headers: { [INTERNAL_HEADERS.config]: forwardedHeader(username) },
          }),
        );

        // The remote actor was fetched, then a signed Accept POSTed to its inbox.
        const delivery = seen.find((s) => s.url === `${REMOTE}/inbox`);
        expect(delivery).toBeDefined();
        expect(delivery?.init?.method).toBe("POST");
        const headers = delivery?.init?.headers as Record<string, string>;
        // First knock is draft-cavage (see delivery.ts's double-knock).
        expect(headers.Signature).toContain(`keyId="${iris.keyId}"`);
        expect(headers.Digest).toMatch(/^SHA-256=/);
        const raw = delivery?.init?.body as ArrayBufferView;
        const body = JSON.parse(new TextDecoder().decode(raw));
        expect(body.type).toBe("Accept");
        expect(body.object.id).toBe("https://remote.example/activities/42");
      } finally {
        globalThis.fetch = original;
      }
    });
  });

  it("keeps a retryable (5xx) delivery queued with an incremented attempt", async () => {
    const username = `bob-${crypto.randomUUID().slice(0, 8)}`;
    const iris = deriveIris(BASE, username);
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));

    await runInDurableObject(stub, async (instance, state) => {
      const original = globalThis.fetch;
      globalThis.fetch = (async (url: string | URL) => {
        const href = typeof url === "string" ? url : url.toString();
        if (href === REMOTE) {
          return new Response(
            JSON.stringify({
              id: REMOTE,
              inbox: `${REMOTE}/inbox`,
              publicKey: { publicKeyPem, owner: REMOTE },
            }),
            { headers: { "content-type": "application/activity+json" } },
          );
        }
        return new Response("busy", { status: 503 });
      }) as unknown as typeof fetch;

      try {
        await instance.fetch(
          new Request(iris.inbox, {
            method: "POST",
            headers: {
              "content-type": "application/activity+json",
              [INTERNAL_HEADERS.signedActor]: REMOTE,
              [INTERNAL_HEADERS.config]: forwardedHeader(username),
            },
            body: JSON.stringify({
              id: "https://remote.example/activities/99",
              type: "Follow",
              actor: REMOTE,
              object: iris.id,
            }),
          }),
        );

        // One delivery pass (alarm-driven) hits the 503 and requeues with backoff.
        await instance.fetch(
          new Request(`${iris.id}/__deliver`, {
            headers: { [INTERNAL_HEADERS.config]: forwardedHeader(username) },
          }),
        );

        const row = state.storage.sql
          .exec<{ attempts: number }>("SELECT attempts FROM delivery LIMIT 1")
          .toArray()[0];
        expect(row?.attempts).toBe(1);
      } finally {
        globalThis.fetch = original;
      }
    });
  });

  it("remembers an RFC 9421 peer after a double-knock and skips draft-cavage next time", async () => {
    const username = `bob-${crypto.randomUUID().slice(0, 8)}`;
    const iris = deriveIris(BASE, username);
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));

    await runInDurableObject(stub, async (instance, state) => {
      const original = globalThis.fetch;
      const inboxCalls: Record<string, string>[] = [];
      globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
        const href = typeof url === "string" ? url : url.toString();
        if (href === REMOTE) {
          return new Response(
            JSON.stringify({
              id: REMOTE,
              inbox: `${REMOTE}/inbox`,
              publicKey: { publicKeyPem, owner: REMOTE },
            }),
            { headers: { "content-type": "application/activity+json" } },
          );
        }
        const headers = init?.headers as Record<string, string>;
        inboxCalls.push(headers);
        // A peer that rejects draft-cavage and accepts only RFC 9421.
        return new Response(null, {
          status: headers["Signature-Input"] ? 202 : 401,
        });
      }) as unknown as typeof fetch;

      const deliver = () =>
        instance.fetch(
          new Request(`${iris.id}/__deliver`, {
            headers: { [INTERNAL_HEADERS.config]: forwardedHeader(username) },
          }),
        );

      try {
        await instance.fetch(
          new Request(iris.inbox, {
            method: "POST",
            headers: {
              "content-type": "application/activity+json",
              [INTERNAL_HEADERS.signedActor]: REMOTE,
              [INTERNAL_HEADERS.config]: forwardedHeader(username),
            },
            body: JSON.stringify({
              id: "https://remote.example/activities/77",
              type: "Follow",
              actor: REMOTE,
              object: iris.id,
            }),
          }),
        );
        await deliver();

        expect(inboxCalls.map((h) => Boolean(h["Signature-Input"]))).toEqual([
          false,
          true,
        ]);
        const pref = state.storage.sql
          .exec<{ host: string; profile: string }>(
            "SELECT host, profile FROM sig_pref",
          )
          .toArray();
        expect(pref).toEqual([{ host: "remote.example", profile: "rfc9421" }]);

        inboxCalls.length = 0;
        state.storage.sql.exec(
          "INSERT INTO delivery (inbox, json, attempts, next_at) VALUES (?, ?, 0, 0)",
          `${REMOTE}/inbox`,
          JSON.stringify({ type: "Update" }),
        );
        await deliver();

        expect(inboxCalls).toHaveLength(1);
        expect(inboxCalls[0]!["Signature-Input"]).toContain(
          `keyid="${iris.keyId}"`,
        );

        // Once the row is older than the 7-day TTL it is ignored (the peer is
        // double-knocked again) and pruned on that delivery pass.
        inboxCalls.length = 0;
        state.storage.sql.exec(
          "UPDATE sig_pref SET at = ?",
          Date.now() - 7 * 24 * 60 * 60 * 1000 - 1,
        );
        state.storage.sql.exec(
          "INSERT INTO delivery (inbox, json, attempts, next_at) VALUES (?, ?, 0, 0)",
          `${REMOTE}/inbox`,
          JSON.stringify({ type: "Update" }),
        );
        globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
          const headers = init?.headers as Record<string, string>;
          inboxCalls.push(headers);
          // The peer now accepts draft-cavage, so the first knock lands.
          return new Response(null, { status: 202 });
        }) as unknown as typeof fetch;
        await deliver();

        expect(inboxCalls).toHaveLength(1);
        expect(inboxCalls[0]!["Signature-Input"]).toBeUndefined();
        expect(inboxCalls[0]!.Signature).toContain(`keyId="${iris.keyId}"`);
        expect(
          state.storage.sql.exec("SELECT host FROM sig_pref").toArray(),
        ).toEqual([]);
      } finally {
        globalThis.fetch = original;
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Event RSVPs (#171): inbound Join/Leave update participation, the AP mirror of
// an Indie RSVP. Driven inside the DO with a stubbed outbound `fetch`.
// ---------------------------------------------------------------------------

describe("Event RSVP (Join/Leave)", () => {
  it("records an accepted participant and delivers a signed Accept for a Join to a local event", async () => {
    const username = `bob-${crypto.randomUUID().slice(0, 8)}`;
    const iris = deriveIris(BASE, username);
    const event = `${iris.id}/events/picnic`;
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));

    await runInDurableObject(stub, async (instance, state) => {
      const original = globalThis.fetch;
      const seen: { url: string; init?: RequestInit }[] = [];
      globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
        const href = typeof url === "string" ? url : url.toString();
        seen.push({ url: href, init });
        if (href === REMOTE) {
          return new Response(
            JSON.stringify({
              id: REMOTE,
              inbox: `${REMOTE}/inbox`,
              publicKey: {
                id: `${REMOTE}#main-key`,
                owner: REMOTE,
                publicKeyPem,
              },
            }),
            { headers: { "content-type": "application/activity+json" } },
          );
        }
        return new Response(null, { status: 202 });
      }) as unknown as typeof fetch;

      try {
        const res = await instance.fetch(
          new Request(iris.inbox, {
            method: "POST",
            headers: {
              "content-type": "application/activity+json",
              [INTERNAL_HEADERS.signedActor]: REMOTE,
              [INTERNAL_HEADERS.config]: forwardedHeader(username),
            },
            body: JSON.stringify({
              id: "https://remote.example/activities/join-1",
              type: "Join",
              actor: REMOTE,
              object: event,
            }),
          }),
        );
        expect(res.status).toBe(202);

        const row = state.storage.sql
          .exec<{
            status: string;
          }>(
            "SELECT status FROM attendees WHERE event = ? AND actor = ?",
            event,
            REMOTE,
          )
          .toArray()[0];
        expect(row?.status).toBe("accepted");

        await instance.fetch(
          new Request(`${iris.id}/__deliver`, {
            headers: { [INTERNAL_HEADERS.config]: forwardedHeader(username) },
          }),
        );

        const delivery = seen.find((s) => s.url === `${REMOTE}/inbox`);
        expect(delivery?.init?.method).toBe("POST");
        const raw = delivery?.init?.body as ArrayBufferView;
        const body = JSON.parse(new TextDecoder().decode(raw));
        expect(body.type).toBe("Accept");
        expect(body.object.type).toBe("Join");
        expect(body.object.id).toBe("https://remote.example/activities/join-1");
      } finally {
        globalThis.fetch = original;
      }
    });
  });

  it("is idempotent for a re-Join: keeps accepted and does not re-deliver", async () => {
    const username = `bob-${crypto.randomUUID().slice(0, 8)}`;
    const iris = deriveIris(BASE, username);
    const event = `${iris.id}/events/picnic`;
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));

    await runInDurableObject(stub, async (instance, state) => {
      const original = globalThis.fetch;
      let inboxLookups = 0;
      globalThis.fetch = (async (url: string | URL) => {
        const href = typeof url === "string" ? url : url.toString();
        if (href === REMOTE) {
          inboxLookups += 1;
          return new Response(
            JSON.stringify({
              id: REMOTE,
              inbox: `${REMOTE}/inbox`,
              publicKey: {
                id: `${REMOTE}#main-key`,
                owner: REMOTE,
                publicKeyPem,
              },
            }),
            { headers: { "content-type": "application/activity+json" } },
          );
        }
        return new Response(null, { status: 202 });
      }) as unknown as typeof fetch;

      const join = (id: string) =>
        instance.fetch(
          new Request(iris.inbox, {
            method: "POST",
            headers: {
              "content-type": "application/activity+json",
              [INTERNAL_HEADERS.signedActor]: REMOTE,
              [INTERNAL_HEADERS.config]: forwardedHeader(username),
            },
            body: JSON.stringify({
              id,
              type: "Join",
              actor: REMOTE,
              object: event,
            }),
          }),
        );

      try {
        // First Join: accepted, one Accept enqueued, one inbox lookup.
        await join("https://remote.example/activities/join-a");
        // Inbox resolution is alarm-driven (not inline); resolve without also
        // running a delivery attempt, so the queued-but-undelivered count below
        // still reflects a single Accept.
        await instance.fetch(
          new Request(`${iris.id}/__resolve`, {
            headers: { [INTERNAL_HEADERS.config]: forwardedHeader(username) },
          }),
        );
        // A distinct Join activity (new id, bypasses activity-id dedup) for the
        // same already-accepted participant must be a no-op.
        await join("https://remote.example/activities/join-b");
        await instance.fetch(
          new Request(`${iris.id}/__resolve`, {
            headers: { [INTERNAL_HEADERS.config]: forwardedHeader(username) },
          }),
        );

        const row = state.storage.sql
          .exec<{
            status: string;
          }>(
            "SELECT status FROM attendees WHERE event = ? AND actor = ?",
            event,
            REMOTE,
          )
          .toArray()[0];
        expect(row?.status).toBe("accepted");

        // No second Accept enqueued and no second inbox resolution on the replay.
        const queued = state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM delivery")
          .one().n;
        expect(queued).toBe(1);
        expect(inboxLookups).toBe(1);
      } finally {
        globalThis.fetch = original;
      }
    });
  });

  it("holds a Join pending and delivers nothing when joins are manually approved", async () => {
    const username = `bob-${crypto.randomUUID().slice(0, 8)}`;
    const iris = deriveIris(BASE, username);
    const event = `${iris.id}/events/gala`;
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));

    await runInDurableObject(stub, async (instance, state) => {
      const original = globalThis.fetch;
      // Manual approval must not trigger any outbound network (inbox lookup).
      globalThis.fetch = (async () => {
        throw new Error(
          "no outbound fetch expected for a manually-approved Join",
        );
      }) as unknown as typeof fetch;

      try {
        await instance.fetch(
          new Request(iris.inbox, {
            method: "POST",
            headers: {
              "content-type": "application/activity+json",
              [INTERNAL_HEADERS.signedActor]: REMOTE,
              [INTERNAL_HEADERS.config]: forwardedHeader(username, {
                manuallyApprovesJoins: true,
              }),
            },
            body: JSON.stringify({
              id: "https://remote.example/activities/join-2",
              type: "Join",
              actor: REMOTE,
              object: event,
            }),
          }),
        );

        const row = state.storage.sql
          .exec<{
            status: string;
          }>(
            "SELECT status FROM attendees WHERE event = ? AND actor = ?",
            event,
            REMOTE,
          )
          .toArray()[0];
        expect(row?.status).toBe("pending");

        const queued = state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM delivery")
          .one().n;
        expect(queued).toBe(0);
      } finally {
        globalThis.fetch = original;
      }
    });
  });

  it("removes the participant on a Leave", async () => {
    const username = `bob-${crypto.randomUUID().slice(0, 8)}`;
    const iris = deriveIris(BASE, username);
    const event = `${iris.id}/events/standup`;
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));

    await runInDurableObject(stub, async (instance, state) => {
      const send = (activity: Record<string, unknown>) =>
        instance.fetch(
          new Request(iris.inbox, {
            method: "POST",
            headers: {
              "content-type": "application/activity+json",
              [INTERNAL_HEADERS.signedActor]: REMOTE,
              [INTERNAL_HEADERS.config]: forwardedHeader(username, {
                manuallyApprovesJoins: true,
              }),
            },
            body: JSON.stringify(activity),
          }),
        );
      const count = () =>
        state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM attendees")
          .one().n;

      await send({
        id: "https://remote.example/activities/join-3",
        type: "Join",
        actor: REMOTE,
        object: event,
      });
      expect(count()).toBe(1);

      await send({
        id: "https://remote.example/activities/leave-3",
        type: "Leave",
        actor: REMOTE,
        object: event,
      });
      expect(count()).toBe(0);
    });
  });

  it("ignores a Join targeting an event we do not own", async () => {
    const username = `bob-${crypto.randomUUID().slice(0, 8)}`;
    const iris = deriveIris(BASE, username);
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));

    await runInDurableObject(stub, async (instance, state) => {
      await instance.fetch(
        new Request(iris.inbox, {
          method: "POST",
          headers: {
            "content-type": "application/activity+json",
            [INTERNAL_HEADERS.signedActor]: REMOTE,
            [INTERNAL_HEADERS.config]: forwardedHeader(username, {
              manuallyApprovesJoins: true,
            }),
          },
          body: JSON.stringify({
            id: "https://remote.example/activities/join-4",
            type: "Join",
            actor: REMOTE,
            object: "https://other.example/events/not-ours",
          }),
        }),
      );

      const count = state.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM attendees")
        .one().n;
      expect(count).toBe(0);
    });
  });
});

// ---------------------------------------------------------------------------
// Delivery circuit breaker: a host that keeps failing stops being attempted,
// is probed again after a cooldown, and closes on success or inbound traffic.
// ---------------------------------------------------------------------------

describe("delivery circuit breaker", () => {
  const DEAD_INBOX = "https://dead.example/inbox";

  /** A fresh actor DO with `rows` deliveries queued to {@link DEAD_INBOX}. */
  function withQueuedDeliveries(
    rows: number,
    body: (ctx: {
      instance: { fetch(request: Request): Promise<Response> };
      sql: SqlStorage;
      calls: string[];
      respond: (status: number) => void;
      deliver: () => Promise<Response>;
      username: string;
      iris: ReturnType<typeof deriveIris>;
    }) => Promise<void>,
  ): Promise<void> {
    const username = `bob-${crypto.randomUUID().slice(0, 8)}`;
    const iris = deriveIris(BASE, username);
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));
    return runInDurableObject(stub, async (instance, state) => {
      const original = globalThis.fetch;
      const calls: string[] = [];
      let status = 503;
      globalThis.fetch = (async (url: string | URL) => {
        calls.push(typeof url === "string" ? url : url.toString());
        return new Response(null, { status });
      }) as unknown as typeof fetch;
      const deliver = () =>
        instance.fetch(
          new Request(`${iris.id}/__deliver`, {
            headers: { [INTERNAL_HEADERS.config]: forwardedHeader(username) },
          }),
        );
      try {
        // A first request lets the DO pick up its forwarded config + schema.
        await deliver();
        for (let i = 0; i < rows; i++) {
          state.storage.sql.exec(
            "INSERT INTO delivery (inbox, json, attempts, next_at) VALUES (?, ?, 0, 0)",
            DEAD_INBOX,
            JSON.stringify({ type: "Note", n: i }),
          );
        }
        await body({
          instance,
          sql: state.storage.sql,
          calls,
          respond: (s) => {
            status = s;
          },
          deliver,
          username,
          iris,
        });
      } finally {
        globalThis.fetch = original;
      }
    });
  }

  const circuit = (sql: SqlStorage) =>
    sql
      .exec<{
        failures: number;
        open_until: number;
        trips: number;
      }>("SELECT failures, open_until, trips FROM peer_circuit")
      .toArray();

  it("opens after 5 consecutive failures and defers the rest without spending attempts", async () => {
    await withQueuedDeliveries(7, async ({ sql, calls, deliver }) => {
      const before = Date.now();
      await deliver();

      expect(calls).toHaveLength(5);
      const [row] = circuit(sql);
      expect(row?.failures).toBe(5);
      expect(row?.trips).toBe(1);
      expect(row!.open_until).toBeGreaterThanOrEqual(before + 10 * 60_000);

      const deferred = sql
        .exec<{ attempts: number; next_at: number }>(
          "SELECT attempts, next_at FROM delivery WHERE attempts = 0",
        )
        .toArray();
      expect(deferred).toHaveLength(2);
      for (const d of deferred) expect(d.next_at).toBe(row!.open_until);
    });
  });

  it("re-opens with a doubled cooldown when the half-open probe fails", async () => {
    await withQueuedDeliveries(7, async ({ sql, calls, deliver }) => {
      await deliver();
      // Cooldown elapses; every row is due again.
      sql.exec("UPDATE peer_circuit SET open_until = 0");
      sql.exec("UPDATE delivery SET next_at = 0");
      calls.length = 0;
      const before = Date.now();
      await deliver();

      expect(calls).toHaveLength(1);
      const [row] = circuit(sql);
      expect(row?.trips).toBe(2);
      expect(row!.open_until).toBeGreaterThanOrEqual(before + 20 * 60_000);
    });
  });

  it("closes on a successful probe and delivers the backlog", async () => {
    await withQueuedDeliveries(7, async ({ sql, calls, deliver, respond }) => {
      await deliver();
      sql.exec("UPDATE peer_circuit SET open_until = 0");
      sql.exec("UPDATE delivery SET next_at = 0");
      respond(202);
      calls.length = 0;
      await deliver();

      expect(calls).toHaveLength(7);
      expect(circuit(sql)).toEqual([]);
      expect(sql.exec("SELECT seq FROM delivery").toArray()).toEqual([]);
    });
  });

  it("drops rows to a host failing for over 7 days while its circuit is open", async () => {
    await withQueuedDeliveries(7, async ({ sql, calls, deliver }) => {
      await deliver();
      sql.exec(
        "UPDATE peer_circuit SET first_failed_at = ?",
        Date.now() - 8 * 24 * 60 * 60 * 1000,
      );
      sql.exec("UPDATE delivery SET next_at = 0");
      calls.length = 0;
      await deliver();

      expect(calls).toEqual([]);
      expect(sql.exec("SELECT seq FROM delivery").toArray()).toEqual([]);
    });
  });

  it("closes when the host sends us a signed activity", async () => {
    await withQueuedDeliveries(
      5,
      async ({ instance, sql, deliver, username, iris }) => {
        await deliver();
        expect(circuit(sql)).toHaveLength(1);

        await instance.fetch(
          new Request(iris.inbox, {
            method: "POST",
            headers: {
              "content-type": "application/activity+json",
              [INTERNAL_HEADERS.config]: forwardedHeader(username),
              [INTERNAL_HEADERS.signedActor]:
                "https://dead.example/users/carol",
            },
            body: JSON.stringify({
              id: "https://dead.example/activities/1",
              type: "Like",
              actor: "https://dead.example/users/carol",
              object: `${iris.id}/notes/1`,
            }),
          }),
        );

        expect(circuit(sql)).toEqual([]);
      },
    );
  });
});

// ---------------------------------------------------------------------------
// FEP-8b32 object integrity proofs: the actor publishes an assertionMethod
// Multikey, and its own deliveries carry a DataIntegrityProof.
// ---------------------------------------------------------------------------

describe("FEP-8b32 integrity proofs", () => {
  let integrityKey: JsonWebKey;

  beforeAll(async () => {
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    integrityKey = (await crypto.subtle.exportKey(
      "jwk",
      pair.privateKey,
    )) as JsonWebKey;
  });

  it("publishes the key as an assertionMethod Multikey on the actor", async () => {
    const config = makeConfig({ integrityKey });
    const handler = createActivityPub(config);
    const res = await handler(new Request(actorUrl(config)), testEnv, ctx);
    const doc = (await res.json()) as Record<string, unknown>;

    expect(doc["@context"]).toEqual(
      expect.arrayContaining([
        "https://w3id.org/security/multikey/v1",
        "https://w3id.org/security/data-integrity/v2",
      ]),
    );
    expect(doc.assertionMethod).toEqual([
      {
        id: `${actorUrl(config)}#ed25519-key`,
        type: "Multikey",
        controller: actorUrl(config),
        publicKeyMultibase: expect.stringMatching(/^z6Mk/),
      },
    ]);
  });

  it("omits assertionMethod when no integrity key is configured", async () => {
    const config = makeConfig();
    const handler = createActivityPub(config);
    const res = await handler(new Request(actorUrl(config)), testEnv, ctx);
    const doc = (await res.json()) as Record<string, unknown>;
    expect(doc.assertionMethod).toBeUndefined();
  });

  it("fails at startup on a malformed integrity key", () => {
    expect(() =>
      createActivityPub(
        makeConfig({ integrityKey: { kty: "OKP", crv: "Ed25519" } }),
      ),
    ).toThrow(/integrityKey/);
  });

  it("proofs this actor's own deliveries but not activities it forwards", async () => {
    const username = `bob-${crypto.randomUUID().slice(0, 8)}`;
    const iris = deriveIris(BASE, username);
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));

    await runInDurableObject(stub, async (instance, state) => {
      const original = globalThis.fetch;
      const bodies: Record<string, unknown>[] = [];
      globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
        bodies.push(
          JSON.parse(
            new TextDecoder().decode(init?.body as ArrayBufferView),
          ) as Record<string, unknown>,
        );
        return new Response(null, { status: 202 });
      }) as unknown as typeof fetch;
      const deliver = () =>
        instance.fetch(
          new Request(`${iris.id}/__deliver`, {
            headers: {
              [INTERNAL_HEADERS.config]: forwardedHeader(username, {
                integrityKey,
              }),
            },
          }),
        );

      try {
        await deliver();
        const own = {
          "@context": "https://www.w3.org/ns/activitystreams",
          id: `${iris.id}/activities/1`,
          type: "Create",
          actor: iris.id,
          object: { id: `${iris.id}/notes/1`, type: "Note", content: "hi" },
        };
        const forwarded = {
          "@context": "https://www.w3.org/ns/activitystreams",
          id: "https://remote.example/activities/9",
          type: "Create",
          actor: REMOTE,
          object: { id: "https://remote.example/notes/9", type: "Note" },
        };
        for (const activity of [own, forwarded]) {
          state.storage.sql.exec(
            "INSERT INTO delivery (inbox, json, attempts, next_at) VALUES (?, ?, 0, 0)",
            "https://peer.example/inbox",
            JSON.stringify(activity),
          );
        }
        await deliver();

        expect(bodies).toHaveLength(2);
        const [ownSent, forwardedSent] = bodies;
        expect(ownSent!.proof).toMatchObject({
          type: "DataIntegrityProof",
          cryptosuite: "eddsa-jcs-2022",
          verificationMethod: `${iris.id}#ed25519-key`,
          proofPurpose: "assertionMethod",
        });
        expect(forwardedSent).toEqual(forwarded);
      } finally {
        globalThis.fetch = original;
      }
    });
  });

  it("delivers unsigned rather than stalling when the stored key will not import", async () => {
    const username = `bob-${crypto.randomUUID().slice(0, 8)}`;
    const iris = deriveIris(BASE, username);
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));
    // Shape-plausible enough to reach the DO (the forwarded header bypasses
    // `resolveConfig`), but Web Crypto refuses it.
    const broken: JsonWebKey = {
      kty: "OKP",
      crv: "Ed25519",
      x: "AAAA",
      d: "AA",
    };

    await runInDurableObject(stub, async (instance, state) => {
      const original = globalThis.fetch;
      const bodies: Record<string, unknown>[] = [];
      globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
        bodies.push(
          JSON.parse(
            new TextDecoder().decode(init?.body as ArrayBufferView),
          ) as Record<string, unknown>,
        );
        return new Response(null, { status: 202 });
      }) as unknown as typeof fetch;
      const deliver = () =>
        instance.fetch(
          new Request(`${iris.id}/__deliver`, {
            headers: {
              [INTERNAL_HEADERS.config]: forwardedHeader(username, {
                integrityKey: broken,
              }),
            },
          }),
        );

      try {
        await deliver();
        state.storage.sql.exec(
          "INSERT INTO delivery (inbox, json, attempts, next_at) VALUES (?, ?, 0, 0)",
          "https://peer.example/inbox",
          JSON.stringify({ type: "Update", actor: iris.id }),
        );
        const res = await deliver();

        expect(res.status).toBeLessThan(500);
        expect(bodies).toHaveLength(1);
        expect(bodies[0]!.proof).toBeUndefined();
        expect(
          state.storage.sql.exec("SELECT seq FROM delivery").toArray(),
        ).toEqual([]);
      } finally {
        globalThis.fetch = original;
      }
    });
  });

  it("stops signing once the key is removed from config", async () => {
    const username = `bob-${crypto.randomUUID().slice(0, 8)}`;
    const iris = deriveIris(BASE, username);
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));

    await runInDurableObject(stub, async (instance, state) => {
      const original = globalThis.fetch;
      const bodies: Record<string, unknown>[] = [];
      globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
        bodies.push(
          JSON.parse(
            new TextDecoder().decode(init?.body as ArrayBufferView),
          ) as Record<string, unknown>,
        );
        return new Response(null, { status: 202 });
      }) as unknown as typeof fetch;
      const deliverWith = (header: string) =>
        instance.fetch(
          new Request(`${iris.id}/__deliver`, {
            headers: { [INTERNAL_HEADERS.config]: header },
          }),
        );

      try {
        await deliverWith(forwardedHeader(username, { integrityKey }));
        await deliverWith(forwardedHeader(username));
        state.storage.sql.exec(
          "INSERT INTO delivery (inbox, json, attempts, next_at) VALUES (?, ?, 0, 0)",
          "https://peer.example/inbox",
          JSON.stringify({ type: "Update", actor: iris.id }),
        );
        await deliverWith(forwardedHeader(username));

        expect(bodies).toHaveLength(1);
        expect(bodies[0]!.proof).toBeUndefined();
      } finally {
        globalThis.fetch = original;
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Inbound Move (Mastodon account migration): follow the target, unfollow the
// mover — only when the target lists the mover in alsoKnownAs.
// ---------------------------------------------------------------------------

describe("inbound Move", () => {
  const NEW = "https://new.example/users/alice";

  /** Drive Move(s) into a fresh actor that follows REMOTE (when `follows`). */
  async function runMove(opts: {
    follows?: boolean;
    alsoFollowsTarget?: boolean;
    aliases?: string[];
    move?: Record<string, unknown>;
    /** Move activity ids to send (each a distinct activity). */
    moveIds?: string[];
    /** Runs after the Move(s) land and before the alarm pass. */
    beforeAlarm?: (sql: SqlStorage) => void;
  }): Promise<{
    following: { actor: string; state: string }[];
    posts: { url: string; body: Record<string, unknown> }[];
    queuedMoves: number;
    targetFetches: number;
  }> {
    const username = `bob-${crypto.randomUUID().slice(0, 8)}`;
    const iris = deriveIris(BASE, username);
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));
    let out!: Awaited<ReturnType<typeof runMove>>;

    await runInDurableObject(stub, async (instance, state) => {
      const original = globalThis.fetch;
      const posts: { url: string; body: Record<string, unknown> }[] = [];
      let targetFetches = 0;
      globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
        const href = typeof url === "string" ? url : url.toString();
        if (init?.method === "POST") {
          posts.push({
            url: href,
            body: JSON.parse(
              new TextDecoder().decode(init.body as ArrayBufferView),
            ) as Record<string, unknown>,
          });
          return new Response(null, { status: 202 });
        }
        if (href === NEW) {
          targetFetches++;
          return new Response(
            JSON.stringify({
              id: NEW,
              type: "Person",
              inbox: `${NEW}/inbox`,
              alsoKnownAs: opts.aliases ?? [REMOTE],
            }),
            { headers: { "content-type": "application/activity+json" } },
          );
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;
      const headers = {
        [INTERNAL_HEADERS.config]: forwardedHeader(username),
      };
      const follow = (actor: string) =>
        state.storage.sql.exec(
          `INSERT INTO following (actor, state, added_at, inbox)
             VALUES (?, 'accepted', 0, ?)`,
          actor,
          `${actor}/inbox`,
        );

      try {
        // A first request lets the DO create its schema.
        await instance.fetch(new Request(`${iris.id}/__deliver`, { headers }));
        if (opts.follows ?? true) follow(REMOTE);
        if (opts.alsoFollowsTarget) follow(NEW);
        for (const id of opts.moveIds ?? [`${REMOTE}#moves/1`]) {
          await instance.fetch(
            new Request(iris.inbox, {
              method: "POST",
              headers: {
                ...headers,
                "content-type": "application/activity+json",
                [INTERNAL_HEADERS.signedActor]: REMOTE,
              },
              body: JSON.stringify({
                id,
                type: "Move",
                actor: REMOTE,
                object: REMOTE,
                target: NEW,
                ...opts.move,
              }),
            }),
          );
        }
        const queuedMoves = state.storage.sql
          .exec<{
            n: number;
          }>("SELECT COUNT(*) AS n FROM pending_accept WHERE kind = 'move'")
          .one().n;
        opts.beforeAlarm?.(state.storage.sql);
        await instance.fetch(new Request(`${iris.id}/__deliver`, { headers }));
        out = {
          following: state.storage.sql
            .exec<{ actor: string; state: string }>(
              "SELECT actor, state FROM following ORDER BY actor",
            )
            .toArray(),
          posts,
          queuedMoves,
          targetFetches,
        };
      } finally {
        globalThis.fetch = original;
      }
    });
    return out;
  }

  it("follows a verified target and unfollows the mover", async () => {
    const { following, posts } = await runMove({});

    expect(following).toEqual([{ actor: NEW, state: "pending" }]);
    const follow = posts.find((p) => p.url === `${NEW}/inbox`);
    expect(follow?.body).toMatchObject({ type: "Follow", object: NEW });
    const undo = posts.find((p) => p.url === `${REMOTE}/inbox`);
    expect(undo?.body).toMatchObject({
      type: "Undo",
      object: { type: "Follow", object: REMOTE },
    });
  });

  it("ignores a target that does not list the mover in alsoKnownAs", async () => {
    const { following, posts } = await runMove({
      aliases: ["https://elsewhere.example/users/mallory"],
    });
    expect(following).toEqual([{ actor: REMOTE, state: "accepted" }]);
    expect(posts).toEqual([]);
  });

  it("ignores a Move from an account this actor does not follow", async () => {
    const { following, posts } = await runMove({ follows: false });
    expect(following).toEqual([]);
    expect(posts).toEqual([]);
  });

  it("queues at most one move per mover, however many Moves arrive", async () => {
    const { following, queuedMoves, targetFetches } = await runMove({
      moveIds: [`${REMOTE}#moves/1`, `${REMOTE}#moves/2`],
    });
    expect(queuedMoves).toBe(1);
    expect(targetFetches).toBe(1);
    expect(following).toEqual([{ actor: NEW, state: "pending" }]);
  });

  it("cancels a queued move when the owner unfollows the mover first", async () => {
    const { following, posts, targetFetches } = await runMove({
      beforeAlarm: (sql) => {
        sql.exec("DELETE FROM following WHERE actor = ?", REMOTE);
      },
    });
    expect(targetFetches).toBe(0);
    expect(following).toEqual([]);
    expect(posts).toEqual([]);
  });

  it("only unfollows the mover when the target is already followed", async () => {
    const { following, posts } = await runMove({ alsoFollowsTarget: true });
    expect(following).toEqual([{ actor: NEW, state: "accepted" }]);
    expect(posts.map((p) => p.body.type)).toEqual(["Undo"]);
    expect(posts[0]?.url).toBe(`${REMOTE}/inbox`);
  });

  it.each([
    ["the mover itself", REMOTE],
    ["a private-network host", "https://127.0.0.1/users/alice"],
    ["a non-https IRI", "http://new.example/users/alice"],
  ])("ignores a Move whose target is %s", async (_label, target) => {
    const { following, posts, queuedMoves } = await runMove({
      move: { target },
    });
    expect(queuedMoves).toBe(0);
    expect(following).toEqual([{ actor: REMOTE, state: "accepted" }]);
    expect(posts).toEqual([]);
  });

  it("ignores a Move whose object is not the moving actor", async () => {
    const { following, posts } = await runMove({
      move: { object: "https://remote.example/users/carol" },
    });
    expect(following).toEqual([{ actor: REMOTE, state: "accepted" }]);
    expect(posts).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Owner Follow of an account that already moved (#645): Mastodon refuses it,
// so the alarm reads `movedTo` and follows the new address instead. The actor
// documents have the shape Mastodon's ActorSerializer emits (`movedTo` and
// `alsoKnownAs` as bare IRIs), with example hosts.
// ---------------------------------------------------------------------------

describe("owner Follow of a moved account", () => {
  const NEW = "https://new.example/users/alice";
  const THIRD = "https://third.example/users/alice";

  // These tests compare the full list of requests.
  beforeEach(clearActorAlarms);

  function mastodonActor(id: string, extra: Record<string, unknown> = {}) {
    const origin = new URL(id).origin;
    return {
      "@context": [
        "https://www.w3.org/ns/activitystreams",
        "https://w3id.org/security/v1",
        {
          alsoKnownAs: { "@id": "as:alsoKnownAs", "@type": "@id" },
          movedTo: { "@id": "as:movedTo", "@type": "@id" },
        },
      ],
      id,
      type: "Person",
      preferredUsername: "alice",
      inbox: `${id}/inbox`,
      outbox: `${id}/outbox`,
      endpoints: { sharedInbox: `${origin}/inbox` },
      ...extra,
    };
  }

  type Row = { actor: string; state: string };

  /** Publish the owner's Follow of REMOTE, then run the alarm while it is due. */
  async function runFollow(opts: {
    /** Extra properties on the old account's document. */
    old?: Record<string, unknown>;
    /** The new account's document properties, or `null` when unreachable. */
    target?: Record<string, unknown> | null;
    deliveryMaxAttempts?: number;
    /** Changes the stored state before the Follow is published. */
    seed?: (sql: SqlStorage, me: string) => void;
    /** Runs before the alarm reads the old account's document. */
    beforeAlarm?: (sql: SqlStorage) => void;
    /** Runs while the new account's document is being fetched. */
    duringTargetFetch?: (sql: SqlStorage) => void;
    /** Builds the old account's `movedTo` from this actor's IRI. */
    movedTo?: (me: string) => unknown;
    /** How many times the owner publishes the `Follow` (default: once). */
    follows?: number;
  }): Promise<{
    following: Row[];
    posts: { url: string; body: Record<string, unknown> }[];
    gets: string[];
    reasons: unknown[];
    pending: number;
    queued: { kind: string; actor: string; attempts: number }[];
    me: string;
  }> {
    const username = `bob-${crypto.randomUUID().slice(0, 8)}`;
    const iris = deriveIris(BASE, username);
    const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));
    let out!: Awaited<ReturnType<typeof runFollow>>;

    await runInDurableObject(stub, async (instance, state) => {
      const sql = state.storage.sql;
      const original = globalThis.fetch;
      const warn = console.warn;
      const reasons: unknown[] = [];
      const posts: { url: string; body: Record<string, unknown> }[] = [];
      const gets: string[] = [];
      const answer = (doc: unknown) =>
        new Response(JSON.stringify(doc), {
          headers: { "content-type": "application/activity+json" },
        });
      console.warn = (line: unknown) => {
        const entry = JSON.parse(String(line)) as Record<string, unknown>;
        if (entry.event === ActivityPubLogEvent.MoveRejected) {
          reasons.push(entry.reason);
        }
      };
      globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
        const href = typeof url === "string" ? url : url.toString();
        if (init?.method === "POST") {
          posts.push({
            url: href,
            body: JSON.parse(
              new TextDecoder().decode(init.body as ArrayBufferView),
            ) as Record<string, unknown>,
          });
          return new Response(null, { status: 202 });
        }
        gets.push(href);
        if (href === REMOTE) {
          return answer(
            mastodonActor(REMOTE, {
              movedTo: opts.movedTo ? opts.movedTo(iris.id) : NEW,
              ...opts.old,
            }),
          );
        }
        if (href === NEW && opts.target !== null) {
          opts.duringTargetFetch?.(sql);
          return answer(
            mastodonActor(NEW, { alsoKnownAs: [REMOTE], ...opts.target }),
          );
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;
      const headers = {
        [INTERNAL_HEADERS.config]: forwardedHeader(username, {
          deliveryMaxAttempts: opts.deliveryMaxAttempts,
        }),
      };
      // The alarm is recorded and run here only: a real one could otherwise
      // fire during a pass and process the same rows.
      let alarmAt = Infinity;
      const setAlarm = vi
        .spyOn(state.storage, "setAlarm")
        .mockImplementation(async (at) => {
          alarmAt = Number(at);
        });
      const runAlarm = async () => {
        alarmAt = Infinity;
        await instance.alarm();
      };

      try {
        // A first request lets the DO create its schema.
        await instance.fetch(new Request(`${iris.id}/__stats`, { headers }));
        opts.seed?.(sql, iris.id);
        for (let i = 0; i < (opts.follows ?? 1); i++) {
          const published = await instance.fetch(
            new Request(iris.outbox, {
              method: "POST",
              headers: {
                ...headers,
                "content-type": "application/activity+json",
                [INTERNAL_HEADERS.publish]: "1",
              },
              body: JSON.stringify({ type: "Follow", object: REMOTE }),
            }),
          );
          expect(published.status).toBe(201);
        }
        expect(alarmAt).toBeLessThanOrEqual(Date.now());
        opts.beforeAlarm?.(sql);
        for (let i = 0; i < 6 && alarmAt <= Date.now(); i++) await runAlarm();
        const queued = sql
          .exec<{
            kind: string;
            actor: string;
            attempts: number;
          }>("SELECT kind, actor, attempts FROM pending_accept")
          .toArray();
        out = {
          following: sql
            .exec<Row>("SELECT actor, state FROM following ORDER BY actor")
            .toArray(),
          posts,
          gets,
          reasons,
          pending: queued.length,
          queued,
          me: iris.id,
        };
      } finally {
        globalThis.fetch = original;
        console.warn = warn;
        setAlarm.mockRestore();
      }
    });
    return out;
  }

  /** The one `Follow` that went out, and that it went to the old address. */
  function expectOldFollowOnly(out: Awaited<ReturnType<typeof runFollow>>) {
    expect(out.following).toEqual([{ actor: REMOTE, state: "pending" }]);
    expect(out.posts).toHaveLength(1);
    expect(out.posts[0]).toMatchObject({
      url: "https://remote.example/inbox",
      body: { type: "Follow", actor: out.me, object: REMOTE },
    });
    expect(out.pending).toBe(0);
  }

  it("follows the new address and never sends the Follow to the old one", async () => {
    const { following, posts, reasons, pending, me } = await runFollow({});

    expect(following).toEqual([{ actor: NEW, state: "pending" }]);
    const follows = posts.filter((p) => p.body.type === "Follow");
    expect(follows).toHaveLength(1);
    expect(follows[0]).toMatchObject({
      url: "https://new.example/inbox",
      body: { actor: me, object: NEW },
    });
    expect(String(follows[0]?.body.id)).toContain(`${me}#follows/`);
    expect(reasons).toEqual([]);
    expect(pending).toBe(0);
  });

  it("reads a movedTo that embeds the new actor", async () => {
    const { following } = await runFollow({ movedTo: () => ({ id: NEW }) });
    expect(following).toEqual([{ actor: NEW, state: "pending" }]);
  });

  it("replaces an accepted follow of the old address and undoes it", async () => {
    const { following, posts } = await runFollow({
      seed: (sql) =>
        sql.exec(
          `INSERT INTO following (actor, state, added_at)
             VALUES (?, 'accepted', 0)`,
          REMOTE,
        ),
    });
    expect(following).toEqual([{ actor: NEW, state: "pending" }]);
    expect(posts.find((p) => p.body.type === "Undo")).toMatchObject({
      url: "https://remote.example/inbox",
      body: { object: { type: "Follow", object: REMOTE } },
    });
  });

  it("sends no second Follow when the new address is already followed", async () => {
    const { following, posts } = await runFollow({
      seed: (sql) =>
        sql.exec(
          `INSERT INTO following (actor, state, added_at, actor_type)
             VALUES (?, 'accepted', 0, 'Person')`,
          NEW,
        ),
    });
    expect(following).toEqual([{ actor: NEW, state: "accepted" }]);
    expect(posts.filter((p) => p.body.type === "Follow")).toEqual([]);
  });

  it("does not follow a new address that does not list the old one", async () => {
    const out = await runFollow({
      target: { alsoKnownAs: ["https://elsewhere.example/users/mallory"] },
    });
    expectOldFollowOnly(out);
    expect(out.reasons).toEqual(["alias_missing"]);
  });

  it("follows movedTo one time only", async () => {
    const out = await runFollow({ target: { movedTo: THIRD } });
    expectOldFollowOnly(out);
    expect(out.reasons).toEqual(["target_moved"]);
    expect(out.gets).toEqual([REMOTE, NEW]);
  });

  it("stops when two accounts name each other in movedTo", async () => {
    const out = await runFollow({
      old: { alsoKnownAs: [NEW] },
      target: { movedTo: REMOTE },
    });
    expectOldFollowOnly(out);
    expect(out.gets).toEqual([REMOTE, NEW]);
  });

  it.each([
    ["a private-network host", () => "https://127.0.0.1/users/alice"],
    ["a non-https IRI", () => "http://new.example/users/alice"],
    ["this actor", (me: string) => me],
  ])("does not follow a movedTo that is %s", async (_label, movedTo) => {
    const out = await runFollow({ movedTo });
    expectOldFollowOnly(out);
    expect(out.reasons).toEqual(["target_invalid"]);
    expect(out.gets).toEqual([REMOTE]);
  });

  it("does not follow a new address that the owner blocks", async () => {
    const out = await runFollow({
      seed: (sql) =>
        sql.exec("INSERT INTO blocked (actor, blocked_at) VALUES (?, 0)", NEW),
    });
    expectOldFollowOnly(out);
    expect(out.reasons).toEqual(["target_blocked"]);
  });

  it("sends the Follow to the old address when the new one stays unreachable", async () => {
    const out = await runFollow({ target: null, deliveryMaxAttempts: 1 });
    expectOldFollowOnly(out);
    expect(out.reasons).toEqual(["target_unreachable"]);
  });

  it("follows the new address once when the owner repeats the Follow", async () => {
    const { following, posts, pending } = await runFollow({ follows: 2 });
    expect(following).toEqual([{ actor: NEW, state: "pending" }]);
    expect(posts.filter((p) => p.body.type === "Follow")).toHaveLength(1);
    expect(pending).toBe(0);
  });

  it("retries an unreachable new address before it gives up", async () => {
    const out = await runFollow({ target: null });
    expect(out.following).toEqual([{ actor: REMOTE, state: "pending" }]);
    expect(out.posts).toEqual([]);
    expect(out.reasons).toEqual([]);
    // The `Follow` itself stays queued, so it still reads as one that waits.
    expect(out.queued).toMatchObject([
      { kind: "deliver", actor: REMOTE, attempts: 1 },
    ]);
  });

  it.each(["beforeAlarm", "duringTargetFetch"] as const)(
    "sends nothing when the owner unfollows first (%s)",
    async (when) => {
      const { following, posts, pending } = await runFollow({
        [when]: (sql: SqlStorage) => {
          sql.exec("DELETE FROM following WHERE actor = ?", REMOTE);
        },
      });
      expect(following).toEqual([]);
      expect(posts).toEqual([]);
      expect(pending).toBe(0);
    },
  );

  it("follows an account that has not moved as before", async () => {
    const out = await runFollow({ movedTo: () => undefined });
    expectOldFollowOnly(out);
    expect(out.gets).toEqual([REMOTE]);
    expect(out.reasons).toEqual([]);
  });
});

import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";

import {
  INTERNAL_HEADERS,
  deriveIris,
  type ActivityPubEnv,
  type ForwardedConfig,
} from "./config.js";
import { HOST_QUOTA_BYTES } from "./inbox-quota.js";
import {
  ApOutcome,
  OUTCOME_HEADER,
  ActivityPubLogEvent,
  METRICS_DRAIN_HEADER,
  METRICS_HEADER,
} from "./log.js";

/**
 * Branch-focused tests over the per-actor Durable Object ({@link
 * ActivityPubObject}), driving it directly with `runInDurableObject` and the
 * internal config header the front door would forward. These exercise the
 * malformed / partial / alternate-shape inbound paths — routing fallbacks, the
 * full inbox activity switch, the publish + collection seams, the SSRF-guarded
 * `resolveInbox`, and the delivery-queue drop / reschedule branches — that the
 * end-to-end `index.test.ts` happy paths leave uncovered.
 */

const testEnv = env as unknown as ActivityPubEnv;

const BASE = "https://social.example";
const REMOTE = "https://remote.example/users/alice";

const RSA = {
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256",
} as const;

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
  privateKeyPem = toPem(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
    "PRIVATE KEY",
  );
});

/** A fresh, isolated DO bound to a unique actor IRI. */
function freshUser() {
  const username = `obj-${crypto.randomUUID().slice(0, 8)}`;
  const iris = deriveIris(BASE, username);
  const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(iris.id));
  return { username, iris, stub };
}

type Stub = ReturnType<typeof freshUser>["stub"];

/** The forwarded-config header the front door sets, for direct DO calls. */
function cfgHeader(
  username: string,
  overrides: Partial<ForwardedConfig> = {},
): string {
  const iris = deriveIris(BASE, username);
  const config: ForwardedConfig = {
    iris,
    actorName: username,
    actorType: "Person",
    manuallyApprovesFollowers: false,
    manuallyApprovesJoins: false,
    verifyRelayedObjects: "tiered",
    moderators: [],
    pageSize: 50,
    deliveryMaxAttempts: 8,
    deliveryBaseDelayMs: 60_000,
    reportRetentionMs: 30 * 24 * 60 * 60 * 1000,
    keyId: iris.keyId,
    userAgent: "test-ua/1.0",
    ...overrides,
  };
  return JSON.stringify(config);
}

/** Swap the global `fetch` for the body of a callback, restoring it after. */
async function withFetch<T>(
  impl: (url: string | URL, init?: RequestInit) => Promise<Response>,
  body: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = impl as unknown as typeof fetch;
  try {
    return await body();
  } finally {
    globalThis.fetch = original;
  }
}

// ---------------------------------------------------------------------------
// Routing fallbacks
// ---------------------------------------------------------------------------

describe("routing", () => {
  it("500s when the internal config header is missing", async () => {
    const { iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(new Request(iris.id));
      expect(res.status).toBe(500);
      expect(await res.text()).toContain("missing internal config");
    });
  });

  it("serves the following collection head and a page", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO following (actor, state, added_at) VALUES (?, 'accepted', ?), (?, 'accepted', ?)`,
        `${REMOTE}/1`,
        1,
        `${REMOTE}/2`,
        2,
      );
      const head = await instance.fetch(
        new Request(iris.following, {
          headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
        }),
      );
      const headDoc = (await head.json()) as Record<string, unknown>;
      expect(headDoc.type).toBe("OrderedCollection");
      expect(headDoc.totalItems).toBe(2);

      const page = await instance.fetch(
        new Request(`${iris.following}?page=1`, {
          headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
        }),
      );
      const pageDoc = (await page.json()) as Record<string, unknown>;
      expect(pageDoc.type).toBe("OrderedCollectionPage");
      expect(pageDoc.orderedItems).toEqual([`${REMOTE}/2`, `${REMOTE}/1`]);
    });
  });

  it("treats a non-numeric page parameter as page 1", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        new Request(`${iris.followers}?page=not-a-number`, {
          headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
        }),
      );
      const doc = (await res.json()) as Record<string, unknown>;
      expect(doc.id).toBe(`${iris.followers}?page=1`);
    });
  });

  it("405s a GET to the inbox and 404s an unknown path", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const inbox = await instance.fetch(
        new Request(iris.inbox, {
          headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
        }),
      );
      expect(inbox.status).toBe(405);

      const unknown = await instance.fetch(
        new Request(`${iris.id}/does-not-exist`, {
          headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
        }),
      );
      expect(unknown.status).toBe(404);
    });
  });
});

// ---------------------------------------------------------------------------
// Inbox activity handling
// ---------------------------------------------------------------------------

/** The actor that `body` names, or {@link REMOTE} when it names none. */
function signerOf(body: string): string {
  try {
    return (JSON.parse(body) as { actor?: string }).actor ?? REMOTE;
  } catch {
    return REMOTE;
  }
}

/** What a peer sends, with the signature of the actor that `body` names. */
function inboxRequest(
  username: string,
  body: string,
  signer = signerOf(body),
): Request {
  const iris = deriveIris(BASE, username);
  return new Request(iris.inbox, {
    method: "POST",
    headers: {
      "content-type": "application/activity+json",
      [INTERNAL_HEADERS.config]: cfgHeader(username),
      [INTERNAL_HEADERS.signedActor]: signer,
    },
    body,
  });
}

describe("inbox handling", () => {
  it("400s on malformed JSON and on a non-object body", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const bad = await instance.fetch(inboxRequest(username, "{not json"));
      expect(bad.status).toBe(400);
      const scalar = await instance.fetch(inboxRequest(username, "123"));
      expect(scalar.status).toBe(400);
    });
  });

  it("accepts an activity with a non-string type as Unknown", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        inboxRequest(username, JSON.stringify({ type: 5, actor: REMOTE })),
      );
      expect(res.status).toBe(202);
      expect(res.headers.get("x-ap-outcome-activity")).toBe("Unknown");
    });
  });

  it("stores Create/Like activities, with or without an id", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const withId = await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify({
            id: "https://remote.example/c/1",
            type: "Create",
            actor: REMOTE,
            object: { type: "Note", content: "hi" },
          }),
        ),
      );
      expect(withId.status).toBe(202);

      const noId = await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify({ type: "Like", actor: REMOTE, object: "x" }),
        ),
      );
      expect(noId.status).toBe(202);

      const n = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM inbox`)
        .one().n;
      expect(n).toBe(2);
    });
  });

  it("marks a following row accepted on Accept; refuses an Accept with no actor", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO following (actor, state, added_at) VALUES (?, 'pending', ?)`,
        REMOTE,
        1,
      );
      await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify({ type: "Accept", actor: REMOTE }),
        ),
      );
      const state1 = state.storage.sql
        .exec<{
          state: string;
        }>(`SELECT state FROM following WHERE actor = ?`, REMOTE)
        .one().state;
      expect(state1).toBe("accepted");

      // No actor: refused.
      const res = await instance.fetch(
        inboxRequest(username, JSON.stringify({ type: "Accept" })),
      );
      expect(res.status).toBe(403);
    });
  });

  it("drops a follower on Delete of its actor; ignores a Delete with no object", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, NULL, ?)`,
        REMOTE,
        1,
      );
      await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify({ type: "Delete", actor: REMOTE, object: REMOTE }),
        ),
      );
      const remaining = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM followers`)
        .one().n;
      expect(remaining).toBe(0);

      const res = await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify({ type: "Delete", actor: REMOTE }),
        ),
      );
      expect(res.status).toBe(202);
    });
  });

  it("does not drop a follower on another actor's Delete naming it", async () => {
    // A signed peer must not unfollow someone else by naming that follower as
    // the object of its own `Delete`.
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, NULL, ?)`,
        REMOTE,
        1,
      );
      const res = await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify({
            type: "Delete",
            actor: "https://evil.example/users/mallory",
            object: REMOTE,
          }),
        ),
      );
      expect(res.status).toBe(202);
      const remaining = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM followers`)
        .one().n;
      expect(remaining).toBe(1);
    });
  });

  it("refuses an Undo carrying an embedded Follow with no actor", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify({ type: "Undo", object: { type: "Follow" } }),
        ),
      );
      expect(res.status).toBe(403);
    });
  });

  it("removes the following row on a Reject of our Follow", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO following (actor, state, added_at) VALUES (?, 'pending', ?)`,
        REMOTE,
        1,
      );
      const res = await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify({
            id: "https://remote.example/r/1",
            type: "Reject",
            actor: REMOTE,
            object: {
              type: "Follow",
              actor: `${BASE}/users/${username}`,
              object: REMOTE,
            },
          }),
        ),
      );
      expect(res.status).toBe(202);
      const remaining = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM following`)
        .one().n;
      expect(remaining).toBe(0);
    });
  });

  it("ignores a Reject whose object is not a Follow", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO following (actor, state, added_at) VALUES (?, 'accepted', ?)`,
        REMOTE,
        1,
      );
      await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify({
            id: "https://remote.example/r/2",
            type: "Reject",
            actor: REMOTE,
            object: { type: "Like", object: "x" },
          }),
        ),
      );
      const remaining = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM following`)
        .one().n;
      expect(remaining).toBe(1);
    });
  });

  it("forwards a reply to a published post to followers (§7.1.2)", async () => {
    const { username, iris, stub } = freshUser();
    const post = `${iris.outbox}/1/object`;
    const reply = (n: number, target: string) =>
      JSON.stringify({
        id: `https://remote.example/c/${n}`,
        type: "Create",
        actor: REMOTE,
        to: [iris.followers],
        object: {
          id: `https://remote.example/notes/${n}`,
          type: "Note",
          content: "nice post",
          inReplyTo: target,
        },
      });
    await runInDurableObject(stub, async (instance, state) => {
      const { sql } = state.storage;
      vi.spyOn(state.storage, "setAlarm").mockResolvedValue();
      // The two accounts on one server share an inbox.
      for (const [name, inbox] of [
        ["a", "https://one.example/inbox"],
        ["b", "https://one.example/inbox"],
        ["c", "https://two.example/inbox"],
      ]) {
        sql.exec(
          `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, 1)`,
          `https://remote.example/${name}`,
          inbox!,
        );
      }
      sql.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, 1)`,
        `${iris.outbox}/1`,
        JSON.stringify({ type: "Create", object: { id: post } }),
      );
      // The account itself, and a post that is not there, start nothing.
      for (const [n, target] of [
        iris.id,
        `${iris.outbox}/2/object`,
      ].entries()) {
        await instance.fetch(inboxRequest(username, reply(n, target)));
      }
      expect(counts(state, "delivery")).toBe(0);

      await instance.fetch(inboxRequest(username, reply(5, post)));
      // Each delivery refers to the stored reply, and holds no copy of it.
      expect(
        sql
          .exec(`SELECT inbox, json, inbox_seq > 0 AS refers FROM delivery`)
          .toArray(),
      ).toEqual([
        { inbox: "https://one.example/inbox", json: "", refers: 1 },
        { inbox: "https://two.example/inbox", json: "", refers: 1 },
      ]);
      seedDelivery(state, "https://three.example/inbox");
      const sent: [string, string][] = [];
      await withFetch(
        async (input, init) => {
          sent.push([
            new URL(String(input)).host,
            await new Response(init?.body).text(),
          ]);
          return new Response(null, { status: 202 });
        },
        () => instance.fetch(deliverRequest(username, { privateKeyPem })),
      );
      // The owner's own activity goes first.
      expect(sent.map(([host]) => host)).toEqual([
        "three.example",
        "one.example",
        "two.example",
      ]);
      expect(sent.slice(1).map(([, body]) => body)).toEqual([
        reply(5, post),
        reply(5, post),
      ]);
    });
  });

  it("asks a server that sends too much to wait, but not a followed account", async () => {
    const { username, stub } = freshUser();
    const like = (n: number) =>
      inboxRequest(
        username,
        JSON.stringify({
          id: `https://remote.example/likes/${n}`,
          type: "Like",
          actor: REMOTE,
          object: "https://example.example/post/1",
        }),
      );
    await runInDurableObject(stub, async (instance, state) => {
      const { sql } = state.storage;
      expect((await instance.fetch(like(1))).status).toBe(202);
      sql.exec(`UPDATE inbox_quota SET bytes = ?`, HOST_QUOTA_BYTES);
      const refused = await instance.fetch(like(2));
      expect(refused.status).toBe(429);
      expect(refused.headers.get("retry-after")).toBe("3600");
      expect(counts(state, "inbox")).toBe(1);

      sql.exec(
        `INSERT INTO following (actor, state, added_at) VALUES (?, 'accepted', 1)`,
        REMOTE,
      );
      // The refused activity was not recorded, so it can come again.
      expect((await instance.fetch(like(2))).status).toBe(202);
      expect(counts(state, "inbox")).toBe(2);
    });
  });

  it("does not forward a reply that references no local object (§7.1.2)", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        REMOTE,
        `${REMOTE}/inbox`,
        1,
      );
      const res = await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify({
            id: "https://remote.example/c/reply-2",
            type: "Create",
            actor: REMOTE,
            to: [iris.followers],
            object: {
              id: "https://remote.example/notes/reply-2",
              type: "Note",
              content: "elsewhere",
              inReplyTo: "https://other.example/notes/999",
            },
          }),
        ),
      );
      expect(res.status).toBe(202);
      const queued = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delivery`)
        .one().n;
      expect(queued).toBe(0);
    });
  });

  it("stores an inbound Flag (report) without forwarding it, even when addressed to followers (#489)", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        REMOTE,
        `${REMOTE}/inbox`,
        1,
      );
      const res = await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify({
            id: "https://remote.example/flags/1",
            type: "Flag",
            actor: REMOTE,
            object: [iris.id, "https://remote.example/notes/1"],
            content: "spam",
            to: [iris.followers],
          }),
        ),
      );
      expect(res.status).toBe(202);
      const row = state.storage.sql
        .exec<{ type: string | null; resolved_at: number | null }>(
          `SELECT type, resolved_at FROM inbox WHERE id = ?`,
          "https://remote.example/flags/1",
        )
        .one();
      expect(row.type).toBe("Flag");
      expect(row.resolved_at).toBeNull();
      // Reports are private: never forwarded, even though `to` names followers
      // (unlike a `Create`/`Like`/`Announce` addressed the same way).
      expect(counts(state, "delivery")).toBe(0);
    });
  });

  it("records the top-level activity type on every stored inbox row, not only Flag (#489)", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify({
            id: "https://remote.example/likes/1",
            type: "Like",
            actor: REMOTE,
            object: "https://example.example/post/1",
          }),
        ),
      );
      expect(res.status).toBe(202);
      const row = state.storage.sql
        .exec<{ type: string | null }>(
          `SELECT type FROM inbox WHERE id = ?`,
          "https://remote.example/likes/1",
        )
        .one();
      expect(row.type).toBe("Like");
    });
  });

  it("ignores a Follow that targets a different actor", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify({
            id: "https://remote.example/f/mis",
            type: "Follow",
            actor: REMOTE,
            object: "https://other.example/users/someone",
          }),
        ),
      );
      expect(res.status).toBe(202);
      const n = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM followers`)
        .one().n;
      expect(n).toBe(0);
    });
  });
});

// ---------------------------------------------------------------------------
// resolveInbox (auto-accept path) — SSRF guard + remote-doc shapes
// ---------------------------------------------------------------------------

/** Auto-accept a Follow from `follower`, with `fetch` stubbed for the lookup. */
async function followWith(
  stub: Stub,
  username: string,
  follower: string,
  fetchImpl: (url: string | URL, init?: RequestInit) => Promise<Response>,
  keyed = true,
): Promise<{ status: number; deliveries: number }> {
  const iris = deriveIris(BASE, username);
  const overrides = keyed ? { privateKeyPem } : {};
  return runInDurableObject(stub, async (instance, state) =>
    withFetch(fetchImpl, async () => {
      const res = await instance.fetch(
        new Request(iris.inbox, {
          method: "POST",
          headers: {
            "content-type": "application/activity+json",
            [INTERNAL_HEADERS.config]: cfgHeader(username, overrides),
            [INTERNAL_HEADERS.signedActor]: follower,
          },
          body: JSON.stringify({
            id: `https://remote.example/f/${crypto.randomUUID()}`,
            type: "Follow",
            actor: follower,
            object: iris.id,
          }),
        }),
      );
      // Inbox resolution is alarm-driven (not inline); drive it explicitly so
      // these branch tests can inspect the resulting queue state.
      await instance.fetch(
        new Request(`${iris.id}/__resolve`, {
          headers: {
            [INTERNAL_HEADERS.config]: cfgHeader(username, overrides),
          },
        }),
      );
      const deliveries = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delivery`)
        .one().n;
      return { status: res.status, deliveries };
    }),
  );
}

describe("Follow inbox resolution stays off the inbound critical path (#220)", () => {
  it("202s a Follow without ever fetching the actor document inline", async () => {
    const { username, iris, stub } = freshUser();
    let lookups = 0;
    await runInDurableObject(stub, async (instance, state) =>
      withFetch(
        async () => {
          lookups += 1;
          throw new Error("the inbound POST must not reach outbound fetch");
        },
        async () => {
          const res = await instance.fetch(
            new Request(iris.inbox, {
              method: "POST",
              headers: {
                "content-type": "application/activity+json",
                [INTERNAL_HEADERS.signedActor]: REMOTE,
                [INTERNAL_HEADERS.config]: cfgHeader(username, {
                  privateKeyPem,
                }),
              },
              body: JSON.stringify({
                id: `https://remote.example/f/${crypto.randomUUID()}`,
                type: "Follow",
                actor: REMOTE,
                object: iris.id,
              }),
            }),
          );
          expect(res.status).toBe(202);
          expect(lookups).toBe(0);

          // The follower is recorded with its inbox still unresolved, and the
          // resolution is queued (not attempted) until the alarm-driven pass.
          const follower = state.storage.sql
            .exec<{
              inbox: string | null;
            }>(`SELECT inbox FROM followers WHERE actor = ?`, REMOTE)
            .one();
          expect(follower.inbox).toBeNull();
          const pending = state.storage.sql
            .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM pending_accept`)
            .one().n;
          expect(pending).toBe(1);
          expect(lookups).toBe(0);
        },
      ),
    );
  });
});

describe("auto-Accept skips a retracted Follow/Join before resolving (#220)", () => {
  it("drops a pending Accept for a follower who Undo'd before the alarm ran, without an inbox lookup", async () => {
    const { username, iris, stub } = freshUser();
    let lookups = 0;
    await runInDurableObject(stub, async (instance, state) =>
      withFetch(
        async () => {
          lookups += 1;
          throw new Error("must not resolve the inbox of a retracted Follow");
        },
        async () => {
          await instance.fetch(
            inboxRequest(
              username,
              JSON.stringify({
                id: "https://remote.example/f/1",
                type: "Follow",
                actor: REMOTE,
                object: iris.id,
              }),
            ),
          );
          // The follower unfollows before the alarm resolves their inbox.
          await instance.fetch(
            inboxRequest(
              username,
              JSON.stringify({
                id: "https://remote.example/u/1",
                type: "Undo",
                actor: REMOTE,
                object: {
                  type: "Follow",
                  actor: REMOTE,
                  object: iris.id,
                },
              }),
            ),
          );

          const res = await instance.fetch(
            new Request(`${iris.id}/__resolve`, {
              headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
            }),
          );
          expect(res.status).toBe(200);
          expect(lookups).toBe(0);

          const pending = state.storage.sql
            .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM pending_accept`)
            .one().n;
          expect(pending).toBe(0);
          const queued = state.storage.sql
            .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delivery`)
            .one().n;
          expect(queued).toBe(0);
        },
      ),
    );
  });

  it("drops a pending Accept for a participant who Left before the alarm ran, without an inbox lookup", async () => {
    const { username, iris, stub } = freshUser();
    const event = `${iris.id}/events/picnic`;
    let lookups = 0;
    await runInDurableObject(stub, async (instance, state) =>
      withFetch(
        async () => {
          lookups += 1;
          throw new Error("must not resolve the inbox of a retracted Join");
        },
        async () => {
          await instance.fetch(
            inboxRequest(
              username,
              JSON.stringify({
                id: "https://remote.example/j/1",
                type: "Join",
                actor: REMOTE,
                object: event,
              }),
            ),
          );
          // The participant leaves before the alarm resolves their inbox.
          await instance.fetch(
            inboxRequest(
              username,
              JSON.stringify({
                id: "https://remote.example/l/1",
                type: "Leave",
                actor: REMOTE,
                object: event,
              }),
            ),
          );

          const res = await instance.fetch(
            new Request(`${iris.id}/__resolve`, {
              headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
            }),
          );
          expect(res.status).toBe(200);
          expect(lookups).toBe(0);

          const pending = state.storage.sql
            .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM pending_accept`)
            .one().n;
          expect(pending).toBe(0);
        },
      ),
    );
  });
});

describe("auto-accept resolveInbox", () => {
  it("ignores a follower whose actor IRI is an unsafe target", async () => {
    const { username, stub } = freshUser();
    const out = await followWith(
      stub,
      username,
      "https://localhost/users/x",
      async () => new Response(null, { status: 500 }),
    );
    expect(out.status).toBe(202);
    expect(out.deliveries).toBe(0);
  });

  it("gives up when the actor lookup throws", async () => {
    const { username, stub } = freshUser();
    const out = await followWith(stub, username, REMOTE, async () => {
      throw new Error("network down");
    });
    expect(out.deliveries).toBe(0);
  });

  it("gives up when the actor lookup is not ok", async () => {
    const { username, stub } = freshUser();
    const out = await followWith(
      stub,
      username,
      REMOTE,
      async () => new Response("nope", { status: 404 }),
    );
    expect(out.deliveries).toBe(0);
  });

  it("gives up when the actor document is not valid JSON", async () => {
    const { username, stub } = freshUser();
    const out = await followWith(
      stub,
      username,
      REMOTE,
      async () => new Response("<<<not json>>>", { status: 200 }),
    );
    expect(out.deliveries).toBe(0);
  });

  it("gives up on an oversized actor document instead of buffering it (lying content-length)", async () => {
    const { username, stub } = freshUser();
    const out = await followWith(
      stub,
      username,
      REMOTE,
      async () =>
        // Body itself is small and would otherwise parse fine — the lying
        // Content-Length must reject it up front via readBodyCapped, the
        // same way `packages/safe-fetch/src/body.test.ts` exercises the cap.
        new Response(JSON.stringify({ id: REMOTE, inbox: `${REMOTE}/inbox` }), {
          status: 200,
          headers: {
            // Mirrors object.ts's ACTOR_PROFILE_MAX_BODY_BYTES (128 KiB).
            "content-length": String(128 * 1024 + 1024),
          },
        }),
    );
    expect(out.deliveries).toBe(0);
  });

  it("gives up when the actor document is a non-object", async () => {
    const { username, stub } = freshUser();
    const out = await followWith(
      stub,
      username,
      REMOTE,
      async () => new Response("42", { status: 200 }),
    );
    expect(out.deliveries).toBe(0);
  });

  it("gives up when the actor document advertises no inbox", async () => {
    const { username, stub } = freshUser();
    const out = await followWith(
      stub,
      username,
      REMOTE,
      async () => new Response(JSON.stringify({ id: REMOTE }), { status: 200 }),
    );
    expect(out.deliveries).toBe(0);
  });

  it("prefers a shared inbox from endpoints and enqueues the Accept", async () => {
    const { username, stub } = freshUser();
    const out = await followWith(stub, username, REMOTE, async (url) => {
      const href = typeof url === "string" ? url : url.toString();
      if (href === REMOTE) {
        return new Response(
          JSON.stringify({
            id: REMOTE,
            inbox: `${REMOTE}/inbox`,
            endpoints: { sharedInbox: "https://remote.example/inbox" },
          }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 202 });
    });
    expect(out.status).toBe(202);
    expect(out.deliveries).toBe(1);
  });

  it("signs the actor lookup as this actor when keys are provisioned, and only then", async () => {
    const actorDoc = () =>
      new Response(JSON.stringify({ id: REMOTE, inbox: `${REMOTE}/inbox` }), {
        status: 200,
      });
    for (const keyed of [true, false]) {
      const { username, iris, stub } = freshUser();
      const lookups: Headers[] = [];
      await followWith(
        stub,
        username,
        REMOTE,
        async (url, init) => {
          if (String(url) === REMOTE) lookups.push(new Headers(init?.headers));
          return actorDoc();
        },
        keyed,
      );
      expect(lookups).toHaveLength(1);
      if (keyed) {
        expect(lookups[0]?.get("signature")).toContain(`keyId="${iris.keyId}"`);
        expect(lookups[0]?.get("signature")).toContain(
          'headers="(request-target) host date"',
        );
        expect(lookups[0]?.has("date")).toBe(true);
      } else {
        expect(lookups[0]?.has("signature")).toBe(false);
      }
      expect(lookups[0]?.get("accept")).toBe("application/activity+json");
    }
  });
});

// ---------------------------------------------------------------------------
// Publish (owner C2S seam)
// ---------------------------------------------------------------------------

/** A POST to the outbox, optionally flagged as an owner publish. */
function outboxRequest(
  username: string,
  body: string,
  publish: boolean,
  skipDelivery = false,
): Request {
  const iris = deriveIris(BASE, username);
  const headers: Record<string, string> = {
    "content-type": "application/activity+json",
    [INTERNAL_HEADERS.config]: cfgHeader(username),
  };
  if (publish) headers[INTERNAL_HEADERS.publish] = "1";
  if (skipDelivery) headers[INTERNAL_HEADERS.skipDelivery] = "1";
  return new Request(iris.outbox, { method: "POST", headers, body });
}

describe("publish endpoint", () => {
  it("403s when the publish header is not set", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(outboxRequest(username, "{}", false));
      expect(res.status).toBe(403);
    });
  });

  it("400s an owner publish with malformed JSON", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(outboxRequest(username, "{bad", true));
      expect(res.status).toBe(400);
    });
  });

  it("publishes a pre-wrapped activity unchanged at the top level", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Announce",
            object: "https://remote.example/notes/1",
          }),
          true,
        ),
      );
      expect(res.status).toBe(201);
      const activity = (await res.json()) as Record<string, unknown>;
      expect(activity.type).toBe("Announce");
      // The server mints the activity id under our outbox IRI space.
      expect(String(activity.id).startsWith(iris.outbox)).toBe(true);
    });
  });

  it("passes Accept through as a real activity, not wrapped in a Create", async () => {
    // `Remove` was covered here too until #473 gave it real Group-moderation
    // semantics in #publish (a Person-actor Remove now 400s instead of
    // passing through raw) — see "owner Remove: Group moderation (#473)"
    // for its current, superseding coverage.
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const acceptRes = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Accept", object: REMOTE }),
          true,
        ),
      );
      const accept = (await acceptRes.json()) as Record<string, unknown>;
      expect(accept.type).toBe("Accept");
      expect(accept.actor).toBe(iris.id);
    });
  });

  it("Ignore(Flag): resolves an open report, drops it from /reports, and is never delivered or stored to the outbox (#489)", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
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

      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Ignore",
            object: "https://remote.example/flags/1",
          }),
          true,
        ),
      );
      expect(res.status).toBe(202);
      const body = (await res.json()) as { type: string; object: string };
      // Passed through as a real activity, not wrapped in a synthetic Create
      // (a regression here would show up as body.type === "Create").
      expect(body.type).toBe("Ignore");
      expect(body.object).toBe("https://remote.example/flags/1");

      const row = state.storage.sql
        .exec<{ resolved_at: number | null }>(
          `SELECT resolved_at FROM inbox WHERE id = ?`,
          "https://remote.example/flags/1",
        )
        .one();
      expect(row.resolved_at).not.toBeNull();

      expect(counts(state, "outbox")).toBe(0);
      expect(counts(state, "delivery")).toBe(0);

      const owner = {
        [INTERNAL_HEADERS.config]: cfgHeader(username),
        [INTERNAL_HEADERS.publish]: "1",
      };
      const listed = await instance.fetch(
        new Request(`${iris.id}/reports`, { headers: owner }),
      );
      const listBody = (await listed.json()) as { total: number };
      expect(listBody.total).toBe(0);
    });
  });

  it("Ignore(Flag) on an unknown or already-resolved id is a silent no-op (#489)", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Ignore",
            object: "https://remote.example/flags/does-not-exist",
          }),
          true,
        ),
      );
      expect(res.status).toBe(202);
      // Nothing was ever stored for this id -- confirms the UPDATE affected
      // zero rows without creating one or raising an error.
      expect(counts(state, "inbox")).toBe(0);
    });
  });

  it("Ignore(Flag) schedules the resolved report for a later hard-delete instead of deleting it immediately (#502)", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO inbox (id, json, received_at, type) VALUES (?, ?, ?, ?)`,
        "https://remote.example/flags/1",
        JSON.stringify({
          id: "https://remote.example/flags/1",
          type: "Flag",
          actor: REMOTE,
          object: "https://social.example",
        }),
        1,
        "Flag",
      );

      const before = Date.now();
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Ignore",
            object: "https://remote.example/flags/1",
          }),
          true,
        ),
      );
      expect(res.status).toBe(202);

      // Resolved, but not swept away -- the row is still readable for a
      // post-resolution audit until the retention window elapses.
      expect(counts(state, "inbox")).toBe(1);

      const prune = state.storage.sql
        .exec<{
          id: string;
          next_at: number;
        }>(`SELECT id, next_at FROM report_prune`)
        .one();
      expect(prune.id).toBe("https://remote.example/flags/1");
      // Default retention is 30 days out from resolution.
      expect(prune.next_at).toBeGreaterThanOrEqual(
        before + 30 * 24 * 60 * 60 * 1000,
      );
    });
  });

  it("the alarm hard-deletes a resolved report once its retention window has elapsed (#502)", async () => {
    const { stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO inbox (id, json, received_at, type, resolved_at) VALUES (?, ?, ?, ?, ?)`,
        "https://remote.example/flags/1",
        JSON.stringify({ id: "https://remote.example/flags/1", type: "Flag" }),
        1,
        "Flag",
        1,
      );
      state.storage.sql.exec(
        `INSERT INTO report_prune (id, next_at) VALUES (?, ?)`,
        "https://remote.example/flags/1",
        1,
      );

      await instance.alarm();

      expect(counts(state, "inbox")).toBe(0);
      expect(counts(state, "report_prune")).toBe(0);
    });
  });

  it("the alarm leaves a resolved report alone before its retention window elapses (#502)", async () => {
    const { stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO inbox (id, json, received_at, type, resolved_at) VALUES (?, ?, ?, ?, ?)`,
        "https://remote.example/flags/1",
        JSON.stringify({ id: "https://remote.example/flags/1", type: "Flag" }),
        1,
        "Flag",
        1,
      );
      state.storage.sql.exec(
        `INSERT INTO report_prune (id, next_at) VALUES (?, ?)`,
        "https://remote.example/flags/1",
        Date.now() + 60 * 60 * 1000,
      );

      await instance.alarm();

      expect(counts(state, "inbox")).toBe(1);
      expect(counts(state, "report_prune")).toBe(1);
    });
  });

  it("honors a configured retention window end to end (#502)", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO inbox (id, json, received_at, type) VALUES (?, ?, ?, ?)`,
        "https://remote.example/flags/1",
        JSON.stringify({
          id: "https://remote.example/flags/1",
          type: "Flag",
          actor: REMOTE,
          object: "https://social.example",
        }),
        1,
        "Flag",
      );

      const headers: Record<string, string> = {
        "content-type": "application/activity+json",
        [INTERNAL_HEADERS.config]: cfgHeader(username, {
          reportRetentionMs: 0,
        }),
        [INTERNAL_HEADERS.publish]: "1",
      };
      const iris = deriveIris(BASE, username);
      const res = await instance.fetch(
        new Request(iris.outbox, {
          method: "POST",
          headers,
          body: JSON.stringify({
            type: "Ignore",
            object: "https://remote.example/flags/1",
          }),
        }),
      );
      expect(res.status).toBe(202);

      // A zero retention window means the row is already due -- the very
      // next alarm sweep hard-deletes it.
      await instance.alarm();
      expect(counts(state, "inbox")).toBe(0);
    });
  });

  it("mints a server id for an owner activity, ignoring a client-supplied id", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            id: "https://attacker.example/act/forged",
            type: "Announce",
            object: "https://remote.example/notes/1",
          }),
          true,
        ),
      );
      expect(res.status).toBe(201);
      const activity = (await res.json()) as Record<string, unknown>;
      // §6/§3.1: the server overwrites the client id, and the Location header
      // reflects the minted id.
      expect(activity.id).not.toBe("https://attacker.example/act/forged");
      expect(String(activity.id).startsWith(iris.outbox)).toBe(true);
      expect(res.headers.get("location")).toBe(activity.id);
    });
  });

  it("assigns an id to an activity that omits one", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Create", object: { type: "Note" } }),
          true,
        ),
      );
      expect(res.status).toBe(201);
      const activity = (await res.json()) as Record<string, unknown>;
      expect(String(activity.id).startsWith(iris.outbox)).toBe(true);
    });
  });

  it("fans a published Note out to followers with a known inbox", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        REMOTE,
        `${REMOTE}/inbox`,
        1,
      );
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            id: "https://social.example/notes/own-id",
            type: "Note",
            content: "hello",
          }),
          true,
        ),
      );
      expect(res.status).toBe(201);
      const activity = (await res.json()) as Record<string, unknown>;
      expect(activity.type).toBe("Create");
      // The bare object kept its supplied id.
      expect((activity.object as Record<string, unknown>).id).toBe(
        "https://social.example/notes/own-id",
      );
      const queued = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delivery`)
        .one().n;
      expect(queued).toBe(1);
    });
  });

  it("preserves a caller-supplied published timestamp on a bare object", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Note",
            content: "old post",
            published: "2019-03-01T12:00:00.000Z",
          }),
          true,
        ),
      );
      expect(res.status).toBe(201);
      const activity = (await res.json()) as Record<string, unknown>;
      expect(activity.published).toBe("2019-03-01T12:00:00.000Z");
      const object = activity.object as Record<string, unknown>;
      expect(object.published).toBe("2019-03-01T12:00:00.000Z");
      const row = state.storage.sql
        .exec<{ published_at: number }>(
          `SELECT published_at FROM outbox WHERE id = ?`,
          activity.id,
        )
        .one();
      expect(row.published_at).toBe(Date.parse("2019-03-01T12:00:00.000Z"));
    });
  });

  it("preserves a caller-supplied published timestamp on a pre-wrapped activity", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Announce",
            object: "https://remote.example/notes/1",
            published: "2018-01-01T00:00:00.000Z",
          }),
          true,
        ),
      );
      expect(res.status).toBe(201);
      const activity = (await res.json()) as Record<string, unknown>;
      expect(activity.published).toBe("2018-01-01T00:00:00.000Z");
    });
  });

  it("400s an unparseable published timestamp", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Note", content: "x", published: "nope" }),
          true,
        ),
      );
      expect(res.status).toBe(400);
    });
  });

  it("skipDelivery inserts into the outbox without fan-out or arming the alarm", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        REMOTE,
        `${REMOTE}/inbox`,
        1,
      );
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Note", content: "backfilled" }),
          true,
          true,
        ),
      );
      expect(res.status).toBe(201);
      const outboxCount = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM outbox`)
        .one().n;
      expect(outboxCount).toBe(1);
      const deliveryCount = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delivery`)
        .one().n;
      expect(deliveryCount).toBe(0);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("skipDelivery on a Follow does not record a relationship or queue delivery", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Follow", object: REMOTE }),
          true,
          true,
        ),
      );
      expect(res.status).toBe(201);
      const followingCount = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM following`)
        .one().n;
      expect(followingCount).toBe(0);
      const pendingCount = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM pending_accept`)
        .one().n;
      expect(pendingCount).toBe(0);
    });
  });
});

// ---------------------------------------------------------------------------
// Shaped post publish (`POST <actor>/publish`, fediverse interop phase 1 #274)
// ---------------------------------------------------------------------------

/** A POST to the shaped-post publish endpoint. */
function publishRequest(
  username: string,
  body: string,
  publish = true,
  skipDelivery = false,
): Request {
  const iris = deriveIris(BASE, username);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    [INTERNAL_HEADERS.config]: cfgHeader(username),
  };
  if (publish) headers[INTERNAL_HEADERS.publish] = "1";
  if (skipDelivery) headers[INTERNAL_HEADERS.skipDelivery] = "1";
  return new Request(`${iris.id}/publish`, { method: "POST", headers, body });
}

describe("shaped post publish endpoint", () => {
  it("403s when the publish header is not set", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        publishRequest(
          username,
          JSON.stringify({ kind: "note", content: "x" }),
          false,
        ),
      );
      expect(res.status).toBe(403);
    });
  });

  it("405s a non-POST", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        new Request(`${iris.id}/publish`, {
          headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
        }),
      );
      expect(res.status).toBe(405);
    });
  });

  it("400s malformed JSON and invalid PostInput with a precise reason", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      expect(
        (await instance.fetch(publishRequest(username, "{bad"))).status,
      ).toBe(400);
      const res = await instance.fetch(
        publishRequest(
          username,
          JSON.stringify({ kind: "page", content: "b" }),
        ),
      );
      expect(res.status).toBe(400);
      expect(await res.text()).toMatch(/`name`/);
    });
  });

  it("publishes a media note: minted ids, outbox row, follower fan-out", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        REMOTE,
        `${REMOTE}/inbox`,
        1,
      );
      const res = await instance.fetch(
        publishRequest(
          username,
          JSON.stringify({
            kind: "note",
            content: "<p>a bird</p>",
            sensitive: true,
            attachments: [
              {
                type: "Image",
                url: "https://media.example/bird.jpg",
                mediaType: "image/jpeg",
                name: "a heron",
              },
            ],
          }),
        ),
      );
      expect(res.status).toBe(201);
      const activity = (await res.json()) as Record<string, unknown>;
      expect(activity.type).toBe("Create");
      expect(String(activity.id).startsWith(iris.outbox)).toBe(true);
      expect(res.headers.get("location")).toBe(activity.id);
      const object = activity.object as Record<string, unknown>;
      expect(object.type).toBe("Note");
      expect(object.sensitive).toBe(true);
      expect(Array.isArray(object.attachment)).toBe(true);
      // Stored in the outbox and queued for the follower.
      const outboxed = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM outbox`)
        .one().n;
      expect(outboxed).toBe(1);
      const queued = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delivery`)
        .one().n;
      expect(queued).toBe(1);
    });
  });

  it("preserves a caller-supplied published timestamp", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        publishRequest(
          username,
          JSON.stringify({
            kind: "note",
            content: "old post",
            published: "2019-03-01T12:00:00.000Z",
          }),
        ),
      );
      expect(res.status).toBe(201);
      const activity = (await res.json()) as Record<string, unknown>;
      const object = activity.object as Record<string, unknown>;
      expect(activity.published).toBe("2019-03-01T12:00:00.000Z");
      expect(object.published).toBe("2019-03-01T12:00:00.000Z");
      const row = state.storage.sql
        .exec<{ published_at: number }>(
          `SELECT published_at FROM outbox WHERE id = ?`,
          activity.id,
        )
        .one();
      expect(row.published_at).toBe(Date.parse("2019-03-01T12:00:00.000Z"));
    });
  });

  it("400s an unparseable published timestamp", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        publishRequest(
          username,
          JSON.stringify({ kind: "note", content: "x", published: "nope" }),
        ),
      );
      expect(res.status).toBe(400);
      expect(await res.text()).toMatch(/`published`/);
    });
  });

  it("skipDelivery inserts a shaped post without fan-out or arming the alarm", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        REMOTE,
        `${REMOTE}/inbox`,
        1,
      );
      const res = await instance.fetch(
        publishRequest(
          username,
          JSON.stringify({ kind: "note", content: "backfilled" }),
          true,
          true,
        ),
      );
      expect(res.status).toBe(201);
      const outboxed = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM outbox`)
        .one().n;
      expect(outboxed).toBe(1);
      const queued = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delivery`)
        .one().n;
      expect(queued).toBe(0);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("publishes a titled Page carrying the community audience", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        publishRequest(
          username,
          JSON.stringify({
            kind: "page",
            content: "<p>body</p>",
            name: "A title",
            audience: "https://lemmy.example/c/birding",
          }),
        ),
      );
      expect(res.status).toBe(201);
      const activity = (await res.json()) as Record<string, unknown>;
      expect(activity.audience).toBe("https://lemmy.example/c/birding");
      const object = activity.object as Record<string, unknown>;
      expect(object.type).toBe("Page");
      expect(object.name).toBe("A title");
      expect(activity.to).toEqual([
        "https://lemmy.example/c/birding",
        "https://www.w3.org/ns/activitystreams#Public",
      ]);
    });
  });
});

describe("outbox ordering by published_at (#451)", () => {
  it("orders the outbox OrderedCollection by published_at, not insertion order", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      // Insert the more-recently-published row first (lower seq) and the
      // backdated row second (higher seq), so a pure `seq DESC` order would
      // put the backdated row first — the wrong order relative to its
      // historical `published_at`.
      state.storage.sql.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
        `${iris.outbox}/recent`,
        JSON.stringify({ id: `${iris.outbox}/recent`, type: "Create" }),
        Date.parse("2024-01-01T00:00:00.000Z"),
      );
      state.storage.sql.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
        `${iris.outbox}/backfilled`,
        JSON.stringify({ id: `${iris.outbox}/backfilled`, type: "Create" }),
        Date.parse("2019-01-01T00:00:00.000Z"),
      );

      const res = await instance.fetch(
        new Request(`${iris.outbox}?page=1`, {
          headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
        }),
      );
      const page = (await res.json()) as {
        orderedItems: Array<{ id: string }>;
      };
      expect(page.orderedItems.map((item) => item.id)).toEqual([
        `${iris.outbox}/recent`,
        `${iris.outbox}/backfilled`,
      ]);
    });
  });
});

// ---------------------------------------------------------------------------
// Inbox classification columns (fediverse interop phase 1 #274)
// ---------------------------------------------------------------------------

describe("inbox classification", () => {
  it("stores object_type and audience for a classified Create", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        new Request(iris.inbox, {
          method: "POST",
          headers: {
            "content-type": "application/activity+json",
            [INTERNAL_HEADERS.config]: cfgHeader(username),
            [INTERNAL_HEADERS.signedActor]: REMOTE,
          },
          body: JSON.stringify({
            id: "https://remote.example/activities/1",
            type: "Create",
            actor: REMOTE,
            audience: "https://lemmy.example/c/birding",
            object: {
              type: "Page",
              attributedTo: REMOTE,
              name: "hello",
            },
          }),
        }),
      );
      expect(res.status).toBe(202);
      const row = state.storage.sql
        .exec<{
          object_type: string | null;
          audience: string | null;
        }>(`SELECT object_type, audience FROM inbox`)
        .one();
      expect(row.object_type).toBe("Page");
      expect(row.audience).toBe("https://lemmy.example/c/birding");
    });
  });

  it("stores NULL classification for an opaque Like", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        new Request(iris.inbox, {
          method: "POST",
          headers: {
            "content-type": "application/activity+json",
            [INTERNAL_HEADERS.config]: cfgHeader(username),
            [INTERNAL_HEADERS.signedActor]: REMOTE,
          },
          body: JSON.stringify({
            id: "https://remote.example/activities/2",
            type: "Like",
            actor: REMOTE,
            object: "https://social.example/notes/1",
          }),
        }),
      );
      expect(res.status).toBe(202);
      const row = state.storage.sql
        .exec<{
          object_type: string | null;
          audience: string | null;
        }>(`SELECT object_type, audience FROM inbox`)
        .one();
      expect(row.object_type).toBeNull();
      expect(row.audience).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// FEP-1b12 group participation (fediverse interop phase 2 #275)
// ---------------------------------------------------------------------------

const GROUP = "https://lemmy.example/c/birding";
const AUTHOR = "https://lemmy.example/u/carol";

/** Seed a followed community: an accepted `following` row typed `Group`. */
function seedFollowedGroup(
  state: DurableObjectState,
  inbox: string | null = null,
): void {
  state.storage.sql.exec(
    `INSERT INTO following (actor, state, added_at, actor_type, inbox, shared_inbox)
       VALUES (?, 'accepted', 1, 'Group', ?, NULL)`,
    GROUP,
    inbox,
  );
}

/** An inbound POST of `activity` signed by `signer`, as the front door forwards it. */
function signedInboxRequest(
  username: string,
  activity: Record<string, unknown>,
  signer: string,
  overrides: Partial<ForwardedConfig> = {},
): Request {
  const iris = deriveIris(BASE, username);
  return new Request(iris.inbox, {
    method: "POST",
    headers: {
      "content-type": "application/activity+json",
      [INTERNAL_HEADERS.config]: cfgHeader(username, overrides),
      [INTERNAL_HEADERS.signedActor]: signer,
    },
    body: JSON.stringify(activity),
  });
}

/** A group announce wrapping an embedded member activity. */
function groupAnnounce(
  innerType: string,
  innerId: string,
  innerObject: Record<string, unknown> | string,
): Record<string, unknown> {
  return {
    id: `${GROUP}/activities/${crypto.randomUUID()}`,
    type: "Announce",
    actor: GROUP,
    to: ["https://www.w3.org/ns/activitystreams#Public"],
    object: {
      id: innerId,
      type: innerType,
      actor: AUTHOR,
      attributedTo: AUTHOR,
      object: innerObject,
    },
  };
}

describe("announce unwrapping (FEP-1b12)", () => {
  it("stores the inner activity with relayed_by, audience fallback, and a content-tier verify row", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollowedGroup(state);
      const innerId = `${AUTHOR}/activities/1`;
      const before = Date.now();
      const res = await instance.fetch(
        signedInboxRequest(
          username,
          groupAnnounce("Create", innerId, {
            id: `${AUTHOR}/post/1`,
            type: "Page",
            name: "Herons",
            attributedTo: AUTHOR,
          }),
          GROUP,
        ),
      );
      expect(res.status).toBe(202);
      const rows = state.storage.sql
        .exec<{
          id: string;
          object_type: string | null;
          audience: string | null;
          relayed_by: string | null;
          verify_state: string | null;
        }>(
          `SELECT id, object_type, audience, relayed_by, verify_state FROM inbox ORDER BY seq`,
        )
        .toArray();
      // Outer Announce + unwrapped inner Create.
      expect(rows).toHaveLength(2);
      const inner = rows.find((r) => r.id === innerId);
      expect(inner).toBeDefined();
      expect(inner?.relayed_by).toBe(GROUP);
      expect(inner?.verify_state).toBe("pending");
      expect(inner?.object_type).toBe("Page");
      // No audience on the inner activity ⇒ the relaying group is recorded.
      expect(inner?.audience).toBe(GROUP);
      // Content tier: the verify row is due immediately.
      const verify = state.storage.sql
        .exec<{
          target: string;
          expect: string;
          next_at: number;
        }>(`SELECT target, expect, next_at FROM verify_queue`)
        .one();
      expect(verify.target).toBe(`${AUTHOR}/post/1`);
      expect(verify.expect).toBe("present");
      expect(verify.next_at).toBeLessThanOrEqual(Date.now());
      expect(verify.next_at).toBeGreaterThanOrEqual(before - 1000);
    });
  });

  it("defers relayed votes to the batched sweep in tiered mode", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollowedGroup(state);
      const res = await instance.fetch(
        signedInboxRequest(
          username,
          groupAnnounce(
            "Like",
            `${AUTHOR}/activities/like-1`,
            `${AUTHOR}/post/1`,
          ),
          GROUP,
        ),
      );
      expect(res.status).toBe(202);
      const verify = state.storage.sql
        .exec<{
          target: string;
          next_at: number;
        }>(`SELECT target, next_at FROM verify_queue`)
        .one();
      // Votes verify at the activity id, after the sweep delay.
      expect(verify.target).toBe(`${AUTHOR}/activities/like-1`);
      expect(verify.next_at).toBeGreaterThan(Date.now() + 60_000);
    });
  });

  it("queues no verification in off mode but still marks provenance", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollowedGroup(state);
      await instance.fetch(
        signedInboxRequest(
          username,
          groupAnnounce("Create", `${AUTHOR}/activities/2`, {
            id: `${AUTHOR}/post/2`,
            type: "Note",
            attributedTo: AUTHOR,
          }),
          GROUP,
          { verifyRelayedObjects: "off" },
        ),
      );
      const queued = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM verify_queue`)
        .one().n;
      expect(queued).toBe(0);
      const inner = state.storage.sql
        .exec<{
          relayed_by: string | null;
          verify_state: string | null;
        }>(
          `SELECT relayed_by, verify_state FROM inbox WHERE id = ?`,
          `${AUTHOR}/activities/2`,
        )
        .one();
      expect(inner.relayed_by).toBe(GROUP);
      expect(inner.verify_state).toBe("pending");
    });
  });

  it("does not unwrap when the announcer is not a followed Group", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      // No following row at all.
      await instance.fetch(
        signedInboxRequest(
          username,
          groupAnnounce("Create", `${AUTHOR}/activities/3`, {
            id: `${AUTHOR}/post/3`,
            type: "Note",
            attributedTo: AUTHOR,
          }),
          GROUP,
        ),
      );
      const rows = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM inbox`)
        .one().n;
      // Only the outer Announce stored.
      expect(rows).toBe(1);
    });
  });

  it("dedups on the inner activity id across repeated announces", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollowedGroup(state);
      const innerId = `${AUTHOR}/activities/4`;
      const inner = {
        id: `${AUTHOR}/post/4`,
        type: "Note",
        attributedTo: AUTHOR,
      };
      await instance.fetch(
        signedInboxRequest(
          username,
          groupAnnounce("Create", innerId, inner),
          GROUP,
        ),
      );
      await instance.fetch(
        signedInboxRequest(
          username,
          groupAnnounce("Create", innerId, inner),
          GROUP,
        ),
      );
      const copies = state.storage.sql
        .exec<{
          n: number;
        }>(`SELECT COUNT(*) AS n FROM inbox WHERE id = ?`, innerId)
        .one().n;
      expect(copies).toBe(1);
    });
  });
});

describe("actor/signer mismatch (impersonation guard)", () => {
  it("refuses an activity that does not name its signer", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        "https://fan.example/users/fan",
        "https://fan.example/inbox",
        1,
      );
      const received = (type: string, n: number, actor?: unknown) => ({
        "@context": "https://www.w3.org/ns/activitystreams",
        id: `${REMOTE}/activities/${type}-${n}`,
        type,
        ...(actor === undefined ? {} : { actor }),
        to: ["https://www.w3.org/ns/activitystreams#Public"],
        object: {
          id: `${REMOTE}/notes/1`,
          type: "Note",
          inReplyTo: `${iris.outbox}/local-post-1`,
        },
      });
      const unreadable = [undefined, null, "", 7, {}, [], [REMOTE], [iris.id]];
      for (const type of ["Create", "Update", "Like", "Announce"]) {
        for (const [n, actor] of unreadable.entries()) {
          const res = await instance.fetch(
            signedInboxRequest(username, received(type, n, actor), REMOTE),
          );
          expect([type, actor, res.status]).toEqual([type, actor, 403]);
        }
      }
      for (const actor of unreadable.slice(1)) {
        const res = await instance.fetch(
          signedInboxRequest(
            username,
            received("FeatureRequest", 1, actor),
            REMOTE,
          ),
        );
        expect(res.status).toBe(403);
      }
      const unsigned = await instance.fetch(
        signedInboxRequest(username, received("Like", 99, REMOTE), ""),
      );
      expect(unsigned.status).toBe(403);
      for (const table of ["delivery", "inbox", "seen"]) {
        const { n } = state.storage.sql
          .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
          .one();
        expect([table, n]).toEqual([table, 0]);
      }
    });
  });

  it("keeps, but does not forward, an activity with a context of its own", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        "https://fan.example/users/fan",
        "https://fan.example/inbox",
        1,
      );
      const res = await instance.fetch(
        signedInboxRequest(
          username,
          {
            "@context": [
              "https://www.w3.org/ns/activitystreams",
              { "@vocab": "https://remote.example/ns#" },
            ],
            id: "https://remote.example/c/alias",
            type: "Create",
            actor: REMOTE,
            to: [iris.followers],
            object: {
              id: "https://remote.example/notes/alias",
              type: "Note",
              inReplyTo: `${iris.outbox}/local-post-1`,
            },
          },
          REMOTE,
        ),
      );
      expect(res.status).toBe(202);
      const count = (table: string) =>
        state.storage.sql
          .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
          .one().n;
      expect([count("inbox"), count("delivery")]).toEqual([1, 0]);
    });
  });

  it("403s when the activity's actor differs from the verified signer", async () => {
    const { username, stub } = freshUser();
    const mismatched = {
      id: `${REMOTE}/activities/mismatch-1`,
      type: "Follow",
      actor: "https://impostor.example/users/eve",
      object: REMOTE,
    };
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        signedInboxRequest(username, mismatched, REMOTE),
      );
      expect(res.status).toBe(403);
      expect(await res.text()).toBe(
        "Activity actor does not match the signing actor",
      );
    });
  });
});

describe("dislike", () => {
  it("stores an inbound Dislike like a Like", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${REMOTE}/activities/dislike-1`,
            type: "Dislike",
            actor: REMOTE,
            object: "https://social.example/notes/1",
          },
          REMOTE,
        ),
      );
      expect(res.status).toBe(202);
      const stored = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM inbox`)
        .one().n;
      expect(stored).toBe(1);
    });
  });
});

describe("outbound relationship activities", () => {
  it("records a pending following row and targets the Follow at the followee", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      // A follower with a known inbox must NOT receive the Follow.
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        REMOTE,
        `${REMOTE}/inbox`,
        1,
      );
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Follow", object: GROUP }),
          true,
        ),
      );
      expect(res.status).toBe(201);
      const following = state.storage.sql
        .exec<{
          state: string;
        }>(`SELECT state FROM following WHERE actor = ?`, GROUP)
        .one();
      expect(following.state).toBe("pending");
      const pending = state.storage.sql
        .exec<{
          kind: string;
          actor: string;
        }>(`SELECT kind, actor FROM pending_accept`)
        .one();
      expect(pending.kind).toBe("deliver");
      expect(pending.actor).toBe(GROUP);
      const fanout = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delivery`)
        .one().n;
      expect(fanout).toBe(0);
    });
  });

  it("drops the following row on Undo(Follow) and delivers the Undo", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollowedGroup(state);
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Undo",
            object: { type: "Follow", object: GROUP },
          }),
          true,
        ),
      );
      expect(res.status).toBe(201);
      const rows = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM following`)
        .one().n;
      expect(rows).toBe(0);
      const pending = state.storage.sql
        .exec<{
          kind: string;
          actor: string;
        }>(`SELECT kind, actor FROM pending_accept`)
        .one();
      expect(pending.kind).toBe("deliver");
      expect(pending.actor).toBe(GROUP);
    });
  });
});

// ---------------------------------------------------------------------------
// Owner follower control: remove / block a follower (#447)
// ---------------------------------------------------------------------------

/** The queued targeted deliveries (`pending_accept` kind 'deliver'), newest last. */
function targetedDeliveries(state: DurableObjectState): {
  actor: string;
  activity: Record<string, unknown>;
}[] {
  return state.storage.sql
    .exec<{
      actor: string;
      json: string;
    }>(
      `SELECT actor, json FROM pending_accept WHERE kind = 'deliver' ORDER BY seq`,
    )
    .toArray()
    .map((row) => ({
      actor: row.actor,
      activity: JSON.parse(row.json) as Record<string, unknown>,
    }));
}

function counts(state: DurableObjectState, table: string): number {
  return state.storage.sql
    .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
    .one().n;
}

/** Seed a follower with a resolved inbox, as an accepted inbound Follow leaves it. */
function seedFollower(
  state: DurableObjectState,
  actor = REMOTE,
  followId: string | null = `${REMOTE}/activities/follow-1`,
): void {
  state.storage.sql.exec(
    `INSERT INTO followers (actor, inbox, added_at, follow_id) VALUES (?, ?, 1, ?)`,
    actor,
    `${actor}/inbox`,
    followId,
  );
}

/**
 * The queued follow-confirmation pending-accepts (`pending_accept`
 * `kind = 'follow'`), newest last. Owner `Accept` (#473) routes through this
 * same queue #onFollow's own auto-accept uses — see `#routeFollowerControl`'s
 * `Accept` branch — so confirming a manually-approved follower does not skip
 * inbox resolution (`resolvePendingFollowAccept` below drives it).
 */
function pendingFollowAccepts(state: DurableObjectState): {
  actor: string;
  activity: Record<string, unknown>;
}[] {
  return state.storage.sql
    .exec<{
      actor: string;
      json: string;
    }>(
      `SELECT actor, json FROM pending_accept WHERE kind = 'follow' ORDER BY seq`,
    )
    .toArray()
    .map((row) => ({
      actor: row.actor,
      activity: JSON.parse(row.json) as Record<string, unknown>,
    }));
}

/**
 * Drive the alarm-equivalent resolution of a queued `kind = 'follow'`
 * pending-accept for `actor`: stub the actor-document fetch and hit
 * `POST <actor>/__resolve` (mirrors {@link followWith}'s auto-accept
 * counterpart), so the confirmed follower's inbox is resolved and persisted
 * to `followers.inbox`, and the queued `Accept` is handed to the ordinary
 * delivery queue.
 */
async function resolvePendingFollowAccept(
  instance: { fetch: (request: Request) => Promise<Response> },
  username: string,
  actor: string,
  inbox = `${actor}/inbox`,
): Promise<void> {
  const iris = deriveIris(BASE, username);
  await withFetch(
    async (url) => {
      const href = typeof url === "string" ? url : url.toString();
      if (href === actor) {
        return new Response(JSON.stringify({ id: actor, inbox }), {
          status: 200,
        });
      }
      return new Response(null, { status: 202 });
    },
    async () => {
      await instance.fetch(
        new Request(`${iris.id}/__resolve`, {
          headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
        }),
      );
    },
  );
}

describe("owner follower control (#447)", () => {
  it("records the inbound Follow's id so a later Reject can name it", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const followId = `${REMOTE}/activities/follow-9`;
      await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: followId,
            type: "Follow",
            actor: REMOTE,
            object: deriveIris(BASE, username).id,
          },
          REMOTE,
          { manuallyApprovesFollowers: true },
        ),
      );
      const row = state.storage.sql
        .exec<{
          follow_id: string | null;
        }>(`SELECT follow_id FROM followers WHERE actor = ?`, REMOTE)
        .one();
      expect(row.follow_id).toBe(followId);
    });
  });

  it("sets accepted_at immediately on auto-accept, leaves it NULL under manual approval, and never un-sets it on a re-Follow", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      // Auto-accept (default config): accepted_at is set immediately.
      await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${REMOTE}/activities/follow-auto`,
            type: "Follow",
            actor: REMOTE,
            object: deriveIris(BASE, username).id,
          },
          REMOTE,
        ),
      );
      const auto = state.storage.sql
        .exec<{ accepted_at: number | null }>(
          `SELECT accepted_at FROM followers WHERE actor = ?`,
          REMOTE,
        )
        .one();
      expect(auto.accepted_at).not.toBeNull();

      // Manual approval, a different follower: accepted_at stays NULL.
      const PENDING = "https://remote.example/users/pending";
      await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${PENDING}/activities/follow-1`,
            type: "Follow",
            actor: PENDING,
            object: deriveIris(BASE, username).id,
          },
          PENDING,
          { manuallyApprovesFollowers: true },
        ),
      );
      const pending = state.storage.sql
        .exec<{ accepted_at: number | null }>(
          `SELECT accepted_at FROM followers WHERE actor = ?`,
          PENDING,
        )
        .one();
      expect(pending.accepted_at).toBeNull();

      // Manually mark it accepted (simulating Task 4's Accept branch, not yet
      // implemented), then re-Follow: accepted_at must not be reset to NULL.
      state.storage.sql.exec(
        `UPDATE followers SET accepted_at = ? WHERE actor = ?`,
        9999,
        PENDING,
      );
      await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${PENDING}/activities/follow-2`,
            type: "Follow",
            actor: PENDING,
            object: deriveIris(BASE, username).id,
          },
          PENDING,
          { manuallyApprovesFollowers: true },
        ),
      );
      const reFollowed = state.storage.sql
        .exec<{ accepted_at: number | null }>(
          `SELECT accepted_at FROM followers WHERE actor = ?`,
          PENDING,
        )
        .one();
      expect(reFollowed.accepted_at).toBe(9999);
    });
  });

  it("drops the follower and delivers a canonical Reject(Follow) to them alone", async () => {
    const { username, stub } = freshUser();
    const iris = deriveIris(BASE, username);
    await runInDurableObject(stub, async (instance, state) => {
      seedFollower(state);
      // A second follower must not see the Reject.
      seedFollower(state, "https://other.example/users/carol", null);

      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Reject",
            object: { type: "Follow", actor: REMOTE, object: iris.id },
          }),
          true,
        ),
      );
      expect(res.status).toBe(202);

      const followers = state.storage.sql
        .exec<{ actor: string }>(`SELECT actor FROM followers`)
        .toArray()
        .map((row) => row.actor);
      expect(followers).toEqual(["https://other.example/users/carol"]);

      // Targeted at the removed follower only — never the follower fan-out.
      expect(counts(state, "delivery")).toBe(0);
      const queued = targetedDeliveries(state);
      expect(queued).toHaveLength(1);
      expect(queued[0]?.actor).toBe(REMOTE);
      expect(queued[0]?.activity.type).toBe("Reject");
      expect(queued[0]?.activity.actor).toBe(iris.id);
      expect(queued[0]?.activity.object).toEqual({
        id: `${REMOTE}/activities/follow-1`,
        type: "Follow",
        actor: REMOTE,
        object: iris.id,
      });

      // A moderation decision never lands in the publicly served outbox.
      expect(counts(state, "outbox")).toBe(0);
    });
  });

  it("accepts the actor-IRI shorthand and the stored Follow id as the Reject target", async () => {
    const { username, stub } = freshUser();
    const iris = deriveIris(BASE, username);
    await runInDurableObject(stub, async (instance, state) => {
      seedFollower(state);
      const byActor = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Reject", object: REMOTE }),
          true,
        ),
      );
      expect(byActor.status).toBe(202);
      expect(counts(state, "followers")).toBe(0);
      expect(
        ((await byActor.json()) as { object: Record<string, unknown> }).object
          .actor,
      ).toBe(REMOTE);

      // The same request phrased as "reject this Follow activity".
      seedFollower(state);
      await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Reject",
            object: `${REMOTE}/activities/follow-1`,
          }),
          true,
        ),
      );
      expect(counts(state, "followers")).toBe(0);
      const queued = targetedDeliveries(state);
      expect(queued.map((row) => row.actor)).toEqual([REMOTE, REMOTE]);
      expect(queued[1]?.activity.object).toEqual({
        id: `${REMOTE}/activities/follow-1`,
        type: "Follow",
        actor: REMOTE,
        object: iris.id,
      });
    });
  });

  it("rejects an actor with no followers row, so state drift can be repaired", async () => {
    const { username, stub } = freshUser();
    const iris = deriveIris(BASE, username);
    await runInDurableObject(stub, async (instance, state) => {
      // Nothing on file for this actor: the peer believes it follows us, our
      // row is already gone. The Reject is the message that repairs that, so
      // it is delivered rather than refused for lack of local proof.
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Reject", object: REMOTE }),
          true,
        ),
      );
      expect(res.status).toBe(202);
      const [queued] = targetedDeliveries(state);
      expect(queued?.actor).toBe(REMOTE);
      expect(queued?.activity.object).toEqual({
        type: "Follow",
        actor: REMOTE,
        object: iris.id,
      });
    });
  });

  it("blocks: severs both relationship rows, records the block, and delivers only to the target", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollower(state);
      state.storage.sql.exec(
        `INSERT INTO following (actor, state, added_at) VALUES (?, 'accepted', 1)`,
        REMOTE,
      );

      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Block", object: { id: REMOTE } }),
          true,
        ),
      );
      expect(res.status).toBe(202);
      // The embedded actor object is normalized to its IRI on the wire.
      expect(((await res.json()) as Record<string, unknown>).object).toBe(
        REMOTE,
      );

      expect(counts(state, "followers")).toBe(0);
      expect(counts(state, "following")).toBe(0);
      expect(counts(state, "outbox")).toBe(0);
      expect(counts(state, "delivery")).toBe(0);
      const queued = targetedDeliveries(state);
      expect(queued).toHaveLength(1);
      expect(queued[0]?.actor).toBe(REMOTE);
      expect(queued[0]?.activity.type).toBe("Block");
      expect(
        state.storage.sql
          .exec<{ actor: string }>(`SELECT actor FROM blocked`)
          .one().actor,
      ).toBe(REMOTE);
    });
  });

  it("re-addresses a control activity to its one recipient under a non-outbox id", async () => {
    const { username, stub } = freshUser();
    const iris = deriveIris(BASE, username);
    await runInDurableObject(stub, async (instance, state) => {
      seedFollower(state);
      // As if copied from an ordinary post: public `to`, followers in `cc`.
      await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Block",
            object: REMOTE,
            to: ["https://www.w3.org/ns/activitystreams#Public"],
            cc: [iris.followers],
          }),
          true,
        ),
      );
      const [queued] = targetedDeliveries(state);
      expect(queued?.activity.to).toEqual([REMOTE]);
      expect(queued?.activity.cc).toBeUndefined();
      // Never stored in the outbox, so an outbox-namespaced id would 404 for
      // the peer; these are fragments of the actor IRI instead.
      expect(queued?.activity.id).toMatch(
        new RegExp(`^${iris.id}#blocks/[0-9a-f-]+$`),
      );
    });
  });

  it("refuses every inbound activity from a blocked actor, including a re-Follow", async () => {
    const { username, stub } = freshUser();
    const iris = deriveIris(BASE, username);
    await runInDurableObject(stub, async (instance, state) => {
      await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Block", object: REMOTE }),
          true,
        ),
      );

      const refollow = await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${REMOTE}/activities/follow-2`,
            type: "Follow",
            actor: REMOTE,
            object: iris.id,
          },
          REMOTE,
        ),
      );
      expect(refollow.status).toBe(403);
      expect(counts(state, "followers")).toBe(0);

      const mention = await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${REMOTE}/activities/note-1`,
            type: "Create",
            actor: REMOTE,
            object: { id: `${REMOTE}/notes/1`, type: "Note", content: "hi" },
          },
          REMOTE,
        ),
      );
      expect(mention.status).toBe(403);
      expect(counts(state, "inbox")).toBe(0);
      // Refused before dedup, so a blocked actor never consumes a seen row.
      expect(counts(state, "seen")).toBe(0);
    });
  });

  it("undoes a block, delivering the Undo and letting the actor follow again", async () => {
    const { username, stub } = freshUser();
    const iris = deriveIris(BASE, username);
    await runInDurableObject(stub, async (instance, state) => {
      await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Block", object: REMOTE }),
          true,
        ),
      );
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Undo",
            object: { type: "Block", object: REMOTE },
          }),
          true,
        ),
      );
      expect(res.status).toBe(202);
      expect(counts(state, "blocked")).toBe(0);
      // The `Block` had not left yet, so only its `Undo` goes out.
      const queued = targetedDeliveries(state);
      expect(queued).toHaveLength(1);
      expect(queued[0]?.activity.type).toBe("Undo");
      expect(queued[0]?.actor).toBe(REMOTE);

      const refollow = await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${REMOTE}/activities/follow-3`,
            type: "Follow",
            actor: REMOTE,
            object: iris.id,
          },
          REMOTE,
        ),
      );
      expect(refollow.status).toBe(202);
      expect(counts(state, "followers")).toBe(1);
    });
  });

  it.each([
    ["a Reject", [{ type: "Reject", object: REMOTE }]],
    [
      "a Block and its Undo",
      [
        { type: "Block", object: REMOTE },
        { type: "Undo", object: { type: "Block", object: REMOTE } },
      ],
    ],
  ])(
    "takes the next follow after %s, also with the id of the first",
    async (_name, removal) => {
      const { username, stub } = freshUser();
      const iris = deriveIris(BASE, username);
      await runInDurableObject(stub, async (instance, state) => {
        // Friendica and Pixelfed use one id for each follow of the same person.
        const follow = () =>
          instance.fetch(
            signedInboxRequest(
              username,
              {
                id: `${REMOTE}/activities/contact-7`,
                type: "Follow",
                actor: REMOTE,
                object: iris.id,
              },
              REMOTE,
            ),
          );
        await follow();
        expect(counts(state, "followers")).toBe(1);
        for (const body of removal) {
          await instance.fetch(
            outboxRequest(username, JSON.stringify(body), true),
          );
        }
        expect(counts(state, "followers")).toBe(0);
        await follow();
        expect(counts(state, "followers")).toBe(1);
      });
    },
  );

  it("accepts the same follow again, when the first Accept got lost", async () => {
    // On Pixelfed, a follow that waits can be taken back without an `Undo`.
    const { username, stub } = freshUser();
    const iris = deriveIris(BASE, username);
    await runInDurableObject(stub, async (instance, state) => {
      for (let round = 1; round <= 2; round++) {
        await instance.fetch(
          signedInboxRequest(
            username,
            {
              id: `${REMOTE}#follows/7`,
              type: "Follow",
              actor: REMOTE,
              object: iris.id,
            },
            REMOTE,
          ),
        );
        expect(counts(state, "pending_accept")).toBe(round);
        expect(counts(state, "followers")).toBe(1);
        // One notification.
        expect(counts(state, "inbox")).toBe(1);
      }
    });
  });

  it("applies a block locally but sends nothing under ?skipDelivery=1", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollower(state);
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Block", object: REMOTE }),
          true,
          true,
        ),
      );
      expect(res.status).toBe(202);
      expect(counts(state, "followers")).toBe(0);
      expect(counts(state, "blocked")).toBe(1);
      expect(counts(state, "pending_accept")).toBe(0);
      expect(counts(state, "delivery")).toBe(0);
      expect(counts(state, "outbox")).toBe(0);
    });
  });

  it("drops an unroutable control activity instead of fanning it out", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollower(state);
      for (const body of [
        { type: "Reject" },
        { type: "Block" },
        { type: "Undo", object: { type: "Block" } },
        // An unsafe target never reaches the delivery queue.
        { type: "Block", object: "http://127.0.0.1/users/eve" },
      ]) {
        const res = await instance.fetch(
          outboxRequest(username, JSON.stringify(body), true),
        );
        expect(res.status).toBe(202);
      }
      expect(counts(state, "delivery")).toBe(0);
      expect(counts(state, "pending_accept")).toBe(0);
      expect(counts(state, "outbox")).toBe(0);
      // The unsafe Block still applies locally — it just never federates.
      expect(counts(state, "blocked")).toBe(1);
    });
  });

  it("serves the owner blocklist only behind the owner marker", async () => {
    const { username, stub } = freshUser();
    const iris = deriveIris(BASE, username);
    await runInDurableObject(stub, async (instance) => {
      await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Block", object: REMOTE }),
          true,
        ),
      );
      const headers: Record<string, string> = {
        [INTERNAL_HEADERS.config]: cfgHeader(username),
      };
      const unmarked = await instance.fetch(
        new Request(`${iris.id}/blocked`, { headers }),
      );
      expect(unmarked.status).toBe(404);

      const owner = { ...headers, [INTERNAL_HEADERS.publish]: "1" };
      const listed = await instance.fetch(
        new Request(`${iris.id}/blocked`, { headers: owner }),
      );
      expect(listed.status).toBe(200);
      const body = (await listed.json()) as {
        total: number;
        items: { actor: string; blockedAt: string }[];
      };
      expect(body.total).toBe(1);
      expect(body.items[0]?.actor).toBe(REMOTE);
      expect(Number.isNaN(Date.parse(body.items[0]?.blockedAt ?? ""))).toBe(
        false,
      );

      // Anything but an authorized GET is 404, never 405 — a 405 would confirm
      // the route exists to a prober, which a private blocklist must not do.
      const written = await instance.fetch(
        new Request(`${iris.id}/blocked`, { method: "DELETE", headers: owner }),
      );
      expect(written.status).toBe(404);
    });
  });

  it("serves pending follow requests only behind the owner marker (#487)", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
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

      const headers: Record<string, string> = {
        [INTERNAL_HEADERS.config]: cfgHeader(username),
      };
      const unmarked = await instance.fetch(
        new Request(`${iris.id}/follow_requests`, { headers }),
      );
      expect(unmarked.status).toBe(404);

      const owner = { ...headers, [INTERNAL_HEADERS.publish]: "1" };
      const listed = await instance.fetch(
        new Request(`${iris.id}/follow_requests`, { headers: owner }),
      );
      expect(listed.status).toBe(200);
      const body = (await listed.json()) as {
        total: number;
        items: { actor: string; addedAt: string }[];
      };
      expect(body.total).toBe(1);
      expect(body.items[0]?.actor).toBe(REMOTE);
      // Normalized like `/blocked`'s `blockedAt`: camelCase, ISO string — not
      // the raw storage row's snake_case epoch ms `#listFollowRequests()`
      // (the internal `__client/follow_requests` route) still returns.
      expect(Number.isNaN(Date.parse(body.items[0]?.addedAt ?? ""))).toBe(
        false,
      );

      // Anything but an authorized GET is 404, never 405 — same reasoning as
      // `/blocked`.
      const written = await instance.fetch(
        new Request(`${iris.id}/follow_requests`, {
          method: "DELETE",
          headers: owner,
        }),
      );
      expect(written.status).toBe(404);
    });
  });

  it("serves open reports only behind the owner marker, paginated, newest first (#489)", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const flag = (
        id: string,
        receivedAt: number,
        resolvedAt: number | null,
      ) => {
        state.storage.sql.exec(
          `INSERT INTO inbox (id, json, received_at, type, resolved_at) VALUES (?, ?, ?, ?, ?)`,
          id,
          JSON.stringify({
            id,
            type: "Flag",
            actor: REMOTE,
            object: iris.id,
            content: "spam",
          }),
          receivedAt,
          "Flag",
          resolvedAt,
        );
      };
      flag("https://remote.example/flags/1", 1, null);
      flag("https://remote.example/flags/2", 2, 999); // already resolved
      flag("https://remote.example/flags/3", 3, null);
      // An unrelated stored activity must never appear in /reports.
      state.storage.sql.exec(
        `INSERT INTO inbox (id, json, received_at, type) VALUES (?, ?, ?, ?)`,
        "https://remote.example/likes/1",
        JSON.stringify({
          id: "https://remote.example/likes/1",
          type: "Like",
          actor: REMOTE,
          object: iris.id,
        }),
        4,
        "Like",
      );

      const headers: Record<string, string> = {
        [INTERNAL_HEADERS.config]: cfgHeader(username),
      };
      const unmarked = await instance.fetch(
        new Request(`${iris.id}/reports`, { headers }),
      );
      expect(unmarked.status).toBe(404);

      const owner = { ...headers, [INTERNAL_HEADERS.publish]: "1" };
      const listed = await instance.fetch(
        new Request(`${iris.id}/reports`, { headers: owner }),
      );
      expect(listed.status).toBe(200);
      const body = (await listed.json()) as {
        items: { id: string; type: string }[];
        total: number;
        page: number;
        pageSize: number;
      };
      expect(body.total).toBe(2);
      expect(body.items.map((item) => item.id)).toEqual([
        "https://remote.example/flags/3",
        "https://remote.example/flags/1",
      ]);
      expect(body.page).toBe(1);

      // Anything but an authorized GET is 404, never 405 — same reasoning as
      // `/blocked`/`/follow_requests`.
      const written = await instance.fetch(
        new Request(`${iris.id}/reports`, { method: "DELETE", headers: owner }),
      );
      expect(written.status).toBe(404);
    });
  });

  it("paginates /reports by page/pageSize and clamps a client-requested pageSize (#489)", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const flag = (
        id: string,
        receivedAt: number,
        resolvedAt: number | null,
      ) => {
        state.storage.sql.exec(
          `INSERT INTO inbox (id, json, received_at, type, resolved_at) VALUES (?, ?, ?, ?, ?)`,
          id,
          JSON.stringify({
            id,
            type: "Flag",
            actor: REMOTE,
            object: iris.id,
            content: "spam",
          }),
          receivedAt,
          "Flag",
          resolvedAt,
        );
      };
      flag("https://remote.example/flags/1", 1, null);
      flag("https://remote.example/flags/2", 2, null);
      flag("https://remote.example/flags/3", 3, null);

      const owner: Record<string, string> = {
        [INTERNAL_HEADERS.config]: cfgHeader(username),
        [INTERNAL_HEADERS.publish]: "1",
      };

      // Newest-first order is flags/3, flags/2, flags/1 — page 2 with
      // pageSize 1 must land on flags/2, the second-newest, and `total`
      // must stay the full open-report count, not the page's item count.
      const page2 = await instance.fetch(
        new Request(`${iris.id}/reports?page=2&pageSize=1`, {
          headers: owner,
        }),
      );
      expect(page2.status).toBe(200);
      const page2Body = (await page2.json()) as {
        items: { id: string }[];
        total: number;
        page: number;
        pageSize: number;
      };
      expect(page2Body.page).toBe(2);
      expect(page2Body.pageSize).toBe(1);
      expect(page2Body.total).toBe(3);
      expect(page2Body.items).toHaveLength(1);
      expect(page2Body.items[0]?.id).toBe("https://remote.example/flags/2");

      // A client can't request an unbounded pageSize — it's clamped to the
      // actor's configured `pageSize` (50, per `cfgHeader`'s default).
      const clamped = await instance.fetch(
        new Request(`${iris.id}/reports?pageSize=999999`, {
          headers: owner,
        }),
      );
      expect(clamped.status).toBe(200);
      const clampedBody = (await clamped.json()) as { pageSize: number };
      expect(clampedBody.pageSize).toBe(50);
    });
  });

  it("Accept: confirms a pending follower and, once the alarm resolves the follower's inbox, delivers Accept(Follow) to them alone and persists the inbox, setting accepted_at", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      // A manually-approved follower: recorded, but with no resolved inbox
      // yet and accepted_at still NULL — exactly the state #onFollow leaves
      // under manuallyApprovesFollowers (only the auto-accept path resolves
      // the inbox inline).
      seedFollower(state);
      state.storage.sql.exec(
        `UPDATE followers SET accepted_at = NULL, inbox = NULL WHERE actor = ?`,
        REMOTE,
      );
      // A second follower must not see the Accept.
      seedFollower(state, "https://other.example/users/carol", null);

      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Accept", object: REMOTE }),
          true,
        ),
      );
      expect(res.status).toBe(202);

      const row = state.storage.sql
        .exec<{ accepted_at: number | null }>(
          `SELECT accepted_at FROM followers WHERE actor = ?`,
          REMOTE,
        )
        .one();
      expect(row.accepted_at).not.toBeNull();

      // Routed through the same `kind = 'follow'` pending-accept queue
      // #onFollow's own auto-accept uses — not immediately in the delivery
      // table — so the alarm resolves the follower's inbox before the
      // Accept goes out (this is the #473 final-review fix: Accept used to
      // go straight to a targeted 'deliver' row and never persist the
      // resolved inbox onto `followers.inbox`, so all later fan-out to this
      // follower silently skipped them forever).
      expect(counts(state, "delivery")).toBe(0);
      const pending = pendingFollowAccepts(state);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.actor).toBe(REMOTE);
      expect(pending[0]?.activity.type).toBe("Accept");
      expect(pending[0]?.activity.actor).toBe(iris.id);
      expect(pending[0]?.activity.object).toEqual({
        id: `${REMOTE}/activities/follow-1`,
        type: "Follow",
        actor: REMOTE,
        object: iris.id,
      });

      // Drive the alarm-equivalent resolution.
      await resolvePendingFollowAccept(instance, username, REMOTE);

      expect(counts(state, "pending_accept")).toBe(0);
      const resolvedFollower = state.storage.sql
        .exec<{ inbox: string | null }>(
          `SELECT inbox FROM followers WHERE actor = ?`,
          REMOTE,
        )
        .one();
      // The resolved inbox is persisted, so every future `WHERE inbox IS
      // NOT NULL` fan-out query reaches this follower.
      expect(resolvedFollower.inbox).toBe(`${REMOTE}/inbox`);

      const delivered = state.storage.sql
        .exec<{ inbox: string; json: string }>(
          `SELECT inbox, json FROM delivery`,
        )
        .toArray();
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.inbox).toBe(`${REMOTE}/inbox`);
      const deliveredActivity = JSON.parse(delivered[0]!.json) as Record<
        string,
        unknown
      >;
      expect(deliveredActivity.type).toBe("Accept");
      expect(deliveredActivity.actor).toBe(iris.id);
      expect(deliveredActivity.object).toEqual({
        id: `${REMOTE}/activities/follow-1`,
        type: "Follow",
        actor: REMOTE,
        object: iris.id,
      });

      // Never lands in the publicly served outbox.
      expect(counts(state, "outbox")).toBe(0);
    });
  });

  it("Accept: accepts the actor-IRI shorthand, the stored Follow id, and an embedded Follow object, same as Reject", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      // Shape 1: the follower's bare actor IRI.
      seedFollower(state);
      state.storage.sql.exec(
        `UPDATE followers SET inbox = NULL WHERE actor = ?`,
        REMOTE,
      );
      const byActor = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Accept", object: REMOTE }),
          true,
        ),
      );
      expect(byActor.status).toBe(202);
      expect(
        ((await byActor.json()) as { object: Record<string, unknown> }).object
          .actor,
      ).toBe(REMOTE);
      expect(pendingFollowAccepts(state).map((row) => row.actor)).toEqual([
        REMOTE,
      ]);
      await resolvePendingFollowAccept(instance, username, REMOTE);
      expect(
        state.storage.sql
          .exec<{ inbox: string | null }>(
            `SELECT inbox FROM followers WHERE actor = ?`,
            REMOTE,
          )
          .one().inbox,
      ).toBe(`${REMOTE}/inbox`);

      // Shape 2: the stored Follow's own id.
      state.storage.sql.exec(`DELETE FROM followers WHERE actor = ?`, REMOTE);
      seedFollower(state);
      state.storage.sql.exec(
        `UPDATE followers SET inbox = NULL WHERE actor = ?`,
        REMOTE,
      );
      const byFollowId = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Accept",
            object: `${REMOTE}/activities/follow-1`,
          }),
          true,
        ),
      );
      expect(byFollowId.status).toBe(202);
      expect(pendingFollowAccepts(state).map((row) => row.actor)).toEqual([
        REMOTE,
      ]);
      await resolvePendingFollowAccept(instance, username, REMOTE);
      expect(
        state.storage.sql
          .exec<{ inbox: string | null }>(
            `SELECT inbox FROM followers WHERE actor = ?`,
            REMOTE,
          )
          .one().inbox,
      ).toBe(`${REMOTE}/inbox`);

      // Shape 3: an embedded Follow object.
      state.storage.sql.exec(`DELETE FROM followers WHERE actor = ?`, REMOTE);
      seedFollower(state);
      state.storage.sql.exec(
        `UPDATE followers SET inbox = NULL WHERE actor = ?`,
        REMOTE,
      );
      const byEmbedded = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Accept",
            object: { type: "Follow", actor: REMOTE, object: iris.id },
          }),
          true,
        ),
      );
      expect(byEmbedded.status).toBe(202);
      expect(pendingFollowAccepts(state).map((row) => row.actor)).toEqual([
        REMOTE,
      ]);
      await resolvePendingFollowAccept(instance, username, REMOTE);
      expect(
        state.storage.sql
          .exec<{ inbox: string | null }>(
            `SELECT inbox FROM followers WHERE actor = ?`,
            REMOTE,
          )
          .one().inbox,
      ).toBe(`${REMOTE}/inbox`);
    });
  });

  it("Accept: no-ops (still 202, no queued delivery) for an actor with no followers row", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Accept", object: REMOTE }),
          true,
        ),
      );
      expect(res.status).toBe(202);
      expect(counts(state, "pending_accept")).toBe(0);
      const armed = await state.storage.getAlarm();
      expect(armed).toBeNull();
    });
  });

  it("Accept: with ?skipDelivery=1, still marks accepted_at but queues no delivery", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollower(state);
      state.storage.sql.exec(
        `UPDATE followers SET accepted_at = NULL WHERE actor = ?`,
        REMOTE,
      );
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Accept", object: REMOTE }),
          true,
          true,
        ),
      );
      expect(res.status).toBe(202);
      expect(targetedDeliveries(state)).toHaveLength(0);
      const row = state.storage.sql
        .exec<{ accepted_at: number | null }>(
          `SELECT accepted_at FROM followers WHERE actor = ?`,
          REMOTE,
        )
        .one();
      expect(row.accepted_at).not.toBeNull();
    });
  });
});

describe("actor_cache counts migration", () => {
  it("queues every cached actor for one refresh, only when the column is new", async () => {
    const { stub } = freshUser();
    const queued = (reset: boolean) =>
      runInDurableObject(stub, (_instance, state) => {
        const { sql } = state.storage;
        const rows = sql
          .exec<{ actor: string }>(`SELECT actor FROM actor_profile_queue`)
          .toArray();
        if (reset) sql.exec(`DELETE FROM actor_profile_queue`);
        return rows.map((row) => row.actor);
      });
    // As in the migration test below: rebuild the older shape, then evict.
    await runInDurableObject(stub, (_instance, state) => {
      const { sql } = state.storage;
      sql.exec(`ALTER TABLE actor_cache DROP COLUMN counted_at`);
      sql.exec(
        `INSERT INTO actor_cache (actor, json, fetched_at) VALUES (?, '{}', 0)`,
        REMOTE,
      );
    });
    await evictDurableObject(stub);
    expect(await queued(true)).toEqual([REMOTE]);
    await evictDurableObject(stub);
    expect(await queued(false)).toEqual([]);
  });
});

describe("actor_cache first_seen_at migration", () => {
  it("starts from the first contact, or the last read of the document, and keeps that date", async () => {
    const { stub } = freshUser();
    const firstSeen = () =>
      runInDurableObject(stub, (_instance, state) =>
        state.storage.sql
          .exec<{ at: number }>(
            `SELECT first_seen_at AS at FROM actor_cache ORDER BY at`,
          )
          .toArray()
          .map(({ at }) => at),
      );
    await runInDurableObject(stub, (_instance, state) => {
      const { sql } = state.storage;
      sql.exec(`ALTER TABLE actor_cache DROP COLUMN first_seen_at`);
      sql.exec(
        `INSERT INTO actor_cache (actor, json, fetched_at)
           VALUES (?, '{}', 1234), ('https://other.example/bob', '{}', 1234)`,
        REMOTE,
      );
      sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, NULL, 500)`,
        REMOTE,
      );
    });
    await evictDurableObject(stub);
    expect(await firstSeen()).toEqual([500, 1234]);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`UPDATE actor_cache SET fetched_at = 5678`);
      state.storage.sql.exec(`DELETE FROM followers`);
    });
    await evictDurableObject(stub);
    expect(await firstSeen()).toEqual([500, 1234]);
  });
});

describe("followers.accepted_at migration (#473)", () => {
  it("takes the ids of the sender's own server only", async () => {
    const { username, iris, stub } = freshUser();
    const send = (activity: Record<string, unknown>) =>
      stub.fetch(
        new Request(iris.inbox, {
          method: "POST",
          headers: {
            [INTERNAL_HEADERS.config]: cfgHeader(username),
            [INTERNAL_HEADERS.signedActor]: String(
              (activity.actor as { id?: string }).id ?? activity.actor,
            ),
          },
          body: JSON.stringify(activity),
        }),
      );
    const alice = "https://alice.example/users/alice";
    const mallory = "https://mallory.example/users/mallory";
    const post = { id: `${alice}/1`, type: "Note", content: "x" };
    // A post at the address of someone else is refused.
    for (const type of ["Create", "Update"]) {
      const forged = { id: `${mallory}/${type}`, type, actor: mallory };
      expect((await send({ ...forged, object: post })).status).toBe(403);
      const second = { ...forged, id: `${forged.id}/2`, object: [post] };
      expect((await send(second)).status).toBe(403);
    }
    // An activity with the id of someone else counts, but not under that id.
    const id = `${alice}/1#delete`;
    await send({
      id: `${alice}/1#create`,
      type: "Create",
      actor: alice,
      object: post,
    });
    const like = { id, type: "Like", actor: mallory, object: post.id };
    expect((await send(like)).status).toBe(202);
    await runInDurableObject(stub, async (_instance, state) => {
      const rows = state.storage.sql
        .exec<{ id: string; type: string }>(`SELECT id, type FROM inbox`)
        .toArray();
      expect(rows.map((row) => row.type)).toEqual(["Create", "Like"]);
      expect(rows[1]!.id).not.toBe(id);
    });
    await send({ id, type: "Delete", actor: alice, object: post.id });
    // The stored activity names its sender by address.
    await send({
      id: `${mallory}/2#create`,
      type: "Create",
      actor: { id: mallory, name: "Alice" },
      object: { id: `${mallory}/2`, type: "Note", content: "y" },
    });
    await runInDurableObject(stub, async (_instance, state) => {
      const rows = state.storage.sql
        .exec<{ json: string }>(`SELECT json FROM inbox WHERE type = 'Create'`)
        .toArray();
      expect(rows).toHaveLength(1);
      expect((JSON.parse(rows[0]!.json) as { actor: unknown }).actor).toBe(
        mallory,
      );
    });
  });

  it("finds a follower by address before a follow id", async () => {
    const { username, stub } = freshUser();
    const alice = "https://alice.example/users/alice";
    const mallory = "https://mallory.example/users/mallory";
    await runInDurableObject(stub, async (_instance, state) => {
      for (const [actor, followId] of [
        [mallory, alice],
        [alice, `${alice}#follow`],
      ]) {
        state.storage.sql.exec(
          `INSERT INTO followers (actor, added_at, follow_id) VALUES (?, 1, ?)`,
          actor,
          followId,
        );
      }
    });
    await stub.fetch(
      outboxRequest(
        username,
        JSON.stringify({ type: "Accept", object: alice }),
        true,
      ),
    );
    await runInDurableObject(stub, async (_instance, state) => {
      expect(
        state.storage.sql
          .exec(`SELECT actor FROM followers WHERE accepted_at IS NOT NULL`)
          .toArray(),
      ).toEqual([{ actor: alice }]);
    });
  });

  it("keeps no document that nests too deep", async () => {
    const { username, iris, stub } = freshUser();
    const headers = {
      [INTERNAL_HEADERS.config]: cfgHeader(username),
      [INTERNAL_HEADERS.signedActor]: REMOTE,
    };
    const deep = (levels: number) =>
      `${"[".repeat(levels)}${"]".repeat(levels)}`;
    const like = (levels: number) =>
      stub.fetch(
        new Request(iris.inbox, {
          method: "POST",
          headers,
          body: `{"id":"${REMOTE}/${levels}","type":"Like","actor":"${REMOTE}","object":"${iris.id}","x":${deep(levels)}}`,
        }),
      );
    expect((await like(1500)).status).toBe(400);
    expect((await like(50)).status).toBe(202);
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(`UPDATE actor_profile_queue SET next_at = 1`);
      await withFetch(
        async () =>
          new Response(`{"id":"${REMOTE}","x":${deep(1500)}}`, {
            headers: { "content-type": "application/activity+json" },
          }),
        async () => {
          await instance.fetch(
            new Request(`${iris.id}/__deliver`, { headers }),
          );
        },
      );
      const count = (table: string) =>
        state.storage.sql
          .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)
          .one().n;
      expect(count("actor_cache")).toBe(0);
      expect(count("actor_profile_queue")).toBe(0);
    });
  });

  it("keeps large activities from before the limit, but does not show them", async () => {
    const { username, iris, stub } = freshUser();
    const store = (state: DurableObjectState, id: string, content: string) =>
      state.storage.sql.exec(
        `INSERT INTO inbox (id, json, received_at) VALUES (?, ?, 1000)`,
        id,
        JSON.stringify({ id, type: "Create", object: { content } }),
      );
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(`ALTER TABLE delivery DROP COLUMN inbox_seq`);
      store(state, "https://remote.example/small", "x");
      store(state, "https://remote.example/large", "x".repeat(300_000));
    });
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (instance, state) => {
      const rows = state.storage.sql
        .exec(`SELECT id, removed_at, length(json) AS size FROM inbox`)
        .toArray();
      expect(rows).toEqual([
        expect.objectContaining({
          id: "https://remote.example/small",
          removed_at: null,
        }),
        expect.objectContaining({
          id: "https://remote.example/large",
          removed_at: 1,
        }),
      ]);
      expect(rows[1]!.size).toBeGreaterThan(300_000);
      const listed = (await (
        await instance.fetch(
          new Request(`${iris.id}/__client/timeline?kind=home`, {
            headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
          }),
        )
      ).text()) as string;
      expect(listed).not.toContain("remote.example/large");
    });
  });

  it("backfills accepted_at = added_at for pre-existing rows on first migration, and never re-runs on a later construction", async () => {
    const { stub } = freshUser();

    // First construction: this object is brand new, so its constructor
    // already creates `followers` with `accepted_at` present (current code
    // has always had this column, for a fresh install). To exercise the
    // additive-migration path honestly, drop the column right back off again
    // — reproducing the on-disk shape of an object that predates #473 — then
    // insert a row directly (bypassing #onFollow) with no `accepted_at` value
    // at all, exactly like a real pre-migration follower row.
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(`ALTER TABLE followers DROP COLUMN accepted_at`);
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        REMOTE,
        `${REMOTE}/inbox`,
        1234,
      );
    });

    // Without an explicit eviction, `runInDurableObject` reuses the still-live
    // instance from the block above (it just replaces `fetch()` and sends a
    // request — see the `cloudflare:test` types) rather than reconstructing
    // it, so the constructor's migration logic would not run again here. Evict
    // to force a genuine fresh construction against the same stub id — the
    // column is missing again (we dropped it above; SQLite storage persists
    // across the eviction), so this exercises the constructor's
    // `#ensureColumn` path adding the column back and running the one-time
    // backfill, exactly like a real cold start after deploying #473.
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (_instance, state) => {
      const row = state.storage.sql
        .exec<{ accepted_at: number | null }>(
          `SELECT accepted_at FROM followers WHERE actor = ?`,
          REMOTE,
        )
        .one();
      expect(row.accepted_at).toBe(1234);

      // Simulate a genuinely-still-pending row created after migration.
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at) VALUES (?, ?, ?, NULL)`,
        "https://remote.example/users/pending-carol",
        null,
        5678,
      );
    });

    // A third construction (again forced via eviction) must NOT re-run the
    // backfill: the genuinely-NULL row from the previous block must stay
    // NULL.
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (_instance, state) => {
      const row = state.storage.sql
        .exec<{ accepted_at: number | null }>(
          `SELECT accepted_at FROM followers WHERE actor = ?`,
          "https://remote.example/users/pending-carol",
        )
        .one();
      expect(row.accepted_at).toBeNull();
    });
  });
});

describe("outbound vote delivery (Like/Dislike audience)", () => {
  it("delivers a Like to the named community's inbox when known", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollowedGroup(state, `${GROUP}/inbox`);
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Like",
            object: `${GROUP}/posts/1`,
            audience: GROUP,
          }),
          true,
        ),
      );
      expect(res.status).toBe(201);
      const targets = state.storage.sql
        .exec<{ inbox: string }>(`SELECT inbox FROM delivery`)
        .toArray()
        .map((r) => r.inbox);
      expect(targets).toEqual([`${GROUP}/inbox`]);
    });
  });

  it("delivers a Dislike to the named community's shared inbox when known", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO following (actor, state, added_at, actor_type, inbox, shared_inbox)
           VALUES (?, 'accepted', 1, 'Group', NULL, ?)`,
        GROUP,
        `${GROUP}/shared-inbox`,
      );
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Dislike",
            object: `${GROUP}/posts/1`,
            audience: GROUP,
          }),
          true,
        ),
      );
      expect(res.status).toBe(201);
      const targets = state.storage.sql
        .exec<{ inbox: string }>(`SELECT inbox FROM delivery`)
        .toArray()
        .map((r) => r.inbox);
      expect(targets).toEqual([`${GROUP}/shared-inbox`]);
    });
  });

  it("queues an alarm-resolved delivery when the community inbox is unknown", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Like",
            object: `${GROUP}/posts/1`,
            audience: GROUP,
          }),
          true,
        ),
      );
      expect(res.status).toBe(201);
      const pending = state.storage.sql
        .exec<{
          kind: string;
          actor: string;
        }>(`SELECT kind, actor FROM pending_accept`)
        .one();
      expect(pending.kind).toBe("deliver");
      expect(pending.actor).toBe(GROUP);
    });
  });

  it("still fans out to followers, in addition to the audience delivery", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        REMOTE,
        `${REMOTE}/inbox`,
        1,
      );
      seedFollowedGroup(state, `${GROUP}/inbox`);
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Like",
            object: `${GROUP}/posts/1`,
            audience: GROUP,
          }),
          true,
        ),
      );
      expect(res.status).toBe(201);
      const targets = state.storage.sql
        .exec<{ inbox: string }>(`SELECT inbox FROM delivery`)
        .toArray()
        .map((r) => r.inbox)
        .sort();
      expect(targets).toEqual([`${GROUP}/inbox`, `${REMOTE}/inbox`].sort());
    });
  });

  it("does not deliver anywhere extra when no audience is given (only followers)", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({ type: "Like", object: `${GROUP}/posts/1` }),
          true,
        ),
      );
      expect(res.status).toBe(201);
      const rows = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM pending_accept`)
        .one().n;
      expect(rows).toBe(0);
      const delivered = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delivery`)
        .one().n;
      expect(delivered).toBe(0);
    });
  });
});

describe("community post delivery", () => {
  it("delivers directly when the group inbox is known", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollowedGroup(state, `${GROUP}/inbox`);
      const res = await instance.fetch(
        publishRequest(
          username,
          JSON.stringify({
            kind: "page",
            content: "<p>body</p>",
            name: "Title",
            audience: GROUP,
          }),
        ),
      );
      expect(res.status).toBe(201);
      const targets = state.storage.sql
        .exec<{ inbox: string }>(`SELECT inbox FROM delivery`)
        .toArray()
        .map((r) => r.inbox);
      expect(targets).toEqual([`${GROUP}/inbox`]);
    });
  });

  it("queues an alarm-resolved delivery when the group inbox is unknown", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        publishRequest(
          username,
          JSON.stringify({
            kind: "page",
            content: "<p>body</p>",
            name: "Title",
            audience: GROUP,
          }),
        ),
      );
      expect(res.status).toBe(201);
      const pending = state.storage.sql
        .exec<{
          kind: string;
          actor: string;
        }>(`SELECT kind, actor FROM pending_accept`)
        .one();
      expect(pending.kind).toBe("deliver");
      expect(pending.actor).toBe(GROUP);
    });
  });
});

const MODERATOR = "https://mod.example/users/zed";

describe("Group actor hosting (#376)", () => {
  it("treats a Join targeting the Group itself as a membership request, not an event RSVP", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${AUTHOR}/activities/join-1`,
            type: "Join",
            actor: AUTHOR,
            object: iris.id,
          },
          AUTHOR,
          { actorType: "Group" },
        ),
      );
      expect(res.status).toBe(202);
      const followers = state.storage.sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM followers WHERE actor = ?`,
          AUTHOR,
        )
        .one().n;
      expect(followers).toBe(1);
      const attendees = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM attendees`)
        .one().n;
      expect(attendees).toBe(0);
    });
  });

  it("still treats a Join targeting an owned event as a calendar RSVP when hosting a Group", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const event = `${iris.id}/events/1`;
      const res = await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${AUTHOR}/activities/join-2`,
            type: "Join",
            actor: AUTHOR,
            object: event,
          },
          AUTHOR,
          { actorType: "Group" },
        ),
      );
      expect(res.status).toBe(202);
      const followers = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM followers`)
        .one().n;
      expect(followers).toBe(0);
      const attendees = state.storage.sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM attendees WHERE event = ? AND actor = ?`,
          event,
          AUTHOR,
        )
        .one().n;
      expect(attendees).toBe(1);
    });
  });

  it("treats a Leave targeting the Group itself as an unfollow", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, NULL, ?)`,
        AUTHOR,
        1,
      );
      const res = await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${AUTHOR}/activities/leave-1`,
            type: "Leave",
            actor: AUTHOR,
            object: iris.id,
          },
          AUTHOR,
          { actorType: "Group" },
        ),
      );
      expect(res.status).toBe(202);
      const followers = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM followers`)
        .one().n;
      expect(followers).toBe(0);
    });
  });

  it("wraps a member's Create in a Group-authored Announce and fans it out to the membership", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        AUTHOR,
        `${AUTHOR}/inbox`,
        1,
      );
      const innerId = `${AUTHOR}/activities/post-1`;
      const res = await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: innerId,
            type: "Create",
            actor: AUTHOR,
            object: {
              id: `${innerId}/object`,
              type: "Note",
              attributedTo: AUTHOR,
              content: "hi",
            },
          },
          AUTHOR,
          { actorType: "Group" },
        ),
      );
      expect(res.status).toBe(202);
      const outboxRows = state.storage.sql
        .exec<{ json: string }>(`SELECT json FROM outbox`)
        .toArray();
      expect(outboxRows).toHaveLength(1);
      const announce = JSON.parse(outboxRows[0]!.json) as Record<
        string,
        unknown
      >;
      expect(announce.type).toBe("Announce");
      expect(announce.actor).toBe(iris.id);
      expect((announce.object as { id: string }).id).toBe(innerId);
      const deliveries = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delivery`)
        .one().n;
      expect(deliveries).toBe(1);
    });
  });

  it("does not announce a non-member's post", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${AUTHOR}/activities/post-2`,
            type: "Create",
            actor: AUTHOR,
            object: {
              id: `${AUTHOR}/activities/post-2/object`,
              type: "Note",
              content: "hi",
            },
          },
          AUTHOR,
          { actorType: "Group" },
        ),
      );
      expect(res.status).toBe(202);
      const outbox = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM outbox`)
        .one().n;
      expect(outbox).toBe(0);
    });
  });

  it("rejects any activity from a banned actor", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO banned (actor, banned_at) VALUES (?, ?)`,
        AUTHOR,
        1,
      );
      const res = await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${AUTHOR}/f/banned-1`,
            type: "Follow",
            actor: AUTHOR,
            object: iris.id,
          },
          AUTHOR,
          { actorType: "Group" },
        ),
      );
      expect(res.status).toBe(403);
    });
  });

  it("bans a member via a moderator-signed Remove targeting followers", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, NULL, ?)`,
        AUTHOR,
        1,
      );
      const res = await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${MODERATOR}/activities/remove-1`,
            type: "Remove",
            actor: MODERATOR,
            object: AUTHOR,
            target: iris.followers,
          },
          MODERATOR,
          { actorType: "Group", moderators: [MODERATOR] },
        ),
      );
      expect(res.status).toBe(202);
      const followers = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM followers`)
        .one().n;
      expect(followers).toBe(0);
      const banned = state.storage.sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM banned WHERE actor = ?`,
          AUTHOR,
        )
        .one().n;
      expect(banned).toBe(1);
    });
  });

  it("ignores a Remove from an actor not on the moderator list", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, NULL, ?)`,
        AUTHOR,
        1,
      );
      const res = await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${MODERATOR}/activities/remove-2`,
            type: "Remove",
            actor: MODERATOR,
            object: AUTHOR,
            target: iris.followers,
          },
          MODERATOR,
          { actorType: "Group", moderators: [] },
        ),
      );
      expect(res.status).toBe(202);
      const followers = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM followers`)
        .one().n;
      expect(followers).toBe(1);
    });
  });

  it("un-announces a member post via a moderator-signed Remove targeting the outbox", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        AUTHOR,
        `${AUTHOR}/inbox`,
        1,
      );
      const announceId = `${iris.outbox}/announce-1`;
      const innerId = `${AUTHOR}/activities/post-3`;
      const announce = {
        "@context": "https://www.w3.org/ns/activitystreams",
        id: announceId,
        type: "Announce",
        actor: iris.id,
        object: {
          id: innerId,
          type: "Create",
          actor: AUTHOR,
          object: { id: `${innerId}/object`, type: "Note" },
        },
      };
      state.storage.sql.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
        announceId,
        JSON.stringify(announce),
        1,
      );
      state.storage.sql.exec(
        `INSERT INTO inbox (id, json, received_at) VALUES (?, ?, ?)`,
        innerId,
        JSON.stringify(announce.object),
        1,
      );

      const res = await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${MODERATOR}/activities/remove-3`,
            type: "Remove",
            actor: MODERATOR,
            object: announceId,
            target: iris.outbox,
          },
          MODERATOR,
          { actorType: "Group", moderators: [MODERATOR] },
        ),
      );
      expect(res.status).toBe(202);
      const outboxCount = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM outbox`)
        .one().n;
      expect(outboxCount).toBe(0);
      const removedAt = state.storage.sql
        .exec<{
          removed_at: number | null;
        }>(`SELECT removed_at FROM inbox WHERE id = ?`, innerId)
        .one().removed_at;
      expect(removedAt).not.toBeNull();
      const deliveryRow = state.storage.sql
        .exec<{ json: string }>(`SELECT json FROM delivery`)
        .one();
      const undo = JSON.parse(deliveryRow.json) as Record<string, unknown>;
      expect(undo.type).toBe("Undo");
      expect((undo.object as { id: string }).id).toBe(announceId);
    });
  });

  it("records membership from a Join addressed via `target` alone, not just `object`", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${AUTHOR}/activities/join-3`,
            type: "Join",
            actor: AUTHOR,
            target: iris.id,
          },
          AUTHOR,
          { actorType: "Group" },
        ),
      );
      expect(res.status).toBe(202);
      const followers = state.storage.sql
        .exec<{
          n: number;
        }>(`SELECT COUNT(*) AS n FROM followers WHERE actor = ?`, AUTHOR)
        .one().n;
      expect(followers).toBe(1);
    });
  });

  it("excludes a moderator-removed post from __inbox and __client/timeline reads", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        AUTHOR,
        `${AUTHOR}/inbox`,
        1,
      );
      const innerId = `${AUTHOR}/activities/post-4`;
      const create = await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: innerId,
            type: "Create",
            actor: AUTHOR,
            object: {
              id: `${innerId}/object`,
              type: "Note",
              attributedTo: AUTHOR,
              content: "hi",
            },
          },
          AUTHOR,
          { actorType: "Group" },
        ),
      );
      expect(create.status).toBe(202);

      const announceId = state.storage.sql
        .exec<{ id: string }>(`SELECT id FROM outbox`)
        .one().id;

      const removed = await instance.fetch(
        signedInboxRequest(
          username,
          {
            id: `${MODERATOR}/activities/remove-4`,
            type: "Remove",
            actor: MODERATOR,
            object: announceId,
            target: iris.outbox,
          },
          MODERATOR,
          { actorType: "Group", moderators: [MODERATOR] },
        ),
      );
      expect(removed.status).toBe(202);

      const listed = await instance.fetch(
        new Request(`${iris.id}/__inbox`, {
          headers: {
            [INTERNAL_HEADERS.config]: cfgHeader(username),
            [INTERNAL_HEADERS.internal]: "1",
          },
        }),
      );
      const listedBody = (await listed.json()) as {
        total: number;
        items: unknown[];
      };
      expect(listedBody.total).toBe(0);
      expect(listedBody.items).toHaveLength(0);

      const timeline = await instance.fetch(
        clientRequest(username, "/__client/timeline?limit=10"),
      );
      const timelineBody = (await timeline.json()) as { items: unknown[] };
      expect(timelineBody.items).toHaveLength(0);
    });
  });
});

describe("owner Remove: Group moderation (#473)", () => {
  it("bans a member without requiring the owner's actor IRI in config.moderators", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollower(state);
      const res = await instance.fetch(
        new Request(iris.outbox, {
          method: "POST",
          headers: {
            "content-type": "application/activity+json",
            [INTERNAL_HEADERS.config]: cfgHeader(username, {
              actorType: "Group",
              moderators: [], // deliberately empty
            }),
            [INTERNAL_HEADERS.publish]: "1",
          },
          body: JSON.stringify({
            type: "Remove",
            object: REMOTE,
            target: iris.followers,
          }),
        }),
      );
      expect(res.status).toBe(202);
      expect(counts(state, "followers")).toBe(0);
      const banned = state.storage.sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM banned WHERE actor = ?`,
          REMOTE,
        )
        .one().n;
      expect(banned).toBe(1);
    });
  });

  it("un-announces a post, still fanning out Undo(Announce)", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        AUTHOR,
        `${AUTHOR}/inbox`,
        1,
      );
      const announceId = `${iris.outbox}/announce-1`;
      const innerId = `${AUTHOR}/activities/post-3`;
      const announce = {
        "@context": "https://www.w3.org/ns/activitystreams",
        id: announceId,
        type: "Announce",
        actor: iris.id,
        object: {
          id: innerId,
          type: "Create",
          actor: AUTHOR,
          object: { id: `${innerId}/object`, type: "Note" },
        },
      };
      state.storage.sql.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
        announceId,
        JSON.stringify(announce),
        1,
      );
      state.storage.sql.exec(
        `INSERT INTO inbox (id, json, received_at) VALUES (?, ?, ?)`,
        innerId,
        JSON.stringify(announce.object),
        1,
      );

      const res = await instance.fetch(
        new Request(iris.outbox, {
          method: "POST",
          headers: {
            "content-type": "application/activity+json",
            [INTERNAL_HEADERS.config]: cfgHeader(username, {
              actorType: "Group",
            }),
            [INTERNAL_HEADERS.publish]: "1",
          },
          body: JSON.stringify({
            type: "Remove",
            object: announceId,
            target: iris.outbox,
          }),
        }),
      );
      expect(res.status).toBe(202);
      expect(counts(state, "outbox")).toBe(0);
      const removedAt = state.storage.sql
        .exec<{ removed_at: number | null }>(
          `SELECT removed_at FROM inbox WHERE id = ?`,
          innerId,
        )
        .one().removed_at;
      expect(removedAt).not.toBeNull();
      expect(counts(state, "delivery")).toBe(1);
    });
  });

  it("un-announcing with ?skipDelivery=1 still tombstones locally but queues no Undo(Announce)", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
        AUTHOR,
        `${AUTHOR}/inbox`,
        1,
      );
      const announceId = `${iris.outbox}/announce-2`;
      const innerId = `${AUTHOR}/activities/post-4`;
      const announce = {
        "@context": "https://www.w3.org/ns/activitystreams",
        id: announceId,
        type: "Announce",
        actor: iris.id,
        object: { id: innerId, type: "Create", actor: AUTHOR },
      };
      state.storage.sql.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
        announceId,
        JSON.stringify(announce),
        1,
      );

      const res = await instance.fetch(
        new Request(`${iris.outbox}?skipDelivery=1`, {
          method: "POST",
          headers: {
            "content-type": "application/activity+json",
            [INTERNAL_HEADERS.config]: cfgHeader(username, {
              actorType: "Group",
            }),
            [INTERNAL_HEADERS.publish]: "1",
            [INTERNAL_HEADERS.skipDelivery]: "1",
          },
          body: JSON.stringify({
            type: "Remove",
            object: announceId,
            target: iris.outbox,
          }),
        }),
      );
      expect(res.status).toBe(202);
      expect(counts(state, "outbox")).toBe(0);
      expect(counts(state, "delivery")).toBe(0);
    });
  });

  it("400s on a non-Group actor", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        new Request(iris.outbox, {
          method: "POST",
          headers: {
            "content-type": "application/activity+json",
            [INTERNAL_HEADERS.config]: cfgHeader(username), // default actorType: "Person"
            [INTERNAL_HEADERS.publish]: "1",
          },
          body: JSON.stringify({
            type: "Remove",
            object: REMOTE,
            target: iris.followers,
          }),
        }),
      );
      expect(res.status).toBe(400);
    });
  });

  it("does not 400 a Remove on a non-Group actor when target isn't a moderation collection (#473 review)", async () => {
    // The 400 is scoped to the two Group-moderation targets this feature
    // defines (`iris.followers`/`iris.outbox`) so AS2 `Remove`'s other,
    // not-yet-implemented collection-removal uses (e.g. featured/pinned-post
    // retraction) aren't foreclosed by a hard block here.
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const res = await instance.fetch(
        new Request(iris.outbox, {
          method: "POST",
          headers: {
            "content-type": "application/activity+json",
            [INTERNAL_HEADERS.config]: cfgHeader(username), // default actorType: "Person"
            [INTERNAL_HEADERS.publish]: "1",
          },
          body: JSON.stringify({
            type: "Remove",
            object: REMOTE,
            target: `${iris.id}/collections/featured`,
          }),
        }),
      );
      expect(res.status).toBe(201);
      // Falls through to the generic publish path, not moderation — no
      // moderation state mutated.
      expect(counts(state, "banned")).toBe(0);
      expect(counts(state, "outbox")).toBe(1);
    });
  });
});

describe("follow-target typing and backfill", () => {
  it("records actor_type/inboxes when a queued delivery resolves, and delivers", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO following (actor, state, added_at) VALUES (?, 'pending', 1)`,
        GROUP,
      );
      state.storage.sql.exec(
        `INSERT INTO pending_accept (kind, actor, event, json, attempts, next_at)
           VALUES ('deliver', ?, NULL, '{"type":"Follow"}', 0, 0)`,
        GROUP,
      );
      await withFetch(
        async (url) => {
          expect(String(url)).toBe(GROUP);
          return new Response(
            JSON.stringify({
              id: GROUP,
              type: "Group",
              inbox: `${GROUP}/inbox`,
              endpoints: { sharedInbox: "https://lemmy.example/inbox" },
            }),
            { status: 200 },
          );
        },
        async () => {
          const res = await instance.fetch(
            new Request(`${iris.id}/__resolve`, {
              headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
            }),
          );
          expect(res.status).toBe(200);
        },
      );
      const row = state.storage.sql
        .exec<{
          actor_type: string | null;
          inbox: string | null;
          shared_inbox: string | null;
        }>(
          `SELECT actor_type, inbox, shared_inbox FROM following WHERE actor = ?`,
          GROUP,
        )
        .one();
      expect(row.actor_type).toBe("Group");
      expect(row.shared_inbox).toBe("https://lemmy.example/inbox");
      const delivery = state.storage.sql
        .exec<{ inbox: string }>(`SELECT inbox FROM delivery`)
        .one();
      expect(delivery.inbox).toBe("https://lemmy.example/inbox");
    });
  });

  it("lazily backfills a NULL actor_type following row without delivering", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO following (actor, state, added_at) VALUES (?, 'accepted', 1)`,
        REMOTE,
      );
      await withFetch(
        async () =>
          new Response(
            JSON.stringify({
              id: REMOTE,
              type: "Person",
              inbox: `${REMOTE}/inbox`,
            }),
            { status: 200 },
          ),
        async () => {
          await instance.fetch(
            new Request(`${iris.id}/__resolve`, {
              headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
            }),
          );
        },
      );
      const row = state.storage.sql
        .exec<{
          actor_type: string | null;
        }>(`SELECT actor_type FROM following WHERE actor = ?`, REMOTE)
        .one();
      expect(row.actor_type).toBe("Person");
      const deliveries = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delivery`)
        .one().n;
      expect(deliveries).toBe(0);
      const leftover = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM pending_accept`)
        .one().n;
      expect(leftover).toBe(0);
    });
  });
});

describe("relayed-object verification", () => {
  /** Store a relayed row + verify_queue entry via a real announce unwrap. */
  async function seedRelayed(
    instance: { fetch(req: Request): Promise<Response> },
    state: DurableObjectState,
    username: string,
  ): Promise<string> {
    seedFollowedGroup(state);
    const innerId = `${AUTHOR}/activities/v1`;
    await instance.fetch(
      signedInboxRequest(
        username,
        groupAnnounce("Create", innerId, {
          id: `${AUTHOR}/post/v1`,
          type: "Note",
          attributedTo: AUTHOR,
        }),
        GROUP,
      ),
    );
    return innerId;
  }

  it("marks the row verified when the origin serves the object", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const innerId = await seedRelayed(instance, state, username);
      await withFetch(
        async (url) => {
          expect(String(url)).toBe(`${AUTHOR}/post/v1`);
          return new Response(
            JSON.stringify({
              id: `${AUTHOR}/post/v1`,
              type: "Note",
              attributedTo: AUTHOR,
            }),
            { headers: { "content-type": "application/activity+json" } },
          );
        },
        async () => {
          await instance.fetch(
            new Request(`${iris.id}/__deliver`, {
              headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
            }),
          );
        },
      );
      const row = state.storage.sql
        .exec<{
          verify_state: string | null;
        }>(`SELECT verify_state FROM inbox WHERE id = ?`, innerId)
        .one();
      expect(row.verify_state).toBe("verified");
      const queued = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM verify_queue`)
        .one().n;
      expect(queued).toBe(0);
    });
  });

  /** One alarm run, in which each origin answers with `doc`. */
  async function verifyWith(
    instance: { fetch(req: Request): Promise<Response> },
    username: string,
    doc: Record<string, unknown>,
  ): Promise<void> {
    await withFetch(
      async () =>
        new Response(JSON.stringify(doc), {
          headers: { "content-type": "application/activity+json" },
        }),
      async () => {
        await instance.fetch(
          new Request(`${deriveIris(BASE, username).id}/__deliver`, {
            headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
          }),
        );
      },
    );
  }

  const POST = {
    id: `${AUTHOR}/post/v1`,
    type: "Note",
    attributedTo: AUTHOR,
    content: "of the author",
    to: ["https://www.w3.org/ns/activitystreams#Public"],
    tag: [{ type: "Hashtag", name: "#real" }],
  };

  it("stores what the origin serves, and nothing that only the group said", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollowedGroup(state);
      const id = `${AUTHOR}/activities/v1`;
      const announce = groupAnnounce("Create", id, {
        ...POST,
        content: "of the group",
        inReplyTo: `${BASE}/users/${username}/outbox/1/object`,
        tag: [{ type: "Hashtag", name: "#other" }],
      });
      Object.assign(announce.object as object, { summary: "of the group" });
      await instance.fetch(signedInboxRequest(username, announce, GROUP));
      await verifyWith(instance, username, POST);
      const row = state.storage.sql
        .exec<Record<string, SqlStorageValue>>(
          `SELECT json, target, audience, relayed_by, verify_state FROM inbox
             WHERE id = ?`,
          id,
        )
        .one();
      expect(JSON.parse(row.json as string)).toEqual({
        id,
        type: "Create",
        actor: AUTHOR,
        to: POST.to,
        object: POST,
      });
      expect(row).toMatchObject({
        target: null,
        audience: GROUP,
        relayed_by: GROUP,
        verify_state: "verified",
      });
      expect(
        state.storage.sql.exec(`SELECT tag FROM post_tag`).toArray(),
      ).toEqual([{ tag: "real" }]);
    });
  });

  it.each([
    ["has no id", { ...POST, id: undefined }],
    ["has another id", { ...POST, id: `${AUTHOR}/post/other` }],
    ["names no author", { ...POST, attributedTo: undefined }],
    ["names another author", { ...POST, attributedTo: `${AUTHOR}-2` }],
  ])("deletes the row when the document %s", async (_name, doc) => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      await seedRelayed(instance, state, username);
      await verifyWith(instance, username, doc);
      expect(
        state.storage.sql
          .exec(`SELECT id FROM inbox WHERE relayed_by IS NOT NULL`)
          .toArray(),
      ).toEqual([]);
    });
  });

  it("confirms a vote only when its document says the same", async () => {
    const vote = {
      id: `${AUTHOR}/activities/vote`,
      type: "Like",
      actor: AUTHOR,
      object: `${AUTHOR}/post/1`,
    };
    const stateAfter = async (doc: Record<string, unknown>) => {
      const { username, stub } = freshUser();
      return runInDurableObject(stub, async (instance, state) => {
        seedFollowedGroup(state);
        await instance.fetch(
          signedInboxRequest(
            username,
            groupAnnounce("Like", vote.id, vote.object),
            GROUP,
            { verifyRelayedObjects: "immediate" },
          ),
        );
        await verifyWith(instance, username, doc);
        return state.storage.sql
          .exec<{ verify_state: string }>(
            `SELECT verify_state FROM inbox WHERE id = ?`,
            vote.id,
          )
          .toArray()[0]?.verify_state;
      });
    };
    expect(await stateAfter(vote)).toBe("verified");
    expect(await stateAfter({ ...vote, actor: `${AUTHOR}-2` })).toBeUndefined();
    expect(
      await stateAfter({ ...vote, object: `${AUTHOR}/post/2` }),
    ).toBeUndefined();
  });

  it("stores no relayed activity or post from another server than its author", async () => {
    const { username, stub } = freshUser();
    const elsewhere = "https://elsewhere.example";
    await runInDurableObject(stub, async (instance, state) => {
      seedFollowedGroup(state);
      for (const [type, id, object] of [
        ["Create", `${elsewhere}/1`, POST],
        ["Create", `${AUTHOR}/1`, { ...POST, id: `${elsewhere}/post` }],
        ["Like", `${elsewhere}/2`, `${AUTHOR}/post/1`],
      ] as const) {
        await instance.fetch(
          signedInboxRequest(username, groupAnnounce(type, id, object), GROUP),
        );
      }
      expect(
        state.storage.sql
          .exec(`SELECT id FROM inbox WHERE relayed_by IS NOT NULL`)
          .toArray(),
      ).toEqual([]);
    });
  });

  it("takes the author's own copy after the one of the group", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const id = await seedRelayed(instance, state, username);
      const own = { id, type: "Create", actor: AUTHOR, to: POST.to };
      const res = await instance.fetch(
        signedInboxRequest(username, { ...own, object: POST }, AUTHOR),
      );
      expect(res.headers.get(OUTCOME_HEADER)).not.toBe(
        ApOutcome.InboxDuplicate,
      );
      expect(
        state.storage.sql
          .exec(
            `SELECT json_extract(json, '$.object.content') AS content,
                    verify_state FROM inbox WHERE id = ?`,
            id,
          )
          .toArray(),
      ).toEqual([{ content: POST.content, verify_state: "verified" }]);
      expect(
        state.storage.sql.exec(`SELECT seq FROM verify_queue`).toArray(),
      ).toEqual([]);
    });
  });

  it.each([
    ["before the check", false],
    ["after the check", true],
  ])("keeps a post that a second group relays %s", async (_name, isLate) => {
    const { username, stub } = freshUser();
    const second = "https://lemmy.example/c/second";
    await runInDurableObject(stub, async (instance, state) => {
      const id = await seedRelayed(instance, state, username);
      state.storage.sql.exec(
        `INSERT INTO following (actor, state, added_at, actor_type)
           VALUES (?, 'accepted', 1, 'Group')`,
        second,
      );
      if (isLate) await verifyWith(instance, username, POST);
      await instance.fetch(
        signedInboxRequest(
          username,
          {
            ...groupAnnounce("Create", id, POST),
            id: `${second}/activities/1`,
            actor: second,
          },
          second,
        ),
      );
      expect(counts(state, "verify_queue")).toBe(isLate ? 0 : 1);
      // As an older version left it: one more check of the same activity.
      state.storage.sql.exec(
        `INSERT INTO verify_queue (activity_id, target, expect, attempts, next_at)
           VALUES (?, ?, 'present', 0, 1)`,
        id,
        POST.id,
      );
      await verifyWith(instance, username, POST);
      expect(
        state.storage.sql
          .exec(`SELECT relayed_by, verify_state FROM inbox WHERE id = ?`, id)
          .toArray(),
      ).toEqual([{ relayed_by: GROUP, verify_state: "verified" }]);
      expect(counts(state, "verify_queue")).toBe(0);
    });
  });

  it("keeps the author's own copy when it arrives during the check", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const id = await seedRelayed(instance, state, username);
      await withFetch(
        async () => {
          await instance.fetch(
            signedInboxRequest(
              username,
              { id, type: "Create", actor: AUTHOR, to: POST.to, object: POST },
              AUTHOR,
            ),
          );
          return new Response(null, { status: 404 });
        },
        async () => {
          await instance.fetch(
            new Request(`${iris.id}/__deliver`, {
              headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
            }),
          );
        },
      );
      expect(
        state.storage.sql
          .exec(`SELECT verify_state FROM inbox WHERE id = ?`, id)
          .toArray(),
      ).toEqual([{ verify_state: "verified" }]);
    });
  });

  it("deletes the row when the document has too many levels to store", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const id = await seedRelayed(instance, state, username);
      let deep: unknown = 1;
      for (let level = 0; level < 1100; level++) deep = [deep];
      await verifyWith(instance, username, { ...POST, attachment: deep });
      expect(
        state.storage.sql
          .exec(`SELECT 1 FROM inbox WHERE id = ?`, id)
          .toArray(),
      ).toEqual([]);
      expect(counts(state, "verify_queue")).toBe(0);
    });
  });

  it("keeps the row pending when the origin serves a file that is no ActivityPub document", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const innerId = await seedRelayed(instance, state, username);
      await withFetch(
        async (url) => {
          expect(String(url)).toBe(`${AUTHOR}/post/v1`);
          return new Response(
            JSON.stringify({ id: `${AUTHOR}/post/v1`, type: "Note" }),
            { headers: { "content-type": "application/json" } },
          );
        },
        async () => {
          await instance.fetch(
            new Request(`${iris.id}/__deliver`, {
              headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
            }),
          );
        },
      );
      const row = state.storage.sql
        .exec<{
          verify_state: string | null;
        }>(`SELECT verify_state FROM inbox WHERE id = ?`, innerId)
        .one();
      expect(row.verify_state).toBe("pending");
      const queued = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM verify_queue`)
        .one().n;
      expect(queued).toBe(1);
    });
  });

  it("deletes a refuted relayed row when the origin answers 404", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const innerId = await seedRelayed(instance, state, username);
      await withFetch(
        async () => new Response("gone", { status: 404 }),
        async () => {
          await instance.fetch(
            new Request(`${iris.id}/__deliver`, {
              headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
            }),
          );
        },
      );
      const copies = state.storage.sql
        .exec<{
          n: number;
        }>(`SELECT COUNT(*) AS n FROM inbox WHERE id = ?`, innerId)
        .one().n;
      expect(copies).toBe(0);
      const queued = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM verify_queue`)
        .one().n;
      expect(queued).toBe(0);
    });
  });

  it("treats a 2xx non-JSON body (CDN error page) as transient, never a refutation", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const innerId = await seedRelayed(instance, state, username);
      await withFetch(
        async () =>
          new Response("<html>challenge</html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
        async () => {
          await instance.fetch(
            new Request(`${iris.id}/__deliver`, {
              headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
            }),
          );
        },
      );
      // Row survives, still pending, and the verify row backs off.
      const row = state.storage.sql
        .exec<{
          verify_state: string | null;
        }>(`SELECT verify_state FROM inbox WHERE id = ?`, innerId)
        .one();
      expect(row.verify_state).toBe("pending");
      const verify = state.storage.sql
        .exec<{ attempts: number }>(`SELECT attempts FROM verify_queue`)
        .one();
      expect(verify.attempts).toBe(1);
    });
  });

  it("does not buffer an oversized verification document body (lying content-length), treating it as transient", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const innerId = await seedRelayed(instance, state, username);
      await withFetch(
        async () =>
          // Body itself is small and would otherwise parse as a valid AS2
          // document — the lying Content-Length must reject it up front via
          // readBodyCapped, the same way
          // `packages/safe-fetch/src/body.test.ts` exercises the cap.
          new Response(
            JSON.stringify({ id: `${AUTHOR}/post/v1`, type: "Note" }),
            {
              status: 200,
              headers: {
                // Mirrors object.ts's ACTOR_PROFILE_MAX_BODY_BYTES (128 KiB).
                "content-length": String(128 * 1024 + 1024),
              },
            },
          ),
        async () => {
          await instance.fetch(
            new Request(`${iris.id}/__deliver`, {
              headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
            }),
          );
        },
      );
      // Same graceful "gave up" shape as the non-JSON-body case: row
      // survives, still pending, and the verify row backs off — never
      // treated as a refutation.
      const row = state.storage.sql
        .exec<{
          verify_state: string | null;
        }>(`SELECT verify_state FROM inbox WHERE id = ?`, innerId)
        .one();
      expect(row.verify_state).toBe("pending");
      const verify = state.storage.sql
        .exec<{ attempts: number }>(`SELECT attempts FROM verify_queue`)
        .one();
      expect(verify.attempts).toBe(1);
    });
  });

  it("keeps a relayed vote pending when its IRI 404s (inconclusive, not refuted)", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollowedGroup(state);
      const voteId = `${AUTHOR}/activities/like-404`;
      await instance.fetch(
        signedInboxRequest(
          username,
          groupAnnounce("Like", voteId, `${AUTHOR}/post/1`),
          GROUP,
          // Immediate mode so the vote is due without waiting for the sweep.
          { verifyRelayedObjects: "immediate" },
        ),
      );
      await withFetch(
        async () => new Response("not here", { status: 404 }),
        async () => {
          await instance.fetch(
            new Request(`${iris.id}/__deliver`, {
              headers: {
                [INTERNAL_HEADERS.config]: cfgHeader(username, {
                  verifyRelayedObjects: "immediate",
                }),
              },
            }),
          );
        },
      );
      // The vote row survives as provisional; verification simply stops.
      const copies = state.storage.sql
        .exec<{
          verify_state: string | null;
        }>(`SELECT verify_state FROM inbox WHERE id = ?`, voteId)
        .one();
      expect(copies.verify_state).toBe("pending");
      const queued = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM verify_queue`)
        .one().n;
      expect(queued).toBe(0);
    });
  });

  it("reschedules on a transient origin failure and leaves the row pending", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const innerId = await seedRelayed(instance, state, username);
      await withFetch(
        async () => new Response("busy", { status: 503 }),
        async () => {
          await instance.fetch(
            new Request(`${iris.id}/__deliver`, {
              headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
            }),
          );
        },
      );
      const row = state.storage.sql
        .exec<{
          verify_state: string | null;
        }>(`SELECT verify_state FROM inbox WHERE id = ?`, innerId)
        .one();
      expect(row.verify_state).toBe("pending");
      const verify = state.storage.sql
        .exec<{
          attempts: number;
          next_at: number;
        }>(`SELECT attempts, next_at FROM verify_queue`)
        .one();
      expect(verify.attempts).toBe(1);
      expect(verify.next_at).toBeGreaterThan(Date.now());
    });
  });
});

// ---------------------------------------------------------------------------
// Delivery queue: drop, block, reschedule
// ---------------------------------------------------------------------------

/** Seed one delivery row pointing at `inbox`. `next_at` 0 ⇒ always due. */
function seedDelivery(state: DurableObjectState, inbox: string): void {
  state.storage.sql.exec(
    `INSERT INTO delivery (inbox, json, attempts, next_at) VALUES (?, '{}', 0, 0)`,
    inbox,
  );
}

function deliveryCount(state: DurableObjectState): number {
  return state.storage.sql
    .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM delivery`)
    .one().n;
}

/**
 * An internal request that opts in to draining the DO's pending counter
 * deltas, as every front-door-forwarded request does (see handler.ts).
 */
function drainRequest(
  username: string,
  iris: ReturnType<typeof deriveIris>,
): Request {
  return new Request(`${iris.id}/__stats`, {
    headers: {
      [INTERNAL_HEADERS.config]: cfgHeader(username),
      [METRICS_DRAIN_HEADER]: "1",
    },
  });
}

/** A request to the internal `__deliver` route that runs one delivery pass. */
function deliverRequest(
  username: string,
  overrides: Partial<ForwardedConfig>,
): Request {
  const iris = deriveIris(BASE, username);
  return new Request(`${iris.id}/__deliver`, {
    headers: { [INTERNAL_HEADERS.config]: cfgHeader(username, overrides) },
  });
}

describe("delivery queue", () => {
  it("drops a row when no signing key is configured", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedDelivery(state, `${REMOTE}/inbox`);
      const res = await instance.fetch(deliverRequest(username, {})); // no key
      expect(((await res.json()) as { processed: number }).processed).toBe(1);
      expect(deliveryCount(state)).toBe(0);
    });
  });

  it("drops a row whose target is blocked by the SSRF guard", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedDelivery(state, "https://localhost/inbox");
      await instance.fetch(deliverRequest(username, { privateKeyPem }));
      expect(deliveryCount(state)).toBe(0);
    });
  });

  it("reschedules with an incremented attempt when signing fails", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedDelivery(state, `${REMOTE}/inbox`);
      // A non-PEM key makes signRequest throw a non-blocked error → reschedule.
      await instance.fetch(
        deliverRequest(username, { privateKeyPem: "not-a-real-key" }),
      );
      const row = state.storage.sql
        .exec<{ attempts: number }>(`SELECT attempts FROM delivery LIMIT 1`)
        .toArray()[0];
      expect(row?.attempts).toBe(1);
    });
  });

  it("drops a row once it exhausts its attempt budget", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedDelivery(state, `${REMOTE}/inbox`);
      await instance.fetch(
        deliverRequest(username, {
          privateKeyPem: "not-a-real-key",
          deliveryMaxAttempts: 1,
        }),
      );
      expect(deliveryCount(state)).toBe(0);
    });
  });

  it("honors the persisted retry policy on a cold alarm with no live config", async () => {
    const { iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const sql = state.storage.sql;
      const put = (k: string, v: string) =>
        sql.exec(
          `INSERT INTO kv (k, v) VALUES (?, ?)
             ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
          k,
          v,
        );
      put("keyId", iris.keyId);
      put("privateKeyPem", privateKeyPem);
      put("deliveryMaxAttempts", "8");
      put("deliveryBaseDelayMs", "60000");
      seedDelivery(state, `${REMOTE}/inbox`);

      // No prior fetch → `#config` is null, so the policy is read from `kv`.
      const original = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response("busy", { status: 503 })) as unknown as typeof fetch;
      try {
        await instance.alarm();
      } finally {
        globalThis.fetch = original;
      }

      const row = sql
        .exec<{ attempts: number }>(`SELECT attempts FROM delivery LIMIT 1`)
        .toArray()[0];
      expect(row?.attempts).toBe(1);
    });
  });
});

// ---------------------------------------------------------------------------
// Delivery outcome logging (#330): alarm-driven delivery has no HTTP response
// to hang the front door's x-ap-outcome header off, so these go straight to
// console.info/warn/error — this is what `wrangler tail` captures. Mirrors
// @dwk/log's consoleLogger record shape ({ level, event, time, ...fields })
// and the spec/observability.md severity table (a retry or a blocked SSRF
// attempt is `warn`; only a permanently-dropped delivery is `error`).
// ---------------------------------------------------------------------------

/** Parse a `#logDelivery` line, asserting `time` is a real timestamp. */
function parseLogLine(raw: string): Record<string, unknown> {
  const line = JSON.parse(raw) as Record<string, unknown>;
  expect(typeof line.time).toBe("string");
  expect(new Date(line.time as string).toString()).not.toBe("Invalid Date");
  const { time: _time, ...rest } = line;
  return rest;
}

describe("delivery outcome logging", () => {
  it("logs a successful delivery via console.info at info level", async () => {
    const { username, stub } = freshUser();
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await runInDurableObject(stub, async (instance, state) =>
        withFetch(
          async () => new Response(null, { status: 202 }),
          async () => {
            seedDelivery(state, `${REMOTE}/inbox`);
            await instance.fetch(deliverRequest(username, { privateKeyPem }));
          },
        ),
      );
      expect(infoSpy).toHaveBeenCalledTimes(1);
      expect(parseLogLine(infoSpy.mock.calls[0]?.[0] as string)).toEqual({
        level: "info",
        event: ActivityPubLogEvent.DeliverySucceeded,
        targetHost: "remote.example",
        status: 202,
      });
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("logs a permanently-failed delivery via console.error at error level, dropped", async () => {
    const { username, stub } = freshUser();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await runInDurableObject(stub, async (instance, state) =>
        withFetch(
          async () => new Response("nope", { status: 404 }),
          async () => {
            seedDelivery(state, `${REMOTE}/inbox`);
            await instance.fetch(deliverRequest(username, { privateKeyPem }));
          },
        ),
      );
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(parseLogLine(errorSpy.mock.calls[0]?.[0] as string)).toEqual({
        level: "error",
        event: ActivityPubLogEvent.DeliveryFailed,
        targetHost: "remote.example",
        status: 404,
        attempts: 1,
        dropped: true,
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("logs a retryable delivery failure via console.warn at warn level, not dropped", async () => {
    const { username, stub } = freshUser();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runInDurableObject(stub, async (instance, state) =>
        withFetch(
          async () => new Response("busy", { status: 503 }),
          async () => {
            seedDelivery(state, `${REMOTE}/inbox`);
            await instance.fetch(deliverRequest(username, { privateKeyPem }));
          },
        ),
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(parseLogLine(warnSpy.mock.calls[0]?.[0] as string)).toEqual({
        level: "warn",
        event: ActivityPubLogEvent.DeliveryFailed,
        targetHost: "remote.example",
        status: 503,
        attempts: 1,
        dropped: false,
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("logs an SSRF-blocked delivery target via console.warn at warn level", async () => {
    const { username, stub } = freshUser();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runInDurableObject(stub, async (instance, state) => {
        seedDelivery(state, "https://localhost/inbox");
        await instance.fetch(deliverRequest(username, { privateKeyPem }));
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(parseLogLine(warnSpy.mock.calls[0]?.[0] as string)).toEqual({
        level: "warn",
        event: ActivityPubLogEvent.DeliveryBlocked,
        targetHost: "localhost",
        reason: "blocked_host",
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("accumulates a counter delta per outcome and drains it on an opted-in request", async () => {
    const { username, iris, stub } = freshUser();
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await runInDurableObject(stub, async (instance, state) => {
        await withFetch(
          async () => new Response(null, { status: 202 }),
          async () => {
            // Two identical outcomes coalesce into one delta with n = 2.
            seedDelivery(state, `${REMOTE}/inbox`);
            seedDelivery(state, `${REMOTE}/inbox`);
            await instance.fetch(deliverRequest(username, { privateKeyPem }));
          },
        );
        const drained = await instance.fetch(drainRequest(username, iris));
        expect(JSON.parse(drained.headers.get(METRICS_HEADER) ?? "")).toEqual([
          {
            event: ActivityPubLogEvent.DeliverySucceeded,
            fields: { status: 202, targetHost: "remote.example" },
            n: 2,
          },
        ]);
        // Drained deltas are gone: the next drain carries nothing.
        const again = await instance.fetch(drainRequest(username, iris));
        expect(again.headers.get(METRICS_HEADER)).toBeNull();
      });
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("retains counter deltas across a request that does not opt in to drain", async () => {
    const { username, iris, stub } = freshUser();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runInDurableObject(stub, async (instance, state) => {
        seedDelivery(state, "https://localhost/inbox");
        await instance.fetch(deliverRequest(username, { privateKeyPem }));
        // A plain internal request (no drain header) must neither carry nor
        // consume the deltas.
        const plain = await instance.fetch(
          new Request(`${iris.id}/__stats`, {
            headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
          }),
        );
        expect(plain.headers.get(METRICS_HEADER)).toBeNull();
        const drained = await instance.fetch(drainRequest(username, iris));
        expect(JSON.parse(drained.headers.get(METRICS_HEADER) ?? "")).toEqual([
          {
            event: ActivityPubLogEvent.DeliveryBlocked,
            fields: { reason: "blocked_host", targetHost: "localhost" },
            n: 1,
          },
        ]);
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("__stats includes followers, following, and statuses counts", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      // Seed 1 follower
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at)
           VALUES (?1, ?2, ?3, ?3)`,
        `${REMOTE}/actor`,
        `${REMOTE}/inbox`,
        1,
      );
      // Seed 1 accepted following
      state.storage.sql.exec(
        `INSERT INTO following (actor, state, added_at) VALUES (?, ?, ?)`,
        `${REMOTE}/actor2`,
        "accepted",
        1,
      );
      // Create 1 outbox entry via publish
      const publishRes = await instance.fetch(
        outboxRequest(
          username,
          JSON.stringify({
            type: "Create",
            object: { type: "Note", content: "test" },
          }),
          true,
        ),
      );
      expect(publishRes.status).toBe(201);

      // Call __stats and verify counts
      const statsRes = await instance.fetch(
        new Request(`${iris.id}/__stats`, {
          headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
        }),
      );
      const body = (await statsRes.json()) as Record<string, number>;
      expect(body.followers).toBe(1);
      expect(body.following).toBe(1);
      expect(body.statuses).toBe(1);
      expect(body.users).toBe(1);
      expect(body.localPosts).toBe(1);
    });
  });

  it("tallies into the overflow counter at the pending-metrics cardinality cap", async () => {
    const { username, stub } = freshUser();
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await runInDurableObject(stub, async (instance, state) => {
        for (let i = 0; i < 256; i++) {
          state.storage.sql.exec(
            `INSERT INTO pending_metrics (event, fields, n) VALUES (?, '{}', 1)`,
            `filler.${i}`,
          );
        }
        await withFetch(
          async () => new Response(null, { status: 202 }),
          async () => {
            seedDelivery(state, `${REMOTE}/inbox`);
            await instance.fetch(deliverRequest(username, { privateKeyPem }));
          },
        );
        const overflow = state.storage.sql
          .exec<{
            n: number;
          }>(
            `SELECT n FROM pending_metrics WHERE event = ?`,
            ActivityPubLogEvent.MetricsOverflow,
          )
          .toArray();
        expect(overflow).toEqual([{ n: 1 }]);
        const succeeded = state.storage.sql
          .exec<{
            n: number;
          }>(
            `SELECT COUNT(*) AS n FROM pending_metrics WHERE event = ?`,
            ActivityPubLogEvent.DeliverySucceeded,
          )
          .one().n;
        expect(succeeded).toBe(0);
      });
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("splits a delta larger than the drain budget across successive drains", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO pending_metrics (event, fields, n) VALUES (?, '{}', 300)`,
        ActivityPubLogEvent.DeliverySucceeded,
      );
      const first = await instance.fetch(drainRequest(username, iris));
      expect(JSON.parse(first.headers.get(METRICS_HEADER) ?? "")).toEqual([
        { event: ActivityPubLogEvent.DeliverySucceeded, fields: {}, n: 256 },
      ]);
      const second = await instance.fetch(drainRequest(username, iris));
      expect(JSON.parse(second.headers.get(METRICS_HEADER) ?? "")).toEqual([
        { event: ActivityPubLogEvent.DeliverySucceeded, fields: {}, n: 44 },
      ]);
      const third = await instance.fetch(drainRequest(username, iris));
      expect(third.headers.get(METRICS_HEADER)).toBeNull();
    });
  });

  it("logs a pending-accept inbox resolution failure via console.warn, not dropped", async () => {
    const { username, stub } = freshUser();
    // A host that no other test uses: see the filter below.
    const host = "pending-accept-log.example";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await followWith(
        stub,
        username,
        `https://${host}/users/alice`,
        async () => new Response(null, { status: 500 }),
      );
      // Filter to the specific event/actor this test cares about rather than
      // asserting the spy's total call count: under the combined
      // @dwk/activitypub + @dwk/mastodon-api run, a `DeliveryFailed` warn from
      // some other test's armed alarm can land inside this test's spy window
      // in the same workerd isolate, which would otherwise make the raw
      // call-count assertion order/isolate-dependent (flaky).
      const matching = warnSpy.mock.calls
        .map((call) => parseLogLine(call[0] as string))
        .filter(
          (line) =>
            line.event === ActivityPubLogEvent.DeliveryFailed &&
            line.targetHost === host,
        );
      expect(matching).toHaveLength(1);
      expect(matching[0]).toEqual({
        level: "warn",
        event: ActivityPubLogEvent.DeliveryFailed,
        targetHost: host,
        status: 0,
        attempts: 1,
        dropped: false,
        stage: "resolve",
      });
    } finally {
      warnSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// __client/timeline, __client/notifications, __client/entry (Mastodon client
// API phase 2, #349): owner-only internal reads over `inbox`, gated exactly
// like `__inbox`/`__following` (INTERNAL_HEADERS.internal !== "1" -> 404).
// ---------------------------------------------------------------------------

/** A Like activity from REMOTE targeting an opaque local object IRI. */
function likeActivity(
  id: string,
  object = "https://social.example/notes/1",
): Record<string, unknown> {
  return { id, type: "Like", actor: REMOTE, object };
}

/** A Create(Note) activity from REMOTE, attributed to itself (a followed post). */
function createNoteActivity(
  id: string,
  content = "hello",
): Record<string, unknown> {
  return {
    id,
    type: "Create",
    actor: REMOTE,
    object: { type: "Note", content, attributedTo: REMOTE },
  };
}

/** An Announce activity from REMOTE wrapping a bare-IRI object. */
function announceActivity(id: string, object: string): Record<string, unknown> {
  return { id, type: "Announce", actor: REMOTE, object };
}

/**
 * A Create(Note) activity from REMOTE that replies to (mentions) `inReplyTo`
 * — a post shape (Note) AND a reply, to exercise the ordering between the
 * "mention" and "timeline" branches of `#classifyClientEntry`.
 */
function mentionCreateActivity(
  id: string,
  inReplyTo: string,
  content = "hey you",
): Record<string, unknown> {
  return {
    id,
    type: "Create",
    actor: REMOTE,
    object: { type: "Note", content, attributedTo: REMOTE, inReplyTo },
  };
}

/** A GET to a `__client/*` internal route, with the internal marker set. */
function clientRequest(username: string, pathAndQuery: string): Request {
  const iris = deriveIris(BASE, username);
  return new Request(`${iris.id}${pathAndQuery}`, {
    headers: {
      [INTERNAL_HEADERS.config]: cfgHeader(username),
      [INTERNAL_HEADERS.internal]: "1",
    },
  });
}

/** Have the owner follow `REMOTE`: the home timeline has its posts. */
function followRemote(state: DurableObjectState): void {
  state.storage.sql.exec(
    `INSERT INTO following (actor, state, added_at) VALUES (?, 'accepted', 0)`,
    REMOTE,
  );
}

describe("__client/timeline", () => {
  it("404s without the internal marker", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        new Request(`${iris.id}/__client/timeline`, {
          headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
        }),
      );
      expect(res.status).toBe(404);
    });
  });

  it("returns Create/Note rows newest-first, excluding Like rows", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      followRemote(state);
      await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify(
            likeActivity("https://remote.example/activities/timeline-like"),
          ),
        ),
      );
      await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify(
            createNoteActivity(
              "https://remote.example/activities/timeline-create",
            ),
          ),
        ),
      );

      const res = await instance.fetch(
        clientRequest(username, "/__client/timeline?limit=10"),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        items: { activity: { type: string } }[];
      };
      expect(body.items).toHaveLength(1);
      expect(body.items[0]?.activity.type).toBe("Create");
    });
  });

  it("has only the posts of accounts that the owner followed at that time, or follows now", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const { sql } = state.storage;
      const receive = async (id: string) => {
        const activity = createNoteActivity(`${REMOTE}/${id}`);
        const res = await instance.fetch(
          inboxRequest(username, JSON.stringify(activity)),
        );
        expect(res.status).toBe(202);
      };
      const home = async () => {
        const res = await instance.fetch(
          clientRequest(username, "/__client/timeline?limit=10"),
        );
        const { items } = (await res.json()) as {
          items: { activity: { id: string } }[];
        };
        return items.map(({ activity }) => activity.id.split("/").pop());
      };
      await receive("stranger");
      expect(await home()).toEqual([]);
      followRemote(state);
      await receive("followed");
      expect(await home()).toEqual(["followed", "stranger"]);
      sql.exec(`DELETE FROM following`);
      expect(await home()).toEqual(["followed"]);
      // A row from before the column.
      sql.exec(`UPDATE inbox SET followed = NULL`);
      expect(await home()).toEqual(["followed", "stranger"]);
    });
  });

  it("paginates with max_received_at + tie_seq without skipping or duplicating", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      followRemote(state);
      const ids = [
        "https://remote.example/activities/page-1",
        "https://remote.example/activities/page-2",
        "https://remote.example/activities/page-3",
      ];
      for (const id of ids) {
        const res = await instance.fetch(
          inboxRequest(username, JSON.stringify(createNoteActivity(id))),
        );
        expect(res.status).toBe(202);
      }

      type Page = {
        items: {
          seq: number;
          receivedAt: number;
          activity: { id: string };
        }[];
      };

      const page1Res = await instance.fetch(
        clientRequest(username, "/__client/timeline?limit=2"),
      );
      const page1 = (await page1Res.json()) as Page;
      // Newest-first: page-3, then page-2.
      expect(page1.items.map((i) => i.activity.id)).toEqual([ids[2], ids[1]]);

      const last = page1.items[1]!;
      const page2Res = await instance.fetch(
        clientRequest(
          username,
          `/__client/timeline?limit=2&max_received_at=${last.receivedAt}&tie_seq=${last.seq}`,
        ),
      );
      const page2 = (await page2Res.json()) as Page;
      expect(page2.items.map((i) => i.activity.id)).toEqual([ids[0]]);

      // Combined across both pages: exactly the 3 ids, in order, no
      // duplication and no gap even when several rows share a `received_at`
      // millisecond (the common case under a fast test clock).
      const combined = [...page1.items, ...page2.items].map(
        (i) => i.activity.id,
      );
      expect(combined).toEqual([ids[2], ids[1], ids[0]]);
    });
  });
});

describe("__client/notifications", () => {
  it("404s without the internal marker", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        new Request(`${iris.id}/__client/notifications`, {
          headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
        }),
      );
      expect(res.status).toBe(404);
    });
  });

  it("classifies Like as favourite, Announce as reblog, and a new follower's Follow as follow", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      // A *new* follower's Follow is stored in `inbox` (alongside its
      // `followers` row) so the notifications read can surface it; a distinct
      // re-Follow (fresh activity id, same still-recorded follower) is not a
      // fresh notification and stores no second row.
      const follow = (id: string) =>
        JSON.stringify({
          id: `https://remote.example/activities/${id}`,
          type: "Follow",
          actor: REMOTE,
          object: iris.id,
        });
      const followRes = await instance.fetch(
        inboxRequest(username, follow("notif-follow")),
      );
      expect(followRes.status).toBe(202);
      const refollowRes = await instance.fetch(
        inboxRequest(username, follow("notif-refollow")),
      );
      expect(refollowRes.status).toBe(202);
      const followRows = state.storage.sql
        .exec<{
          n: number;
        }>(`SELECT COUNT(*) AS n FROM inbox WHERE json LIKE '%"Follow"%'`)
        .one().n;
      expect(followRows).toBe(1);

      await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify(
            likeActivity(
              "https://remote.example/activities/notif-like",
              `${iris.id}/posts/own-id`,
            ),
          ),
        ),
      );
      await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify(
            announceActivity(
              "https://remote.example/activities/notif-announce",
              `${iris.id}/posts/own-id`,
            ),
          ),
        ),
      );

      const res = await instance.fetch(
        clientRequest(username, "/__client/notifications?limit=10"),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        items: { activity: { id: string; type: string } }[];
      };
      expect(body.items).toHaveLength(3);
      expect(body.items.map((i) => i.activity.type).sort()).toEqual([
        "Announce",
        "Follow",
        "Like",
      ]);
      expect(
        body.items.some(
          (i) =>
            i.activity.id === "https://remote.example/activities/notif-follow",
        ),
      ).toBe(true);
    });
  });

  it("lists a boost only when it is of the owner's own post", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      const site = "https://blog.example/posts/1";
      state.storage.sql.exec(
        `INSERT INTO outbox (id, json, published_at) VALUES (?, ?, ?)`,
        `${iris.outbox}/site-post`,
        JSON.stringify({
          id: `${iris.outbox}/site-post`,
          type: "Create",
          actor: iris.id,
          object: { id: site, type: "Article" },
        }),
        Date.now(),
      );
      const boosts: [string, unknown][] = [
        ["own", `${iris.id}/posts/1`],
        ["own-embedded", { id: `${iris.id}/posts/2`, type: "Note" }],
        ["own-site-address", site],
        ["strangers", "https://other.example/users/ann/statuses/1"],
        ["look-alike", `${iris.id}2/posts/1`],
      ];
      for (const [name, object] of boosts) {
        const res = await instance.fetch(
          inboxRequest(
            username,
            JSON.stringify({
              ...announceActivity(
                `https://remote.example/activities/boost-${name}`,
                "",
              ),
              object,
            }),
          ),
        );
        expect(res.status).toBe(202);
      }
      const list = async (kind: string) => {
        const res = await instance.fetch(
          clientRequest(username, `/__client/${kind}?limit=10`),
        );
        const body = (await res.json()) as {
          items: { activity: { id: string } }[];
        };
        return body.items
          .map((i) => i.activity.id.split("/boost-")[1])
          .filter((name) => name !== undefined);
      };
      expect(await list("notifications")).toEqual([
        "own-site-address",
        "own-embedded",
        "own",
      ]);
      expect(await list("timeline")).toEqual([]);
    });
  });

  it(
    "finds a match in a later internal batch when the first batch (size " +
      "max(limit*4, 40)) has zero matches — regression: the cursor-" +
      "continuation clause must apply to every batch after the first " +
      "regardless of how many matches have been found so far, or a zero-" +
      "match first batch re-issues the same query forever",
    async () => {
      const { username, iris, stub } = freshUser();
      await runInDurableObject(stub, async (instance) => {
        // Deliver the favourite (Like) row FIRST so it gets the lowest
        // seq/received_at — i.e. it's the *oldest* row. With limit=1, BATCH
        // = max(1*4, 40) = 40, and the default order is `received_at DESC,
        // seq DESC` (newest first), so the first internal batch of 40 rows
        // is exactly the 40 timeline (Create/Note) rows below, and the
        // older Like row is only reachable via a second, cursor-continued
        // batch.
        const likeId = "https://remote.example/activities/batch-miss-like";
        const likeRes = await instance.fetch(
          inboxRequest(
            username,
            JSON.stringify(likeActivity(likeId, `${iris.id}/posts/own-id`)),
          ),
        );
        expect(likeRes.status).toBe(202);

        for (let i = 0; i < 40; i++) {
          const res = await instance.fetch(
            inboxRequest(
              username,
              JSON.stringify(
                createNoteActivity(
                  `https://remote.example/activities/batch-miss-create-${i}`,
                ),
              ),
            ),
          );
          expect(res.status).toBe(202);
        }

        const res = await instance.fetch(
          clientRequest(username, "/__client/notifications?limit=1"),
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          items: { activity: { id: string; type: string } }[];
        };
        expect(body.items).toHaveLength(1);
        expect(body.items[0]?.activity.id).toBe(likeId);
      });
    },
    20_000,
  );

  it("classifies a reply Create(Note) targeting this actor as mention, not timeline (regression: post-shape check must not shadow inReplyTo)", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      followRemote(state);
      const mentionId = "https://remote.example/activities/notif-mention";
      const plainTimelineId =
        "https://remote.example/activities/notif-plain-timeline";
      const mentionRes = await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify(
            mentionCreateActivity(mentionId, `${iris.id}/posts/own-status-1`),
          ),
        ),
      );
      expect(mentionRes.status).toBe(202);
      // A plain top-level Create/Note with no inReplyTo — must still land in
      // the timeline, not notifications (no regression on the ordinary case).
      const plainRes = await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify(createNoteActivity(plainTimelineId)),
        ),
      );
      expect(plainRes.status).toBe(202);

      const notifRes = await instance.fetch(
        clientRequest(username, "/__client/notifications?limit=10"),
      );
      expect(notifRes.status).toBe(200);
      const notifBody = (await notifRes.json()) as {
        items: { activity: { id: string; type: string } }[];
      };
      const notifIds = notifBody.items.map((i) => i.activity.id);
      expect(notifIds).toContain(mentionId);
      expect(notifIds).not.toContain(plainTimelineId);

      const timelineRes = await instance.fetch(
        clientRequest(username, "/__client/timeline?limit=10"),
      );
      expect(timelineRes.status).toBe(200);
      const timelineBody = (await timelineRes.json()) as {
        items: { activity: { id: string; type: string } }[];
      };
      const timelineIds = timelineBody.items.map((i) => i.activity.id);
      expect(timelineIds).not.toContain(mentionId);
      expect(timelineIds).toContain(plainTimelineId);
    });
  });
});

describe("__client/entry", () => {
  it("404s without the internal marker", async () => {
    const { username, iris, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(
        new Request(`${iris.id}/__client/entry?received_at=1`, {
          headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
        }),
      );
      expect(res.status).toBe(404);
    });
  });

  it("looks up a single row by received_at, 404s when there is none", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      followRemote(state);
      await instance.fetch(
        inboxRequest(
          username,
          JSON.stringify(
            createNoteActivity("https://remote.example/activities/entry-1"),
          ),
        ),
      );
      const timeline = await instance.fetch(
        clientRequest(username, "/__client/timeline?limit=1"),
      );
      const { items } = (await timeline.json()) as {
        items: { seq: number; receivedAt: number; activity: { id: string } }[];
      };
      const found = items[0]!;

      const entryRes = await instance.fetch(
        clientRequest(
          username,
          `/__client/entry?received_at=${found.receivedAt}&seq_low=${found.seq % 32768}`,
        ),
      );
      expect(entryRes.status).toBe(200);
      const entry = (await entryRes.json()) as {
        activity: { id: string };
      };
      expect(entry.activity.id).toBe(
        "https://remote.example/activities/entry-1",
      );

      const missing = await instance.fetch(
        clientRequest(username, "/__client/entry?received_at=999999999"),
      );
      expect(missing.status).toBe(404);
    });
  });
});

describe("__client/follow_requests (#473)", () => {
  function followRequestsRequest(username: string, internal = true): Request {
    const iris = deriveIris(BASE, username);
    const headers: Record<string, string> = {
      [INTERNAL_HEADERS.config]: cfgHeader(username),
    };
    if (internal) headers[INTERNAL_HEADERS.internal] = "1";
    return new Request(`${iris.id}/__client/follow_requests`, { headers });
  }

  it("404s without the internal header", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(followRequestsRequest(username, false));
      expect(res.status).toBe(404);
    });
  });

  it("lists only accepted_at IS NULL rows, oldest first", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at) VALUES (?, NULL, ?, NULL)`,
        "https://remote.example/users/newer-pending",
        20,
      );
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at) VALUES (?, NULL, ?, NULL)`,
        "https://remote.example/users/older-pending",
        10,
      );
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at, accepted_at) VALUES (?, ?, ?, ?)`,
        "https://remote.example/users/already-confirmed",
        "https://remote.example/users/already-confirmed/inbox",
        5,
        999,
      );

      const res = await instance.fetch(followRequestsRequest(username));
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        items: { actor: string; added_at: number }[];
        total: number;
      };
      expect(body.total).toBe(2);
      expect(body.items.map((i) => i.actor)).toEqual([
        "https://remote.example/users/older-pending",
        "https://remote.example/users/newer-pending",
      ]);
    });
  });
});

describe("gone followers (410 actor document)", () => {
  const GONE = "https://remote.example/users/gone";

  function goneReport(
    username: string,
    actor: unknown,
    internal = true,
  ): Request {
    const iris = deriveIris(BASE, username);
    return new Request(`${iris.id}/__gone`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [INTERNAL_HEADERS.config]: cfgHeader(username),
        ...(internal ? { [INTERNAL_HEADERS.internal]: "1" } : {}),
      },
      body: JSON.stringify({ actor }),
    });
  }

  function resolveRequest(username: string): Request {
    const iris = deriveIris(BASE, username);
    return new Request(`${iris.id}/__resolve`, {
      headers: { [INTERNAL_HEADERS.config]: cfgHeader(username) },
    });
  }

  function seedFollower(
    sql: SqlStorage,
    actor: string,
    inbox = `${actor}/inbox`,
  ): void {
    sql.exec(
      `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, ?)`,
      actor,
      inbox,
      Date.now(),
    );
  }

  function goneRows(sql: SqlStorage): number {
    return sql
      .exec<{
        n: number;
      }>(`SELECT COUNT(*) AS n FROM pending_accept WHERE kind = 'gone'`)
      .one().n;
  }

  function isFollower(sql: SqlStorage, actor: string): boolean {
    return (
      sql
        .exec<{
          n: number;
        }>(`SELECT COUNT(*) AS n FROM followers WHERE actor = ?`, actor)
        .one().n > 0
    );
  }

  it("refuses the report without the internal marker", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollower(state.storage.sql, GONE);
      const res = await instance.fetch(goneReport(username, GONE, false));
      expect(res.status).toBe(404);
      expect(goneRows(state.storage.sql)).toBe(0);
    });
  });

  it("400s a report that names no actor", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance) => {
      const res = await instance.fetch(goneReport(username, 42));
      expect(res.status).toBe(400);
    });
  });

  it("ignores an actor that is not a follower, without any fetch", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) =>
      withFetch(
        async () => {
          throw new Error("a non-follower's report must not fetch");
        },
        async () => {
          seedFollower(state.storage.sql, REMOTE);
          const res = await instance.fetch(goneReport(username, GONE));
          expect(res.status).toBe(202);
          expect(goneRows(state.storage.sql)).toBe(0);
          expect(isFollower(state.storage.sql, REMOTE)).toBe(true);
        },
      ),
    );
  });

  it("queues one check per follower and does not fetch on the report", async () => {
    const { username, stub } = freshUser();
    let fetches = 0;
    await runInDurableObject(stub, async (instance, state) =>
      withFetch(
        async () => {
          fetches += 1;
          throw new Error("the report must not reach outbound fetch");
        },
        async () => {
          seedFollower(state.storage.sql, GONE);
          expect(
            (await instance.fetch(goneReport(username, GONE))).status,
          ).toBe(202);
          await instance.fetch(goneReport(username, GONE));
          expect(goneRows(state.storage.sql)).toBe(1);
          expect(fetches).toBe(0);
          // The follower stays until the alarm confirms the 410.
          expect(isFollower(state.storage.sql, GONE)).toBe(true);
          expect(await state.storage.getAlarm()).not.toBeNull();
        },
      ),
    );
  });

  it("removes the follower when the alarm's own fetch also gets 410 from its origin", async () => {
    const { username, stub } = freshUser();
    const fetched: string[] = [];
    await runInDurableObject(stub, async (instance, state) => {
      seedFollower(state.storage.sql, GONE);
      seedFollower(state.storage.sql, REMOTE);
      await instance.fetch(goneReport(username, GONE));
      await withFetch(
        async (url) => {
          fetched.push(String(url));
          return new Response("Gone", { status: 410 });
        },
        () => instance.fetch(resolveRequest(username)),
      );
      expect(fetched).toEqual([GONE]);
      expect(isFollower(state.storage.sql, GONE)).toBe(false);
      // Only the reported follower is removed.
      expect(isFollower(state.storage.sql, REMOTE)).toBe(true);
      expect(goneRows(state.storage.sql)).toBe(0);
    });
  });

  it("keeps the follower when the actor document answers 200 again", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollower(state.storage.sql, GONE);
      await instance.fetch(goneReport(username, GONE));
      await withFetch(
        async () =>
          new Response(JSON.stringify({ id: GONE, type: "Person" }), {
            headers: { "content-type": "application/activity+json" },
          }),
        () => instance.fetch(resolveRequest(username)),
      );
      expect(isFollower(state.storage.sql, GONE)).toBe(true);
      expect(goneRows(state.storage.sql)).toBe(0);
    });
  });

  it.each([404, 503])(
    "keeps the follower and retries the check on a %i",
    async (status) => {
      const { username, stub } = freshUser();
      await runInDurableObject(stub, async (instance, state) => {
        seedFollower(state.storage.sql, GONE);
        await instance.fetch(goneReport(username, GONE));
        await withFetch(
          async () => new Response(null, { status }),
          () => instance.fetch(resolveRequest(username)),
        );
        expect(isFollower(state.storage.sql, GONE)).toBe(true);
        const row = state.storage.sql
          .exec<{
            attempts: number;
          }>(`SELECT attempts FROM pending_accept WHERE kind = 'gone'`)
          .one();
        expect(row.attempts).toBe(1);
      });
    },
  );

  it("does not remove the follower for a 410 served from another origin", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollower(state.storage.sql, GONE);
      await instance.fetch(goneReport(username, GONE));
      await withFetch(
        async (url) =>
          String(url).startsWith("https://remote.example/")
            ? new Response(null, {
                status: 302,
                headers: { location: "https://other.example/gone" },
              })
            : new Response("Gone", { status: 410 }),
        () => instance.fetch(resolveRequest(username)),
      );
      expect(isFollower(state.storage.sql, GONE)).toBe(true);
      expect(goneRows(state.storage.sql)).toBe(1);
    });
  });

  function queueDelivery(sql: SqlStorage, inbox: string): void {
    sql.exec(
      `INSERT INTO delivery (inbox, json, attempts, next_at) VALUES (?, '{}', 0, ?)`,
      inbox,
      Date.now() + 3_600_000,
    );
  }

  function deliveriesTo(sql: SqlStorage, inbox: string): number {
    return sql
      .exec<{
        n: number;
      }>(`SELECT COUNT(*) AS n FROM delivery WHERE inbox = ?`, inbox)
      .one().n;
  }

  async function removeGone(
    instance: { fetch(request: Request): Promise<Response> },
    username: string,
  ): Promise<void> {
    await instance.fetch(goneReport(username, GONE));
    await withFetch(
      async () => new Response("Gone", { status: 410 }),
      () => instance.fetch(resolveRequest(username)),
    );
  }

  it("purges the queued deliveries to a removed follower's personal inbox", async () => {
    const { username, stub } = freshUser();
    const personal = `${GONE}/inbox`;
    const other = "https://elsewhere.example/inbox";
    await runInDurableObject(stub, async (instance, state) => {
      const sql = state.storage.sql;
      seedFollower(sql, GONE, personal);
      queueDelivery(sql, personal);
      queueDelivery(sql, personal);
      queueDelivery(sql, other);
      await removeGone(instance, username);
      expect(isFollower(sql, GONE)).toBe(false);
      expect(deliveriesTo(sql, personal)).toBe(0);
      expect(deliveriesTo(sql, other)).toBe(1);
    });
  });

  it("keeps the queued deliveries to a shared inbox, which serves the live instance", async () => {
    const { username, stub } = freshUser();
    const shared = "https://remote.example/inbox";
    await runInDurableObject(stub, async (instance, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `INSERT INTO followers (actor, inbox, shared_inbox, added_at) VALUES (?, ?, ?, ?)`,
        GONE,
        shared,
        shared,
        Date.now(),
      );
      queueDelivery(sql, shared);
      await removeGone(instance, username);
      expect(isFollower(sql, GONE)).toBe(false);
      expect(deliveriesTo(sql, shared)).toBe(1);
    });
  });

  it("keeps the queued deliveries to an inbox another follower still uses", async () => {
    const { username, stub } = freshUser();
    const inbox = "https://remote.example/inbox";
    await runInDurableObject(stub, async (instance, state) => {
      const sql = state.storage.sql;
      seedFollower(sql, GONE, inbox);
      seedFollower(sql, REMOTE, inbox);
      queueDelivery(sql, inbox);
      await removeGone(instance, username);
      expect(isFollower(sql, GONE)).toBe(false);
      expect(deliveriesTo(sql, inbox)).toBe(1);
    });
  });

  it("matches the follower IRI exactly, so a non-canonical stored IRI is not removed", async () => {
    // `goneActor` is WHATWG-canonical (`new URL(...).href`); `followers.actor`
    // is stored as the `Follow` sent it. Like the `Undo`/`Delete`/`Reject`
    // lookups, the report matches only the exact string.
    const { username, stub } = freshUser();
    const stored = "https://REMOTE.example:443/users/gone";
    await runInDurableObject(stub, async (instance, state) => {
      seedFollower(state.storage.sql, stored);
      const res = await instance.fetch(goneReport(username, GONE));
      expect(res.status).toBe(202);
      expect(goneRows(state.storage.sql)).toBe(0);
      expect(isFollower(state.storage.sql, stored)).toBe(true);
    });
  });

  it("drops a queued check, without a fetch, when the follower already left", async () => {
    const { username, stub } = freshUser();
    await runInDurableObject(stub, async (instance, state) => {
      seedFollower(state.storage.sql, GONE);
      await instance.fetch(goneReport(username, GONE));
      state.storage.sql.exec(`DELETE FROM followers WHERE actor = ?`, GONE);
      await withFetch(
        async () => {
          throw new Error("a check for a former follower must not fetch");
        },
        () => instance.fetch(resolveRequest(username)),
      );
      expect(goneRows(state.storage.sql)).toBe(0);
    });
  });
});

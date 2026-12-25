import { env, runInDurableObject } from "cloudflare:test";
import { encodeSnowflake } from "@dwk/mastodon-api";
import { afterEach, beforeAll, vi } from "vitest";

import {
  createActivityPub,
  resolveConfig,
  type ActivityPubConfig,
  type ActivityPubObject,
  type ActivityPubEnv,
} from "../src/index.js";
import { INTERNAL_HEADERS } from "../src/config.js";
import { forwardedConfig } from "../src/handler.js";
import { buildMastodonBackend } from "../src/mastodon-api.js";

/**
 * An owner with a real Durable Object, driven through the Mastodon client
 * backend, with stubbed peers.
 */

const testEnv = env as unknown as ActivityPubEnv;
const BASE = "https://client.example";
// Hosts of their own: `object.test.ts` counts the log lines for some others.
export const ALICE = "https://a.friend.example/users/alice";
export const NEW_ALICE = "https://b.friend.example/users/alice";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const HELD_AT = 1_790_000_000_000;
const AS2 = { "content-type": "application/activity+json" };

export type Json = Record<string, unknown>;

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
  const der = (await crypto.subtle.exportKey(
    "pkcs8",
    pair.privateKey,
  )) as ArrayBuffer;
  const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----`;
});

afterEach(() => {
  vi.restoreAllMocks();
});

export async function makeOwner(overrides: Partial<ActivityPubConfig> = {}) {
  const actorConfig = {
    baseUrl: BASE,
    actor: { username: `kim-${crypto.randomUUID().slice(0, 8)}` },
    publicKeyPem: "PUBLIC-PEM",
    privateKeyPem,
    ...overrides,
  };
  const config = resolveConfig(actorConfig);
  const me = config.iris.id;
  const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(me));
  // Only `deliver` runs the alarm, so that a test sees the state before it.
  await runInDurableObject(stub, async (_instance, state) => {
    vi.spyOn(state.storage, "setAlarm").mockResolvedValue();
  });
  const backend = buildMastodonBackend({ config, actor: testEnv.ACTOR });
  const sql = <T>(query: string, ...args: unknown[]) =>
    runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql.exec(query, ...args).toArray() as T[],
    );
  return {
    me,
    config,
    backend,
    stub,
    actors: testEnv.ACTOR,
    /** Run the constructor again, as after an upgrade. */
    restart: () =>
      runInDurableObject(stub, async (instance, state) => {
        new (instance.constructor as typeof ActivityPubObject)(state, testEnv);
      }),
    sql,
    follow: (actor = ALICE) => backend.setFollowing!(actor, true),
    unfollow: (actor = ALICE) => backend.setFollowing!(actor, false),
    relationship: async (actor = ALICE) =>
      (await backend.relationships!([actor]))[0],
    /** Read the account from its server again, as an opened profile does. */
    refreshProfile: (actor: string) =>
      sql(
        `INSERT INTO actor_profile_queue (actor, attempts, next_at)
           VALUES (?, 0, 0)`,
        actor,
      ),
    accept: (actor = ALICE) =>
      sql(`UPDATE following SET state = 'accepted' WHERE actor = ?`, actor),
    /** Hold a post by `actor`, as the inbox stores it, and return its app id. */
    hold: async (actor: string, object: Json = {}) => {
      const id = `${actor}/${crypto.randomUUID()}`;
      const activity = {
        id: `${id}/activity`,
        type: "Create",
        actor,
        to: [PUBLIC],
        object: {
          id,
          type: "Note",
          attributedTo: actor,
          to: [PUBLIC],
          ...object,
        },
      };
      const [row] = await sql<{ seq: number }>(
        `INSERT INTO inbox (id, json, received_at, object_type)
           VALUES (?, ?, ?, 'Note') RETURNING seq`,
        activity.id,
        JSON.stringify(activity),
        HELD_AT,
      );
      return { iri: id, status: encodeSnowflake(HELD_AT, row!.seq, 0) };
    },
    /**
     * An activity that a peer sends, with a signature that is right. `signer` is
     * for one that names no actor.
     */
    receive: (activity: Json, signer = activity.actor as string) =>
      stub.fetch(
        new Request(config.iris.inbox, {
          method: "POST",
          headers: {
            ...AS2,
            [INTERNAL_HEADERS.config]: JSON.stringify(forwardedConfig(config)),
            [INTERNAL_HEADERS.signedActor]: signer,
          },
          body: JSON.stringify(activity),
        }),
      ),
    /** What anyone gets at one of the actor's public addresses. */
    read: (url: string) =>
      createActivityPub(actorConfig)(
        new Request(url, { headers: { accept: "application/activity+json" } }),
        testEnv,
        {} as ExecutionContext,
      ),
    /** The owner's activities in the outbox, oldest first. */
    outbox: async () =>
      (await sql<{ json: string }>(`SELECT json FROM outbox ORDER BY seq`)).map(
        (row) => JSON.parse(row.json) as Json,
      ),
    /**
     * One alarm pass, with every waiting row due. Returns what each peer got.
     * `answer` is the status of an inbox, and `docs` adds to an actor document.
     * An address with a number answers with that status.
     */
    deliver: async (
      answer: number = 202,
      docs: Record<string, Json | number> = {},
      onFetch: (url: string) => Promise<unknown> = async () => {},
    ) => {
      const sent: { inbox: string; activity: Json }[] = [];
      await runInDurableObject(stub, async (instance, state) => {
        for (const table of ["pending_accept", "delivery", "featured_in"]) {
          state.storage.sql.exec(
            `UPDATE ${table} SET next_at = 0 WHERE next_at IS NOT NULL`,
          );
        }
        vi.stubGlobal(
          "fetch",
          async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            await onFetch(url);
            if (init?.method !== "POST") {
              const known = docs[url];
              if (typeof known === "number") {
                return new Response(null, { status: known });
              }
              const doc = {
                id: url,
                type: "Person",
                inbox: `${url}/in`,
                ...known,
              };
              return new Response(JSON.stringify(doc), { headers: AS2 });
            }
            const body = await new Response(init.body).text();
            sent.push({ inbox: url, activity: JSON.parse(body) as Json });
            return new Response(null, { status: answer });
          },
        );
        try {
          await instance.alarm();
        } finally {
          vi.unstubAllGlobals();
        }
      });
      return sent;
    },
  };
}

import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createActivityPub,
  type ActivityPubConfig,
  type ActivityPubEnv,
} from "./index.js";
import { INTERNAL_HEADERS, resolveConfig } from "./config.js";
import { forwardedConfig } from "./handler.js";
import {
  PROFILE_UPDATE_DELAY_MS,
  profileSource,
  type ProfileReport,
} from "./profile.js";

/**
 * A changed profile reaches followers as one `Update` of the actor (#644),
 * driven through the real front door and Durable Object with a stubbed
 * outbound `fetch`.
 */

const testEnv = env as unknown as ActivityPubEnv;
const ctx = {} as ExecutionContext;

const BASE = "https://social.example";
const TOKEN = "owner-token";
const HOUR = 60 * 60_000;

let publicKeyPem: string;
let privateKeyPem: string;

function toPem(der: ArrayBuffer, label: string): string {
  const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  return `-----BEGIN ${label}-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----`;
}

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
  publicKeyPem = toPem(
    (await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer,
    "PUBLIC KEY",
  );
  privateKeyPem = toPem(
    (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
    "PRIVATE KEY",
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Move the clock forward: past the settle delay, or an isolate's memory. */
function advance(ms: number): void {
  const now = Date.now() + ms;
  vi.spyOn(Date, "now").mockReturnValue(now);
}

type Profile = Partial<ActivityPubConfig["actor"]>;

/** One actor whose profile a test can redeploy with changes. */
async function makeActor() {
  const username = `pat-${crypto.randomUUID().slice(0, 8)}`;
  const id = `${BASE}/users/${username}`;
  const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(id));
  // The alarm is recorded, and only `runAlarm` runs it. A delivery is due at
  // once, so a real alarm could otherwise fire first, fail (tests have no
  // network), and put the delivery off before the test stubs `fetch`.
  let alarmAt = Infinity;
  await runInDurableObject(stub, async (_instance, state) => {
    vi.spyOn(state.storage, "setAlarm").mockImplementation(async (at) => {
      alarmAt = Number(at);
    });
  });
  const config = (
    profile: Profile = {},
    overrides: Partial<ActivityPubConfig> = {},
  ): ActivityPubConfig => ({
    baseUrl: BASE,
    actor: { username, name: "Pat", ...profile },
    publicKeyPem,
    privateKeyPem,
    publishToken: TOKEN,
    ...overrides,
  });

  /** A request to a newly deployed Worker with this profile. */
  const visit = async (profile: Profile = {}) => {
    const res = await createActivityPub(config(profile))(
      new Request(id),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  };

  const follow = (actor: string, inbox: string | null) =>
    runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, 1)`,
        actor,
        inbox,
      );
    });

  /** Run the alarm if one is due; returns what each inbox received. */
  const runAlarm = async () => {
    const sent: { inbox: string; activity: Record<string, unknown> }[] = [];
    if (alarmAt > Date.now()) return sent;
    alarmAt = Infinity;
    await runInDurableObject(stub, async (instance) => {
      vi.stubGlobal(
        "fetch",
        async (input: string | URL | Request, init?: RequestInit) => {
          sent.push({
            inbox: String(input),
            activity: JSON.parse(
              new TextDecoder().decode(init?.body as Uint8Array),
            ) as Record<string, unknown>,
          });
          return new Response(null, { status: 202 });
        },
      );
      try {
        await instance.alarm();
      } finally {
        vi.unstubAllGlobals();
      }
    });
    return sent;
  };

  const outboxTotal = async () => {
    const res = await createActivityPub(config())(
      new Request(`${id}/outbox`),
      testEnv,
      ctx,
    );
    return ((await res.json()) as { totalItems: number }).totalItems;
  };

  /** The owner's own publish to the outbox. */
  const publish = (
    activity: unknown,
    { profile = {}, query = "", token = TOKEN } = {} as {
      profile?: Profile;
      query?: string;
      token?: string;
    },
  ) =>
    createActivityPub(config(profile))(
      new Request(`${id}/outbox${query}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(activity),
      }),
      testEnv,
      ctx,
    );

  /** A report made straight to the DO, as the front door of one isolate does. */
  const report = (fields: Partial<ProfileReport>, internal = true) =>
    stub.fetch(`${id}/__profile`, {
      method: "POST",
      headers: {
        [INTERNAL_HEADERS.config]: JSON.stringify(
          forwardedConfig(resolveConfig(config())),
        ),
        ...(internal ? { [INTERNAL_HEADERS.internal]: "1" } : {}),
      },
      body: JSON.stringify({
        action: "compare",
        since: 0,
        document: { id, name: fields.source, followers: `${id}/followers` },
        ...fields,
      }),
    });

  return {
    id,
    stub,
    config,
    visit,
    follow,
    runAlarm,
    outboxTotal,
    publish,
    report,
  };
}

const ALICE = "https://one.example/users/alice/inbox";
const BOB = "https://two.example/users/bob/inbox";
const FIELDS = [{ name: "Blog", value: "https://blog.example/" }];

describe("a changed profile", () => {
  it("sends one Update with the served actor to each follower's inbox", async () => {
    const actor = await makeActor();
    await actor.follow("https://one.example/users/alice", ALICE);
    await actor.follow("https://two.example/users/bob", BOB);
    await actor.visit();

    const served = await actor.visit({ fields: FIELDS });
    advance(PROFILE_UPDATE_DELAY_MS);
    const sent = await actor.runAlarm();

    expect(sent.map((s) => s.inbox).sort()).toEqual([ALICE, BOB]);
    const { "@context": context, ...object } = served;
    for (const { activity } of sent) {
      expect(activity).toEqual({
        "@context": context,
        id: expect.stringMatching(
          new RegExp(`^${actor.id}#updates/[0-9a-f-]+$`),
        ) as string,
        type: "Update",
        actor: actor.id,
        to: ["https://www.w3.org/ns/activitystreams#Public"],
        cc: [`${actor.id}/followers`],
        object,
      });
    }
    expect(object.attachment).toHaveLength(1);

    // Told once: neither the alarm nor a later request sends it again.
    expect(await actor.runAlarm()).toEqual([]);
    advance(2 * HOUR);
    await actor.visit({ fields: FIELDS });
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(await actor.runAlarm()).toEqual([]);
  });

  it("leaves the outbox total unchanged", async () => {
    const actor = await makeActor();
    await actor.follow("https://one.example/users/alice", ALICE);
    await actor.visit();
    await actor.visit({ fields: FIELDS });
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(await actor.runAlarm()).toHaveLength(1);
    expect(await actor.outboxTotal()).toBe(0);
  });

  it("sends nothing after a restart with no change", async () => {
    const actor = await makeActor();
    await actor.follow("https://one.example/users/alice", ALICE);
    await actor.visit({ fields: FIELDS });
    await evictDurableObject(actor.stub);
    // Past the isolate's memory, so the DO really compares again.
    advance(2 * HOUR);
    await actor.visit({ fields: FIELDS });
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(await actor.runAlarm()).toEqual([]);
  });

  it("sends nothing on the first run, when nothing is recorded yet", async () => {
    const actor = await makeActor();
    // The followers an upgraded site already has.
    await actor.follow("https://one.example/users/alice", ALICE);
    await actor.visit({ fields: FIELDS });
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(await actor.runAlarm()).toEqual([]);
  });

  it("sends nothing when only the package's own output changed", async () => {
    const actor = await makeActor();
    await actor.follow("https://one.example/users/alice", ALICE);
    const source = profileSource(actor.config());
    const document = { id: actor.id, followers: `${actor.id}/followers` };
    await actor.report({ source, document });
    await actor.report({ source, document: { ...document, newTerm: true } });
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(await actor.runAlarm()).toEqual([]);
  });

  it("waits until quick changes settle, then sends only the last", async () => {
    const actor = await makeActor();
    await actor.follow("https://one.example/users/alice", ALICE);
    await actor.visit();
    await actor.visit({ name: "First" });
    advance(PROFILE_UPDATE_DELAY_MS - 1000);
    await actor.visit({ name: "Second" });
    // The first change alone would be due now; the second restarted the delay.
    advance(1000);
    expect(await actor.runAlarm()).toEqual([]);
    advance(PROFILE_UPDATE_DELAY_MS);
    const sent = await actor.runAlarm();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.activity.object).toMatchObject({ name: "Second" });
  });

  it("is not postponed by another report of the same change", async () => {
    const actor = await makeActor();
    await actor.follow("https://one.example/users/alice", ALICE);
    await actor.report({ source: "old", since: 1 });
    await actor.report({ source: "new", since: 2 });
    advance(PROFILE_UPDATE_DELAY_MS - 1000);
    await actor.report({ source: "new", since: 3 });
    advance(1000);
    expect(await actor.runAlarm()).toHaveLength(1);
  });

  it("sends nothing when the change is undone before it is sent", async () => {
    const actor = await makeActor();
    await actor.follow("https://one.example/users/alice", ALICE);
    await actor.visit();
    await actor.visit({ name: "Typo" });
    await actor.visit();
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(await actor.runAlarm()).toEqual([]);
  });

  it("sends one copy to a shared inbox, and none to a pending follower", async () => {
    const actor = await makeActor();
    const shared = "https://big.example/inbox";
    await actor.follow("https://big.example/users/a", shared);
    await actor.follow("https://big.example/users/b", shared);
    await actor.follow("https://two.example/users/pending", null);
    await actor.visit();
    await actor.visit({ summary: "New bio" });
    advance(PROFILE_UPDATE_DELAY_MS);
    expect((await actor.runAlarm()).map((s) => s.inbox)).toEqual([shared]);
  });
});

describe("an isolate of the previous deploy", () => {
  /** An actor told "old", then "new" by an isolate that started later. */
  async function redeployed() {
    const actor = await makeActor();
    await actor.follow("https://one.example/users/alice", ALICE);
    await actor.report({ source: "old", since: 10 });
    await actor.report({ source: "new", since: 20 });
    return actor;
  }
  const names = (sent: { activity: Record<string, unknown> }[]) =>
    sent.map((s) => (s.activity.object as { name: string }).name);

  it("does not cancel a change that waits to be sent", async () => {
    const actor = await redeployed();
    await actor.report({ source: "old", since: 10 });
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(names(await actor.runAlarm())).toEqual(["new"]);
  });

  it("does not send the old profile again after the change was sent", async () => {
    const actor = await redeployed();
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(names(await actor.runAlarm())).toEqual(["new"]);
    await actor.report({ source: "old", since: 10 });
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(await actor.runAlarm()).toEqual([]);
  });

  it("does not send the undone profile after a real change back", async () => {
    const actor = await redeployed();
    await actor.report({ source: "old", since: 30 });
    await actor.report({ source: "new", since: 20 });
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(await actor.runAlarm()).toEqual([]);
  });

  it("sends a real change back after the change was sent", async () => {
    const actor = await redeployed();
    advance(PROFILE_UPDATE_DELAY_MS);
    await actor.runAlarm();
    await actor.report({ source: "old", since: 30 });
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(names(await actor.runAlarm())).toEqual(["old"]);
  });

  it("is refused when the owner's own Update reaches it", async () => {
    const actor = await redeployed();
    for (const action of ["send", "record"] as const) {
      const res = await actor.report({ action, source: "old", since: 10 });
      expect(res.status).toBe(409);
    }
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(names(await actor.runAlarm())).toEqual(["new"]);
  });
});

describe("the owner's own Update of the actor", () => {
  it("sends the served actor now, changed or not, outside the outbox", async () => {
    const actor = await makeActor();
    await actor.follow("https://one.example/users/alice", ALICE);
    await actor.visit();
    const res = await actor.publish({ type: "Update", object: actor.id });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ type: "Update", actor: actor.id });
    const sent = await actor.runAlarm();
    expect(sent.map((s) => s.inbox)).toEqual([ALICE]);
    expect(sent[0]!.activity.object).toMatchObject({
      id: actor.id,
      name: "Pat",
    });
    expect(await actor.outboxTotal()).toBe(0);
  });

  it("ignores an embedded profile that differs from the served one", async () => {
    const actor = await makeActor();
    await actor.follow("https://one.example/users/alice", ALICE);
    await actor.publish({
      type: "Update",
      object: { id: actor.id, type: "Person", name: "Someone else" },
    });
    const sent = await actor.runAlarm();
    expect(sent[0]!.activity.object).toMatchObject({ name: "Pat" });
  });

  it("replaces a waiting change, so followers get it once", async () => {
    const actor = await makeActor();
    await actor.follow("https://one.example/users/alice", ALICE);
    await actor.visit();
    await actor.visit({ name: "New" });
    await actor.publish(
      { type: "Update", object: actor.id },
      { profile: { name: "New" } },
    );
    expect(await actor.runAlarm()).toHaveLength(1);
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(await actor.runAlarm()).toEqual([]);
  });

  it("with ?skipDelivery=1 drops a waiting change and sends nothing", async () => {
    const actor = await makeActor();
    await actor.follow("https://one.example/users/alice", ALICE);
    await actor.visit();
    await actor.visit({ name: "Quiet" });
    const res = await actor.publish(
      { type: "Update", object: actor.id },
      { profile: { name: "Quiet" }, query: "?skipDelivery=1" },
    );
    expect(res.status).toBe(202);
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(await actor.runAlarm()).toEqual([]);
  });

  it("needs the publish token", async () => {
    const actor = await makeActor();
    await actor.follow("https://one.example/users/alice", ALICE);
    const res = await actor.publish(
      { type: "Update", object: actor.id },
      { token: "wrong" },
    );
    expect(res.status).toBe(401);
    expect(await actor.runAlarm()).toEqual([]);
  });

  it("leaves an Update of a post on the ordinary outbox path", async () => {
    const actor = await makeActor();
    const res = await actor.publish({
      type: "Update",
      object: { id: `${actor.id}/outbox/1/object`, type: "Note" },
    });
    expect(res.status).toBe(201);
    expect(await actor.outboxTotal()).toBe(1);
  });
});

describe("reporting the profile", () => {
  /** A namespace whose DO counts the profile reports it answers. */
  function fakeEnv(status: () => number) {
    const reports: ProfileReport[] = [];
    const namespace = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (request: Request) => {
          if (request.url.endsWith("/__profile"))
            reports.push(await request.json());
          return new Response(null, { status: status() });
        },
      }),
    } as unknown as DurableObjectNamespace;
    return {
      env: { ACTOR: namespace } as ActivityPubEnv,
      reports,
    };
  }

  it("happens once per isolate, even with a handler per request", async () => {
    const { id, config } = await makeActor();
    const fake = fakeEnv(() => 204);
    for (let i = 0; i < 3; i++) {
      await createActivityPub(config())(new Request(id), fake.env, ctx);
    }
    expect(fake.reports).toHaveLength(1);
    advance(2 * HOUR);
    await createActivityPub(config())(new Request(id), fake.env, ctx);
    expect(fake.reports).toHaveLength(2);
    // Still when this isolate first saw the profile, not when it reported it:
    // that is what tells an old isolate from a new deploy.
    expect(fake.reports[1]!.since).toBe(fake.reports[0]!.since);
  });

  it("never fails the request, and is tried again after a failure", async () => {
    const { id, config } = await makeActor();
    let status = 500;
    const fake = fakeEnv(() => status);
    const handler = createActivityPub(config());
    expect((await handler(new Request(id), fake.env, ctx)).status).toBe(200);
    status = 204;
    expect((await handler(new Request(id), fake.env, ctx)).status).toBe(200);
    expect(fake.reports).toHaveLength(2);
  });

  it("is refused by the DO without the internal marker", async () => {
    const actor = await makeActor();
    const res = await actor.report({ action: "send", source: "x" }, false);
    expect(res.status).toBe(404);
  });
});

describe("profileSource", () => {
  const base: ActivityPubConfig = {
    baseUrl: BASE,
    actor: { username: "pat", name: "Pat" },
    publicKeyPem: "PEM",
  };

  it("does not depend on key order or on options left undefined", () => {
    expect(
      profileSource({
        ...base,
        acctDomain: undefined,
        actor: { name: "Pat", username: "pat", summary: undefined },
      }),
    ).toBe(profileSource(base));
  });

  it("changes with each part of the published actor", () => {
    const variants: ActivityPubConfig[] = [
      { ...base, actor: { ...base.actor, fields: FIELDS } },
      { ...base, actor: { ...base.actor, published: "2026-07-05" } },
      { ...base, acctDomain: "pat.example" },
      { ...base, sharedInbox: false },
      { ...base, publicKeyPem: "OTHER" },
      { ...base, integrityKey: { kty: "OKP", x: "pub", d: "secret" } },
    ];
    const sources = variants.map(profileSource);
    expect(new Set([profileSource(base), ...sources]).size).toBe(7);
    expect(sources.join()).not.toContain("secret");
  });

  it("ignores settings that the actor document does not carry", () => {
    expect(profileSource({ ...base, privateKeyPem: "KEY", pageSize: 10 })).toBe(
      profileSource(base),
    );
  });
});

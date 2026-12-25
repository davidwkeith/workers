import { env, runInDurableObject } from "cloudflare:test";
import {
  createMastodonApi,
  RetryLaterError,
  type BackendProfileUpdate,
  type MastodonApiEnv,
} from "@dwk/mastodon-api";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createActivityPub,
  resolveConfig,
  type ActivityPubConfig,
  type ActivityPubEnv,
} from "./index.js";
import { INTERNAL_HEADERS } from "./config.js";
import { forwardedConfig } from "./handler.js";
import { buildMastodonBackend } from "./mastodon-api.js";
import { PROFILE_UPDATE_DELAY_MS, profileSource } from "./profile.js";

/**
 * The owner edits the profile from a client app: the actor document, the client
 * API and the `Update` to followers must all show the one stored value. Driven
 * through the real front door, adapter and Durable Object.
 */

const testEnv = env as unknown as ActivityPubEnv & MastodonApiEnv;
const ctx = {} as ExecutionContext;
const BASE = "https://social.example";
const INBOX = "https://one.example/users/alice/inbox";

afterEach(() => {
  vi.restoreAllMocks();
});

/** Move the clock forward. */
function advance(ms: number): void {
  const now = Date.now() + ms;
  vi.spyOn(Date, "now").mockReturnValue(now);
}

const PROFILE = {
  name: "Pat",
  summary: "<p>Engineer &amp; cook.</p><p>Hello</p>",
  fields: [
    { name: "Me", value: "https://social.example/" },
    { name: "Blog", value: "https://blog.example" },
  ],
};

async function makeActor() {
  const username = `pat-${crypto.randomUUID().slice(0, 8)}`;
  const id = `${BASE}/users/${username}`;
  const stub = testEnv.ACTOR.get(testEnv.ACTOR.idFromName(id));
  // Recorded only: `sent` reads the queue, so no alarm may empty it first.
  await runInDurableObject(stub, async (_instance, state) => {
    vi.spyOn(state.storage, "setAlarm").mockResolvedValue(undefined);
    state.storage.sql.exec(
      `INSERT INTO followers (actor, inbox, added_at) VALUES (?, ?, 1)`,
      "https://one.example/users/alice",
      INBOX,
    );
  });
  const config = (
    profile: Partial<ActivityPubConfig["actor"]> = {},
    overrides: Partial<ActivityPubConfig> = {},
  ): ActivityPubConfig => ({
    baseUrl: BASE,
    actor: { username, ...PROFILE, ...profile },
    publicKeyPem: "PUBLIC-PEM",
    editableProfile: true,
    ...overrides,
  });
  const backend = (deployed = config()) =>
    buildMastodonBackend({
      config: resolveConfig(deployed),
      actor: testEnv.ACTOR,
    });
  const save = (update: BackendProfileUpdate, deployed = config()) =>
    backend(deployed).updateProfile!(update);
  /** The served actor document, after a deploy of `deployed`. */
  const served = async (deployed = config()) => {
    const res = await createActivityPub(deployed)(
      new Request(id),
      testEnv,
      ctx,
    );
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  };
  /** The profile `Update`s that are queued for the follower, once due. */
  const sent = () =>
    runInDurableObject(stub, async (instance, state) => {
      vi.stubGlobal("fetch", async () => new Response(null, { status: 500 }));
      // The queue is read where the DO writes it, before any delivery attempt.
      const bodies: Record<string, unknown>[] = [];
      const exec = state.storage.sql.exec.bind(state.storage.sql);
      const spy = vi.spyOn(state.storage.sql, "exec").mockImplementation(((
        query: string,
        ...bindings: unknown[]
      ) => {
        if (/INSERT INTO delivery\b/.test(query)) {
          const body = bindings.find(
            (b): b is string => typeof b === "string" && b.startsWith("{"),
          );
          if (body) bodies.push(JSON.parse(body) as Record<string, unknown>);
        }
        return exec(query, ...(bindings as never[]));
      }) as typeof state.storage.sql.exec);
      try {
        await instance.alarm();
      } finally {
        spy.mockRestore();
        vi.unstubAllGlobals();
      }
      return bodies;
    });
  const stored = () =>
    runInDurableObject(stub, async (_instance, state) => {
      const row = state.storage.sql
        .exec<{ v: string }>(`SELECT v FROM kv WHERE k = 'profileEdit'`)
        .toArray()[0];
      return row ? (JSON.parse(row.v) as unknown) : null;
    });
  return { id, stub, config, backend, save, served, sent, stored };
}

describe("an edited profile", () => {
  it("starts from the configured profile, as text to edit", async () => {
    const actor = await makeActor();
    const { profile } = await actor.backend().account();
    expect(profile).toMatchObject({
      displayName: "Pat",
      note: PROFILE.summary,
      source: { note: "Engineer & cook.\n\nHello", fields: PROFILE.fields },
    });
    expect(profile?.fields[1]?.value).toContain(
      'href="https://blog.example/" rel="me nofollow noopener"',
    );
  });

  it("is the same in the actor document, the client API and the Update", async () => {
    const actor = await makeActor();
    await actor.served();
    const fields = [
      PROFILE.fields[0]!,
      { name: "Code", value: "https://code.example/" },
      { name: "Likes", value: "<b>tea</b>" },
    ];
    await actor.save({ displayName: "Pat Q", note: "**New** <i>", fields });

    const document = await actor.served();
    expect(document).toMatchObject({
      name: "Pat Q",
      summary: "<p><strong>New</strong> &lt;i&gt;</p>",
      attachment: [
        { type: "PropertyValue", name: "Me" },
        { type: "PropertyValue", name: "Code" },
        {
          type: "PropertyValue",
          name: "Likes",
          value: "&lt;b&gt;tea&lt;/b&gt;",
        },
      ],
    });
    // The links that verify the owner's pages keep their rel="me".
    const attachment = document.attachment as { value: string }[];
    expect(attachment[0]?.value).toContain('rel="me nofollow noopener"');
    expect(attachment[1]?.value).toContain('rel="me nofollow noopener"');

    const { profile } = await actor.backend().account();
    expect(profile).toEqual({
      displayName: document.name,
      note: document.summary,
      fields: attachment.map((a) => ({
        name: (a as unknown as { name: string }).name,
        value: a.value,
      })),
      source: { note: "**New** <i>", fields },
    });

    expect(await actor.sent()).toEqual([]);
    advance(PROFILE_UPDATE_DELAY_MS);
    const updates = await actor.sent();
    expect(updates).toHaveLength(1);
    const { "@context": _, ...object } = document;
    expect(updates[0]).toMatchObject({ type: "Update", actor: actor.id });
    expect(updates[0]?.object).toEqual(object);
    // Told once, also when other isolates report the profile again.
    await actor.served();
    advance(2 * PROFILE_UPDATE_DELAY_MS);
    expect(await actor.sent()).toEqual([]);
  });

  it("shows a new avatar and header everywhere, over the configured ones", async () => {
    const actor = await makeActor();
    const config = actor.config({ icon: `${BASE}/old.png` });
    await actor.served(config);
    const picture = (name: string) => ({
      url: `${BASE}/${name}.jpg`,
      mediaType: "image/jpeg",
      width: 400,
      height: 400,
    });
    await actor.save({ avatar: picture("me"), header: picture("sea") }, config);
    // A later change of something else leaves them alone.
    await actor.save({ displayName: "Pat Q" }, config);

    const images = {
      icon: {
        type: "Image",
        url: `${BASE}/me.jpg`,
        mediaType: "image/jpeg",
      },
      image: {
        type: "Image",
        url: `${BASE}/sea.jpg`,
        mediaType: "image/jpeg",
      },
    };
    expect(await actor.served(config)).toMatchObject(images);
    const { profile } = await actor.backend(config).account();
    expect(profile).toMatchObject({
      displayName: "Pat Q",
      avatar: `${BASE}/me.jpg`,
      header: `${BASE}/sea.jpg`,
    });
    advance(PROFILE_UPDATE_DELAY_MS);
    const [update] = await actor.sent();
    expect(update?.object).toMatchObject(images);
  });

  it("goes back to the configured pictures, or to none, and tells followers once", async () => {
    const actor = await makeActor();
    const config = actor.config({ icon: `${BASE}/old.png` });
    await actor.served(config);
    const before = await actor.backend(config).account();
    const picture = {
      url: `${BASE}/me.jpg`,
      mediaType: "image/jpeg",
      width: 400,
      height: 400,
    };
    await actor.save(
      { displayName: "Pat Q", avatar: picture, header: picture },
      config,
    );
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(await actor.sent()).toHaveLength(1);

    await actor.save({ avatar: null }, config);
    await actor.save({ header: null }, config);
    // Nothing is left to take away.
    await actor.save({ header: null }, config);
    expect(await actor.stored()).toEqual({ name: "Pat Q" });
    const document = await actor.served(config);
    expect(document.icon).toEqual({ type: "Image", url: `${BASE}/old.png` });
    expect(document).not.toHaveProperty("image");
    expect(await actor.backend(config).account()).toEqual({
      ...before,
      profile: { ...before.profile, displayName: "Pat Q" },
    });

    advance(PROFILE_UPDATE_DELAY_MS);
    const updates = await actor.sent();
    expect(updates).toHaveLength(1);
    const { "@context": _, ...object } = document;
    expect(updates[0]?.object).toEqual(object);
  });

  it("stores only what differs from the config, which later changes still reach", async () => {
    const actor = await makeActor();
    await actor.save({
      displayName: "Pat Q",
      note: "Engineer & cook.\n\nHello",
      fields: PROFILE.fields,
    });
    expect(await actor.stored()).toEqual({ name: "Pat Q" });

    advance(1);
    const later = actor.config({ name: "Patricia", summary: "<p>Later</p>" });
    expect(await actor.served(later)).toMatchObject({
      name: "Pat Q",
      summary: "<p>Later</p>",
    });
  });

  it("follows the config again when the owner types its text again", async () => {
    const actor = await makeActor();
    await actor.served();
    await actor.save({ displayName: "Pat Q", note: "x" });
    await actor.save({ displayName: "Pat", note: "Engineer & cook.\n\nHello" });
    expect(await actor.stored()).toBeNull();
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(await actor.sent()).toEqual([]);
  });

  it.each(["Pat  K", " Pat\u00a0K ", ""])(
    "does not take the configured name %j, sent back, for an edit",
    async (name) => {
      const actor = await makeActor();
      const deployed = actor.config({ name });
      // As the route hands over what it reads from the client.
      const shown = (await actor.backend(deployed).account()).profile!;
      const displayName = shown.displayName.replace(/\s+/g, " ").trim();
      await actor.save({ displayName, note: "x" }, deployed);
      expect(await actor.stored()).toEqual({ note: "x" });
    },
  );

  it("can empty each part", async () => {
    const actor = await makeActor();
    await actor.save({ displayName: "", note: "", fields: [] });
    const document = await actor.served();
    expect(document).toMatchObject({
      name: document.preferredUsername,
      summary: "",
      attachment: [],
    });
    const { profile } = await actor.backend().account();
    expect(profile).toEqual({
      displayName: document.name,
      note: "",
      fields: [],
      source: { note: "", fields: [] },
    });
  });

  it("tells followers of the first edit of an actor that never reported", async () => {
    const actor = await makeActor();
    await actor.save({ note: "x" });
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(await actor.sent()).toHaveLength(1);
  });

  it("does not change the recorded profile while nothing is edited", async () => {
    // Otherwise every site that turns this on would message its followers.
    const actor = await makeActor();
    const off = actor.config({}, { editableProfile: false });
    await actor.served(off);
    const recorded = () =>
      runInDurableObject(actor.stub, async (_instance, state) =>
        state.storage.sql
          .exec(`SELECT v FROM kv WHERE k = 'profileSource'`)
          .one(),
      );
    expect(await recorded()).toEqual({ v: profileSource(off) });
    advance(1);
    await actor.served(actor.config());
    expect(await recorded()).toEqual({ v: profileSource(off) });
  });
});

describe("a deployment and an edited profile", () => {
  /** A report as one isolate makes it, first seen at `since`. */
  const report = (
    actor: Awaited<ReturnType<typeof makeActor>>,
    deployed: ActivityPubConfig,
    since: number,
    name: string,
  ) =>
    actor.stub.fetch(`${actor.id}/__profile`, {
      method: "POST",
      headers: {
        [INTERNAL_HEADERS.config]: JSON.stringify(
          forwardedConfig(resolveConfig(deployed)),
        ),
        [INTERNAL_HEADERS.internal]: "1",
      },
      body: JSON.stringify({
        action: "compare",
        source: profileSource(deployed),
        since,
        document: { id: actor.id, name, followers: `${actor.id}/followers` },
      }),
    });

  it("keeps the edit over a report by an isolate that does not know it", async () => {
    const actor = await makeActor();
    await actor.save({ note: "x" });
    const off = actor.config({}, { editableProfile: false });
    await report(actor, off, 1, "Pat");
    advance(PROFILE_UPDATE_DELAY_MS);
    const updates = await actor.sent();
    expect(updates).toHaveLength(1);
    expect(updates[0]?.object).toMatchObject({ summary: "<p>x</p>" });
  });

  it("goes back to the config, and says so, when editing is turned off", async () => {
    const actor = await makeActor();
    await actor.save({ note: "x" });
    advance(PROFILE_UPDATE_DELAY_MS);
    expect(await actor.sent()).toHaveLength(1);

    const off = actor.config({}, { editableProfile: false });
    expect(await actor.served(off)).toMatchObject({ summary: PROFILE.summary });
    await report(actor, off, Date.now(), "Pat");
    advance(PROFILE_UPDATE_DELAY_MS);
    const updates = await actor.sent();
    expect(updates).toHaveLength(1);
    expect(updates[0]?.object).not.toHaveProperty("summary");
    // Kept, so turning it on again brings the edit back.
    expect(await actor.stored()).toEqual({ note: "x" });
  });

  it.each([
    ["still waits", false],
    ["was sent", true],
  ])(
    "stays off when an older isolate reports while the Update %s",
    async (_name, first) => {
      const actor = await makeActor();
      const on = actor.config();
      const off = actor.config({}, { editableProfile: false });
      const old = Date.now();
      await report(actor, on, old, "Pat");
      await actor.save({ note: "x" });
      advance(PROFILE_UPDATE_DELAY_MS);
      expect(await actor.sent()).toHaveLength(1);

      await report(actor, off, Date.now(), "Pat");
      advance(PROFILE_UPDATE_DELAY_MS);
      let updates = first ? await actor.sent() : [];
      await report(actor, on, old, "Pat");
      advance(PROFILE_UPDATE_DELAY_MS);
      updates = [...updates, ...(await actor.sent())];
      expect(updates).toHaveLength(1);
      expect(updates[0]?.object).not.toHaveProperty("summary");
    },
  );

  it("refuses a save by an isolate of an older deploy, which can be tried again", async () => {
    const actor = await makeActor();
    await actor.save({ note: "x" });
    await report(actor, actor.config({ name: "New" }), Date.now() + 1, "New");
    await expect(actor.save({ note: "y" })).rejects.toThrow(RetryLaterError);
    expect(await actor.stored()).toEqual({ note: "x" });
  });

  it("offers no editing where it is off", async () => {
    const actor = await makeActor();
    const off = actor.config({}, { editableProfile: false });
    const backend = actor.backend(off);
    expect(backend.updateProfile).toBeUndefined();
    expect(await backend.account()).not.toHaveProperty("profile");
    const res = await actor.stub.fetch(`${actor.id}/__client/profile`, {
      headers: {
        [INTERNAL_HEADERS.config]: JSON.stringify(
          forwardedConfig(resolveConfig(off)),
        ),
        [INTERNAL_HEADERS.internal]: "1",
      },
    });
    expect(res.status).toBe(404);
  });

  it("does not serve the edit route to the outside", async () => {
    const actor = await makeActor();
    await actor.save({ note: "x" });
    for (const method of ["GET", "POST"]) {
      const res = await createActivityPub(actor.config())(
        new Request(`${actor.id}/__client/profile`, {
          method,
          headers: { [INTERNAL_HEADERS.internal]: "1" },
          ...(method === "POST" ? { body: "{}" } : {}),
        }),
        testEnv,
        ctx,
      );
      expect(res.status).toBe(404);
    }
  });

  it("answers 503, never the configured profile, when the edit cannot be read", async () => {
    const actor = await makeActor();
    const broken = {
      ...testEnv,
      ACTOR: {
        idFromName: () => "id",
        get: () => ({
          fetch: async () => new Response(null, { status: 500 }),
        }),
      },
    } as unknown as ActivityPubEnv;
    const res = await createActivityPub(actor.config())(
      new Request(actor.id),
      broken,
      ctx,
    );
    expect(res.status).toBe(503);
  });

  it("is reachable with the client API's own route", async () => {
    const actor = await makeActor();
    const api = createMastodonApi({
      baseUrl: BASE,
      instance: { title: "t" },
      account: { username: "pat" },
      approveAuthorization: async () => ({ approved: true }),
      backend: actor.backend(),
    });
    const res = await api(
      new Request(`${BASE}/api/v1/accounts/update_credentials`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ note: "x" }),
      }),
      testEnv,
      ctx,
    );
    // The route is there, and refuses a request without the owner's token.
    expect(res.status).toBe(401);
    expect(await actor.stored()).toBeNull();
  });
});

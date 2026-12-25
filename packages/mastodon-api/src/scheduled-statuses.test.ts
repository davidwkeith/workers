import { beforeEach, describe, expect, it } from "vitest";

import type { BackendRefusal, MastodonBackend } from "./backend.js";
import type { BackendScheduledStatus } from "./backend-scheduled.js";
import {
  api,
  obtainAccessToken,
  photo,
  resetDb,
  testConfig,
} from "./test-harness.js";

const ORIGIN = "https://owner.example";
const AT = Date.parse("2030-01-02T03:04:05.000Z");

type Json = Record<string, unknown>;

/** Keeps scheduled posts as the ActivityPub adapter does. */
function planner() {
  const posts = new Map<string, BackendScheduledStatus>();
  const published: unknown[] = [];
  const state: { refusal?: BackendRefusal; query?: unknown } = {};
  let last = 0;
  const backend: MastodonBackend = {
    account: async () => ({
      counts: { followers: 0, following: 0, statuses: 0 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async () => null,
    publishStatus: async (input) => {
      published.push(input);
      return { refused: 422, message: "This test publishes nothing" };
    },
    scheduled: {
      create: async (input, scheduledAt) => {
        if (state.refusal) return state.refusal;
        const post = { id: String(++last), scheduledAt, input };
        posts.set(post.id, post);
        return post;
      },
      page: async (query) => {
        state.query = query;
        const entries = [...posts.values()].reverse();
        return {
          entries,
          ...(entries.length > 0
            ? { firstCursor: entries[0]!.id, lastCursor: entries.at(-1)!.id }
            : {}),
        };
      },
      get: async (id) => posts.get(id) ?? null,
      reschedule: async (id, scheduledAt) => {
        if (state.refusal) return state.refusal;
        const post = { ...posts.get(id)!, scheduledAt };
        posts.set(id, post);
        return post;
      },
      cancel: async (id) => {
        const post = posts.get(id) ?? null;
        posts.delete(id);
        return post;
      },
    },
  };
  return { posts, published, state, backend };
}

let token: string;
let site: ReturnType<typeof planner>;

beforeEach(async () => {
  await resetDb();
  token = await obtainAccessToken();
  site = planner();
});

async function send(
  method: string,
  path: string,
  body?: Json | FormData | URLSearchParams,
  config: Partial<typeof testConfig> = {},
  bearer = token,
) {
  const isJson =
    body && !(body instanceof FormData) && !(body instanceof URLSearchParams);
  const res = await api({
    ...testConfig,
    allowWrites: true,
    backend: site.backend,
    ...config,
  })(
    new Request(`${ORIGIN}/api/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(isJson ? { "content-type": "application/json" } : {}),
      },
      ...(body
        ? { body: isJson ? JSON.stringify(body) : (body as BodyInit) }
        : {}),
    }),
  );
  return {
    status: res.status,
    link: res.headers.get("link"),
    body: (await res.json()) as Json,
  };
}

const schedule = (fields: Json = {}) =>
  send("POST", "v1/statuses", {
    status: "later",
    scheduled_at: "2030-01-02T03:04:05.000Z",
    ...fields,
  });

async function upload(): Promise<Json> {
  const form = new FormData();
  form.set("file", new File([photo()], "a.jpg", { type: "image/jpeg" }));
  form.set("description", "A duck");
  const { status, body } = await send("POST", "v2/media", form);
  expect(status).toBe(200);
  return body;
}

const later = {
  id: "1",
  scheduled_at: "2030-01-02T03:04:05.000Z",
  params: {
    text: "later",
    media_ids: null,
    sensitive: null,
    spoiler_text: null,
    visibility: "public",
    in_reply_to_id: null,
    language: null,
    poll: null,
    quoted_status_id: null,
    quote_approval_policy: "public",
    scheduled_at: null,
    idempotency: null,
    application_id: 0,
    with_rate_limit: false,
  },
  media_attachments: [],
};

describe("POST /api/v1/statuses with scheduled_at", () => {
  it("answers a ScheduledStatus, and publishes nothing", async () => {
    expect(await schedule()).toMatchObject({ status: 200, body: later });
    expect(site.published).toEqual([]);
    expect(site.posts.get("1")).toEqual({
      id: "1",
      scheduledAt: AT,
      input: { status: "later" },
    });
  });

  it("gives back what the app sent", async () => {
    const { body } = await schedule({
      sensitive: true,
      spoiler_text: "careful",
      visibility: "private",
      in_reply_to_id: "117440512000000001",
      language: "en",
    });
    expect(body.params).toMatchObject({
      sensitive: true,
      spoiler_text: "careful",
      visibility: "private",
      in_reply_to_id: "117440512000000001",
    });
  });

  it("keeps a poll, and refuses a wrong one now", async () => {
    const poll = { options: ["a", "b"], expires_in: 300, multiple: true };
    const { body } = await schedule({ poll });
    expect(body.params).toMatchObject({
      poll: { ...poll, hide_totals: false },
    });
    expect(site.posts.get("1")?.input.poll).toMatchObject({ expiresIn: 300 });
    expect(await schedule({ poll: { ...poll, options: ["a"] } })).toMatchObject(
      { status: 422 },
    );
    expect(site.posts.size).toBe(1);
  });

  it.each([
    ["2030-01-02T03:04:05.000Z", AT],
    ["2030-01-02T04:04:05+01:00", AT],
    ["2030-01-02T04:04:05+0100", AT],
    // Without a zone it is UTC, also on a computer in another zone.
    ["2030-01-02T03:04:05", AT],
    ["2030-01-02 03:04", AT - 5000],
    ["2030-01-02", Date.parse("2030-01-02T00:00:00Z")],
  ])("reads the time %s", async (scheduled_at, at) => {
    await schedule({ scheduled_at });
    expect(site.posts.get("1")?.scheduledAt).toBe(at);
  });

  it.each([
    "soon",
    "1893553445",
    "2030-13-01",
    "2030-02-30",
    "2030-04-31T10:00",
    "2030-01-02T25:00Z",
  ])("refuses the time %s", async (scheduled_at) => {
    expect(await schedule({ scheduled_at })).toMatchObject({
      status: 422,
      body: { error: "Validation failed: Scheduled at is invalid" },
    });
    expect(site.posts.size).toBe(0);
  });

  it("publishes now when the time is empty", async () => {
    await schedule({ scheduled_at: null });
    await schedule({ scheduled_at: "" });
    expect(site.published).toEqual([{ status: "later" }, { status: "later" }]);
  });

  it("checks the post, and shows why the backend refuses it", async () => {
    expect((await schedule({ status: " " })).body.error).toContain("blank");
    site.state.refusal = { refused: 422, message: "Too soon" };
    expect(await schedule()).toMatchObject({
      status: 422,
      body: { error: "Too soon" },
    });
  });

  it("is refused by a backend that cannot wait", async () => {
    const { scheduled: _, ...backend } = site.backend;
    const body = { status: "x", scheduled_at: "2030-01-02" };
    expect(await send("POST", "v1/statuses", body, { backend })).toMatchObject({
      status: 422,
      body: {
        error: "Validation failed: Scheduled posts are not supported",
      },
    });
    expect(
      await send("GET", "v1/scheduled_statuses", undefined, { backend }),
    ).toMatchObject({ status: 200, body: [] });
  });
});

describe("the pictures of a scheduled post", () => {
  it("belong to it, and are free again after a cancel", async () => {
    const picture = await upload();
    const media_ids = [picture.id];
    const { body } = await schedule({ media_ids });
    expect(body).toMatchObject({
      params: { media_ids },
      media_attachments: [picture],
    });
    // Not for another post, and nothing deletes it.
    expect((await schedule({ status: "other", media_ids })).status).toBe(422);
    expect((await send("DELETE", `v1/media/${picture.id}`)).status).toBe(404);

    expect(await send("DELETE", "v1/scheduled_statuses/1")).toMatchObject({
      status: 200,
      body: {},
    });
    // Tusky changes a scheduled post in this way.
    expect((await schedule({ status: "other", media_ids })).status).toBe(200);
  });

  it("are the same for the same request again, at the same time only", async () => {
    const media_ids = [(await upload()).id];
    expect((await schedule({ media_ids })).status).toBe(200);
    expect((await schedule({ media_ids })).status).toBe(200);
    expect(
      (await schedule({ media_ids, scheduled_at: "2030-01-03" })).status,
    ).toBe(422);
  });

  it("stay free when the post is refused", async () => {
    const media_ids = [(await upload()).id];
    site.state.refusal = { refused: 422, message: "Too soon" };
    expect((await schedule({ media_ids })).status).toBe(422);
    delete site.state.refusal;
    expect((await schedule({ status: "again", media_ids })).status).toBe(200);
  });
});

describe("/api/v1/scheduled_statuses", () => {
  it("lists them with the addresses of the other pages", async () => {
    expect(await send("GET", "v1/scheduled_statuses")).toEqual({
      status: 200,
      link: null,
      body: [],
    });
    await schedule();
    await schedule({ status: "two" });
    const list = await send("GET", "v1/scheduled_statuses?max_id=9&limit=99");
    expect(list.body).toMatchObject([{ id: "2" }, later]);
    expect(list.link).toContain("max_id=1");
    expect(list.link).toContain("min_id=2");
    expect(site.state.query).toMatchObject({ limit: 40, maxId: "9" });
  });

  it("gives one, changes its time, and drops it", async () => {
    await schedule();
    const path = "v1/scheduled_statuses/1";
    expect((await send("GET", path)).body).toEqual(later);
    const time = "2031-01-01T00:00:00.000Z";
    for (const body of [
      { scheduled_at: time },
      new URLSearchParams({ scheduled_at: time }),
    ]) {
      expect(await send("PUT", path, body)).toMatchObject({
        status: 200,
        body: { ...later, scheduled_at: time },
      });
    }
    expect(await send("DELETE", path)).toMatchObject({ status: 200, body: {} });
    for (const method of ["GET", "PUT", "DELETE"]) {
      expect(await send(method, path), method).toMatchObject({
        status: 404,
        body: { error: "Record not found" },
      });
    }
  });

  it("refuses a change without a good time", async () => {
    await schedule();
    const path = "v1/scheduled_statuses/1";
    expect((await send("PUT", path)).status).toBe(422);
    expect((await send("PUT", path, { scheduled_at: "x" })).status).toBe(422);
    site.state.refusal = { refused: 422, message: "Too soon" };
    expect(await send("PUT", `${path}?scheduled_at=2030-01-01`)).toMatchObject({
      status: 422,
      body: { error: "Too soon" },
    });
  });

  it("changes nothing without allowWrites, the scope and the owner", async () => {
    await schedule();
    const path = "v1/scheduled_statuses/1";
    const [reader, app] = [
      await obtainAccessToken("authorization_code", "read write:media"),
      await obtainAccessToken("client_credentials"),
    ];
    for (const method of ["PUT", "DELETE"]) {
      const change = (config = {}, bearer = token) =>
        send(
          method,
          `${path}?scheduled_at=2031-01-01`,
          undefined,
          config,
          bearer,
        );
      expect((await change({ allowWrites: false })).status).toBe(404);
      expect((await change({}, reader)).status).toBe(403);
      expect((await change({}, app)).status).toBe(422);
      expect((await change({}, "wrong")).status).toBe(401);
    }
    expect((await send("GET", path)).body).toEqual(later);
    // The owner still sees what goes out when the writes are off.
    expect(
      (await send("GET", path, undefined, { allowWrites: false })).status,
    ).toBe(200);
  });
});

it("does not schedule a post that is out already", async () => {
  const backend: MastodonBackend = {
    ...site.backend,
    editStatus: async () => null,
  };
  const body = { status: "x", scheduled_at: "2030-01-02" };
  expect(await send("PUT", "v1/statuses/1", body, { backend })).toMatchObject({
    status: 422,
    body: { error: "Validation failed: A published post cannot be scheduled" },
  });
});

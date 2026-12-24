import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  BackendEntry,
  BackendPublishInput,
  BackendRefusal,
  MastodonBackend,
} from "./backend.js";
import type { MastodonHandlerEnv } from "./config.js";
import { MAX_IMAGE_BYTES } from "./media-limits.js";
import { UNUSED_SECONDS } from "./media-store.js";
import { encodeSnowflake } from "./snowflake.js";
import {
  api,
  obtainAccessToken,
  photo,
  resetDb,
  SECRET,
  testConfig,
  testEnv,
} from "./test-harness.js";

const ORIGIN = "https://owner.example";
const withoutBucket: MastodonHandlerEnv = { AUTH_DB: testEnv.AUTH_DB };

type Json = Record<string, unknown>;

/** Publishes a post as the ActivityPub adapter does, repeats included. */
function publisher() {
  const published: BackendPublishInput[] = [];
  const entries: BackendEntry[] = [];
  const state: { answer?: BackendRefusal | Error } = {};
  const repeats = new Map<string, BackendEntry>();
  const backend: MastodonBackend = {
    account: async () => ({
      counts: { followers: 1, following: 2, statuses: 3 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async () => null,
    publishStatus: async (input) => {
      if (state.answer instanceof Error) throw state.answer;
      if (state.answer) return state.answer;
      const key = input.idempotencyKey ?? JSON.stringify(input);
      const before = repeats.get(key);
      if (before) return before;
      published.push(input);
      const entry: BackendEntry = {
        id: encodeSnowflake(1_753_000_000_100, published.length, 1),
        receivedAt: 1_753_000_000_100,
        objectType: "Note",
        relayedBy: null,
        source: 1,
        activity: {
          type: "Create",
          actor: `${ORIGIN}/users/owner`,
          object: {
            id: `${ORIGIN}/users/owner/outbox/${published.length}/object`,
            type: "Note",
            content: input.status,
            attachment: input.pictures?.map(
              ({ description, focus, ...picture }) => ({
                type: "Image",
                ...picture,
                name: description,
                focalPoint: focus,
              }),
            ),
          },
        },
      };
      entries.push(entry);
      repeats.set(key, entry);
      return entry;
    },
    deleteStatus: async (id) =>
      entries.find((entry) => entry.id === id) ?? null,
  };
  return { published, state, backend };
}

let token: string;
let site: ReturnType<typeof publisher>;

beforeEach(async () => {
  await resetDb();
  token = await obtainAccessToken();
  site = publisher();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const send = (
  method: string,
  path: string,
  body?: FormData | URLSearchParams | ReadableStream | Json,
  options: {
    token?: string | null;
    env?: MastodonHandlerEnv;
    headers?: Record<string, string>;
    allowWrites?: boolean;
  } = {},
): Promise<Response> => {
  const isJson =
    body !== undefined &&
    !(body instanceof FormData) &&
    !(body instanceof URLSearchParams) &&
    !(body instanceof ReadableStream);
  const bearer = options.token === undefined ? token : options.token;
  return api(
    {
      ...testConfig,
      allowWrites: options.allowWrites ?? true,
      backend: site.backend,
    },
    options.env,
  )(
    new Request(new URL(path, ORIGIN), {
      method,
      headers: {
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(isJson ? { "content-type": "application/json" } : {}),
        ...options.headers,
      },
      ...(body === undefined
        ? {}
        : { body: isJson ? JSON.stringify(body) : (body as BodyInit) }),
    }),
  );
};

const form = (
  fields: Record<string, string> = {},
  bytes: Uint8Array<ArrayBuffer> = photo(),
): FormData => {
  const data = new FormData();
  // Some apps give a wrong type, so it must not matter.
  data.set("file", new File([bytes], "IMG_1.heic", { type: "text/html" }));
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
};

/** Upload a photo and answer its `MediaAttachment`. */
async function upload(fields: Record<string, string> = {}) {
  const res = await send("POST", "/api/v2/media", form(fields));
  expect(res.status).toBe(200);
  return (await res.json()) as {
    id: string;
    url: string;
    description: string | null;
    meta: Json;
  };
}

const post = (
  fields: Json,
  headers: Record<string, string> = {},
): Promise<Response> => send("POST", "/api/v1/statuses", fields, { headers });

const later = (seconds: number): void => {
  const now = Date.now() + seconds * 1000;
  vi.spyOn(Date, "now").mockReturnValue(now);
};

const storedFiles = async (): Promise<string[]> =>
  (await testEnv.MEDIA!.list()).objects.map(({ key }) => key);

const error = async (res: Response): Promise<string> =>
  ((await res.json()) as { error: string }).error;

describe("POST /api/v2/media", () => {
  it.each(["/api/v2/media", "/api/v1/media"])(
    "%s stores a picture and answers it with its text and size",
    async (path) => {
      const res = await send(
        "POST",
        path,
        form({ description: " A dog on a beach ", focus: "-0.5,0.25" }),
      );
      expect(res.status).toBe(200);
      const media = (await res.json()) as Json;
      const url = `${ORIGIN}/api/v1/media/files/${String(media["id"])}.jpg`;
      expect(media).toEqual({
        id: expect.stringMatching(/^[0-9a-f]{32}$/) as string,
        type: "image",
        url,
        preview_url: url,
        description: "A dog on a beach",
        blurhash: null,
        meta: {
          original: { width: 2, height: 4, size: "2x4", aspect: 0.5 },
          focus: { x: -0.5, y: 0.25 },
        },
      });
    },
  );

  it("stores and serves the file without its private data", async () => {
    const { url } = await upload();
    const res = await send("GET", url, undefined, { token: null });
    expect(res.status).toBe(200);
    const body = new TextDecoder("latin1").decode(await res.arrayBuffer());
    expect(body.startsWith("\u00ff\u00d8")).toBe(true);
    expect(body).not.toContain(SECRET);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    // No post has it yet, so no cache may keep it.
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("does not exist without writes or without a bucket", async () => {
    const { id } = await upload();
    for (const options of [{ allowWrites: false }, { env: withoutBucket }]) {
      for (const [method, path, body] of [
        ["POST", "/api/v2/media", form()],
        ["POST", "/api/v1/media", form()],
        ["GET", `/api/v1/media/${id}`, undefined],
        ["PUT", `/api/v1/media/${id}`, { description: "x" }],
        ["DELETE", `/api/v1/media/${id}`, undefined],
      ] as const) {
        const res = await send(method, path, body, options);
        expect(res.status).toBe(404);
      }
    }
    const res = await send(
      "POST",
      "/api/v1/statuses",
      { status: "hi", media_ids: [id] },
      { env: withoutBucket },
    );
    expect(res.status).toBe(422);
    expect(await error(res)).toContain("not supported");
  });

  it("needs the owner's token with the scope for it", async () => {
    const { id } = await upload();
    const narrow = await obtainAccessToken("authorization_code", "write:media");
    const allowed = await send("GET", `/api/v1/media/${id}`, undefined, {
      token: narrow,
    });
    expect(allowed.status).toBe(200);
    for (const [bearer, status] of [
      [null, 401],
      [await obtainAccessToken("client_credentials"), 422],
      [await obtainAccessToken("authorization_code", "read"), 403],
      [await obtainAccessToken("authorization_code", "write:statuses"), 403],
    ] as const) {
      for (const [method, path, body] of [
        ["POST", "/api/v2/media", form()],
        ["POST", "/api/v1/media", form()],
        ["GET", `/api/v1/media/${id}`, undefined],
        ["PUT", `/api/v1/media/${id}`, { description: "x" }],
        ["DELETE", `/api/v1/media/${id}`, undefined],
      ] as const) {
        const res = await send(method, path, body, { token: bearer });
        expect([method, path, res.status]).toEqual([method, path, status]);
      }
    }
  });

  it("refuses other types, whatever the client calls them", async () => {
    const html = new TextEncoder().encode("<script>alert(1)</script>");
    const data = new FormData();
    data.set("file", new File([html], "a.jpg", { type: "image/jpeg" }));
    const res = await send("POST", "/api/v2/media", data);
    expect(res.status).toBe(422);
    expect(await error(res)).toContain("File content type is invalid");
  });

  it("refuses a picture that is too large, in bytes or in pixels", async () => {
    const tooLong = new Uint8Array(MAX_IMAGE_BYTES + 1);
    tooLong.set(photo());
    const large = await send("POST", "/api/v2/media", form({}, tooLong));
    expect(large.status).toBe(422);
    expect(await error(large)).toContain("at most 10 MB");

    const wide = photo({ orientation: 1 });
    const at = wide.indexOf(0xc0) + 4;
    wide.set([0x27, 0x10, 0x27, 0x10], at); // 10000 by 10000
    const many = await send("POST", "/api/v2/media", form({}, wide));
    expect(many.status).toBe(422);
    expect(await error(many)).toContain("10000x10000");
  });

  it("stops reading a body that does not say how long it is", async () => {
    let sent = 0;
    const endless = new ReadableStream({
      pull(controller) {
        sent += 1024 * 1024;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    const res = await send("POST", "/api/v2/media", endless, {
      headers: { "content-type": "multipart/form-data; boundary=x" },
    });
    expect(res.status).toBe(422);
    expect(await error(res)).toContain("at most 10 MB");
    expect(sent).toBeLessThan(2 * MAX_IMAGE_BYTES);
  });

  it("refuses a form with no file, a long text or a bad focus", async () => {
    for (const [body, message] of [
      [new FormData(), "File can't be blank"],
      [new URLSearchParams({ file: "x" }), "File can't be blank"],
      [form({ description: "x".repeat(1501) }), "Description is too long"],
      [form({ focus: "2,0" }), "Focus is invalid"],
      [form({ focus: "up" }), "Focus is invalid"],
    ] as const) {
      const res = await send("POST", "/api/v2/media", body);
      expect(res.status).toBe(422);
      expect(await error(res)).toContain(message);
    }
  });
});

describe("/api/v1/media/:id", () => {
  it("reads, describes and deletes a picture that no post has", async () => {
    const { id, url } = await upload({ description: "Before", focus: "0,1" });
    const path = `/api/v1/media/${id}`;
    const changed = await send("PUT", path, { description: "After" });
    expect(changed.status).toBe(200);
    const media = (await changed.json()) as Json;
    expect(media).toMatchObject({
      id,
      description: "After",
      meta: { focus: { x: 0, y: 1 } },
    });
    const read = await send("GET", path);
    expect(await read.json()).toEqual(media);
    // As a form, and to nothing.
    const cleared = await send("PUT", path, form({ description: "" }));
    expect(await cleared.json()).toMatchObject({ description: null });
    const tooLong = await send("PUT", path, { description: "x".repeat(1501) });
    expect(tooLong.status).toBe(422);

    const deleted = await send("DELETE", path);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({});
    for (const [method, at] of [
      ["GET", path],
      ["PUT", path],
      ["DELETE", path],
      ["GET", url],
    ] as const) {
      const body = method === "PUT" ? { description: "x" } : undefined;
      expect((await send(method, at, body)).status).toBe(404);
    }
    expect((await storedFiles()).join()).not.toContain(id);
  });

  it("leaves a picture alone after a post has it", async () => {
    const { id } = await upload();
    expect((await post({ status: "", media_ids: [id] })).status).toBe(200);
    for (const method of ["GET", "PUT", "DELETE"]) {
      const body = method === "PUT" ? { description: "x" } : undefined;
      const res = await send(method, `/api/v1/media/${id}`, body);
      expect(res.status).toBe(404);
    }
  });
});

describe("a post with pictures", () => {
  it("has them in order, with their text, also without words", async () => {
    const first = await upload({ description: "One", focus: "0,0.5" });
    const second = await upload();
    const res = await send(
      "POST",
      "/api/v1/statuses",
      new URLSearchParams([
        ["status", ""],
        ["media_ids[]", second.id],
        ["media_ids[]", first.id],
      ]),
    );
    expect(res.status).toBe(200);
    expect(site.published).toEqual([
      {
        status: "",
        pictures: [
          { url: second.url, mediaType: "image/jpeg", width: 2, height: 4 },
          {
            url: first.url,
            mediaType: "image/jpeg",
            width: 2,
            height: 4,
            description: "One",
            focus: [0, 0.5],
          },
        ],
      },
    ]);
    expect(await res.json()).toMatchObject({
      media_attachments: [
        { id: second.id, description: null },
        { id: first.id, description: "One", type: "image" },
      ],
    });
  });

  it("lets caches keep the file, and serves it when writes are off", async () => {
    const { id, url } = await upload();
    await post({ status: "hi", media_ids: [id] });
    const anyone = { token: null, allowWrites: false };
    const res = await send("GET", url, undefined, anyone);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
    await res.arrayBuffer();
    const head = await send("HEAD", url, undefined, anyone);
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("image/jpeg");
    expect(await head.text()).toBe("");
    const cached = await send("GET", url, undefined, {
      ...anyone,
      headers: { "if-none-match": res.headers.get("etag")! },
    });
    expect(cached.status).toBe(304);
    for (const wrong of [
      url.replace(".jpg", ".png"),
      url.replace(id, id.replace(/./g, "0")),
      url.replace(id, `..%2F${id}`),
    ]) {
      const none = await send("GET", wrong, undefined, anyone);
      expect(none.status).toBe(404);
    }
  });

  it("is refused when a picture is missing, taken or one too many", async () => {
    const { id } = await upload();
    const other = await upload();
    await post({ status: "first", media_ids: [id] });
    for (const media_ids of [
      [id],
      [other.id, id],
      [other.id, "nope"],
      ["a", "b", "c", "d", "e"],
    ]) {
      const res = await post({ status: "second", media_ids });
      expect(res.status).toBe(422);
    }
    expect(site.published).toHaveLength(1);
    // The refused posts did not take it.
    const res = await post({ status: "third", media_ids: [other.id] });
    expect(res.status).toBe(200);
  });

  it("goes out once when the app sends it twice", async () => {
    const { id } = await upload();
    const body = { status: "hi", media_ids: [id] };
    const key = { "idempotency-key": "k1" };
    const first = (await (await post(body, key)).json()) as Json;
    later(600);
    const again = await post(body, key);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ id: first["id"] });
    expect(site.published).toHaveLength(1);
  });

  it("gives its pictures back when it was not published", async () => {
    const { id } = await upload();
    site.state.answer = { refused: 422, message: "Mention someone" };
    const refused = await post({ status: "hi", media_ids: [id] });
    expect(refused.status).toBe(422);
    site.state.answer = undefined;
    const res = await post({ status: "hi there", media_ids: [id] });
    expect(res.status).toBe(200);
  });

  it("keeps its pictures when a repeat of it is refused", async () => {
    const { id, url } = await upload();
    const body = { status: "hi", media_ids: [id] };
    const key = { "idempotency-key": "k1" };
    expect((await post(body, key)).status).toBe(200);
    site.state.answer = { refused: 422, message: "@a@b.example was not found" };
    expect((await post(body, key)).status).toBe(422);
    later(2 * UNUSED_SECONDS);
    expect((await send("GET", url)).status).toBe(200);
  });

  it("keeps its pictures when nobody knows whether it was published", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { id, url } = await upload();
    site.state.answer = new Error("lost connection");
    const failed = await post({ status: "hi", media_ids: [id] });
    expect(failed.status).toBe(500);
    later(2 * UNUSED_SECONDS);
    expect((await send("GET", url)).status).toBe(200);
  });

  it("can be deleted and written again with the same pictures", async () => {
    const { id, url } = await upload();
    const first = (await (
      await post({ status: "tpyo", media_ids: [id] })
    ).json()) as Json;
    later(2 * UNUSED_SECONDS);
    const deleted = await send(
      "DELETE",
      `/api/v1/statuses/${String(first["id"])}`,
    );
    const answer = (await deleted.json()) as { media_attachments: Json[] };
    expect(answer.media_attachments[0]?.["id"]).toBe(id);
    const res = await post({ status: "typo", media_ids: [id] });
    expect(res.status).toBe(200);
    expect((await send("GET", url)).status).toBe(200);
  });

  it("takes its pictures with it when it is deleted", async () => {
    const kept = await upload();
    const gone = await upload();
    const remove = async (media: { id: string }, query: string) => {
      const status = (await (
        await post({ status: media.id, media_ids: [media.id] })
      ).json()) as Json;
      const path = `/api/v1/statuses/${String(status["id"])}${query}`;
      expect((await send("DELETE", path)).status).toBe(200);
    };
    await remove(kept, "");
    await remove(gone, "?delete_media=true");
    expect((await send("GET", kept.url)).status).toBe(200);
    expect((await send("GET", gone.url)).status).toBe(404);
    later(UNUSED_SECONDS);
    expect((await send("GET", kept.url)).status).toBe(404);
  });
});

describe("a picture that no post uses", () => {
  it("is gone after one day, and its file with the next upload", async () => {
    const old = await upload();
    const used = await upload();
    await post({ status: "hi", media_ids: [used.id] });
    later(UNUSED_SECONDS);
    expect((await send("GET", old.url)).status).toBe(404);
    expect((await send("GET", `/api/v1/media/${old.id}`)).status).toBe(404);
    const late = await post({ status: "late", media_ids: [old.id] });
    expect(late.status).toBe(422);

    await upload();
    const files = (await storedFiles()).join();
    expect(files).not.toContain(old.id);
    expect(files).toContain(used.id);
  });
});

describe("the media limits in the instance documents", () => {
  it.each(["/api/v1/instance", "/api/v2/instance"])(
    "%s gives the types only when an app can upload",
    async (path) => {
      const types = async (options = {}) => {
        const res = await send("GET", path, undefined, options);
        const { configuration } = (await res.json()) as {
          configuration: { media_attachments: Json };
        };
        expect(configuration.media_attachments).toMatchObject({
          image_size_limit: MAX_IMAGE_BYTES,
          video_size_limit: 0,
        });
        return configuration.media_attachments["supported_mime_types"];
      };
      expect(await types()).toEqual([
        "image/jpeg",
        "image/png",
        "image/gif",
        "image/webp",
      ]);
      expect(await types({ env: withoutBucket })).toEqual([]);
      expect(await types({ allowWrites: false })).toEqual([]);
    },
  );
});

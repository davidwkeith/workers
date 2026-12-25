import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  BackendEditInput,
  BackendEntry,
  BackendRefusal,
  MastodonBackend,
} from "./backend.js";
import { UNUSED_SECONDS } from "./media-store.js";
import { encodeSnowflake } from "./snowflake.js";
import {
  api,
  obtainAccessToken,
  photo,
  resetDb,
  testConfig,
} from "./test-harness.js";

const ORIGIN = "https://owner.example";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const AT = 1_753_000_000_100;
const EDITED = "2025-07-21T10:00:00.000Z";
const ID = encodeSnowflake(AT, 1, 1);
const REMOTE = encodeSnowflake(AT, 1, 0);
const PATH = `/api/v1/statuses/${ID}`;

type Json = Record<string, unknown>;

/** A backend with one post of the owner, and one of someone else. */
function editor() {
  const version = (
    type: "Create" | "Update",
    input: BackendEditInput,
  ): BackendEntry => ({
    id: ID,
    receivedAt: AT,
    objectType: "Note",
    relayedBy: null,
    source: 1,
    activity: {
      type,
      actor: `${ORIGIN}/users/owner`,
      to: [PUBLIC],
      object: {
        id: `${ORIGIN}/users/owner/outbox/1/object`,
        type: "Note",
        published: new Date(AT).toISOString(),
        ...(type === "Update" ? { updated: EDITED } : {}),
        content: `<p>${input.status}</p>`,
        summary: input.spoilerText ?? null,
        sensitive: input.sensitive ?? false,
        attachment: (input.pictures ?? []).map(
          ({ description, focus, ...picture }) => ({
            type: "Image",
            ...picture,
            name: description,
            focalPoint: focus,
          }),
        ),
      },
    },
  });
  const remote: BackendEntry = {
    ...version("Create", { status: "theirs" }),
    id: REMOTE,
    source: 0,
  };
  const versions = [version("Create", { status: "first" })];
  const edits: BackendEditInput[] = [];
  const state: { refusal?: BackendRefusal } = {};
  const backend: MastodonBackend = {
    account: async () => ({
      counts: { followers: 1, following: 2, statuses: 3 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async (id) =>
      id === ID ? versions.at(-1)! : id === REMOTE ? remote : null,
    publishStatus: async (input) => {
      versions.splice(0, versions.length, version("Create", input));
      return versions[0]!;
    },
    editStatus: async (id, input) => {
      if (id !== ID) return null;
      if (state.refusal) return state.refusal;
      edits.push(input);
      versions.push(version("Update", input));
      return versions.at(-1)!;
    },
    statusSource: async (id) =>
      id === ID
        ? (state.refusal ?? { text: "a <b>", spoilerText: "cw" })
        : null,
    statusHistory: async (id) => (id === ID ? versions : null),
    deleteStatus: async (id) =>
      id === ID ? (state.refusal ?? versions.at(-1)!) : null,
  };
  return { edits, state, backend };
}

let token: string;
let site: ReturnType<typeof editor>;

beforeEach(async () => {
  await resetDb();
  token = await obtainAccessToken();
  site = editor();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const send = (
  method: string,
  path: string,
  body?: FormData | URLSearchParams | Json,
  options: { token?: string; allowWrites?: boolean } = {},
): Promise<Response> => {
  const isForm = body instanceof FormData || body instanceof URLSearchParams;
  return api({
    ...testConfig,
    allowWrites: options.allowWrites ?? true,
    backend: site.backend,
  })(
    new Request(new URL(path, ORIGIN), {
      method,
      headers: {
        authorization: `Bearer ${options.token ?? token}`,
        ...(isForm ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined
        ? {}
        : { body: isForm ? body : JSON.stringify(body) }),
    }),
  );
};

const error = async (res: Response): Promise<string> =>
  ((await res.json()) as { error: string }).error;

const later = (seconds: number): void => {
  const now = Date.now() + seconds * 1000;
  vi.spyOn(Date, "now").mockReturnValue(now);
};

/** Upload a photo and answer its id and address. */
async function upload(description = ""): Promise<{ id: string; url: string }> {
  const data = new FormData();
  data.set("file", new File([photo()], "a.jpg"));
  data.set("description", description);
  const res = await send("POST", "/api/v2/media", data);
  expect(res.status).toBe(200);
  return (await res.json()) as { id: string; url: string };
}

describe("PUT /api/v1/statuses/:id", () => {
  it("changes the status and answers it with the time of the edit", async () => {
    const res = await send("PUT", PATH, {
      status: " second ",
      spoiler_text: "cw",
      sensitive: true,
      visibility: "public",
      language: "en",
      poll: null,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: ID,
      content: "<p>second</p>",
      spoiler_text: "cw",
      sensitive: true,
      created_at: new Date(AT).toISOString(),
      edited_at: EDITED,
      account: { username: "owner" },
    });
    expect(site.edits).toEqual([
      { status: "second", spoilerText: "cw", sensitive: true },
    ]);
  });

  it("takes a form too, and takes away what the request leaves out", async () => {
    const body = new URLSearchParams({ status: "second" });
    expect((await send("PUT", PATH, body)).status).toBe(200);
    expect(site.edits).toEqual([{ status: "second" }]);
  });

  it.each([
    [{ status: " " }, "Text can't be blank"],
    [{ status: "x".repeat(501) }, "Text is too long"],
    [{ status: "x", poll: { options: ["a", "b"] } }, "poll of a published"],
    [{ status: "x", visibility: "private" }, "Visibility"],
    [{ status: "x", visibility: "unlisted" }, "Visibility"],
    [{ status: "x", visibility: "world" }, "Visibility"],
    [{ status: "x", media_ids: ["0123"] }, "A picture was not found"],
  ])("refuses %j", async (body, reason) => {
    const res = await send("PUT", PATH, body);
    expect(res.status).toBe(422);
    expect(await error(res)).toContain(reason);
    expect(site.edits).toEqual([]);
  });

  it("answers why the backend refuses, for a delete too", async () => {
    site.state.refusal = { refused: 422, message: "It came from the site" };
    for (const res of [
      await send("PUT", PATH, { status: "x" }),
      await send("DELETE", PATH),
      await send("GET", `${PATH}/source`),
    ]) {
      expect(res.status).toBe(422);
      expect(await error(res)).toBe("It came from the site");
    }
  });

  it("needs the opt-in, the scope and a status of the owner", async () => {
    const body = { status: "x" };
    const put = (path: string, options = {}) =>
      send("PUT", path, body, options);
    expect((await put(PATH, { allowWrites: false })).status).toBe(404);
    for (const scopes of ["read", "write:media read"]) {
      const other = await obtainAccessToken("authorization_code", scopes);
      expect((await put(PATH, { token: other })).status, scopes).toBe(403);
    }
    expect((await put(PATH, { token: "wrong" })).status).toBe(401);
    expect((await put(`/api/v1/statuses/${REMOTE}`)).status).toBe(404);
    expect((await put("/api/v1/statuses/nope")).status).toBe(404);
    expect(site.edits).toEqual([]);
    const granular = await obtainAccessToken(
      "authorization_code",
      "write:statuses",
    );
    expect((await put(PATH, { token: granular })).status).toBe(200);
  });
});

describe("the pictures of an edited status", () => {
  const pictures = () =>
    site.edits
      .at(-1)
      ?.pictures?.map(({ url, description }) => [url, description]);

  it("keeps, adds and reorders them, with new texts", async () => {
    const old = await upload("old");
    await send("POST", "/api/v1/statuses", {
      status: "x",
      media_ids: [old.id],
    });
    const added = await upload("added");
    const res = await send("PUT", PATH, {
      status: "x",
      media_ids: [added.id, old.id],
      media_attributes: [{ id: old.id, description: "new", focus: "0.5,0" }],
    });
    expect(res.status).toBe(200);
    expect(pictures()).toEqual([
      [added.url, "added"],
      [old.url, "new"],
    ]);
    expect(site.edits[0]!.pictures![1]!.focus).toEqual([0.5, 0]);
    // Both belong to the post now, so they stay.
    later(2 * UNUSED_SECONDS);
    for (const { url } of [old, added]) {
      expect((await send("GET", url)).status).toBe(200);
    }
  });

  it("reads the texts from a form", async () => {
    const [a, b] = [await upload(), await upload("b")];
    const body = new FormData();
    body.append("status", "x");
    for (const [{ id }, description] of [
      [a, "one"],
      [b, ""],
    ] as const) {
      body.append("media_ids[]", id);
      body.append("media_attributes[][id]", id);
      body.append("media_attributes[][description]", description);
    }
    expect((await send("PUT", PATH, body)).status).toBe(200);
    expect(pictures()).toEqual([
      [a.url, "one"],
      [b.url, undefined],
    ]);
  });

  it("deletes one that the edit takes away, after a day", async () => {
    const [kept, gone] = [await upload(), await upload()];
    await send("POST", "/api/v1/statuses", {
      status: "x",
      media_ids: [kept.id, gone.id],
    });
    await send("PUT", PATH, { status: "x", media_ids: [kept.id] });
    const history = async () =>
      (
        (await (await send("GET", `${PATH}/history`)).json()) as {
          media_attachments: { id: string }[];
        }[]
      ).map((edit) => edit.media_attachments.map(({ id }) => id));
    expect(await history()).toEqual([[kept.id, gone.id], [kept.id]]);
    later(UNUSED_SECONDS + 60);
    expect((await send("GET", gone.url)).status).toBe(404);
    expect(await history()).toEqual([[kept.id], [kept.id]]);
  });

  it("gives a new one back when the edit is refused", async () => {
    const { id } = await upload();
    site.state.refusal = { refused: 422, message: "no" };
    const body = { status: "x", media_ids: [id] };
    expect((await send("PUT", PATH, body)).status).toBe(422);
    delete site.state.refusal;
    expect((await send("PUT", PATH, body)).status).toBe(200);
  });

  it("does not take one that another post has", async () => {
    const taken = await upload();
    const other = site;
    await send("POST", "/api/v1/statuses", {
      status: "x",
      media_ids: [taken.id],
    });
    site = editor();
    const res = await send("PUT", PATH, {
      status: "y",
      media_ids: [taken.id],
    });
    expect(res.status).toBe(422);
    expect(other.edits).toEqual([]);
  });

  it("keeps the new text of a picture for a post that uses it again", async () => {
    const { id } = await upload("old");
    await send("PUT", PATH, {
      status: "x",
      media_ids: [id],
      media_attributes: [{ id, description: "new" }],
    });
    await send("DELETE", PATH);
    const media = await send("GET", `/api/v1/media/${id}`);
    expect(((await media.json()) as Json).description).toBe("new");
  });

  it.each([
    [{ description: "x".repeat(1501) }, "Description is too long"],
    [{ focus: "2,2" }, "Focus is invalid"],
  ])("refuses the text %j", async (text, reason) => {
    const { id } = await upload();
    const res = await send("PUT", PATH, {
      status: "x",
      media_ids: [id],
      media_attributes: [{ id, ...text } satisfies Json],
    });
    expect(res.status).toBe(422);
    expect(await error(res)).toContain(reason);
  });
});

describe("GET /api/v1/statuses/:id/source and /history", () => {
  it("answers the text to edit", async () => {
    const res = await send("GET", `${PATH}/source`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: ID,
      text: "a <b>",
      spoiler_text: "cw",
    });
  });

  it("answers each version, oldest first, with its time", async () => {
    await send("PUT", PATH, { status: "second", sensitive: true });
    const res = await send("GET", `${PATH}/history`);
    expect(res.status).toBe(200);
    const versions = (await res.json()) as Json[];
    expect(versions).toMatchObject([
      {
        content: "<p>first</p>",
        sensitive: false,
        created_at: new Date(AT).toISOString(),
        account: { username: "owner" },
      },
      { content: "<p>second</p>", sensitive: true, created_at: EDITED },
    ]);
    expect(Object.keys(versions[0]!).sort()).toEqual([
      "account",
      "content",
      "created_at",
      "emojis",
      "media_attachments",
      "sensitive",
      "spoiler_text",
    ]);
  });

  it.each(["source", "history"])("404s without a %s", async (route) => {
    const unknown = await send("GET", `/api/v1/statuses/1/${route}`);
    expect(unknown.status).toBe(404);
    const { statusSource: _s, statusHistory: _h, ...rest } = site.backend;
    site.backend = rest;
    expect((await send("GET", `${PATH}/${route}`)).status).toBe(404);
  });
});

describe("edited_at", () => {
  it.each([
    [undefined, null],
    [new Date(AT).toISOString(), null],
    ["yesterday", null],
    [EDITED, EDITED],
  ])("of a status with `updated` %s is %s", async (updated, expected) => {
    const entry = await site.backend.entry(ID);
    const object = { ...(entry!.activity.object as Json), updated };
    site.backend.entry = async () => ({
      ...entry!,
      activity: { ...entry!.activity, object },
    });
    const res = await send("GET", PATH);
    expect(((await res.json()) as Json).edited_at).toBe(expected);
  });
});

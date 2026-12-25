import { beforeEach, describe, expect, it } from "vitest";

import { createFilterStore } from "./filter-store.js";
import {
  api,
  obtainAccessToken,
  resetDb,
  testConfig,
  testEnv,
} from "./test-harness.js";

type Json = Record<string, unknown>;

let token: string;

beforeEach(async () => {
  await resetDb();
  token = await obtainAccessToken();
});

async function send(
  call: string,
  body?: Json,
  { bearer = token, allowWrites = true } = {},
): Promise<{ status: number; json: unknown }> {
  const [method, path] = call.split(" ") as [string, string];
  const res = await api({ ...testConfig, allowWrites })(
    new Request(`https://owner.example/api/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  );
  return { status: res.status, json: await res.json() };
}

/** Send a request that must work. */
async function ok<T = Json>(call: string, body?: Json): Promise<T> {
  const { status, json } = await send(call, body);
  expect(status, `${call}: ${JSON.stringify(json)}`).toBe(200);
  return json as T;
}

const football = { phrase: "football", context: ["home"] };

/** Two keywords, made by a newer app. */
const sport = () =>
  ok("POST v2/filters", {
    title: "Sport",
    context: ["home"],
    keywords_attributes: [{ keyword: "football" }, { keyword: "goal" }],
  });

describe("/api/v1/filters", () => {
  it("creates a filter that a newer app shows too", async () => {
    const filter = await ok("POST v1/filters", {
      ...football,
      irreversible: true,
      whole_word: false,
      expires_in: 3600,
    });
    expect(filter).toEqual({
      id: "1",
      phrase: "football",
      context: ["home"],
      whole_word: false,
      expires_at: filter["expires_at"],
      irreversible: true,
    });
    expect(Date.parse(String(filter["expires_at"]))).toBeGreaterThan(
      Date.now(),
    );
    expect(await ok("GET v1/filters")).toEqual([filter]);
    expect(await ok("GET v1/filters/1")).toEqual(filter);
    expect(await ok("GET v2/filters")).toEqual([
      {
        id: "1",
        title: "football",
        context: ["home"],
        expires_at: filter["expires_at"],
        filter_action: "hide",
        keywords: [{ id: "1", keyword: "football", whole_word: false }],
        statuses: [],
      },
    ]);
  });

  it("shows each keyword of a newer filter as a filter", async () => {
    await sport();
    const same = {
      context: ["home"],
      whole_word: true,
      expires_at: null,
      irreversible: false,
    };
    expect(await ok("GET v1/filters")).toEqual([
      { id: "1", phrase: "football", ...same },
      { id: "2", phrase: "goal", ...same },
    ]);
    await ok("PUT v2/filters/1", { context: ["thread"] });
    expect((await ok("GET v1/filters/2"))["context"]).toEqual(["thread"]);
  });

  it("changes the stored filter", async () => {
    await ok("POST v1/filters", { ...football, expires_in: 3600 });
    const changed = await ok("PUT v1/filters/1", {
      phrase: "soccer",
      context: ["public", "home"],
      irreversible: true,
      expires_in: "",
    });
    expect(changed).toEqual({
      id: "1",
      phrase: "soccer",
      context: ["home", "public"],
      whole_word: true,
      expires_at: null,
      irreversible: true,
    });
    expect(await ok("GET v1/filters/1")).toEqual(changed);
    expect(await ok("GET v2/filters/1")).toMatchObject({
      title: "soccer",
      filter_action: "hide",
      keywords: [{ id: "1", keyword: "soccer", whole_word: true }],
    });
  });

  it("changes only the keyword when the filter has others", async () => {
    await sport();
    // What Tusky sends for each edit.
    const same = { context: ["home"], irreversible: false };
    await ok("PUT v1/filters/1", {
      ...same,
      phrase: "soccer",
      whole_word: false,
    });
    const after = await ok("GET v2/filters/1");
    expect(after).toMatchObject({
      title: "Sport",
      keywords: [
        { id: "1", keyword: "soccer", whole_word: false },
        { id: "2", keyword: "goal", whole_word: true },
      ],
    });
    for (const change of [
      { context: ["public"] },
      { irreversible: true },
      { expires_in: 60 },
    ]) {
      const { status } = await send("PUT v1/filters/1", {
        ...same,
        phrase: "other",
        ...change,
      });
      expect(status, JSON.stringify(change)).toBe(422);
    }
    expect(await ok("GET v2/filters/1")).toEqual(after);
  });

  it("keeps the title that the owner gave in a newer app", async () => {
    await ok("POST v2/filters", {
      title: "Sport",
      context: ["home"],
      keywords_attributes: [{ keyword: "football" }],
    });
    await ok("PUT v1/filters/1", { ...football, phrase: "soccer" });
    expect((await ok("GET v2/filters/1"))["title"]).toBe("Sport");
  });

  it("changes a keyword that is too long for a title", async () => {
    const phrase = "x".repeat(300);
    await ok("POST v2/filters", {
      title: "Sport",
      context: ["home"],
      keywords_attributes: [{ keyword: phrase }],
    });
    const changed = await ok("PUT v1/filters/1", {
      ...football,
      phrase,
      whole_word: false,
    });
    expect(changed).toMatchObject({ phrase, whole_word: false });
  });

  it("keeps the posts of a filter when its last keyword goes", async () => {
    await ok("POST v1/filters", football);
    await createFilterStore(testEnv).addStatus(1, "10");
    await ok("DELETE v1/filters/1");
    expect(await ok("GET v2/filters/1")).toMatchObject({
      keywords: [],
      statuses: [{ id: "1", status_id: "10" }],
    });
  });

  it("deletes a keyword, and the filter with the last one", async () => {
    await sport();
    expect(await ok("DELETE v1/filters/1")).toEqual({});
    expect((await send("GET v1/filters/1")).status).toBe(404);
    expect((await ok("GET v2/filters/1"))["keywords"]).toHaveLength(1);
    await ok("DELETE v1/filters/2");
    expect(await ok("GET v2/filters")).toEqual([]);
  });

  it.each([
    [{ context: ["home"] }],
    [{ phrase: " ", context: ["home"] }],
    [{ phrase: "a" }],
    [{ phrase: "a", context: ["lists"] }],
  ])("refuses %j", async (body) => {
    expect((await send("POST v1/filters", body)).status).toBe(422);
    expect(await ok("GET v2/filters")).toEqual([]);
  });

  it("needs read:filters to read, and write:filters and allowWrites to change", async () => {
    await ok("POST v1/filters", football);
    const reader = await obtainAccessToken(undefined, "read:filters");
    const writer = await obtainAccessToken(undefined, "write:filters");
    const app = await obtainAccessToken("client_credentials", "read write");
    const calls: readonly (readonly [string, Json?])[] = [
      ["GET v1/filters"],
      ["GET v1/filters/1"],
      ["POST v1/filters", football],
      ["PUT v1/filters/1", football],
      ["DELETE v1/filters/1"],
    ];
    for (const [call, body] of calls) {
      const isRead = call.startsWith("GET");
      const status = async (bearer: string, allowWrites = true) =>
        (await send(call, body, { bearer, allowWrites })).status;
      expect(await status("none"), call).toBe(401);
      expect(await status(isRead ? writer : reader), call).toBe(403);
      expect(await status(app), call).toBe(422);
      expect(await status(token, false), call).toBe(isRead ? 200 : 404);
      expect(await status(isRead ? reader : writer), call).toBe(200);
    }
  });
});

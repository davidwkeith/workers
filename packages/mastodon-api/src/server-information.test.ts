import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MastodonBackend } from "./backend.js";
import type { MastodonApiConfig } from "./config.js";
import { createMastodonApi } from "./handler.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

const NOW = Date.UTC(2026, 11, 25, 12); // a Friday
const WEEK = 7 * 24 * 60 * 60 * 1000;
const MONDAY = Date.UTC(2026, 11, 21);

const instance = (
  extra: Partial<MastodonApiConfig["instance"]>,
): MastodonApiConfig => ({
  ...testConfig,
  instance: { title: "Owner's site", ...extra },
});

const get = (
  path: string,
  config: MastodonApiConfig = testConfig,
  init: RequestInit = {},
): Promise<Response> =>
  api(config)(new Request(`https://owner.example${path}`, init));

const json = async (response: Promise<Response>): Promise<unknown> => {
  const res = await response;
  expect(res.status).toBe(200);
  return res.json();
};

describe("GET /api/v1/instance/rules", () => {
  const rules = [
    { text: "Be kind", hint: "To everyone." },
    { text: "No spam" },
  ];
  const entities = [
    { id: "1", text: "Be kind", hint: "To everyone.", translations: {} },
    { id: "2", text: "No spam", hint: "", translations: {} },
  ];

  it("gives the rules of the config, also in both instance documents", async () => {
    const config = instance({ rules });
    expect(await json(get("/api/v1/instance/rules", config))).toEqual(entities);
    for (const version of ["v1", "v2"]) {
      expect(await json(get(`/api/${version}/instance`, config))).toMatchObject(
        { rules: entities },
      );
    }
  });

  it("is empty without rules", async () => {
    expect(await json(get("/api/v1/instance/rules"))).toEqual([]);
  });
});

describe("the texts about the server", () => {
  const text = { content: "<p>Hello</p>", updatedAt: "2026-12-24" };
  const entity = {
    updated_at: "2026-12-24T00:00:00.000Z",
    content: "<p>Hello</p>",
  };

  it("gives the privacy policy, and 404 without one", async () => {
    const path = "/api/v1/instance/privacy_policy";
    expect(await json(get(path, instance({ privacyPolicy: text })))).toEqual(
      entity,
    );
    const res = await get(path, instance({ extendedDescription: text }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Record not found" });
  });

  it("gives the extended description, and an empty one without a text", async () => {
    const path = "/api/v1/instance/extended_description";
    expect(
      await json(get(path, instance({ extendedDescription: text }))),
    ).toEqual(entity);
    expect(await json(get(path, instance({ privacyPolicy: text })))).toEqual({
      updated_at: null,
      content: "",
    });
  });

  it("reads a time without an offset as UTC", async () => {
    const privacyPolicy = { content: "", updatedAt: "2026-12-24T10:00" };
    expect(
      await json(
        get("/api/v1/instance/privacy_policy", instance({ privacyPolicy })),
      ),
    ).toMatchObject({ updated_at: "2026-12-24T10:00:00.000Z" });
  });

  // `Date.parse` reads the last two.
  it.each(
    ["privacyPolicy", "extendedDescription"].flatMap((name) =>
      ["last week", "1", "Dec 24, 2026"].map((date) => [name, date]),
    ),
  )("fails at startup for a %s of %j", (name, updatedAt) => {
    expect(() =>
      createMastodonApi(instance({ [name!]: { content: "", updatedAt } })),
    ).toThrow(`instance.${name}.updatedAt`);
  });
});

describe("GET /api/v1/instance/activity", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const weeklyPosts = vi.fn(async () => [3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5]);
  const backend = { weeklyPosts } as unknown as MastodonBackend;
  const activity = async (config: MastodonApiConfig) =>
    (await json(get("/api/v1/instance/activity", config))) as Record<
      string,
      string
    >[];

  it("gives 12 weeks from Monday, this one first", async () => {
    const weeks = await activity({ ...testConfig, backend });
    expect(weeklyPosts).toHaveBeenCalledWith(MONDAY - 11 * WEEK);
    expect(weeks.map(({ week }) => Number(week) * 1000)).toEqual(
      Array.from({ length: 12 }, (_, ago) => MONDAY - ago * WEEK),
    );
    expect(weeks.map(({ statuses }) => statuses).join()).toBe(
      "0,5,0,0,0,0,0,0,0,0,0,3",
    );
    expect(weeks.every(({ logins }) => logins === "1")).toBe(true);
    expect(weeks.every(({ registrations }) => registrations === "0")).toBe(
      true,
    );
  });

  it("starts a new week on Monday at 00:00 UTC", async () => {
    const week = async (now: number) => {
      vi.mocked(Date.now).mockReturnValue(now);
      const [first] = await activity({ ...testConfig, backend });
      return Number(first!["week"]) * 1000;
    };
    expect(await week(MONDAY - 1)).toBe(MONDAY - WEEK);
    expect(await week(MONDAY)).toBe(MONDAY);
  });

  it("counts the owner as a user from the week they joined", async () => {
    const createdAt = new Date(MONDAY - 2 * WEEK + 1).toISOString();
    const weeks = await activity({
      ...testConfig,
      account: { username: "owner", createdAt },
      backend,
    });
    const of = (name: string) => weeks.map((entry) => entry[name]).join("");
    expect(of("logins")).toBe("111000000000");
    expect(of("registrations")).toBe("001000000000");
  });

  it("reads the date of joining as the account does", async () => {
    const weeks = await activity({
      ...testConfig,
      account: { username: "owner", createdAt: "Dec 10, 2026" },
      backend,
    });
    // Not ISO 8601, so the account has the default date, 1970.
    expect(weeks.every(({ registrations }) => registrations === "0")).toBe(
      true,
    );
  });

  it("is a 404 when the posts are not known", async () => {
    expect((await get("/api/v1/instance/activity")).status).toBe(404);
  });
});

describe("GET /api/v1/directory", () => {
  it.each(["", "?local=true&order=new&limit=1&offset=0"])(
    "gives the owner alone to everyone (%s)",
    async (query) => {
      const accounts = (await json(get(`/api/v1/directory${query}`))) as Record<
        string,
        unknown
      >[];
      expect(accounts.map(({ acct }) => acct)).toEqual(["owner"]);
      // What only the owner's own token may read.
      expect(accounts[0]).not.toHaveProperty("source");
    },
  );

  it("has nobody after the owner", async () => {
    expect(await json(get("/api/v1/directory?offset=1"))).toEqual([]);
  });
});

describe("/oauth/userinfo", () => {
  beforeEach(resetDb);

  const userinfo = (
    token: string | null,
    config: MastodonApiConfig = testConfig,
    method = "GET",
  ) =>
    get("/oauth/userinfo", config, {
      method,
      headers: token === null ? {} : { authorization: `Bearer ${token}` },
    });
  const ownerToken = (scopes: string) =>
    obtainAccessToken("authorization_code", scopes);

  it.each(["GET", "POST"])(
    "gives the owner's profile to the profile scope (%s)",
    async (method) => {
      const config: MastodonApiConfig = {
        ...testConfig,
        account: {
          username: "owner",
          displayName: "The Owner",
          url: "https://owner.example/about",
          avatar: "https://owner.example/me.png",
        },
      };
      expect(
        await json(userinfo(await ownerToken("profile"), config, method)),
      ).toEqual({
        iss: "https://owner.example/",
        sub: "https://owner.example/users/owner",
        name: "The Owner",
        preferred_username: "owner",
        profile: "https://owner.example/about",
        picture: "https://owner.example/me.png",
      });
    },
  );

  it("leaves out the picture of an owner without an avatar", async () => {
    expect(
      await json(userinfo(await ownerToken("read profile"))),
    ).not.toHaveProperty("picture");
  });

  it("refuses every other token as Mastodon does", async () => {
    expect((await userinfo(null)).status).toBe(401);
    const refused = await userinfo(await ownerToken("read write follow push"));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: "This action is outside the authorized scopes",
    });
    const app = await obtainAccessToken("client_credentials", "profile");
    expect((await userinfo(app)).status).toBe(422);
  });
});

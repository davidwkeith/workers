/** The owner check: which requests count as signed in through Cloudflare Access. */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { isOwner } from "./access.js";
import { fakeAccess } from "./fake-access.js";

const env = {
  ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.test",
  ACCESS_AUD: "login-app",
  OWNER_EMAIL: "owner@example.com",
};

let access: Awaited<ReturnType<typeof fakeAccess>>;

beforeAll(async () => {
  access = await fakeAccess(env);
  vi.stubGlobal("fetch", access.fetch);
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const check = (headers: Record<string, string>, settings = env) =>
  isOwner(new Request("https://conformance.test/auth/login", { headers }), {
    ...settings,
  });

describe("isOwner", () => {
  it("accepts the owner, whatever the case of the address", async () => {
    expect(await check(await access.headers())).toBe(true);
    const shouting = await access.headers({ email: "Owner@Example.com" });
    expect(await check(shouting)).toBe(true);
    // One application can name its audience as a plain string.
    expect(await check(await access.headers({ aud: "login-app" }))).toBe(true);
  });

  it("refuses a request that Access did not sign", async () => {
    expect(await check({})).toBe(false);
    expect(await check({ "cf-access-jwt-assertion": "a.b.c" })).toBe(false);
    // Only the signed assertion counts, not the plain header beside it.
    expect(
      await check({
        "cf-access-authenticated-user-email": env.OWNER_EMAIL,
      }),
    ).toBe(false);
  });

  it.each([
    ["another person", { email: "someone@example.com" }],
    ["a service token, which has no email", { email: undefined }],
    ["another Access application", { aud: ["other-app"] }],
    ["another team", { iss: "https://evil.cloudflareaccess.test" }],
    ["an expired sign-in", { exp: 1 }],
    ["no expiry", { exp: undefined }],
    ["a sign-in from the future", { nbf: Date.now() / 1000 + 600 }],
  ])("refuses %s", async (_name, claims) => {
    expect(await check(await access.headers(claims))).toBe(false);
  });

  it("refuses a changed token, and any algorithm but RS256", async () => {
    const { "cf-access-jwt-assertion": jwt = "" } = await access.headers({
      email: "someone@example.com",
    });
    const owners = await access.headers();
    const [header, payload] = (owners["cf-access-jwt-assertion"] ?? "").split(
      ".",
    );
    const signature = jwt.split(".")[2];
    for (const forged of [
      `${header}.${payload}.${signature}`,
      `${header}.${payload}.`,
      `${header}.${payload}`,
      `${owners["cf-access-jwt-assertion"]}.x`,
    ]) {
      expect(await check({ "cf-access-jwt-assertion": forged })).toBe(false);
    }
    for (const alg of ["none", "HS256"]) {
      const headers = await access.headers({}, { header: { alg } });
      expect(await check(headers)).toBe(false);
    }
  });

  it.each(["ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "OWNER_EMAIL"])(
    "lets nobody in when %s is missing",
    async (name) => {
      const settings = { ...env, [name]: undefined } as unknown as typeof env;
      expect(await check(await access.headers(), settings)).toBe(false);
      // Also not a token made to match the missing value.
      const matching = await (await fakeAccess(settings)).headers();
      expect(await check(matching, settings)).toBe(false);
    },
  );

  it("reads a new signing key, but not for each unknown one", async () => {
    await check(await access.headers());
    const before = access.stats.fetches;
    await access.addKey("key-2");
    const rotated = await access.headers({}, { kid: "key-2" });
    expect(await check(rotated)).toBe(false);
    expect(access.stats.fetches).toBe(before);

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
    expect(await check(rotated)).toBe(true);
    expect(access.stats.fetches).toBe(before + 1);
    expect(await check(await access.headers({}, { kid: "made-up" }))).toBe(
      false,
    );
    expect(access.stats.fetches).toBe(before + 1);
  });

  it("refuses and logs when the keys cannot be read, then tries again later", async () => {
    const start = Date.now() + 7_200_000;
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let fetches = 0;
    vi.stubGlobal("fetch", async () => {
      fetches += 1;
      return new Response("busy", { status: 503 });
    });
    const headers = await access.headers();
    expect(await check(headers)).toBe(false);
    expect(await check(headers)).toBe(false);
    expect(fetches).toBe(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]).toEqual([
      "@dwk/conformance-target: cannot read the Access keys",
      { host: "team.cloudflareaccess.test" },
      new Error("HTTP 503"),
    ]);
    expect(String(log.mock.calls[0])).not.toContain(
      headers["cf-access-jwt-assertion"],
    );
    log.mockRestore();

    vi.stubGlobal("fetch", access.fetch);
    vi.useFakeTimers({ toFake: ["Date"], now: start + 61_000 });
    expect(await check(headers)).toBe(true);
  });
});

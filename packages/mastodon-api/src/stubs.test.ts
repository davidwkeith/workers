import { beforeEach, describe, expect, it } from "vitest";

import { STUB_ROUTES } from "./stubs.js";
import { api, obtainAccessToken, resetDb } from "./test-harness.js";

describe("stub roster", () => {
  beforeEach(resetDb);

  it("answers every stub path 200 with its exact body for a valid token", async () => {
    const token = await obtainAccessToken();
    for (const stub of STUB_ROUTES) {
      const res = await api()(
        new Request(`https://owner.example${stub.path}`, {
          headers: { authorization: `Bearer ${token}` },
        }),
      );
      expect(res.status, stub.path).toBe(200);
      expect(await res.json(), stub.path).toEqual(stub.body);
    }
  });

  it.each([
    ["custom_emojis", []],
    ["trends/tags", []],
    ["trends/statuses", []],
    ["trends/links", []],
    ["instance/peers", []],
    ["instance/domain_blocks", []],
    ["instance/translation_languages", {}],
  ])("serves %s without a token, as Mastodon does", async (path, body) => {
    const res = await api()(
      new Request(`https://owner.example/api/v1/${path}`),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(body);
  });

  it.each(["v1/suggestions", "v2/suggestions"])(
    "401s %s without a token",
    async (path) => {
      const res = await api()(new Request(`https://owner.example/api/${path}`));
      expect(res.status).toBe(401);
    },
  );

  it("answers trends with a paging query (Ice Cubes sends offset)", async () => {
    const res = await api()(
      new Request("https://owner.example/api/v1/trends/statuses?offset=0"),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it("keeps push subscription a 404 without a key", async () => {
    const token = await obtainAccessToken();
    const res = await api()(
      new Request("https://owner.example/api/v1/push/subscription", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(res.status).toBe(404);
  });

  it("covers the full roster from the design", () => {
    expect(STUB_ROUTES.map((stub) => stub.path).sort()).toEqual(
      [
        "/api/v1/custom_emojis",
        "/api/v1/announcements",
        "/api/v1/preferences",
        "/api/v1/trends/tags",
        "/api/v1/trends/statuses",
        "/api/v1/trends/links",
        "/api/v1/suggestions",
        "/api/v2/suggestions",
        "/api/v1/instance/peers",
        "/api/v1/instance/domain_blocks",
        "/api/v1/instance/translation_languages",
      ].sort(),
    );
  });
});

import { describe, expect, it, vi } from "vitest";

import * as authModule from "./auth.js";
import { createMastodonApi } from "./index.js";
import type { MastodonApiEnv } from "./index.js";
import { api, testConfig, testCtx } from "./test-harness.js";

describe("createMastodonApi shell", () => {
  it("fails loudly when AUTH_DB is missing", async () => {
    const handler = createMastodonApi(testConfig);
    await expect(
      handler(
        new Request("https://owner.example/api/v1/instance"),
        {} as MastodonApiEnv,
        testCtx,
      ),
    ).rejects.toThrow(/AUTH_DB/);
  });

  it("404s unknown /api/ paths with the Mastodon error shape", async () => {
    const res = await api()(
      new Request("https://owner.example/api/v1/does-not-exist"),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Record not found" });
  });

  it("answers CORS preflight and marks responses CORS-open", async () => {
    const preflight = await api()(
      new Request("https://owner.example/api/v1/instance", {
        method: "OPTIONS",
        headers: { origin: "https://elk.zone" },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    const res = await api()(new Request("https://owner.example/api/v1/nope"));
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    // A web app sends this one with a new post, and reads the next page's address.
    expect(preflight.headers.get("access-control-allow-headers")).toContain(
      "idempotency-key",
    );
    expect(res.headers.get("access-control-expose-headers")).toBe("Link");
  });

  it("404s a dynamic-route path with malformed percent-encoding instead of throwing", async () => {
    const res = await api()(
      new Request("https://owner.example/api/v1/accounts/%zz"),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Record not found" });
  });

  it("404s a malformed-percent-encoded statuses path the same way", async () => {
    const res = await api()(
      new Request("https://owner.example/api/v1/statuses/%zz"),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Record not found" });
  });

  it("returns a Mastodon-shaped 500 instead of throwing when a route handler throws", async () => {
    // Simulate a D1 failure (or any other unexpected route-handler throw) via
    // the auth seam every route calls, rather than inventing a raw D1 mock —
    // mirrors the `verifyRegistration` spy used for @dwk/webauthn's analogous
    // dispatch-wrapping fix.
    const spy = vi
      .spyOn(authModule, "authenticateBearer")
      .mockRejectedValueOnce(new Error("D1 failure"));
    try {
      const res = await api()(
        new Request(
          "https://owner.example/api/v1/accounts/verify_credentials",
          { headers: { authorization: "Bearer valid-test-token" } },
        ),
      );
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "Internal server error" });
    } finally {
      spy.mockRestore();
    }
  });
});

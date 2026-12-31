import { beforeEach, describe, expect, it, vi } from "vitest";

import { createAppAccess } from "./app-access.js";
import { sha256Hex } from "./encoding.js";
import { createMastodonStore } from "./store.js";
import type { BackendStreams } from "./streaming.js";
import {
  api,
  obtainAccessToken,
  registerApp,
  resetDb,
  testEnv,
} from "./test-harness.js";

const access = createAppAccess(testEnv);
const store = createMastodonStore(testEnv);

const statusOf = async (token: string): Promise<number> => {
  const url = "https://owner.example/api/v1/accounts/verify_credentials";
  const headers = { authorization: `Bearer ${token}` };
  return (await api()(new Request(url, { headers }))).status;
};

beforeEach(resetDb);

describe("createAppAccess", () => {
  it("lists only the apps that the owner approved", async () => {
    await registerApp();
    await obtainAccessToken("client_credentials");
    expect(await access.list()).toEqual([]);

    await obtainAccessToken("authorization_code", "read write:statuses");
    const [app, ...others] = await access.list();
    expect(others).toEqual([]);
    expect(app).toMatchObject({
      name: expect.any(String),
      scopes: ["read", "write:statuses"],
    });
    expect(app!.approvedAt).toBeCloseTo(Date.now() / 1000, -2);
  });

  it("shows an app one time, with all that it can do", async () => {
    await obtainAccessToken("authorization_code", "read");
    const { clientId } = (await access.list())[0]!;
    await store.saveToken({
      tokenHash: "second-phone",
      clientId,
      scope: "read push",
      accountId: "1",
      createdAt: 4_000_000_000,
      revoked: false,
    });
    expect(await access.list()).toEqual([
      expect.objectContaining({
        clientId,
        scopes: ["read", "push"],
        approvedAt: 4_000_000_000,
      }),
    ]);
  });

  it.each([
    ["https://app.example/", "https://app.example/"],
    ["javascript:alert(1)", null],
    ["app.example", null],
  ])("gives the website %j as %j", async (sent, website) => {
    const app = await registerApp({ website: sent });
    await store.saveToken({
      tokenHash: "phone",
      clientId: app.client_id,
      scope: "read",
      accountId: "1",
      createdAt: 1,
      revoked: false,
    });
    expect((await access.list())[0]).toMatchObject({ website });
  });

  it("records no token of a code from before the end of the access", async () => {
    await obtainAccessToken();
    const { clientId } = (await access.list())[0]!;
    const code = "in use";
    await store.saveCode({
      code,
      clientId,
      redirectUri: "app://oauth-callback",
      scope: "read",
      codeChallenge: null,
      expiresAt: 4_000_000_000,
    });
    expect(await store.redeemCode(code, 1)).not.toBeNull();
    const save = (tokenHash: string) =>
      store.saveToken(
        {
          tokenHash,
          clientId,
          scope: "read",
          accountId: "1",
          createdAt: 1,
          revoked: false,
        },
        code,
      );
    expect(await save("before")).toBe(true);
    await access.revoke(clientId);
    expect(await save("after")).toBe(false);
    expect(await store.getToken("after")).toBeNull();
    expect(await access.list()).toEqual([]);
  });

  it("ends the access of one app", async () => {
    const lost = await obtainAccessToken();
    const { clientId } = (await access.list())[0]!;
    const kept = await obtainAccessToken();
    const later = Math.floor(Date.now() / 1000) + 600;
    await store.saveCode({
      code: "not used yet",
      clientId,
      redirectUri: "app://oauth-callback",
      scope: "read",
      codeChallenge: null,
      expiresAt: later,
    });
    const tokenHash = await sha256Hex(lost);
    await store.savePushSubscription({
      tokenHash,
      sealedToken: "sealed",
      serverKey: "key",
      endpoint: "https://push.example/1",
      p256dh: "p256dh",
      auth: "auth",
      standard: true,
      alerts: {},
      policy: "all",
    });
    expect(await statusOf(lost)).toBe(200);

    const close = vi.fn(async () => Promise.reject(new Error("gone")));
    const streams = { close } as unknown as BackendStreams;
    await createAppAccess(testEnv, { streams }).revoke(clientId);

    expect(await statusOf(lost)).toBe(401);
    expect(await statusOf(kept)).toBe(200);
    expect(close.mock.calls).toEqual([[tokenHash]]);
    expect(await store.redeemCode("not used yet", later - 1)).toBeNull();
    expect(await store.getPushSubscription(tokenHash, "key")).toBeNull();
    expect((await access.list()).map((app) => app.clientId)).not.toContain(
      clientId,
    );

    await access.revoke("unknown");
    expect(await access.list()).toHaveLength(1);
  });
});

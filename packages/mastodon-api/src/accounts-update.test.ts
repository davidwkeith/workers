import { beforeEach, describe, expect, it } from "vitest";

import type {
  BackendAccount,
  BackendProfileUpdate,
  MastodonBackend,
} from "./backend.js";
import { RetryLaterError } from "./errors.js";
import {
  api,
  obtainAccessToken,
  registerApp,
  resetDb,
  testConfig,
} from "./test-harness.js";

const URL_ = "https://owner.example/api/v1/accounts/update_credentials";

/** A backend that records the updates and shows the last one's name. */
function editableBackend(): MastodonBackend & {
  readonly updates: BackendProfileUpdate[];
} {
  const updates: BackendProfileUpdate[] = [];
  return {
    updates,
    account: async (): Promise<BackendAccount> => ({
      counts: { followers: 1, following: 2, statuses: 3 },
      profile: {
        displayName: updates.at(-1)?.displayName ?? "Before",
        note: "<p>bio</p>",
        fields: [],
        source: { note: "bio", fields: [] },
      },
    }),
    updateProfile: async (update) => {
      updates.push(update);
    },
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async () => null,
  };
}

/** What Ice Cubes sends for its Edit Profile screen. */
const ICE_CUBES = {
  bot: false,
  discoverable: true,
  display_name: "Pat",
  fields_attributes: {
    "1": { name: "Blog", value: "https://blog.example" },
    "0": { name: "Me", value: "https://owner.example/" },
  },
  locked: true,
  note: "**Hi**\r\n\r\nthere",
  source: { privacy: "public", sensitive: false },
};

function patch(token: string | null, body: unknown): Request {
  const json = !(body instanceof FormData);
  return new Request(URL_, {
    method: "PATCH",
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(json ? { "content-type": "application/json" } : {}),
    },
    body: json
      ? typeof body === "string"
        ? body
        : JSON.stringify(body)
      : body,
  });
}

/** An owner's token whose grant is exactly `scopes`. */
async function tokenWithScopes(scopes: string): Promise<string> {
  const app = await registerApp({ scopes });
  const authorize = new URL("https://owner.example/oauth/authorize");
  authorize.searchParams.set("client_id", app.client_id);
  authorize.searchParams.set("redirect_uri", "app://oauth-callback");
  authorize.searchParams.set("response_type", "code");
  const redirect = await api()(new Request(authorize.toString()));
  const code = new URL(redirect.headers.get("location") ?? "").searchParams.get(
    "code",
  );
  const res = await api()(
    new Request("https://owner.example/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: app.client_id,
        client_secret: app.client_secret,
        redirect_uri: "app://oauth-callback",
        code: code ?? "",
      }),
    }),
  );
  return ((await res.json()) as { access_token: string }).access_token;
}

describe("PATCH /api/v1/accounts/update_credentials", () => {
  beforeEach(resetDb);

  it("stores the name, the bio and the fields in order, and answers with the account", async () => {
    const backend = editableBackend();
    const token = await obtainAccessToken();
    const res = await api({ ...testConfig, backend })(patch(token, ICE_CUBES));
    expect(res.status).toBe(200);
    expect(backend.updates).toEqual([
      {
        displayName: "Pat",
        note: "**Hi**\n\nthere",
        fields: [
          { name: "Me", value: "https://owner.example/" },
          { name: "Blog", value: "https://blog.example" },
        ],
      },
    ]);
    // `locked` was sent as true: the answer shows that it is not in effect.
    expect(await res.json()).toMatchObject({
      display_name: "Pat",
      locked: false,
      followers_count: 1,
    });
  });

  it("changes only what the client names", async () => {
    const backend = editableBackend();
    const app = api({ ...testConfig, backend });
    const token = await obtainAccessToken();
    await app(patch(token, { note: "x" }));
    await app(patch(token, { fields_attributes: {} }));
    const res = await app(patch(token, { locked: true }));
    expect(res.status).toBe(200);
    expect(backend.updates).toEqual([{ note: "x" }, { fields: [] }]);
  });

  it("reads a form as other clients send it", async () => {
    const backend = editableBackend();
    const token = await obtainAccessToken();
    const form = new FormData();
    form.set("display_name", "  Pat \n Q ");
    form.set("fields_attributes[10][name]", "Last");
    form.set("fields_attributes[10][value]", "2");
    form.set("fields_attributes[2][name]", "First");
    form.set("fields_attributes[2][value]", "1");
    form.set("fields_attributes[3][name]", "");
    form.set("fields_attributes[3][value]", "");
    const res = await api({ ...testConfig, backend })(patch(token, form));
    expect(res.status).toBe(200);
    expect(backend.updates).toEqual([
      {
        displayName: "Pat Q",
        fields: [
          { name: "First", value: "1" },
          { name: "Last", value: "2" },
        ],
      },
    ]);
  });

  it("refuses everyone but the owner with a write scope", async () => {
    const backend = editableBackend();
    const app = api({ ...testConfig, backend });
    const status = async (token: string | null) =>
      (await app(patch(token, ICE_CUBES))).status;
    expect(await status(null)).toBe(401);
    expect(await status("made-up")).toBe(401);
    expect(await status(await obtainAccessToken("client_credentials"))).toBe(
      422,
    );
    expect(await status(await tokenWithScopes("read"))).toBe(403);
    expect(await status(await tokenWithScopes("read write:statuses"))).toBe(
      403,
    );
    expect(backend.updates).toEqual([]);
    expect(await status(await tokenWithScopes("read write:accounts"))).toBe(
      200,
    );
  });

  it("does not exist where the profile cannot be edited, also with allowWrites", async () => {
    const { updateProfile: _, ...backend } = editableBackend();
    const token = await obtainAccessToken();
    for (const config of [
      testConfig,
      { ...testConfig, backend, allowWrites: true },
    ]) {
      expect((await api(config)(patch(token, ICE_CUBES))).status).toBe(404);
    }
  });

  it.each([
    ["a body that is not JSON", "{"],
    ["a list", "[]"],
    ["a name that is not text", { display_name: 1 }],
    ["a long name", { display_name: "x".repeat(101) }],
    ["a long bio", { note: "x".repeat(2_001) }],
    ["a field without a label", { fields_attributes: [{ value: "x" }] }],
    ["a field without a content", { fields_attributes: [{ name: "x" }] }],
    ["a field that is not one", { fields_attributes: ["x"] }],
    [
      "too many fields",
      { fields_attributes: Array(11).fill({ name: "x", value: "y" }) },
    ],
    [
      "a long field",
      { fields_attributes: [{ name: "x", value: "y".repeat(256) }] },
    ],
    [
      "a password in an address",
      { fields_attributes: [{ name: "x", value: "https://a:b@c.example/" }] },
    ],
  ])("refuses %s and stores nothing", async (_name, body) => {
    const backend = editableBackend();
    const token = await obtainAccessToken();
    const res = await api({ ...testConfig, backend })(patch(token, body));
    expect(res.status).toBe(422);
    expect(backend.updates).toEqual([]);
  });

  it("tells the owner when a save can be tried again", async () => {
    const backend: MastodonBackend = {
      ...editableBackend(),
      updateProfile: async () => {
        throw new RetryLaterError("Try again.");
      },
    };
    const token = await obtainAccessToken();
    const res = await api({ ...testConfig, backend })(patch(token, ICE_CUBES));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Try again." });
  });

  it("refuses a picture, which it cannot store", async () => {
    const backend = editableBackend();
    const token = await obtainAccessToken();
    const form = new FormData();
    form.set("avatar", new File(["x"], "avatar", { type: "image/jpeg" }));
    const res = await api({ ...testConfig, backend })(patch(token, form));
    expect(res.status).toBe(422);
  });
});

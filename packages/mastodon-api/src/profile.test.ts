import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BackendProfileUpdate, MastodonBackend } from "./backend.js";
import type { MastodonApiConfig } from "./config.js";
import { RetryLaterError } from "./errors.js";
import {
  api,
  obtainAccessToken,
  photo,
  resetDb,
  testConfig,
  testEnv,
} from "./test-harness.js";

/** The calls of Mastodon 4.6 for the owner's own profile. */

const PROFILE = "/api/v1/profile";
const CREDENTIALS = "/api/v1/accounts/verify_credentials";
const CONFIGURED = "https://owner.example/me.png";

/** A backend that keeps the text and the pictures, as `@dwk/activitypub` does. */
function editableBackend(): MastodonBackend & {
  readonly updates: BackendProfileUpdate[];
} {
  const updates: BackendProfileUpdate[] = [];
  return {
    updates,
    account: async () => {
      const { displayName, note, fields, avatar, header } = Object.assign(
        { displayName: "Before", note: "**bio**", fields: [] },
        ...updates,
      ) as BackendProfileUpdate;
      return {
        counts: { followers: 1, following: 2, statuses: 3 },
        profile: {
          displayName: displayName!,
          note: `<p>${note}</p>`,
          fields: fields!.map(({ name, value }) => ({
            name,
            value: `<a href="${value}">${value}</a>`,
          })),
          ...(avatar ? { avatar: avatar.url } : {}),
          ...(header ? { header: header.url } : {}),
          source: { note: note!, fields: fields! },
        },
      };
    },
    updateProfile: async (update) => {
      updates.push(update);
    },
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async () => null,
  };
}

/** Send one request as an app does, and read the answer. */
function client(config: MastodonApiConfig, token: string | null) {
  const site = api(config);
  return async (
    call: string,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const [method = "", path = ""] = call.split(" ");
    const json = body !== undefined && !(body instanceof FormData);
    const res = await site(
      new Request(`https://owner.example${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(json ? { "content-type": "application/json" } : {}),
        },
        ...(body === undefined
          ? {}
          : { body: json ? JSON.stringify(body) : (body as FormData) }),
      }),
    );
    return {
      status: res.status,
      body: (await res.json()) as Record<string, unknown>,
    };
  };
}

const ownerToken = (scopes?: string) =>
  obtainAccessToken("authorization_code", scopes);

/** A form with one picture for each name. */
function pictures(...names: ("avatar" | "header")[]): FormData {
  const form = new FormData();
  for (const name of names) form.set(name, new File([photo()], name));
  return form;
}

beforeEach(resetDb);
afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /api/v1/profile", () => {
  it("answers with the text to edit, and null for a picture that is not there", async () => {
    const backend = editableBackend();
    await backend.updateProfile!({
      fields: [{ name: "Site", value: "https://a.example" }],
    });
    const send = client({ ...testConfig, backend }, await ownerToken());
    expect(await send(`GET ${PROFILE}`)).toEqual({
      status: 200,
      body: {
        id: "1",
        display_name: "Before",
        note: "**bio**",
        fields: [
          { name: "Site", value: "https://a.example", verified_at: null },
        ],
        avatar: null,
        avatar_static: null,
        avatar_description: "",
        header: null,
        header_static: null,
        header_description: "",
        locked: false,
        bot: false,
        hide_collections: false,
        discoverable: true,
        indexable: false,
        show_media: true,
        show_media_replies: true,
        show_featured: true,
        attribution_domains: [],
        featured_tags: [],
      },
    });
  });

  it("answers from the configuration where the profile cannot be edited", async () => {
    const account = {
      username: "owner",
      displayName: "Owner",
      note: "<p>About <strong>me</strong></p>",
      avatar: CONFIGURED,
    };
    const send = client({ ...testConfig, account }, await ownerToken());
    expect((await send(`GET ${PROFILE}`)).body).toMatchObject({
      display_name: "Owner",
      note: "About **me**",
      fields: [],
      avatar: CONFIGURED,
      avatar_static: CONFIGURED,
      header: null,
    });
  });

  it("shows the settings of the backend, the same as the account", async () => {
    const editable = editableBackend();
    const backend: MastodonBackend = {
      ...editable,
      account: async () => ({
        ...(await editable.account()),
        settings: {
          locked: true,
          discoverable: false,
          showFeatured: false,
          showMedia: true,
          showMediaReplies: false,
        },
      }),
    };
    const send = client({ ...testConfig, backend }, await ownerToken());
    const shared = { locked: true, discoverable: false };
    expect((await send(`GET ${PROFILE}`)).body).toMatchObject({
      ...shared,
      show_featured: false,
      show_media: true,
      show_media_replies: false,
    });
    expect((await send(`GET ${CREDENTIALS}`)).body).toMatchObject(shared);
  });
});

describe("PATCH /api/v1/profile", () => {
  it("makes the same change as update_credentials, and each shows in the other", async () => {
    const backend = editableBackend();
    const send = client({ ...testConfig, backend }, await ownerToken());
    const patched = await send(`PATCH ${PROFILE}`, {
      display_name: "Pat",
      note: "*Hi*",
      fields_attributes: [{ name: "Site", value: "https://a.example" }],
      // An app cannot change these here, and the answer says so.
      locked: true,
      avatar_description: "Me",
      show_media: false,
      attribution_domains: ["a.example"],
    });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({
      display_name: "Pat",
      note: "*Hi*",
      fields: [{ name: "Site", value: "https://a.example" }],
      locked: false,
      avatar_description: "",
      show_media: true,
      attribution_domains: [],
    });
    expect(backend.updates).toEqual([
      {
        displayName: "Pat",
        note: "*Hi*",
        fields: [{ name: "Site", value: "https://a.example" }],
      },
    ]);
    expect((await send(`GET ${CREDENTIALS}`)).body).toMatchObject({
      display_name: "Pat",
      source: { note: "*Hi*" },
    });

    await send("PATCH /api/v1/accounts/update_credentials", { note: "x" });
    expect((await send(`GET ${PROFILE}`)).body).toMatchObject({
      display_name: "Pat",
      note: "x",
    });
  });

  it("stores a picture, and refuses what update_credentials refuses", async () => {
    const backend = editableBackend();
    const send = client({ ...testConfig, backend }, await ownerToken());
    const { body } = await send(`PATCH ${PROFILE}`, pictures("avatar"));
    expect(body.avatar).toMatch(/\/api\/v1\/media\/files\/[0-9a-f]{32}\.jpg$/);
    expect(body.header).toBeNull();
    const refused = await send(`PATCH ${PROFILE}`, { note: "x".repeat(2_001) });
    expect(refused.status).toBe(422);
    expect(backend.updates).toHaveLength(1);
  });
});

describe("DELETE /api/v1/profile/avatar and /header", () => {
  it("goes back to the configured picture, or to none, and leaves the other", async () => {
    const backend = editableBackend();
    const account = { ...testConfig.account, avatar: CONFIGURED };
    const config = { ...testConfig, account, backend };
    const send = client(config, await ownerToken());
    const uploaded = await send(
      `PATCH ${PROFILE}`,
      pictures("avatar", "header"),
    );

    const noAvatar = await send(`DELETE ${PROFILE}/avatar`);
    expect(noAvatar.status).toBe(200);
    expect(noAvatar.body).toMatchObject({
      avatar: CONFIGURED,
      header: uploaded.body.header,
      // A `CredentialAccount`, not a `Profile`.
      source: { note: "**bio**" },
    });
    const noHeader = await send(`DELETE ${PROFILE}/header`);
    expect(noHeader.body.header).toMatch(/^data:image\/png/);
    expect((await send(`GET ${PROFILE}`)).body).toMatchObject({
      avatar: CONFIGURED,
      header: null,
    });
    expect(backend.updates.slice(1)).toEqual([
      { avatar: null },
      { header: null },
    ]);
  });

  it("deletes the uploaded file after one day, and not the other one", async () => {
    const backend = editableBackend();
    const site = { ...testConfig, backend };
    const send = client(site, await ownerToken());
    const { body } = await send(
      `PATCH ${PROFILE}`,
      pictures("avatar", "header"),
    );
    await send(`DELETE ${PROFILE}/avatar`);
    const status = async (url: unknown) =>
      (await api(site)(new Request(String(url)))).status;
    expect(await status(body.avatar)).toBe(200);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 86_400_000);
    expect(await status(body.avatar)).toBe(404);
    expect(await status(body.header)).toBe(200);
  });

  it("keeps a picture that another request stores before the removal ends", async () => {
    const editable = editableBackend();
    let upload: (() => Promise<unknown>) | undefined;
    const backend: MastodonBackend = {
      ...editable,
      updateProfile: async (update) => {
        await editable.updateProfile!(update);
        const next = upload;
        upload = undefined;
        await next?.();
      },
    };
    const site = { ...testConfig, backend };
    const send = client(site, await ownerToken());
    const first = await send(`PATCH ${PROFILE}`, pictures("avatar"));
    upload = () => send(`PATCH ${PROFILE}`, pictures("avatar"));
    const { body } = await send(`DELETE ${PROFILE}/avatar`);
    expect(body.avatar).not.toBe(first.body.avatar);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 86_400_000);
    const status = async (url: unknown) =>
      (await api(site)(new Request(String(url)))).status;
    expect(await status(body.avatar)).toBe(200);
    expect(await status(first.body.avatar)).toBe(404);
  });

  it("keeps the picture when the save must be tried again", async () => {
    const editable = editableBackend();
    let busy = false;
    const backend: MastodonBackend = {
      ...editable,
      updateProfile: async (update) => {
        if (busy) throw new RetryLaterError("Try again.");
        await editable.updateProfile!(update);
      },
    };
    const site = { ...testConfig, backend };
    const send = client(site, await ownerToken());
    const { body } = await send(`PATCH ${PROFILE}`, pictures("avatar"));
    busy = true;
    expect((await send(`DELETE ${PROFILE}/avatar`)).status).toBe(503);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 86_400_000);
    const file = await api(site)(new Request(String(body.avatar)));
    expect(file.status).toBe(200);
  });

  it("works with no picture and no bucket", async () => {
    const backend = editableBackend();
    const token = await ownerToken();
    const res = await api(
      { ...testConfig, backend },
      { AUTH_DB: testEnv.AUTH_DB },
    )(
      new Request(`https://owner.example${PROFILE}/avatar`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(res.status).toBe(200);
  });
});

describe.each([
  `PATCH ${PROFILE}`,
  `DELETE ${PROFILE}/avatar`,
  `DELETE ${PROFILE}/header`,
])("%s", (call) => {
  const body = call.startsWith("PATCH") ? { note: "x" } : undefined;

  it("needs the owner's token with write:accounts", async () => {
    const backend = editableBackend();
    const status = async (token: string | null) =>
      (await client({ ...testConfig, backend }, token)(call, body)).status;
    expect(await status(null)).toBe(401);
    expect(await status(await obtainAccessToken("client_credentials"))).toBe(
      422,
    );
    for (const scopes of ["read", "profile", "read write:statuses"]) {
      expect(await status(await ownerToken(scopes)), scopes).toBe(403);
    }
    expect(backend.updates).toEqual([]);
    for (const scopes of ["write:accounts", "write"]) {
      expect(await status(await ownerToken(scopes)), scopes).toBe(200);
    }
  });

  it("does not exist where the profile cannot be edited", async () => {
    const { updateProfile: _, ...backend } = editableBackend();
    const config = { ...testConfig, backend, allowWrites: true };
    const res = await client(config, await ownerToken())(call, body);
    expect(res.status).toBe(404);
  });
});

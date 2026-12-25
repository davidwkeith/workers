/**
 * Shared test fixtures (excluded from the build and the published `files`).
 */

import { env } from "cloudflare:test";

import { createMastodonApi } from "./handler.js";
import type { MastodonApiConfig, MastodonHandlerEnv } from "./config.js";

/** A minimal, valid config for driving the handler in tests. */
export const testConfig: MastodonApiConfig = {
  baseUrl: "https://owner.example",
  instance: { title: "Owner's site" },
  account: { username: "owner" },
  approveAuthorization: async () => ({ approved: true }),
};

export const testCtx = {} as ExecutionContext;

/** The Miniflare-provided bindings, typed as the package's Env fragment. */
export const testEnv = env as unknown as MastodonHandlerEnv;

/** Build a one-shot fetcher over {@link createMastodonApi}. */
export function api(
  cfg: MastodonApiConfig = testConfig,
  bindings: MastodonHandlerEnv = testEnv,
): (request: Request) => Promise<Response> {
  const handler = createMastodonApi(cfg);
  return (request) => handler(request, bindings, testCtx);
}

/** Drop every package table so each test starts from a fresh schema. */
export async function resetDb(): Promise<void> {
  // The tables stay: the stores make them one time for each isolate.
  const { results } = await testEnv.AUTH_DB.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table'
       AND (name LIKE 'mastodon_%' OR name = 'sqlite_sequence')`,
  ).all<{ name: string }>();
  for (const { name } of results) {
    await testEnv.AUTH_DB.exec(`DELETE FROM ${name}`);
  }
}

/** The app-registration response shape used across the endpoint tests. */
export interface AppResponse {
  readonly id: string;
  readonly name: string;
  readonly website: string | null;
  readonly redirect_uri: string;
  readonly redirect_uris: readonly string[];
  readonly client_id: string;
  readonly client_secret: string;
}

/** Register an app through the real endpoint; throws on a non-200. */
export async function registerApp(
  overrides: Record<string, unknown> = {},
): Promise<AppResponse> {
  const res = await api()(
    new Request("https://owner.example/api/v1/apps", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Tusky",
        redirect_uris: "app://oauth-callback",
        scopes: "read write follow push",
        website: "https://tusky.app",
        ...overrides,
      }),
    }),
  );
  if (res.status !== 200) {
    throw new Error(`registerApp: unexpected ${res.status}`);
  }
  return (await res.json()) as AppResponse;
}

/**
 * Complete the whole login flow through the real endpoints and return a
 * usable bearer token. `grantType` selects an owner-bound token
 * (`authorization_code`) or an app-level one (`client_credentials`); `scopes`
 * replaces the usual ones.
 */
export async function obtainAccessToken(
  grantType: "authorization_code" | "client_credentials" = "authorization_code",
  scopes?: string,
): Promise<string> {
  const app = await registerApp(scopes === undefined ? {} : { scopes });
  const fields: Record<string, string> = {
    grant_type: grantType,
    client_id: app.client_id,
    client_secret: app.client_secret,
  };
  if (grantType === "authorization_code") {
    const authorize = new URL("https://owner.example/oauth/authorize");
    authorize.searchParams.set("client_id", app.client_id);
    authorize.searchParams.set("redirect_uri", "app://oauth-callback");
    authorize.searchParams.set("response_type", "code");
    const redirect = await api()(new Request(authorize.toString()));
    const code = new URL(
      redirect.headers.get("location") ?? "",
    ).searchParams.get("code");
    if (!code) throw new Error("obtainAccessToken: authorize minted no code");
    fields["redirect_uri"] = "app://oauth-callback";
    fields["code"] = code;
  }
  const res = await api()(
    new Request("https://owner.example/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    }),
  );
  if (res.status !== 200) {
    throw new Error(`obtainAccessToken: unexpected ${res.status}`);
  }
  return ((await res.json()) as { access_token: string }).access_token;
}

const ascii = (text: string): number[] =>
  [...text].map((char) => char.charCodeAt(0));

const segment = (marker: number, data: readonly number[]): number[] => [
  ...[0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 0xff],
  ...data,
];

/** What a test looks for in a file that must not have it any more. */
export const SECRET = "GPS 37.35,-121.95";

/**
 * A JPEG of 4 by 2 pixels as a phone writes it: with EXIF data (turned to the
 * right), a comment, a second picture list, and a video after its end. Not a
 * picture that a decoder can show, but complete in its structure.
 */
export function photo({ orientation = 6 } = {}): Uint8Array<ArrayBuffer> {
  return new Uint8Array([
    ...[0xff, 0xd8],
    ...segment(0xe0, [...ascii("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    ...segment(0xe1, [
      ...ascii("Exif\0\0II*\0"),
      ...[8, 0, 0, 0, 2, 0],
      ...[0x0f, 0x01, 2, 0, 4, 0, 0, 0, ...ascii("abc\0")],
      ...[0x12, 0x01, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0],
      ...[0, 0, 0, 0],
      ...ascii(SECRET),
    ]),
    ...segment(0xe1, ascii(`http://ns.adobe.com/xap/1.0/\0${SECRET}`)),
    ...segment(0xe2, ascii("ICC_PROFILE\0colors")),
    ...segment(0xe2, ascii(`MPF\0${SECRET}`)),
    ...segment(0xed, ascii(`Photoshop 3.0\0${SECRET}`)),
    ...segment(0xfe, ascii(SECRET)),
    ...segment(0xdb, [0, 1, 2, 3]),
    ...segment(0xc0, [8, 0, 2, 0, 4, 1, 1, 0x11, 0]),
    ...segment(0xc4, [0, 1, 2]),
    ...segment(0xda, [1, 1, 0, 0, 63, 0]),
    ...[0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56],
    ...[0xff, 0xd9],
    ...ascii(`ftypmp42 ${SECRET}`),
  ]);
}

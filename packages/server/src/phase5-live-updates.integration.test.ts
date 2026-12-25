/**
 * Live updates for Mastodon apps through the host: a real WebSocket to a real
 * port, whose other end is in the emulated Durable Object of
 * `@dwk/activitypub`. What goes over it is tested in that package.
 *
 * @see spec/packages/mastodon-api.md § Live updates
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ActivityPubObject,
  createActivitypubMastodonApi,
  resolveConfig,
} from "@dwk/activitypub";
import { createDurableObjectNamespace } from "@dwk/cf-shims";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

import { assembleBindings } from "./bindings.js";
import type { FetchHandler } from "./config.js";
import { createServer, type DwkServer } from "./server.js";

const BASE = "https://social.example";
const REDIRECT = "icecubesapp://";

let server: DwkServer | undefined;
const dirs: string[] = [];

afterEach(async () => {
  await server?.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

/** A host with the client API of one actor. Answers its address. */
async function start(): Promise<string> {
  const dataDir = mkdtempSync(join(tmpdir(), "dwk-live-"));
  dirs.push(dataDir);
  const env = assembleBindings({ dataDir, d1: ["AUTH_DB"] });
  const actor = createDurableObjectNamespace(ActivityPubObject, {
    dataDir,
    env,
    className: "actor",
  });
  env.ACTOR = actor;
  const handler = createActivitypubMastodonApi({
    config: resolveConfig({
      baseUrl: BASE,
      actor: { username: "bob" },
      publicKeyPem: "PUBLIC-PEM",
    }),
    actor: actor as never,
    mastodonConfig: {
      baseUrl: BASE,
      instance: { title: "Bob" },
      account: { username: "bob" },
      allowWrites: true,
      approveAuthorization: async () => ({ approved: true }),
    },
  });
  server = createServer({
    baseUrl: BASE,
    dataDir,
    env,
    mounts: [
      {
        name: "@dwk/mastodon-api",
        handler: handler as unknown as FetchHandler,
        reservedPaths: ["/api", "/oauth"],
        requires: ["ACTOR", "AUTH_DB"],
      },
    ],
  });
  const { port } = await server.listen(0, "127.0.0.1");
  return `127.0.0.1:${port}`;
}

/** Sign in as an app does, and answer the token. */
async function signIn(host: string): Promise<string> {
  const post = async (path: string, body: Record<string, string>) =>
    (await (
      await fetch(`http://${host}${path}`, {
        method: "POST",
        body: new URLSearchParams(body),
      })
    ).json()) as Record<string, string>;
  const scope = "read write";
  const { client_id = "", client_secret = "" } = await post("/api/v1/apps", {
    client_name: "Ice Cubes",
    redirect_uris: REDIRECT,
    scopes: scope,
  });
  const query = new URLSearchParams({
    client_id,
    redirect_uri: REDIRECT,
    response_type: "code",
    scope,
  });
  const approved = await fetch(`http://${host}/oauth/authorize?${query}`, {
    redirect: "manual",
  });
  const code = new URL(approved.headers.get("location") ?? "").searchParams;
  const { access_token = "" } = await post("/oauth/token", {
    client_id,
    client_secret,
    redirect_uri: REDIRECT,
    grant_type: "authorization_code",
    code: code.get("code") ?? "",
  });
  return access_token;
}

describe("live updates on the emulated Durable Object", () => {
  it("sends a new post to an app over a real WebSocket", async () => {
    const host = await start();
    const token = await signIn(host);
    const socket = new WebSocket(
      `ws://${host}/api/v1/streaming?stream=user`,
      token,
    );
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    // The WebSocket of a browser closes when this is another one.
    expect(socket.protocol).toBe(token);

    const message = new Promise<string>((resolve) => {
      socket.once("message", (data) => resolve(String(data)));
    });
    const posted = await fetch(`http://${host}/api/v1/statuses`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: new URLSearchParams({ status: "Hello" }),
    });
    expect(posted.status).toBe(200);
    const { stream, event, payload } = JSON.parse(await message) as {
      stream: string[];
      event: string;
      payload: string;
    };
    expect([stream, event]).toEqual([["user"], "update"]);
    expect(JSON.parse(payload)).toEqual(await posted.json());
    socket.close();
  });
});

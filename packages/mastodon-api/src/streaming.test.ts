import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { sha256Hex } from "./encoding.js";
import type { BackendEntry, MastodonBackend } from "./backend.js";
import type { MastodonApiConfig, MastodonApiEnv } from "./config.js";
import {
  readStreamMessage,
  sendStreamEvent,
  type StreamConnection,
  type StreamEvent,
} from "./streaming.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

/** Gives a real socket, and records what it was asked for. */
function recordingBackend() {
  const opened: { connection: StreamConnection; greeting?: string }[] = [];
  const closed: string[] = [];
  return {
    opened,
    closed,
    account: async () => ({
      counts: { followers: 0, following: 0, statuses: 0 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async () => null,
    streams: {
      open: async (connection, greeting) => {
        opened.push({ connection, ...(greeting ? { greeting } : {}) });
        const { 0: client, 1: server } = new WebSocketPair();
        server.accept();
        return new Response(null, { status: 101, webSocket: client });
      },
      close: async (tokenHash) => {
        closed.push(tokenHash);
      },
    },
  } satisfies MastodonBackend & Record<string, unknown>;
}

const connect = (
  headers: Record<string, string>,
  config: MastodonApiConfig,
  query = "",
) =>
  api(config)(
    new Request(`https://owner.example/api/v1/streaming${query}`, {
      headers: { upgrade: "websocket", ...headers },
    }),
  );

const get = async (path: string, config: MastodonApiConfig) =>
  api(config)(new Request(`https://owner.example${path}`));

const entry: BackendEntry = {
  id: "117844918420897793",
  receivedAt: 1_753_000_000_100,
  objectType: "Note",
  relayedBy: null,
  source: 0,
  activity: {
    type: "Create",
    actor: "https://a.example/users/alice",
    object: {
      id: "https://a.example/o/1",
      type: "Note",
      content: "<p>Hello</p>",
      tag: [{ type: "Mention", href: "https://owner.example/me" }],
    },
  },
};

beforeEach(resetDb);

describe("GET /api/v1/streaming", () => {
  it("takes the token as the subprotocol and gives it back", async () => {
    const backend = recordingBackend();
    const token = await obtainAccessToken();
    const response = await connect(
      { "sec-websocket-protocol": token },
      { ...testConfig, backend },
    );
    expect(response.status).toBe(101);
    expect(response.webSocket).toBeTruthy();
    expect(response.headers.get("sec-websocket-protocol")).toBe(token);
    expect(backend.opened).toMatchObject([
      { connection: { tokenHash: await sha256Hex(token), streams: [] } },
    ]);
    expect(JSON.stringify(backend.opened)).not.toContain(token);
  });

  it("takes the token as Authorization, and a stream in the address", async () => {
    const backend = recordingBackend();
    const headers = { authorization: `Bearer ${await obtainAccessToken()}` };
    const config = { ...testConfig, backend };
    const response = await connect(headers, config, "?stream=user");
    expect(response.status).toBe(101);
    expect(response.headers.has("sec-websocket-protocol")).toBe(false);
    await connect(headers, config, "?stream=public");
    expect(backend.opened).toMatchObject([
      { connection: { streams: ["user"] } },
      {
        connection: { streams: [] },
        greeting: '{"error":"Unknown stream type","status":400}',
      },
    ]);
  });

  it("refuses a missing or false token, and one without an account", async () => {
    const backend = recordingBackend();
    const config = { ...testConfig, backend };
    const token = await obtainAccessToken();
    const app = await obtainAccessToken("client_credentials", "read");
    const statuses = [
      await connect({}, config),
      await connect({ "sec-websocket-protocol": "false" }, config),
      // An address goes into logs, so the token is not read from it.
      await connect({}, config, `?access_token=${token}`),
      await connect({ "sec-websocket-protocol": app }, config),
    ].map(({ status }) => status);
    expect(statuses).toEqual([401, 401, 401, 422]);
    expect(backend.opened).toEqual([]);
  });

  it("answers 400 without an upgrade, and 404 without the backend part", async () => {
    const { streams: _, ...without } = recordingBackend();
    const path = "/api/v1/streaming";
    const config = { ...testConfig, backend: recordingBackend() };
    expect((await get(path, config)).status).toBe(400);
    expect(
      (await connect({}, { ...testConfig, backend: without })).status,
    ).toBe(404);
  });

  it("gives its address and its health only when it is there", async () => {
    const { streams: _, ...without } = recordingBackend();
    for (const [backend, address, status] of [
      [recordingBackend(), "wss://owner.example", 200],
      [without, undefined, 404],
    ] as const) {
      const config = { ...testConfig, backend };
      const v1 = (await (await get("/api/v1/instance", config)).json()) as {
        urls: Record<string, string>;
      };
      expect(v1.urls["streaming_api"]).toBe(address);
      const v2 = (await (await get("/api/v2/instance", config)).json()) as {
        configuration: { urls?: Record<string, string> };
      };
      expect(v2.configuration.urls?.["streaming"]).toBe(address);
      const health = await get("/api/v1/streaming/health", config);
      expect(health.status).toBe(status);
      if (status === 200) expect(await health.text()).toBe("OK");
    }
  });

  it("closes the connections of a token that is revoked", async () => {
    const backend = recordingBackend();
    const handler = api({ ...testConfig, backend });
    const { client_id, client_secret } = (await (
      await handler(
        new Request("https://owner.example/api/v1/apps", {
          method: "POST",
          body: new URLSearchParams({
            client_name: "a",
            redirect_uris: "urn:ietf:wg:oauth:2.0:oob",
          }),
        }),
      )
    ).json()) as Record<string, string>;
    const post = (path: string, body: Record<string, string>) =>
      handler(
        new Request(`https://owner.example/oauth/${path}`, {
          method: "POST",
          body: new URLSearchParams({
            client_id: client_id!,
            client_secret: client_secret!,
            ...body,
          }),
        }),
      );
    const { access_token: token } = (await (
      await post("token", { grant_type: "client_credentials" })
    ).json()) as { access_token: string };
    expect((await post("revoke", { token })).status).toBe(200);
    expect(backend.closed).toEqual([await sha256Hex(token)]);
  });
});

describe("readStreamMessage", () => {
  const open: StreamConnection = {
    tokenHash: "h",
    scope: "read:statuses",
    streams: [],
  };
  const ask = (type: string, stream: unknown, connection = open) =>
    readStreamMessage(connection, JSON.stringify({ type, stream }));

  it("adds and removes streams", () => {
    const { connection } = ask("subscribe", "user");
    expect(connection.streams).toEqual(["user"]);
    expect(ask("subscribe", ["user"], connection).connection.streams).toEqual([
      "user",
    ]);
    expect(ask("unsubscribe", "user", connection)).toEqual({
      connection: open,
    });
  });

  it("tells why it does not subscribe", () => {
    expect(ask("subscribe", "user:notification").answer).toBe(
      '{"error":"Access token does not have the required scopes","status":401}',
    );
    for (const stream of ["direct", "toString", undefined, 1, null]) {
      expect(ask("subscribe", stream).answer).toBe(
        '{"error":"Unknown stream type","status":400}',
      );
    }
  });

  it("ignores what it does not know", () => {
    for (const message of ["", "{", "null", "1", '"x"', "[]", '{"type":"x"}']) {
      expect(readStreamMessage(open, message)).toEqual({ connection: open });
    }
  });
});

describe("sendStreamEvent", () => {
  /** What each of these connections gets for an event: `[stream, event]`. */
  async function send(
    event: StreamEvent,
    connections: readonly Omit<StreamConnection, "tokenHash">[],
  ) {
    const tokenHash = await sha256Hex(await obtainAccessToken());
    const received = connections.map(() => [] as unknown[]);
    await sendStreamEvent(event, {
      sockets: connections.map((connection, i) => ({
        connection: { ...connection, tokenHash },
        send: (message) => {
          const { stream, event: name } = JSON.parse(message) as {
            stream: string[];
            event: string;
          };
          received[i]!.push([...stream, name]);
        },
        close: () => received[i]!.push("closed"),
      })),
      env: env as unknown as MastodonApiEnv,
      config: testConfig,
      account: () => ({ counts: { followers: 0, following: 0, statuses: 0 } }),
    });
    return received;
  }

  it("sends each event to the streams and the scopes that it is for", async () => {
    const connections = [
      { scope: "read", streams: ["user"] },
      { scope: "read:statuses", streams: ["user"] },
      { scope: "read:notifications", streams: ["user:notification"] },
      { scope: "read", streams: [] },
    ] as const;
    expect(await send({ event: "update", entry }, connections)).toEqual([
      [["user", "update"]],
      [["user", "update"]],
      [],
      [],
    ]);
    expect(await send({ event: "notification", entry }, connections)).toEqual([
      [["user", "notification"]],
      [],
      [["user:notification", "notification"]],
      [],
    ]);
    expect(
      await send(
        { event: "status.update", entry, list: "notifications" },
        connections,
      ),
    ).toEqual([
      [["user", "status.update"]],
      [],
      [["user:notification", "status.update"]],
      [],
    ]);
    expect(await send({ event: "delete", id: "1" }, connections)).toEqual([
      [["user", "delete"]],
      [["user", "delete"]],
      [],
      [],
    ]);
  });
});

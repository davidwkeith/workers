import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { WebSocket as WsClient } from "ws";
import { noopLogger } from "@dwk/log";

import { installWebSocketGlobals } from "@dwk/cf-shims";
import { attachWebSocketUpgrade } from "./web-socket-upgrade.js";
import { WaitUntilTracker } from "./context.js";
import type { Mount } from "./config.js";

installWebSocketGlobals();

interface Harness {
  readonly origin: string;
  close(): Promise<void>;
}

const open: Server[] = [];
/** The server's ends of the connections. */
const sockets: Socket[] = [];

afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

function start(mounts: Mount[]): Promise<Harness> {
  const server = createServer((_req, res) => res.end());
  open.push(server);
  server.on("connection", (socket) => sockets.push(socket));
  const detach = attachWebSocketUpgrade(server, {
    mounts,
    env: {},
    origin: "http://host",
    tracker: new WaitUntilTracker(),
    logger: noopLogger,
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        origin: `ws://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((r) => {
            detach();
            server.close(() => r());
          }),
      });
    });
  });
}

/** The bytes of an upgrade request for `target`, sent as it stands. */
function upgradeHead(target: string): string {
  return [
    `GET ${target} HTTP/1.1`,
    "Host: host",
    "Connection: Upgrade",
    "Upgrade: websocket",
    "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    "",
    "",
  ].join("\r\n");
}

/** The raw answer to an upgrade request for `target`. */
function rawUpgrade(origin: string, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(Number(new URL(origin).port), "127.0.0.1");
    let answer = "";
    socket.on("data", (chunk) => (answer += chunk.toString()));
    socket.on("close", () => resolve(answer));
    socket.on("error", reject);
    socket.write(upgradeHead(target));
  });
}

/** Resolve the HTTP status (+ optional header) a failed upgrade returned. */
function failedUpgrade(
  url: string,
): Promise<{ status: number; auth: string | undefined }> {
  return new Promise((resolve, reject) => {
    const ws = new WsClient(url);
    ws.on("open", () =>
      reject(new Error("expected the upgrade to be rejected")),
    );
    ws.on("unexpected-response", (_req, res) => {
      resolve({
        status: res.statusCode ?? 0,
        auth: res.headers["www-authenticate"],
      });
      res.destroy();
    });
    ws.on("error", () => {
      /* a follow-up error after the rejection is expected; ignore */
    });
  });
}

describe("attachWebSocketUpgrade rejections", () => {
  it("keeps the origin when the request target names another host", async () => {
    const urls: string[] = [];
    const mount: Mount = {
      name: "all",
      reservedPaths: ["/sub", "//other.example/sub"],
      handler: (request) => {
        urls.push(new URL(request.url).origin);
        return Promise.resolve(new Response(null, { status: 401 }));
      },
    };
    const h = await start([mount]);
    try {
      await rawUpgrade(h.origin, "//other.example/sub");
      await rawUpgrade(h.origin, "/sub");
      expect(urls).toEqual(["http://host", "http://host"]);
      expect(await rawUpgrade(h.origin, "http://other.example/sub")).toMatch(
        /^HTTP\/1\.1 404 /,
      );
    } finally {
      await h.close();
    }
  });

  it("relays a non-101 handler Response (status + headers) to the client", async () => {
    const mount: Mount = {
      name: "deny",
      reservedPaths: ["/sub"],
      handler: () =>
        Promise.resolve(
          new Response("denied", {
            status: 401,
            headers: { "www-authenticate": 'DPoP realm="solid"' },
          }),
        ),
    };
    const h = await start([mount]);
    try {
      const result = await failedUpgrade(`${h.origin}/sub`);
      expect(result.status).toBe(401);
      expect(result.auth).toContain("DPoP");
    } finally {
      await h.close();
    }
  });

  it("returns 404 for an upgrade to a path no mount claims", async () => {
    const h = await start([
      {
        name: "x",
        reservedPaths: ["/sub"],
        handler: () => Promise.resolve(new Response()),
      },
    ]);
    try {
      expect((await failedUpgrade(`${h.origin}/elsewhere`)).status).toBe(404);
    } finally {
      await h.close();
    }
  });

  it("returns 404 for a request target that is not a URL", async () => {
    const h = await start([]);
    try {
      expect(await rawUpgrade(h.origin, "//")).toMatch(/^HTTP\/1\.1 404 /);
      expect((await failedUpgrade(`${h.origin}/elsewhere`)).status).toBe(404);
    } finally {
      await h.close();
    }
  });

  it("continues when a client disconnects while the handler works", async () => {
    let started!: () => void;
    const working = new Promise<void>((resolve) => (started = resolve));
    let finish!: (response: Response) => void;
    const h = await start([
      {
        name: "slow",
        reservedPaths: ["/sub"],
        handler: () => {
          started();
          return new Promise<Response>((resolve) => (finish = resolve));
        },
      },
    ]);
    try {
      const client = connect(Number(new URL(h.origin).port), "127.0.0.1");
      client.write(upgradeHead("/sub"));
      await working;
      const upgraded = sockets.at(-1)!;
      const closed = new Promise((resolve) => upgraded.once("close", resolve));
      client.resetAndDestroy();
      await closed;
      finish(new Response("late", { status: 401 }));
      expect((await failedUpgrade(`${h.origin}/elsewhere`)).status).toBe(404);
    } finally {
      await h.close();
    }
  });

  it("returns 500 when the handler throws", async () => {
    const mount: Mount = {
      name: "boom",
      reservedPaths: ["/sub"],
      handler: () => Promise.reject(new Error("kaboom")),
    };
    const h = await start([mount]);
    try {
      expect((await failedUpgrade(`${h.origin}/sub`)).status).toBe(500);
    } finally {
      await h.close();
    }
  });
});

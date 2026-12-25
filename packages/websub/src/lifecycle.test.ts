import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type {
  D1Database,
  ExecutionContext,
  Message,
  MessageBatch,
} from "@cloudflare/workers-types";

import type { WebSubEnv } from "./config.js";
import { createWebSubQueueConsumer } from "./consumer.js";
import { createWebSub } from "./handler.js";
import type { WebSubJob } from "./queue.js";

/**
 * The hub from end to end: the front door, the queue consumer and the D1 store
 * together, with only the subscriber and the topic on the other side of `fetch`.
 */

const HUB = "https://hub.example";
const TOPIC = "https://example.com/feed";
const CALLBACK = "https://sub.example/cb";
const SECRET = "a secret of the subscriber";
const ctx = {} as ExecutionContext;

interface Delivery {
  readonly body: string;
  readonly headers: Headers;
}

/** A hub, one subscriber that confirms its intent, and a topic to publish. */
function setup() {
  const queued: WebSubJob[] = [];
  const failed: WebSubJob[] = [];
  const deliveries: Delivery[] = [];
  const topic = { body: "<feed>one</feed>" };

  const config = {
    baseUrl: HUB,
    allowedTopics: [TOPIC],
    fetch: async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (request.url === TOPIC) {
        return new Response(topic.body, {
          headers: { "content-type": "application/atom+xml" },
        });
      }
      if (request.method === "GET") {
        return new Response(url.searchParams.get("hub.challenge"));
      }
      deliveries.push({
        body: await request.text(),
        headers: request.headers,
      });
      return new Response(null, { status: 204 });
    },
  };
  const hubEnv = {
    WEBSUB_DB: (env as unknown as { WEBSUB_DB: D1Database }).WEBSUB_DB,
    WEBSUB_QUEUE: {
      // A real queue carries JSON, so a job must survive that.
      send: async (job: WebSubJob) => {
        queued.push(JSON.parse(JSON.stringify(job)) as WebSubJob);
      },
      sendBatch: async (messages: Iterable<{ body: WebSubJob }>) => {
        for (const { body } of messages) {
          queued.push(JSON.parse(JSON.stringify(body)) as WebSubJob);
        }
      },
    },
  } as unknown as WebSubEnv;
  const handler = createWebSub(config);
  const consumer = createWebSubQueueConsumer(config);

  /** POST to the hub, then run the queue until it is empty. */
  async function send(fields: Record<string, string>): Promise<number> {
    const response = await handler(
      new Request(HUB, { method: "POST", body: new URLSearchParams(fields) }),
      hubEnv,
      ctx,
    );
    while (queued.length > 0) {
      const messages = queued.splice(0).map(
        (body) =>
          ({
            body,
            attempts: 1,
            ack: () => undefined,
            retry: () => failed.push(body),
          }) as unknown as Message<WebSubJob>,
      );
      await consumer(
        { messages } as unknown as MessageBatch<WebSubJob>,
        hubEnv,
        ctx,
      );
    }
    return response.status;
  }

  return { send, deliveries, failed, topic };
}

async function hmacSha256(secret: string, body: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return [...new Uint8Array(mac)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

describe("the hub from end to end", () => {
  it("confirms a subscription, then sends each update signed, until the subscriber leaves", async () => {
    const { send, deliveries, failed, topic } = setup();
    const subscription = { "hub.callback": CALLBACK, "hub.topic": TOPIC };
    const publish = { "hub.mode": "publish", "hub.url": TOPIC };

    // Nobody has subscribed yet.
    expect(await send(publish)).toBe(202);
    expect(deliveries).toHaveLength(0);

    expect(
      await send({
        "hub.mode": "subscribe",
        "hub.secret": SECRET,
        ...subscription,
      }),
    ).toBe(202);
    expect(await send(publish)).toBe(202);
    expect(deliveries).toHaveLength(1);
    const [first] = deliveries;
    expect(first?.body).toBe(topic.body);
    expect(first?.headers.get("content-type")).toBe("application/atom+xml");
    expect(first?.headers.get("link")).toContain(`<${TOPIC}>; rel="self"`);
    expect(first?.headers.get("x-hub-signature")).toBe(
      `sha256=${await hmacSha256(SECRET, topic.body)}`,
    );

    topic.body = "<feed>two</feed>";
    await send(publish);
    expect(deliveries.map(({ body }) => body)).toEqual([
      "<feed>one</feed>",
      "<feed>two</feed>",
    ]);

    expect(await send({ "hub.mode": "unsubscribe", ...subscription })).toBe(
      202,
    );
    await send(publish);
    expect(deliveries).toHaveLength(2);
    expect(failed).toEqual([]);
  });
});

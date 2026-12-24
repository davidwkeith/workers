import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { TEST_EVENT_PATH } from "./event.js";
import type { ConformanceEnv } from "./index.js";
import worker from "./index.js";

const BASE = "https://conformance.test";

function call(path: string, init?: RequestInit): Promise<Response> {
  // Type-only mismatch, as in smoke.test.ts: a test Request has no `cf`.
  const request = new Request(`${BASE}${path}`, init) as unknown as Parameters<
    typeof worker.fetch
  >[0];
  return worker.fetch(
    request,
    env as unknown as ConformanceEnv,
    createExecutionContext(),
  );
}

describe("test event for the rsvp case", () => {
  it("serves an Event that the ActivityPub actor owns", async () => {
    const res = await call(TEST_EVENT_PATH, {
      headers: { accept: "application/activity+json" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain(
      "application/activity+json",
    );
    const event = (await res.json()) as Record<string, unknown>;
    expect(event.type).toBe("Event");
    expect(event.id).toBe(`${BASE}${TEST_EVENT_PATH}`);
    expect(event.name).toContain("not a real event");

    // The organizer is the deployed actor, which has the inbox for the reply,
    // and the event is beneath it, so @dwk/activitypub accepts the reply.
    const actor = (await (
      await call("/users/conformance", {
        headers: { accept: "application/activity+json" },
      })
    ).json()) as { id: string; inbox: string };
    expect(event.attributedTo).toBe(actor.id);
    expect(actor.inbox).toBeTruthy();
    expect(String(event.id).startsWith(`${actor.id}/`)).toBe(true);
  });

  it("is not a post in the outbox", async () => {
    const res = await call("/users/conformance/outbox", {
      headers: { accept: "application/activity+json" },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(TEST_EVENT_PATH);
  });

  it("answers HEAD without a body and refuses other methods", async () => {
    const head = await call(TEST_EVENT_PATH, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const post = await call(TEST_EVENT_PATH, { method: "POST", body: "{}" });
    expect(post.status).toBe(405);
  });
});

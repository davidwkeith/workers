/**
 * A test event for the `rsvp` case of the hosted ActivityPub suite
 * (`scripts/conformance/fedify-peer.mjs`), which replies to an event with a
 * `Join` and a `Leave`.
 *
 * It is a constant of the deployment, not a published post: it exists after
 * each deploy and after a reset, and it never goes to the actor's followers.
 * `@dwk/activitypub` accepts replies for each address beneath the actor, so
 * this address must stay there (spec/packages/activitypub.md, "Events &
 * RSVPs").
 */

import {
  AS2_CONTENT_TYPE,
  calendarEventToActivityStreams,
} from "@dwk/activitypub";

import type { ConformanceEnv } from "./config.js";
import { USERNAME } from "./config.js";

/** Path of the test event. `.github/workflows/conformance.yml` names it too. */
export const TEST_EVENT_PATH = `/users/${USERNAME}/events/rsvp-test`;

type Handler = (
  request: Request,
  env: ConformanceEnv,
  ctx: ExecutionContext,
) => Promise<Response>;

/** Serve the test event as an ActivityStreams `Event`. */
export function createTestEvent(env: ConformanceEnv): Handler {
  const id = `${env.BASE_URL}${TEST_EVENT_PATH}`;
  const body = JSON.stringify({
    "@context": "https://www.w3.org/ns/activitystreams",
    ...calendarEventToActivityStreams(
      {
        uid: id,
        title: "Conformance test event (not a real event)",
        description:
          "The hosted ActivityPub suite of @dwk/workers replies to this event. Nothing takes place.",
        start: "2099-01-01T00:00:00Z",
      },
      { id },
    ),
    // A reply goes to the inbox of the organizer: an Event has no inbox.
    attributedTo: `${env.BASE_URL}/users/${USERNAME}`,
  });
  return async (request) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { allow: "GET, HEAD" },
      });
    }
    return new Response(request.method === "HEAD" ? null : body, {
      headers: { "content-type": AS2_CONTENT_TYPE },
    });
  };
}

/**
 * The scheduled posts in the {@link MastodonBackend} that `mastodon-api.ts`
 * builds: a thin layer over `__client/scheduled`.
 *
 * @see spec/packages/activitypub.md § Scheduled posts
 */

import {
  repeatSeconds,
  type BackendCursorPage,
  type BackendPageQuery,
  type BackendPublishInput,
  type BackendRefusal,
  type BackendScheduled,
  type BackendScheduledStatus,
} from "@dwk/mastodon-api";

import type { ScheduledPost, ScheduleRequest } from "./client-scheduled.js";

/** What `mastodon-api.ts` has for its own routes. */
export interface ScheduleTransport {
  /** Send to `__client/scheduled`; a `method` makes it a write. */
  readonly call: (
    params: Readonly<Record<string, string>>,
    write?: {
      readonly method: "POST" | "PUT" | "DELETE";
      readonly body?: unknown;
    },
  ) => Promise<Response>;
  readonly page: (
    query: BackendPageQuery,
    render: (post: ScheduledPost) => BackendScheduledStatus,
  ) => Promise<BackendCursorPage<BackendScheduledStatus>>;
  /** The body of `__client/publish` for a new post, or why it is refused. */
  readonly compose: (
    input: BackendPublishInput,
  ) => Promise<{ readonly body: unknown } | BackendRefusal>;
  /** What names the request, for a repeat of it. */
  readonly requestKey: (
    input: unknown,
    idempotencyKey?: string,
  ) => Promise<string>;
}

const toStatus = ({
  seq,
  at,
  input,
}: ScheduledPost): BackendScheduledStatus => ({
  id: String(seq),
  scheduledAt: at,
  input,
});

const isId = (id: string): boolean => /^\d{1,15}$/.test(id);

/** The post in an answer, why it was refused, or `null` when there is none. */
async function readAnswer(
  response: Response,
): Promise<BackendScheduledStatus | BackendRefusal | null> {
  if (response.ok) return toStatus((await response.json()) as ScheduledPost);
  const message = await response.text();
  if (response.status === 404) return null;
  if (response.status === 422) return { refused: 422, message };
  throw new Error(`__client/scheduled failed (${response.status}): ${message}`);
}

/** The same for a call that is never refused. */
async function readPost(
  response: Response,
): Promise<BackendScheduledStatus | null> {
  const answer = await readAnswer(response);
  if (answer && "refused" in answer) throw new Error(answer.message);
  return answer;
}

export function createScheduled({
  call,
  page,
  compose,
  requestKey,
}: ScheduleTransport): BackendScheduled {
  return {
    async create(input, at) {
      const composed = await compose(input);
      if ("refused" in composed) return composed;
      const body: ScheduleRequest = { at, input, post: composed.body };
      const answer = await readAnswer(
        await call(
          {
            key: `scheduled:${await requestKey([input, at], input.idempotencyKey)}`,
            key_ttl: String(repeatSeconds(input) * 1000),
          },
          { method: "POST", body },
        ),
      );
      if (!answer) throw new Error("__client/scheduled kept nothing");
      return answer;
    },

    page: (query) => page(query, toStatus),

    get: async (id) => (isId(id) ? readPost(await call({ id })) : null),

    reschedule: async (id, at) =>
      isId(id)
        ? readAnswer(await call({ id }, { method: "PUT", body: { at } }))
        : null,

    cancel: async (id) =>
      isId(id) ? readPost(await call({ id }, { method: "DELETE" })) : null,
  };
}

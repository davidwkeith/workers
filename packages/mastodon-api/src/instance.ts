/**
 * `GET /api/v1/instance` and `GET /api/v2/instance` — public instance
 * metadata. Both versions ship because clients still call v1 first; the
 * `version` string is a GoToSocial-style compatibility marker. Also the calls
 * below `/api/v1/instance/` that have something to say; those that are always
 * empty are in `stubs.ts`.
 *
 * All of them are public, so none may say whom the owner knows.
 *
 * @see https://docs.joinmastodon.org/methods/instance/
 */

import type { InstanceDocument, MastodonApiConfig } from "./config.js";
import {
  instanceV1Entity,
  instanceV2Entity,
  ruleEntities,
} from "./entities.js";
import { recordNotFound } from "./errors.js";
import type { RouteContext } from "./handler.js";
import { uploadStore } from "./media.js";
import { streamingUrl } from "./streaming.js";
import { parseTime } from "./time.js";

function host(ctx: RouteContext): string {
  return new URL(ctx.config.baseUrl).host;
}

/** `GET /api/v1/instance`. */
export async function handleInstanceV1(ctx: RouteContext): Promise<Response> {
  return Response.json(
    instanceV1Entity(
      ctx.config,
      host(ctx),
      uploadStore(ctx) !== null,
      streamingUrl(ctx.config),
    ),
  );
}

/** `GET /api/v2/instance`. */
export async function handleInstanceV2(ctx: RouteContext): Promise<Response> {
  return Response.json(
    instanceV2Entity(
      ctx.config,
      host(ctx),
      uploadStore(ctx) !== null,
      streamingUrl(ctx.config),
    ),
  );
}

/** Fails at startup for a date that the calls below cannot give. */
export function assertInstanceMetadata({ instance }: MastodonApiConfig): void {
  for (const name of ["privacyPolicy", "extendedDescription"] as const) {
    const document = instance[name];
    if (document && Number.isNaN(parseTime(document.updatedAt))) {
      throw new Error(
        `@dwk/mastodon-api: \`instance.${name}.updatedAt\` is not an ISO 8601 date`,
      );
    }
  }
}

/** `GET /api/v1/instance/rules`. */
export async function handleRules(ctx: RouteContext): Promise<Response> {
  return Response.json(ruleEntities(ctx.config));
}

/** The `PrivacyPolicy` and the `ExtendedDescription` have the same fields. */
function documentEntity({
  content,
  updatedAt,
}: InstanceDocument): Record<string, unknown> {
  return { updated_at: new Date(parseTime(updatedAt)).toISOString(), content };
}

/**
 * `GET /api/v1/instance/privacy_policy`. Mastodon has a standard text for a
 * server without one. That text says how Mastodon works, so here it is a `404`.
 */
export async function handlePrivacyPolicy(
  ctx: RouteContext,
): Promise<Response> {
  const { privacyPolicy } = ctx.config.instance;
  return privacyPolicy
    ? Response.json(documentEntity(privacyPolicy))
    : recordNotFound();
}

/** `GET /api/v1/instance/extended_description`; empty without a text, as in Mastodon. */
export async function handleExtendedDescription(
  ctx: RouteContext,
): Promise<Response> {
  const { extendedDescription } = ctx.config.instance;
  return Response.json(
    extendedDescription
      ? documentEntity(extendedDescription)
      : { updated_at: null, content: "" },
  );
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** As many as Mastodon gives. */
const WEEKS_OF_ACTIVITY = 12;
/** The first Monday after the Unix epoch, which was a Thursday. */
const FIRST_MONDAY = 4 * 24 * 60 * 60 * 1000;

/**
 * `GET /api/v1/instance/activity` — the public posts in each of the last 12 weeks
 * (from Monday, in UTC), this week first. The site has one user, and does not
 * record when they use it: `logins` is that user, from the week they joined.
 */
export async function handleActivity(ctx: RouteContext): Promise<Response> {
  const { account, backend } = ctx.config;
  if (!backend?.weeklyPosts) return recordNotFound();
  const now = Date.now();
  const thisWeek = now - ((now - FIRST_MONDAY) % WEEK_MS);
  const first = thisWeek - (WEEKS_OF_ACTIVITY - 1) * WEEK_MS;
  const posts = await backend.weeklyPosts(first);
  const joined = parseTime(account.createdAt) || 0;
  return Response.json(
    Array.from({ length: WEEKS_OF_ACTIVITY }, (_, weeksAgo) => {
      const start = thisWeek - weeksAgo * WEEK_MS;
      const end = start + WEEK_MS;
      return {
        week: String(start / 1000),
        statuses: String(posts[WEEKS_OF_ACTIVITY - 1 - weeksAgo] ?? 0),
        logins: joined < end ? "1" : "0",
        registrations: joined >= start && joined < end ? "1" : "0",
      };
    }),
  );
}

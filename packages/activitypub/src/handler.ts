/**
 * The stateless ActivityPub front door.
 *
 * It serves the static actor document and the NodeInfo discovery documents
 * directly, verifies inbound `POST /inbox` HTTP signatures at the edge, and
 * routes everything that touches authoritative state — collection reads, the
 * inbox, the owner publish endpoint — to the per-actor Durable Object, which
 * owns dedup, the follower/outbox collections, and the signed delivery queue.
 * The handler routes purely on the request URL, so it is mountable under any
 * path prefix (include the prefix in `baseUrl`).
 */

import { inboxLinkHeader } from "@dwk/ldn/discovery";
import { hostFromUrl, type LogFields } from "@dwk/log";

import { isHandleShaped, resolveHandleGuarded } from "./discovery.js";

import {
  actorIri,
  as2ContentType,
  buildActorDocument,
  featuredCollectionsIri,
  featuredIri,
  quoteAuthorizationsIri,
  objectId,
  type JsonValue,
} from "./as2.js";
import { authorizationsIri } from "./featured-collections.js";
import { MAX_INBOX_BODY_BYTES, readRequestBodyCapped } from "./body.js";
import { buildAssertionMethod } from "./integrity.js";
import {
  buildNodeInfo20,
  buildNodeInfo21,
  buildNodeInfoDiscovery,
  type UsageCounts,
} from "./nodeinfo.js";
import {
  INTERNAL_HEADERS,
  resolveConfig,
  type ActivityPubConfig,
  type ActivityPubEnv,
  type ForwardedConfig,
  type ResolvedConfig,
  type WebPushEnv,
} from "./config.js";
import {
  ActivityPubLogEvent,
  ApOutcome,
  METRICS_DRAIN_HEADER,
  METRICS_HEADER,
  OUTCOME_ACTIVITY_HEADER,
  OUTCOME_HEADER,
  type PendingMetric,
} from "./log.js";
import {
  applyProfileEdit,
  type ProfileEdit,
  type ProfileReport,
  type ProfileReportAction,
} from "./profile.js";
import type { ActivityPubObject } from "./object.js";
import { verifyInboxSignature, type InboxRequest } from "./signature.js";

/** A `fetch`-compatible Worker handler. */
export type ActivityPubHandler = (
  request: Request,
  env: ActivityPubEnv,
  ctx: ExecutionContext,
) => Promise<Response>;

const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

/** Fail loudly if a required Cloudflare binding is missing. */
function assertBindings(env: ActivityPubEnv, config: ResolvedConfig): void {
  if (!env.ACTOR) {
    throw new Error(
      "@dwk/activitypub: missing required Durable Object binding `ACTOR`",
    );
  }
  if (config.webPush && !(env as Partial<WebPushEnv>).AUTH_DB) {
    throw new Error(
      "@dwk/activitypub: `webPush` needs the D1 binding `AUTH_DB`",
    );
  }
}

/** The path portion of an IRI, for route matching. */
function pathOf(iri: string): string {
  return new URL(iri).pathname;
}

function jsonResponse(
  body: JsonValue,
  contentType: string,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": contentType },
  });
}

function text(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/**
 * Build the config subset the DO needs (including signing key material).
 * Exported so `mcp-tools.ts` can build the same internal request shape this
 * front door sends, without duplicating (and risking drift from) this wire
 * format.
 */
export function forwardedConfig(config: ResolvedConfig): ForwardedConfig {
  return {
    iris: config.iris,
    actorName: config.actor.name ?? config.actor.username,
    actorType: config.actor.type ?? "Person",
    manuallyApprovesFollowers: config.actor.manuallyApprovesFollowers ?? false,
    ...(config.actor.discoverable === false ? { undiscoverable: true } : {}),
    manuallyApprovesJoins: config.manuallyApprovesJoins,
    verifyRelayedObjects: config.verifyRelayedObjects,
    moderators: config.moderators,
    pageSize: config.pageSize,
    deliveryMaxAttempts: config.deliveryMaxAttempts,
    deliveryBaseDelayMs: config.deliveryBaseDelayMs,
    reportRetentionMs: config.reportRetentionMs,
    keyId: config.iris.keyId,
    sharedInbox: config.sharedInbox,
    userAgent: config.userAgent,
    ...(config.editableProfile ? { editableProfile: true } : {}),
    ...(config.privateKeyPem ? { privateKeyPem: config.privateKeyPem } : {}),
    ...(config.integrityKey ? { integrityKey: config.integrityKey } : {}),
    ...(config.webPush ? { webPush: config.webPush } : {}),
  };
}

/** Emit a structured event on both the logger and the metrics seam. */
function emit(
  config: ResolvedConfig,
  level: "info" | "warn",
  event: string,
  fields?: LogFields,
): void {
  config.logger[level](event, fields);
  config.metrics.count(event, fields);
}

/** Reach the per-actor Durable Object (one per actor IRI; no sharding). */
function actorStub(config: ResolvedConfig, env: ActivityPubEnv) {
  const id = env.ACTOR.idFromName(config.iris.id);
  return env.ACTOR.get(id);
}

/** Forward a request to the DO with the internal config (and optional) headers. */
async function forwardToDo(
  config: ResolvedConfig,
  env: ActivityPubEnv,
  url: string,
  init: {
    method: string;
    body?: BodyInit | null;
    extra?: Record<string, string>;
  },
): Promise<Response> {
  const headers = new Headers();
  headers.set(INTERNAL_HEADERS.config, JSON.stringify(forwardedConfig(config)));
  // Ask the DO to drain counter deltas its alarm-driven work accumulated
  // (delivery outcomes have no request of their own to report through); the
  // deltas come back on a response header relayed into the injected `Metrics`
  // below. Opt-in per request so internal callers that build their own DO
  // requests (the MCP tools) never consume deltas they would not relay.
  headers.set(METRICS_DRAIN_HEADER, "1");
  const accept = init.extra?.accept;
  if (accept) headers.set("accept", accept);
  for (const [k, v] of Object.entries(init.extra ?? {})) {
    if (k !== "accept") headers.set(k, v);
  }
  const request = new Request(url, {
    method: init.method,
    headers,
    // A stub `fetch` follows redirects like a global `fetch`; the DO's own
    // (an outbox object's browser redirect to its `url`) are the caller's.
    redirect: "manual",
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
  const response = await actorStub(config, env).fetch(request);
  return relayDoMetrics(config, response);
}

/**
 * Tell the actor's DO that `actor`'s own origin answered `410` for its actor
 * document. The DO acts only on an exact `followers` row (see `object.ts`,
 * `#onGoneReport`); the internal marker keeps the route unreachable from
 * outside, because {@link forwardToDo} builds its headers from scratch.
 */
async function reportGoneActor(
  config: ResolvedConfig,
  env: ActivityPubEnv,
  actor: string,
): Promise<void> {
  const response = await forwardToDo(config, env, `${config.iris.id}/__gone`, {
    method: "POST",
    body: JSON.stringify({ actor }),
    extra: {
      [INTERNAL_HEADERS.internal]: "1",
      "content-type": "application/json",
    },
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`gone report: ${response.status}`);
}

/**
 * The actor document of the config: what is served at the actor IRI and sent in
 * an `Update` of it, but for the owner's edit (see `applyProfileEdit`).
 */
function actorDocument(config: ResolvedConfig): Record<string, JsonValue> {
  return buildActorDocument(config.iris, config.actor, config.publicKeyPem, {
    sharedInbox: config.sharedInbox,
    webfinger: config.webfinger,
    url: config.url,
    ...(config.integrityKey
      ? {
          assertionMethod: buildAssertionMethod(
            config.iris.id,
            config.integrityKey,
          ),
        }
      : {}),
  });
}

/** How long one isolate waits before it reports an unchanged profile again. */
const PROFILE_REPORT_INTERVAL_MS = 60 * 60_000;

/** The profile this isolate serves for one actor. */
interface SeenProfile {
  readonly source: string;
  /** When this isolate first saw it (see `ProfileReport.since`). */
  readonly since: number;
  /** When it was last reported to the DO; `0` when that has not worked yet. */
  reportedAt: number;
}

/**
 * The profile this isolate last saw, per actor. Module-level so that a
 * composition that builds its handler on every request still reports once, not
 * once per request, and keyed by namespace because an actor IRI names one
 * object only within its own.
 */
const seenProfiles = new WeakMap<
  DurableObjectNamespace,
  Map<string, SeenProfile>
>();

/** This isolate's record of the current profile, started when it is new. */
function seenProfile(
  config: ResolvedConfig,
  actor: DurableObjectNamespace<ActivityPubObject>,
): SeenProfile {
  let actors = seenProfiles.get(actor);
  if (!actors) seenProfiles.set(actor, (actors = new Map()));
  let seen = actors.get(config.iris.id);
  if (seen?.source !== config.profileSource) {
    seen = {
      source: config.profileSource,
      since: Date.now(),
      reportedAt: 0,
    };
    actors.set(config.iris.id, seen);
  }
  return seen;
}

/** The configured profile, as this isolate reports it to the actor's DO. */
export function currentProfile(
  config: ResolvedConfig,
  actor: DurableObjectNamespace<ActivityPubObject>,
): Omit<ProfileReport, "action"> {
  const { source, since } = seenProfile(config, actor);
  return { source, since, document: actorDocument(config) };
}

/**
 * The owner's stored profile edit, or null without one. Always read from the
 * DO: a copy kept here could serve the old profile to a peer that asks for it
 * because of the `Update`. A failure throws, because the configured profile in
 * its place would look like a change back.
 */
export async function readProfileEdit(
  config: ResolvedConfig,
  actor: DurableObjectNamespace<ActivityPubObject>,
): Promise<ProfileEdit | null> {
  if (!config.editableProfile) return null;
  const response = await actor.get(actor.idFromName(config.iris.id)).fetch(
    new Request(`${config.iris.id}/__client/profile`, {
      headers: {
        [INTERNAL_HEADERS.config]: JSON.stringify(forwardedConfig(config)),
        [INTERNAL_HEADERS.internal]: "1",
      },
    }),
  );
  if (!response.ok) throw new Error(`profile edit: ${response.status}`);
  return (await response.json()) as ProfileEdit | null;
}

/** Hand the current profile to the actor's DO (see `object.ts`, `#onProfileReport`). */
async function reportProfile(
  config: ResolvedConfig,
  env: ActivityPubEnv,
  action: ProfileReportAction,
): Promise<Response> {
  const report: ProfileReport = {
    action,
    ...currentProfile(config, env.ACTOR),
  };
  return forwardToDo(config, env, `${config.iris.id}/__profile`, {
    method: "POST",
    body: JSON.stringify(report),
    extra: {
      [INTERNAL_HEADERS.internal]: "1",
      "content-type": "application/json",
    },
  });
}

/**
 * Report the current profile to the DO, at most once per isolate and
 * {@link PROFILE_REPORT_INTERVAL_MS}, so that a changed profile is noticed on
 * the first request after a deploy (#644). Never fails the request it rides on.
 */
async function reportProfileOnce(
  config: ResolvedConfig,
  env: ActivityPubEnv,
  seen: SeenProfile,
): Promise<void> {
  const now = Date.now();
  if (now - seen.reportedAt < PROFILE_REPORT_INTERVAL_MS) return;
  // Recorded before the report so that concurrent requests send only one.
  seen.reportedAt = now;
  try {
    const response = await reportProfile(config, env, "compare");
    await response.body?.cancel();
    if (!response.ok) throw new Error(`profile report: ${response.status}`);
  } catch {
    seen.reportedAt = 0;
    emit(config, "warn", ActivityPubLogEvent.ProfileUpdate, {
      outcome: "report_failed",
    });
  }
}

/**
 * Replay the DO's drained counter deltas (see `object.ts`
 * `#drainPendingMetrics`) into the injected `Metrics` seam — wired here at the
 * composition boundary, unreachable from inside the DO — then strip the
 * internal header before the response goes any further. Metrics only: the
 * matching log lines were already emitted from the DO via `console` (#330), so
 * relaying them to the Logger too would double-log. Each delta replays as `n`
 * individual `count` calls, preserving one-data-point-per-occurrence
 * semantics; `n` is bounded by the DO's per-drain budget.
 */
function relayDoMetrics(config: ResolvedConfig, response: Response): Response {
  const raw = response.headers.get(METRICS_HEADER);
  if (raw === null) return response;
  let pending: PendingMetric[];
  try {
    pending = JSON.parse(raw) as PendingMetric[];
  } catch {
    pending = [];
  }
  if (Array.isArray(pending)) {
    for (const delta of pending) {
      if (!delta || typeof delta.event !== "string") continue;
      // Defensive ceiling matching the DO's whole-drain budget, so a
      // malformed header can never spin an unbounded replay loop.
      const n = Math.min(Math.max(Math.floor(delta.n), 0), 256);
      for (let i = 0; i < n; i++) {
        config.metrics.count(delta.event, delta.fields);
      }
    }
  }
  const headers = new Headers(response.headers);
  headers.delete(METRICS_HEADER);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Translate the DO's internal inbound-outcome header into the matching log
 * event, then strip it before the response reaches the peer.
 */
function logInboxOutcome(config: ResolvedConfig, response: Response): Response {
  const outcome = response.headers.get(OUTCOME_HEADER);
  if (!outcome) return response;
  if (outcome === ApOutcome.InboxAccepted) {
    emit(config, "info", ActivityPubLogEvent.InboxAccepted, {
      activity: response.headers.get(OUTCOME_ACTIVITY_HEADER) ?? undefined,
    });
  } else if (outcome === ApOutcome.InboxDuplicate) {
    emit(config, "info", ActivityPubLogEvent.InboxDuplicate);
  }
  const headers = new Headers(response.headers);
  headers.delete(OUTCOME_HEADER);
  headers.delete(OUTCOME_ACTIVITY_HEADER);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Verify an inbound `POST /inbox` signature, via the override or the built-in. */
async function verifySignature(config: ResolvedConfig, inbox: InboxRequest) {
  if (config.verifyInboxSignature) {
    return config.verifyInboxSignature(inbox);
  }
  return verifyInboxSignature(inbox, config.keyResolver, {
    clockSkewSeconds: config.clockSkewSeconds,
    now: config.now,
  });
}

/**
 * Create the stateless ActivityPub front-door handler. The actor document and
 * NodeInfo are served here; all authoritative state lives in the
 * {@link ActivityPubObject} the request is routed to.
 */
export function createActivityPub(
  config: ActivityPubConfig,
): ActivityPubHandler {
  const resolved = resolveConfig(config);
  const iris = resolved.iris;

  const actorPath = pathOf(iris.id);
  const inboxPath = pathOf(iris.inbox);
  const outboxPath = pathOf(iris.outbox);
  const publishPath = `${actorPath}/publish`;
  const blockedPath = `${actorPath}/blocked`;
  const followRequestsPath = `${actorPath}/follow_requests`;
  const reportsPath = `${actorPath}/reports`;
  const followersPath = pathOf(iris.followers);
  const followingPath = pathOf(iris.following);
  const featuredPath = pathOf(featuredIri(iris));
  const quoteAuthorizationsPath = pathOf(quoteAuthorizationsIri(iris));
  const collectionsPath = pathOf(featuredCollectionsIri(iris));
  const authorizationsPath = pathOf(authorizationsIri(iris));
  const pendingFollowingPath = `${followingPath}/pending`;
  const sharedInboxPath = resolved.sharedInbox
    ? pathOf(resolved.sharedInbox)
    : undefined;
  const nodeInfo20Path = new URL(`${resolved.baseUrl}/nodeinfo/2.0`).pathname;
  const nodeInfo21Path = new URL(`${resolved.baseUrl}/nodeinfo/2.1`).pathname;

  return async (request, env, ctx) => {
    assertBindings(env, resolved);
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    // A changed profile reaches the package only as a new config, so the first
    // request to each isolate tells the DO what the profile is now. In the
    // background where there is one: no peer waits for it.
    const seen = seenProfile(resolved, env.ACTOR);
    const report = reportProfileOnce(resolved, env, seen);
    if (typeof ctx?.waitUntil === "function") ctx.waitUntil(report);
    else await report;

    // --- NodeInfo (static discovery + mostly-static 2.1 doc) ---------------
    if (path === "/.well-known/nodeinfo" && method === "GET") {
      return jsonResponse(
        buildNodeInfoDiscovery(resolved.baseUrl),
        JSON_CONTENT_TYPE,
      );
    }
    if (
      (path === nodeInfo20Path || path === nodeInfo21Path) &&
      method === "GET"
    ) {
      const usage = await nodeInfoUsage(resolved, env);
      const build = path === nodeInfo20Path ? buildNodeInfo20 : buildNodeInfo21;
      return jsonResponse(build(resolved.software, usage), JSON_CONTENT_TYPE);
    }

    // --- Actor document (served at the edge; an editable profile adds a read) --
    if (path === actorPath) {
      if (method !== "GET" && method !== "HEAD") {
        return text(405, "Method Not Allowed");
      }
      // Serve AS2 to federation peers; an HTML profile page is out of scope.
      // A strict client may still content-negotiate for the JSON-LD profile
      // variant (§3.2), so the response Content-Type honors `Accept`.
      let edit: ProfileEdit | null;
      try {
        edit = await readProfileEdit(resolved, env.ACTOR);
      } catch {
        return new Response("Service Unavailable", {
          status: 503,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "retry-after": "60",
          },
        });
      }
      const body = JSON.stringify(
        applyProfileEdit(actorDocument(resolved), edit),
      );
      return new Response(method === "HEAD" ? null : body, {
        status: 200,
        headers: {
          "content-type": as2ContentType(request.headers.get("accept")),
          // Advertise the actor's inbox via LDN discovery too, so a plain
          // Linked Data Notifications sender (not just an ActivityPub peer) can
          // find it from the `Link` header without parsing the AS2 body.
          link: inboxLinkHeader(iris.inbox),
        },
      });
    }

    // --- Inbox(es): verify signature at the edge, then route to the DO ------
    // Both the actor's personal inbox and the optional instance-level shared
    // inbox (§7.1.3) are handled identically: the single actor is the only
    // recipient, so a batched delivery to the shared inbox is processed for it.
    const isPersonalInbox = path === inboxPath;
    const isSharedInbox =
      sharedInboxPath !== undefined && path === sharedInboxPath;
    if (isPersonalInbox || isSharedInbox) {
      if (method !== "POST") {
        // The personal inbox lets the DO answer 405; the shared inbox is
        // write-only with no DO collection behind it, so answer here.
        if (isSharedInbox) return text(405, "Method Not Allowed");
        return forwardToDo(resolved, env, request.url, { method });
      }
      const bodyBytes = await readRequestBodyCapped(
        request,
        MAX_INBOX_BODY_BYTES,
      );
      if (bodyBytes === null) {
        emit(resolved, "warn", ActivityPubLogEvent.SignatureRejected, {
          reason: "body_too_large",
        });
        return text(413, "Payload Too Large");
      }
      const inbox: InboxRequest = {
        method,
        path: `${url.pathname}${url.search}`,
        url: request.url,
        headers: request.headers,
        body: bodyBytes,
      };
      const result = await verifySignature(resolved, inbox);
      if (!result.ok && result.reason === "key_gone") {
        // The signer's key document is permanently gone (`410`): most
        // often a deleted account's own `Delete`, which Mastodon broadcasts to
        // every inbox it knows. The activity can never be verified, so it is
        // dropped unprocessed and answered `202`: a `503` asks the peer to
        // redeliver, and Mastodon before 4.6 also redelivers a `401`. `info`,
        // not `warn`: this is routine fediverse traffic.
        emit(resolved, "info", ActivityPubLogEvent.SignatureRejected, {
          reason: result.reason,
        });
        // When the gone document is an actor IRI on its own origin, tell the
        // DO: if that actor is a follower, the DO queues a check from its
        // alarm and removes it there. In the background, so the `202` does
        // not wait on the DO.
        const goneActor = result.goneActor;
        if (goneActor) {
          const report = reportGoneActor(resolved, env, goneActor).catch(() => {
            emit(resolved, "warn", ActivityPubLogEvent.FollowerGone, {
              host: hostFromUrl(goneActor) ?? "unknown",
              outcome: "report_failed",
            });
          });
          if (typeof ctx?.waitUntil === "function") ctx.waitUntil(report);
          else await report;
        }
        return text(202, "Accepted");
      }
      if (!result.ok && result.reason === "key_unresolved") {
        // An account's `Delete` of itself whose key does not resolve: most
        // often a deleted account whose server is slow to answer for it, so
        // the key fetch times out instead of answering `410`. A `503` makes
        // the peer redeliver it for days, and each attempt waits on the same
        // slow fetch. It is dropped unprocessed and answered `202`.
        //
        // The `202` ends redelivery, so no later request reaches the
        // `key_gone` path. When the actor has the unresolved `keyId`'s
        // origin, it is reported to the DO's `__gone` check in the
        // background, as on that path: the DO acts only on an exact
        // `followers` row, and removes it only on a same-origin `410` it
        // fetches itself, retrying with backoff on a timeout.
        const deleter = selfDeleteActor(bodyBytes);
        if (deleter !== undefined) {
          emit(resolved, "info", ActivityPubLogEvent.SignatureRejected, {
            reason: result.reason,
            activityType: "Delete",
            outcome: "dropped",
          });
          if (sameHttpsOrigin(deleter, result.keyId)) {
            const report = reportGoneActor(resolved, env, deleter).catch(() => {
              emit(resolved, "warn", ActivityPubLogEvent.FollowerGone, {
                host: hostFromUrl(deleter) ?? "unknown",
                outcome: "report_failed",
              });
            });
            if (typeof ctx?.waitUntil === "function") ctx.waitUntil(report);
            else await report;
          }
          return text(202, "Accepted");
        }
      }
      if (!result.ok) {
        emit(resolved, "warn", ActivityPubLogEvent.SignatureRejected, {
          reason: result.reason,
        });
        // A *temporary* failure — we could not resolve the signer's key (their
        // server may have been briefly unreachable) — answers 503 + Retry-After
        // so the peer redelivers later, rather than 401 which signals a
        // permanent rejection and drops the activity (Mastodon 4.6 behaviour).
        // Cryptographic/format failures are permanent and stay 401.
        if (result.reason === "key_unresolved") {
          return new Response(`invalid_signature: ${result.reason}`, {
            status: 503,
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "retry-after": "60",
            },
          });
        }
        return text(401, `invalid_signature: ${result.reason}`);
      }
      emit(resolved, "info", ActivityPubLogEvent.SignatureAccepted, {
        actorHost: hostFromUrl(result.actor),
      });
      const response = await forwardToDo(resolved, env, request.url, {
        method,
        body: bodyBytes as BufferSource,
        extra: { [INTERNAL_HEADERS.signedActor]: result.actor },
      });
      return logInboxOutcome(resolved, response);
    }

    // --- Owner publish endpoints ---------------------------------------------
    // Two seams, same token gate: `POST <actor>/outbox` takes raw AS2
    // (activities/objects, per AP §6), and `POST <actor>/publish` takes the
    // shaped `PostInput` (spec/fediverse-interop.md) — kept as a separate
    // endpoint so the outbox never sniffs content types or wrapper keys.
    if ((path === outboxPath || path === publishPath) && method === "POST") {
      if (!resolved.publishToken) {
        emit(resolved, "warn", ActivityPubLogEvent.PublishRejected, {
          reason: "disabled",
        });
        return text(404, "Not Found");
      }
      if (!(await authorizedPublish(request, resolved.publishToken))) {
        emit(resolved, "warn", ActivityPubLogEvent.PublishRejected, {
          reason: "unauthorized",
        });
        return text(401, "Unauthorized");
      }
      const body = await readRequestBodyCapped(request);
      if (body === null) {
        emit(resolved, "warn", ActivityPubLogEvent.PublishRejected, {
          reason: "body_too_large",
        });
        return text(413, "Payload Too Large");
      }
      let forwardBody: BodyInit = body as BufferSource;
      if (path === publishPath) {
        // Community discovery (§2.4): a handle-shaped `audience`
        // (`!birding@lemmy.ml`) resolves to its Group actor IRI here at the
        // stateless front door — a WebFinger lookup via `@dwk/webfinger`'s
        // JRD helper behind an SSRF guard — so the DO never fetches inline.
        const rewritten = await resolveAudienceHandle(body, resolved);
        if (rewritten.error !== undefined) {
          emit(resolved, "warn", ActivityPubLogEvent.PublishRejected, {
            reason: "audience_unresolved",
          });
          return text(400, rewritten.error);
        }
        if (rewritten.body !== undefined) forwardBody = rewritten.body;
      }
      const skipDelivery = url.searchParams.get("skipDelivery");
      if (skipDelivery !== null && skipDelivery !== "1") {
        emit(resolved, "warn", ActivityPubLogEvent.PublishRejected, {
          reason: "invalid_skip_delivery",
        });
        return text(400, "`skipDelivery` must be `1` when present");
      }
      // An owner `Update` of the actor itself (#644) sends the served document,
      // whatever the body embeds, so followers never get a profile that the
      // actor IRI contradicts. It is never written to the outbox.
      if (path === outboxPath && isUpdateOf(body, iris.id)) {
        return reportProfile(
          resolved,
          env,
          skipDelivery === "1" ? "record" : "send",
        );
      }
      const extra: Record<string, string> = {
        [INTERNAL_HEADERS.publish]: "1",
      };
      if (skipDelivery === "1") {
        extra[INTERNAL_HEADERS.skipDelivery] = "1";
      }
      return forwardToDo(resolved, env, request.url, {
        method,
        body: forwardBody,
        extra,
      });
    }

    // --- Owner blocklist read (#447) ----------------------------------------
    // Who the owner has blocked, behind the same bearer token as publishing —
    // the blocklist is private, so it is neither an AS2 collection nor served
    // to anyone but the owner. Without it a block could be created but never
    // reviewed or undone.
    //
    // Only `GET` is matched, so every other verb falls through to the generic
    // `404` below rather than the `405` a public route like the actor document
    // answers. That asymmetry is deliberate and matched in the DO: a `405`
    // confirms the route exists to an unauthorized prober, which a private
    // blocklist must not do — the same reason a publish `POST` answers `404`
    // rather than `405` when no publish token is configured.
    if (path === blockedPath && method === "GET") {
      if (!resolved.publishToken) {
        emit(resolved, "warn", ActivityPubLogEvent.PublishRejected, {
          reason: "disabled",
        });
        return text(404, "Not Found");
      }
      if (!(await authorizedPublish(request, resolved.publishToken))) {
        emit(resolved, "warn", ActivityPubLogEvent.PublishRejected, {
          reason: "unauthorized",
        });
        return text(401, "Unauthorized");
      }
      return forwardToDo(resolved, env, request.url, {
        method,
        extra: { [INTERNAL_HEADERS.publish]: "1" },
      });
    }

    // --- Owner pending-follower read (#487) ---------------------------------
    // Bearer-gated equivalent of the internal-marker-gated
    // `__client/follow_requests` route `@dwk/mastodon-api` uses, so an
    // owner-facing client (e.g. a moderation UI) can list the approval queue
    // without standing up an OAuth flow — the same reasoning `/blocked` above
    // already applies to the owner's blocklist, including the 404-not-405
    // asymmetry on the wrong verb.
    if (path === followRequestsPath && method === "GET") {
      if (!resolved.publishToken) {
        emit(resolved, "warn", ActivityPubLogEvent.PublishRejected, {
          reason: "disabled",
        });
        return text(404, "Not Found");
      }
      if (!(await authorizedPublish(request, resolved.publishToken))) {
        emit(resolved, "warn", ActivityPubLogEvent.PublishRejected, {
          reason: "unauthorized",
        });
        return text(401, "Unauthorized");
      }
      return forwardToDo(resolved, env, request.url, {
        method,
        extra: { [INTERNAL_HEADERS.publish]: "1" },
      });
    }

    // --- Owner read of the follows that are not accepted (#646) -------------
    // Which of the owner's follows wait, were not delivered or were rejected.
    // Private, unlike `/following`: same gate and same 404-not-405 asymmetry
    // as the owner reads above.
    if (path === pendingFollowingPath && method === "GET") {
      if (!resolved.publishToken) {
        emit(resolved, "warn", ActivityPubLogEvent.PublishRejected, {
          reason: "disabled",
        });
        return text(404, "Not Found");
      }
      if (!(await authorizedPublish(request, resolved.publishToken))) {
        emit(resolved, "warn", ActivityPubLogEvent.PublishRejected, {
          reason: "unauthorized",
        });
        return text(401, "Unauthorized");
      }
      return forwardToDo(resolved, env, request.url, {
        method,
        extra: { [INTERNAL_HEADERS.publish]: "1" },
      });
    }

    // --- Owner report read (#489) -------------------------------------------
    // Bearer-gated, paginated (unlike /blocked and /follow_requests, which
    // stay unpaged because those lists are owner-curated and small — reports
    // arrive from arbitrary peers and could be flooded). Same 404-not-405
    // asymmetry on the wrong verb as every other private owner route here.
    if (path === reportsPath && method === "GET") {
      if (!resolved.publishToken) {
        emit(resolved, "warn", ActivityPubLogEvent.PublishRejected, {
          reason: "disabled",
        });
        return text(404, "Not Found");
      }
      if (!(await authorizedPublish(request, resolved.publishToken))) {
        emit(resolved, "warn", ActivityPubLogEvent.PublishRejected, {
          reason: "unauthorized",
        });
        return text(401, "Unauthorized");
      }
      return forwardToDo(resolved, env, request.url, {
        method,
        extra: { [INTERNAL_HEADERS.publish]: "1" },
      });
    }

    // --- Collection reads (authoritative; routed to the DO) -----------------
    if (
      method === "GET" &&
      (path === outboxPath ||
        path === followersPath ||
        path === followingPath ||
        path === featuredPath ||
        path.startsWith(`${quoteAuthorizationsPath}/`) ||
        path === collectionsPath ||
        path.startsWith(`${collectionsPath}/`) ||
        path.startsWith(`${authorizationsPath}/`))
    ) {
      return forwardToDo(resolved, env, request.url, { method });
    }
    // An outbox activity or its object, dereferenced by IRI.
    if (path.startsWith(`${outboxPath}/`)) {
      const accept = request.headers.get("accept");
      return forwardToDo(resolved, env, request.url, {
        method,
        ...(accept ? { extra: { accept } } : {}),
      });
    }
    if (path === inboxPath || path === outboxPath) {
      // Non-GET/POST on a collection: let the DO answer 405.
      return forwardToDo(resolved, env, request.url, { method });
    }

    return text(404, "Not Found");
  };
}

/**
 * Rewrite a handle-shaped `audience` in a shaped-post publish body to its
 * resolved Group actor IRI (§2.4). An IRI (or absent/non-string) `audience`
 * passes through untouched, as does an unparseable body (the DO answers 400
 * with a precise reason). Resolution runs through the injected `fetch`
 * wrapped in the same SSRF guard outbound delivery uses — the host comes
 * from the untrusted handle.
 */
async function resolveAudienceHandle(
  body: Uint8Array,
  config: ResolvedConfig,
): Promise<{ body?: string; error?: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const record = parsed as Record<string, unknown>;
  const audience = record.audience;
  if (typeof audience !== "string" || !isHandleShaped(audience)) {
    return {};
  }
  const actor = await resolveHandleGuarded(
    audience,
    config.fetch,
    config.userAgent,
  );
  if (!actor) {
    return { error: `audience handle could not be resolved: ${audience}` };
  }
  record.audience = actor;
  return { body: JSON.stringify(record) };
}

/** Whether a publish request carries the configured bearer token. */
async function authorizedPublish(
  request: Request,
  token: string,
): Promise<boolean> {
  const header = request.headers.get("authorization");
  if (!header) return false;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (match === null) return false;
  return constantTimeEqual(match[1] as string, token);
}

/**
 * Constant-time string comparison that leaks neither the content **nor the
 * length** of the secret. Both inputs are hashed to fixed-length SHA-256
 * digests (via WebCrypto, so the package needs no `node:crypto` /
 * `nodejs_compat`) and the digests are compared without an early return.
 */
async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a) as BufferSource),
    crypto.subtle.digest("SHA-256", enc.encode(b) as BufferSource),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < va.length; i++)
    diff |= (va[i] as number) ^ (vb[i] as number);
  return diff === 0;
}

/** Fetch live usage counts from the DO for the NodeInfo document. */
async function nodeInfoUsage(
  config: ResolvedConfig,
  env: ActivityPubEnv,
): Promise<UsageCounts> {
  try {
    const statsUrl = `${config.iris.id}/__stats`;
    const response = await forwardToDo(config, env, statsUrl, {
      method: "GET",
    });
    if (!response.ok) return {};
    const stats = (await response.json()) as UsageCounts;
    return {
      users: typeof stats.users === "number" ? stats.users : 1,
      localPosts: typeof stats.localPosts === "number" ? stats.localPosts : 0,
    };
  } catch {
    return {};
  }
}

/**
 * The actor of an inbox body that is a `Delete` whose `object` is its own
 * `actor` (an account deleting itself), or `undefined`. Reads the unverified
 * body: it decides only how to answer an activity that is dropped either way,
 * and which actor to report to the DO's own `410` check, never what to remove.
 */
function selfDeleteActor(body: Uint8Array): string | undefined {
  let activity: unknown;
  try {
    activity = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return undefined;
  }
  if (!activity || typeof activity !== "object" || Array.isArray(activity)) {
    return undefined;
  }
  const record = activity as Record<string, JsonValue>;
  if (record.type !== "Delete") return undefined;
  const actor = actorIri(record.actor);
  return actor !== undefined && actor === objectId(record.object)
    ? actor
    : undefined;
}

/** Whether an owner-published body is an `Update` whose `object` is `iri`. */
function isUpdateOf(body: Uint8Array, iri: string): boolean {
  let activity: unknown;
  try {
    activity = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return false;
  }
  if (!activity || typeof activity !== "object") return false;
  const record = activity as Record<string, JsonValue>;
  return record.type === "Update" && objectId(record.object) === iri;
}

/** Whether `iri` is `https:` and has the origin of `other` (when given). */
function sameHttpsOrigin(iri: string, other: string | undefined): boolean {
  if (other === undefined) return false;
  try {
    const url = new URL(iri);
    return url.protocol === "https:" && url.origin === new URL(other).origin;
  } catch {
    return false;
  }
}

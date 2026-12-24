/**
 * `/api/v1/push/subscription` — an app says where the site sends its
 * notifications while the app is closed.
 *
 * The routes exist only with `config.webPush`, and need the owner's token with
 * the `push` scope. A token has one subscription. What is sent, and to whom, is
 * in `push-send.ts`.
 *
 * @see https://docs.joinmastodon.org/methods/push/
 * @see spec/packages/mastodon-api.md § Web Push
 */

import { assertPublicUrl } from "@dwk/safe-fetch";

import { refuseUnlessOwner } from "./authorize.js";
import { sha256Hex } from "./encoding.js";
import { recordNotFound, unprocessable } from "./errors.js";
import type { RouteContext } from "./handler.js";
import {
  createMastodonStore,
  type MastodonStore,
  type PushPolicy,
  type PushSettings,
  type PushSubscriptionRecord,
} from "./store.js";
import {
  importPushKeys,
  sealToken,
  vapidPublicKey,
  type WebPushConfig,
} from "./web-push.js";

/**
 * Mastodon's alert types. The answer names each one: Ice Cubes refuses an
 * answer in which one of its own is missing.
 */
const ALERTS = [
  "mention",
  "quote",
  "status",
  "reblog",
  "follow",
  "follow_request",
  "favourite",
  "poll",
  "update",
  "quoted_update",
  "admin.sign_up",
  "admin.report",
] as const;

const POLICIES: readonly PushPolicy[] = ["all", "followed", "follower", "none"];

const MAX_ENDPOINT_CHARS = 2_048;

/** What Mastodon reads as `false`; every other text is `true`. */
const FALSE = new Set(["", "0", "f", "false", "off"]);

interface PushContext {
  readonly webPush: WebPushConfig;
  readonly store: MastodonStore;
  readonly token: string;
  readonly tokenHash: string;
}

/** The parts that each route needs, or the answer that refuses the request. */
async function pushContext(ctx: RouteContext): Promise<PushContext | Response> {
  const { webPush } = ctx.config;
  if (!webPush) return recordNotFound();
  const refusal = await refuseUnlessOwner(ctx, "push");
  if (refusal) return refusal;
  // `refuseUnlessOwner` found a valid token here.
  const token = (ctx.request.headers.get("authorization") ?? "")
    .slice("bearer ".length)
    .trim();
  return {
    webPush,
    store: createMastodonStore(ctx.env),
    token,
    tokenHash: await sha256Hex(token),
  };
}

/** `{subscription: {endpoint: "…"}}` as `subscription[endpoint]`. */
function flatten(
  value: unknown,
  name: string,
  into: Map<string, string>,
  depth = 0,
): void {
  if (["string", "boolean", "number"].includes(typeof value)) {
    into.set(name, String(value));
  } else if (value && typeof value === "object" && depth < 4) {
    for (const [key, member] of Object.entries(value)) {
      flatten(member, name ? `${name}[${key}]` : key, into, depth + 1);
    }
  }
}

/**
 * The parameters by their form names, from the query, a form or JSON. Ice Cubes
 * puts them in the query of its `POST`.
 */
async function readParams({
  request,
  url,
}: RouteContext): Promise<ReadonlyMap<string, string>> {
  const params = new Map<string, string>(url.searchParams);
  try {
    const type = request.headers.get("content-type") ?? "";
    if (type.includes("application/json")) {
      flatten(await request.json(), "", params);
    } else if (type.includes("form")) {
      for (const [name, value] of await request.formData()) {
        if (typeof value === "string") params.set(name, value);
      }
    }
  } catch {
    // A malformed body has no parameters; validation answers the 422.
  }
  return params;
}

/** The alerts and the policy, or `null` for a policy that is not known. */
function readSettings(
  params: ReadonlyMap<string, string>,
): PushSettings | null {
  // The documentation of `PUT` names the policy without `data`.
  const asked = params.get("data[policy]") ?? params.get("policy") ?? "all";
  const policy = POLICIES.find((known) => known === asked);
  if (!policy) return null;
  const isOn = (type: string): boolean =>
    !FALSE.has((params.get(`data[alerts][${type}]`) ?? "").toLowerCase());
  return {
    policy,
    alerts: Object.fromEntries(ALERTS.map((type) => [type, isOn(type)])),
  };
}

/** Whether the site may send to this address: a public `https:` one. */
function isAllowedEndpoint(endpoint: string): boolean {
  if (endpoint.length > MAX_ENDPOINT_CHARS) return false;
  try {
    const url = assertPublicUrl(endpoint, { allowedSchemes: ["https:"] });
    return url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

/** The `WebPushSubscription` entity. */
function answer(subscription: PushSubscriptionRecord): Response {
  return Response.json({
    // A number: Ice Cubes decodes nothing else.
    id: subscription.id,
    endpoint: subscription.endpoint,
    standard: subscription.standard,
    alerts: subscription.alerts,
    policy: subscription.policy,
    server_key: subscription.serverKey,
  });
}

const unknownPolicy = (): Response =>
  unprocessable("Validation failed: Policy is not included in the list");

/** `POST /api/v1/push/subscription`: replaces the one that the token had. */
export async function handleCreatePush(ctx: RouteContext): Promise<Response> {
  const push = await pushContext(ctx);
  if (push instanceof Response) return push;

  const params = await readParams(ctx);
  const endpoint = params.get("subscription[endpoint]") ?? "";
  const p256dh = params.get("subscription[keys][p256dh]") ?? "";
  const auth = params.get("subscription[keys][auth]") ?? "";
  if (!isAllowedEndpoint(endpoint)) {
    return unprocessable("Validation failed: Endpoint is not a valid URL");
  }
  if (!(await importPushKeys({ p256dh, auth }))) {
    return unprocessable("Validation failed: Keys are not valid");
  }
  const settings = readSettings(params);
  if (!settings) return unknownPolicy();

  const standard = params.get("subscription[standard]") ?? "";
  return answer(
    await push.store.savePushSubscription({
      ...settings,
      tokenHash: push.tokenHash,
      sealedToken: await sealToken(push.webPush, push.token),
      serverKey: vapidPublicKey(push.webPush),
      endpoint,
      p256dh,
      auth,
      standard: !FALSE.has(standard.toLowerCase()),
    }),
  );
}

/** `GET /api/v1/push/subscription`. */
export async function handleGetPush(ctx: RouteContext): Promise<Response> {
  const push = await pushContext(ctx);
  if (push instanceof Response) return push;
  const subscription = await push.store.getPushSubscription(
    push.tokenHash,
    vapidPublicKey(push.webPush),
  );
  return subscription ? answer(subscription) : recordNotFound();
}

/** `PUT /api/v1/push/subscription`: other alerts, for the same address. */
export async function handleUpdatePush(ctx: RouteContext): Promise<Response> {
  const push = await pushContext(ctx);
  if (push instanceof Response) return push;
  const subscription = await push.store.getPushSubscription(
    push.tokenHash,
    vapidPublicKey(push.webPush),
  );
  if (!subscription) return recordNotFound();
  const settings = readSettings(await readParams(ctx));
  if (!settings) return unknownPolicy();
  await push.store.updatePushSettings(subscription.id, settings);
  return answer({ ...subscription, ...settings });
}

/** `DELETE /api/v1/push/subscription`: `{}`, also when there was none. */
export async function handleDeletePush(ctx: RouteContext): Promise<Response> {
  const push = await pushContext(ctx);
  if (push instanceof Response) return push;
  await push.store.deletePushSubscription({ tokenHash: push.tokenHash });
  return Response.json({});
}

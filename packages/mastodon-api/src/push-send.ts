/**
 * What a Web Push message holds, and its delivery to one subscription. The
 * backend decides when: `@dwk/activitypub` calls this from the alarm of its
 * Durable Object, never while a request waits.
 *
 * The message goes through the push service that the app chose, which belongs to
 * someone else (for Ice Cubes, a relay of its developer and then Apple). So all
 * of it is encrypted for the app. The push service sees the size, the time and
 * the address of the site.
 *
 * @see spec/packages/mastodon-api.md § Web Push
 */

import { safeFetch } from "@dwk/safe-fetch";

import type { BackendActorProfile, NOTIFICATION_TYPES } from "./backend.js";
import type { MastodonApiEnv } from "./config.js";
import { remoteAccountName } from "./entities.js";
import { htmlToText } from "./markdown.js";
import { createMastodonStore, type PushSubscriptionRecord } from "./store.js";
import {
  encryptPush,
  openToken,
  vapidHeaders,
  vapidPublicKey,
  type WebPushConfig,
} from "./web-push.js";

/** How long a push service keeps a message for a device that is off, as Mastodon asks. */
const TTL_SECONDS = 48 * 60 * 60;
const TIMEOUT_MS = 10_000;

/** Apple takes 4 KB for a whole notification, so the texts are short. */
const MAX_NAME_CHARS = 80;
const MAX_BODY_CHARS = 140;

/** The part of a post or a bio that is read to make the short text. */
const MAX_HTML_CHARS = 10_000;

/** One notification to send. */
export interface PushNotification {
  /** The snowflake id that the notification routes give it. */
  readonly id: string;
  readonly type: (typeof NOTIFICATION_TYPES)[number] | "follow_request";
  /** The IRI of the account that caused it. */
  readonly actor: string;
  readonly profile?: BackendActorProfile | null;
  /**
   * The AS2 object that it is about: the post with the mention or quote, or the owner's
   * own that was liked or boosted. Absent for a follow and a request to follow.
   */
  readonly post?: unknown;
}

export interface PushResult {
  /**
   * - `sent`: the push service took it.
   * - `gone`: there is no such subscription now, or it does not want this one.
   * - `removed`: the push service refused, and the subscription was deleted.
   * - `refused`: the push service does not take this one message.
   * - `retry`: no answer, or one that can be another later.
   */
  readonly outcome: "sent" | "gone" | "removed" | "refused" | "retry";
  /** The push service, without the path: that names the device. */
  readonly host?: string;
  /** Its HTTP status; `0` when no answer came. */
  readonly status?: number;
}

/** Sends to the subscriptions in the database. */
export interface PushSender {
  /** The subscriptions that want this type of notification. */
  targets(
    type: PushNotification["type"],
  ): Promise<readonly Pick<PushSubscriptionRecord, "id" | "policy">[]>;
  /** Send one notification to the subscription with this id. */
  send(id: number, notification: PushNotification): Promise<PushResult>;
}

function truncate(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

/** The start of a post or a bio, as text. */
function excerpt(html: unknown): string {
  return typeof html === "string"
    ? truncate(
        htmlToText(
          html
            .slice(0, MAX_HTML_CHARS)
            // The address of the quoted post would fill the alert.
            .replace(/^<p class="quote-inline">[^]*?<\/p>/, ""),
        ),
        MAX_BODY_CHARS,
      )
    : "";
}

const TITLES: Readonly<
  Record<PushNotification["type"], (name: string) => string>
> = {
  mention: (name) => `You were mentioned by ${name}`,
  quote: (name) => `${name} quoted your post`,
  favourite: (name) => `${name} favorited your post`,
  reblog: (name) => `${name} boosted your post`,
  follow: (name) => `${name} is now following you`,
  follow_request: (name) => `${name} has requested to follow you`,
};

/**
 * The message, in the shape of Mastodon's. Apps decode all of it or show
 * nothing useful, so:
 *
 * - `notification_id` is a JSON number, with each digit of the snowflake.
 * - `access_token` is there: an app with more accounts finds the right one by
 *   it, and Ice Cubes cannot read a message without it.
 * - `icon` is not there. Ice Cubes then shows the message at once. With an icon,
 *   it first loads the picture from the other server, and shows nothing of ours
 *   when the answer is not a picture.
 *
 * A content warning stands in place of the post that it hides.
 */
export function pushMessage(
  notification: PushNotification,
  accessToken: string,
): string {
  const { id, type, actor, profile, post } = notification;
  if (!/^\d+$/.test(id)) throw new Error("not a snowflake id");
  const { acct, displayName } = remoteAccountName(actor, profile);
  const name = htmlToText(displayName).replace(/\s+/g, " ");
  const { summary, content } = (
    post && typeof post === "object" ? post : {}
  ) as Record<string, unknown>;
  const rest = JSON.stringify({
    access_token: accessToken,
    preferred_locale: "en",
    notification_type: type,
    title: TITLES[type](truncate(name || acct, MAX_NAME_CHARS)),
    body:
      type === "follow" || type === "follow_request"
        ? excerpt(profile?.summary)
        : excerpt(summary) || excerpt(content),
  });
  return `{"notification_id":${id},${rest.slice(1)}`;
}

/** What the answer of a push service means for the subscription. */
function outcomeOf(status: number): PushResult["outcome"] {
  if (status >= 200 && status < 300) return "sent";
  // This message is too large. The next one can be right.
  if (status === 413) return "refused";
  // As Mastodon does: another 4xx says that the subscription is not valid, or
  // not any more (`404` and `410`).
  return status >= 400 && status < 500 && status !== 408 && status !== 429
    ? "removed"
    : "retry";
}

/**
 * Send notifications to the subscriptions in `env.AUTH_DB`. The addresses come
 * from apps, so each request goes through `@dwk/safe-fetch`, with no redirect.
 */
export function createPushSender(options: {
  readonly webPush: WebPushConfig;
  readonly env: MastodonApiEnv;
  readonly fetch: typeof fetch;
  readonly userAgent?: string;
}): PushSender {
  const { webPush, env, userAgent } = options;
  const store = createMastodonStore(env);
  const wanted = async (
    type: PushNotification["type"],
  ): Promise<readonly PushSubscriptionRecord[]> =>
    (await store.listPushSubscriptions(vapidPublicKey(webPush))).filter(
      ({ alerts, policy }) => alerts[type] === true && policy !== "none",
    );

  return {
    targets: wanted,

    async send(id, notification) {
      // Read again: between two tries, the owner can sign the app out.
      const subscription = (await wanted(notification.type)).find(
        (row) => row.id === id,
      );
      if (!subscription) return { outcome: "gone" };
      const { endpoint, standard } = subscription;
      const { host } = new URL(endpoint);
      const message = await encryptPush(
        pushMessage(
          notification,
          await openToken(webPush, subscription.sealedToken),
        ),
        subscription,
        standard,
      );
      const headers = new Headers({
        "content-type": "application/octet-stream",
        ttl: String(TTL_SECONDS),
        urgency: "normal",
        ...(userAgent ? { "user-agent": userAgent } : {}),
        ...message.headers,
      });
      const vapid = await vapidHeaders(webPush, endpoint, standard);
      for (const [name, value] of Object.entries(vapid)) {
        // The older format has both public keys in `Crypto-Key`.
        const other = headers.get(name);
        headers.set(name, other ? `${other};${value}` : value);
      }

      let status = 0;
      try {
        const { response } = await safeFetch(
          options.fetch,
          endpoint,
          { method: "POST", headers, body: message.body },
          {
            allowedSchemes: ["https:"],
            maxRedirects: 0,
            timeoutMs: TIMEOUT_MS,
          },
        );
        status = response.status;
        await response.body?.cancel().catch(() => undefined);
      } catch {
        return { outcome: "retry", host, status };
      }
      const outcome = outcomeOf(status);
      if (outcome === "removed") await store.deletePushSubscription({ id });
      return { outcome, host, status };
    },
  };
}

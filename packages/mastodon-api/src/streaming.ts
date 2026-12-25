/**
 * Live updates: `GET /api/v1/streaming` opens a WebSocket on which the owner's
 * app gets new posts and notifications.
 *
 * The backend holds the connections, because it knows when something is new.
 * What goes over them is here: who may connect, the messages of the app
 * ({@link readStreamMessage}), and the events ({@link sendStreamEvent}).
 *
 * @see https://docs.joinmastodon.org/methods/streaming/
 * @see spec/packages/mastodon-api.md § Live updates
 */

import {
  authenticateBearer,
  authenticateToken,
  tokenHasScope,
} from "./auth.js";
import type { BackendAccount, BackendEntry } from "./backend.js";
import type { MastodonApiConfig, MastodonApiEnv } from "./config.js";
import {
  credentialAccountEntity,
  entryNeedsOwnerAccount,
  notificationEntity,
  statusEntity,
} from "./entities.js";
import {
  accountRequired,
  invalidToken,
  mastodonError,
  recordNotFound,
} from "./errors.js";
import { statusFilters } from "./filters.js";
import type { RouteContext } from "./handler.js";
import { createMastodonStore } from "./store.js";

/** The streams that an app can subscribe to, and the scope for each. */
const STREAMS = {
  /** The home timeline, and the notifications for a token that may read them. */
  user: "read:statuses",
  "user:notification": "read:notifications",
} as const;

export type StreamName = keyof typeof STREAMS;

/** One open connection. Plain JSON, so that the backend can keep it. */
export interface StreamConnection {
  /** The SHA-256 hash of the access token, never the token. */
  readonly tokenHash: string;
  readonly scope: string;
  readonly streams: readonly StreamName[];
}

/** The part of the `MastodonBackend` seam that holds the connections. */
export interface BackendStreams {
  /**
   * Accept a WebSocket and answer `101` with its other end. The backend sends
   * `greeting` first, when there is one, and keeps `connection` for as long as
   * the socket is open. It gives each message of the app to
   * {@link readStreamMessage}, and each event to {@link sendStreamEvent}.
   */
  open(connection: StreamConnection, greeting?: string): Promise<Response>;
  /** Close the connections of a token that was revoked. */
  close(tokenHash: string): Promise<void>;
}

/** Something new for the owner's apps. */
export type StreamEvent =
  | {
      /** A new post in the home timeline, or a new notification. */
      readonly event: "update" | "notification";
      readonly entry: BackendEntry;
    }
  | {
      /** A post has another text now. The entry has the `id` that it had. */
      readonly event: "status.update";
      readonly entry: BackendEntry;
      /** The list that has the post. */
      readonly list: "home" | "notifications";
    }
  | {
      /** A post is gone. */
      readonly event: "delete";
      /** Its snowflake id. */
      readonly id: string;
    };

/** One open socket, for {@link sendStreamEvent}. */
export interface StreamSocket {
  readonly connection: StreamConnection;
  send(message: string): void;
  /** Its token is not valid any more. */
  close(): void;
}

const errorMessage = (error: string, status: number): string =>
  JSON.stringify({ error, status });

/**
 * Do what an app asks in a message: `{"type": "subscribe", "stream": "user"}`,
 * or `unsubscribe`. Answers the connection as it is then, and what to send back,
 * which is nothing but an error, as in Mastodon.
 */
export function readStreamMessage(
  connection: StreamConnection,
  message: string,
): { readonly connection: StreamConnection; readonly answer?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return { connection };
  }
  const { type, stream } = (
    parsed && typeof parsed === "object" ? parsed : {}
  ) as Record<string, unknown>;
  if (type !== "subscribe" && type !== "unsubscribe") return { connection };

  const wanted: unknown = Array.isArray(stream) ? stream[0] : stream;
  const name = (Object.keys(STREAMS) as StreamName[]).find(
    (known) => known === wanted,
  );
  if (!name) {
    return { connection, answer: errorMessage("Unknown stream type", 400) };
  }
  const others = connection.streams.filter((open) => open !== name);
  if (type === "unsubscribe") {
    return { connection: { ...connection, streams: others } };
  }
  if (!tokenHasScope(connection.scope, STREAMS[name])) {
    return {
      connection,
      answer: errorMessage(
        "Access token does not have the required scopes",
        401,
      ),
    };
  }
  return { connection: { ...connection, streams: [...others, name] } };
}

/** The streams of a connection that carry an event. */
function streamsFor(
  { streams, scope }: StreamConnection,
  event: StreamEvent,
): readonly StreamName[] {
  const isNotification =
    event.event === "notification" ||
    (event.event === "status.update" && event.list === "notifications");
  return streams.filter((name) =>
    isNotification
      ? tokenHasScope(scope, "read:notifications")
      : name === "user",
  );
}

/** The text in `payload`, or `null` for an entry that no list would show. */
async function payloadOf(
  event: StreamEvent,
  {
    env,
    config,
    account,
  }: Pick<Parameters<typeof sendStreamEvent>[1], "env" | "config" | "account">,
): Promise<string | null> {
  if (event.event === "delete") return event.id;
  const { entry } = event;
  const options = {
    baseUrl: config.baseUrl,
    ownerAccount: entryNeedsOwnerAccount(entry)
      ? credentialAccountEntity(config, account())
      : undefined,
    filters: await statusFilters({ env }),
  };
  const entity =
    event.event === "notification"
      ? notificationEntity(entry, options)
      : statusEntity(entry, options);
  return entity && JSON.stringify(entity);
}

/**
 * Send one event to each socket that is subscribed to it. The post or the
 * notification in it is the same as in the answer of its REST route.
 *
 * Each token is read from the database again, so a revoked one gets nothing,
 * also when nobody closed its connection.
 */
export async function sendStreamEvent(
  event: StreamEvent,
  options: {
    readonly sockets: readonly StreamSocket[];
    readonly env: MastodonApiEnv;
    readonly config: Pick<MastodonApiConfig, "baseUrl" | "account">;
    /** The owner's profile and counts. Read only for an event that shows them. */
    readonly account: () => BackendAccount;
  },
): Promise<void> {
  const targets = options.sockets.flatMap((socket) => {
    const streams = streamsFor(socket.connection, event);
    return streams.length > 0 ? [{ socket, streams }] : [];
  });
  if (targets.length === 0) return;

  const store = createMastodonStore(options.env);
  const hashes = [
    ...new Set(targets.map(({ socket }) => socket.connection.tokenHash)),
  ];
  const [payload, ...tokens] = await Promise.all([
    payloadOf(event, options),
    ...hashes.map((hash) => store.getToken(hash)),
  ]);
  const valid = new Set(
    tokens.flatMap((token) =>
      token && !token.revoked ? [token.tokenHash] : [],
    ),
  );
  for (const { socket, streams } of targets) {
    if (!valid.has(socket.connection.tokenHash)) {
      socket.close();
      continue;
    }
    if (payload === null) continue;
    for (const name of streams) {
      socket.send(
        JSON.stringify({ stream: [name], event: event.event, payload }),
      );
    }
  }
}

/** The address for the instance documents, without the path, as in Mastodon. */
export function streamingUrl(config: MastodonApiConfig): string | null {
  return config.backend?.streams
    ? config.baseUrl.replace(/^http/, "ws").replace(/\/$/, "")
    : null;
}

/** `GET /api/v1/streaming/health`. */
export async function handleStreamingHealth(
  ctx: RouteContext,
): Promise<Response> {
  if (!ctx.config.backend?.streams) return recordNotFound();
  return new Response("OK", {
    headers: {
      "content-type": "text/plain",
      "cache-control": "private, no-store",
    },
  });
}

/**
 * `GET /api/v1/streaming` with `Upgrade: websocket`. The token comes in
 * `Authorization`, or in `Sec-WebSocket-Protocol`, because a browser can set no
 * other header here. Mastodon also takes `access_token` from the query. This does
 * not: an address goes into logs.
 */
export async function handleStreaming(ctx: RouteContext): Promise<Response> {
  const { request, url } = ctx;
  const streams = ctx.config.backend?.streams;
  if (!streams) return recordNotFound();
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    // The HTTP streams, which this package leaves out.
    return mastodonError(400, "Unknown channel requested");
  }

  const store = createMastodonStore(ctx.env);
  const protocol = request.headers
    .get("sec-websocket-protocol")
    ?.split(",")[0]
    ?.trim();
  const token = request.headers.has("authorization")
    ? await authenticateBearer(request, store)
    : await authenticateToken(protocol ?? "", store);
  if (!token) return invalidToken();
  if (token.accountId === null) return accountRequired();

  const stream = url.searchParams.get("stream");
  const { connection, answer } = readStreamMessage(
    { tokenHash: token.tokenHash, scope: token.scope, streams: [] },
    JSON.stringify(stream === null ? {} : { type: "subscribe", stream }),
  );
  const response = await streams.open(connection, answer);
  if (!protocol || response.status !== 101) return response;
  // Without the protocol that it asked for, a browser closes the connection.
  const accepted = new Response(null, response);
  accepted.headers.set("sec-websocket-protocol", protocol);
  return accepted;
}

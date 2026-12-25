/**
 * The open connections of the owner's Mastodon apps, for live updates. The
 * actor's Durable Object has one of these.
 *
 * The sockets use WebSocket hibernation: while nothing happens, the object can
 * leave memory and the connections stay open. So all that this knows about a
 * connection is in the attachment of its socket. The protocol is in
 * `@dwk/mastodon-api`.
 *
 * @see spec/packages/activitypub.md § Live updates
 */

import {
  readStreamMessage,
  sendStreamEvent,
  type StreamConnection,
  type StreamEvent,
} from "@dwk/mastodon-api";

/** What {@link sendStreamEvent} needs besides the event and the sockets. */
export type StreamContext = Omit<
  Parameters<typeof sendStreamEvent>[1],
  "sockets"
>;

/** Close codes that a peer can report but that must not be sent (RFC 6455). */
const RESERVED_CLOSE_CODES: ReadonlySet<number> = new Set([
  1004, 1005, 1006, 1015,
]);
const UNSUPPORTED_DATA = 1003;
const POLICY_VIOLATION = 1008;

export class ClientStreams {
  readonly #ctx: DurableObjectState;
  /** The events go out one after the other, in the order of `emit`. */
  #last: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState) {
    this.#ctx = ctx;
  }

  /** Whether an app listens. Without one, there is nothing to prepare. */
  get isOpen(): boolean {
    return this.#ctx.getWebSockets().length > 0;
  }

  open(connection: StreamConnection, greeting?: string): Response {
    const { 0: client, 1: server } = new WebSocketPair();
    this.#ctx.acceptWebSocket(server);
    server.serializeAttachment(connection);
    if (greeting) server.send(greeting);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** A message from an app. */
  receive(socket: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message !== "string") {
      // As in Mastodon.
      close(socket, UNSUPPORTED_DATA, "Binary messages are not supported");
      return;
    }
    const { connection, answer } = readStreamMessage(
      connectionOf(socket),
      message,
    );
    socket.serializeAttachment(connection);
    if (answer) send(socket, answer);
  }

  /** The app closed its side, so this side closes too. */
  closed(socket: WebSocket, code: number, reason: string): void {
    if (RESERVED_CLOSE_CODES.has(code)) close(socket);
    else close(socket, code, reason);
  }

  closeToken(tokenHash: string): void {
    for (const socket of this.#ctx.getWebSockets()) {
      if (connectionOf(socket).tokenHash === tokenHash) revoke(socket);
    }
  }

  /**
   * Send an event after all earlier ones. Nothing waits for it, and one that
   * fails is lost: an app reads the lists when it connects.
   */
  emit(
    event: StreamEvent,
    context: StreamContext,
    onError: (error: unknown) => void,
  ): void {
    this.#last = this.#last
      .then(() =>
        sendStreamEvent(event, {
          ...context,
          sockets: this.#ctx.getWebSockets().map((socket) => ({
            connection: connectionOf(socket),
            send: (message: string) => send(socket, message),
            close: () => revoke(socket),
          })),
        }),
      )
      .catch(onError);
  }
}

function connectionOf(socket: WebSocket): StreamConnection {
  return socket.deserializeAttachment() as StreamConnection;
}

function send(socket: WebSocket, message: string): void {
  try {
    socket.send(message);
  } catch {
    // The app is gone, and its socket is not in the list much longer.
  }
}

function close(socket: WebSocket, code?: number, reason?: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // It is closed already.
  }
}

function revoke(socket: WebSocket): void {
  close(socket, POLICY_VIOLATION, "The access token was revoked");
}

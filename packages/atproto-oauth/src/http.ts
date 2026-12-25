/**
 * Outbound requests. Every host here is chosen by a visitor (their handle, their
 * DID document, their server's metadata), so all of them go through
 * `@dwk/safe-fetch`: https only, public hosts only, a timeout and a body cap.
 */

import type { Logger, Metrics } from "@dwk/log";
import {
  createTimeoutSignal,
  readBodyCapped,
  safeFetch,
} from "@dwk/safe-fetch";

import type { ResolvedConfig } from "./config.js";
import { AtprotoOauthLogEvent } from "./log.js";

/** For the whole exchange, the body included. */
const TIMEOUT_MS = 5_000;
/** DID documents and server metadata are a few kilobytes. */
const MAX_BODY_BYTES = 128 * 1024;

/** The parts of a response that callers need. */
export interface FetchedText {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

/** Options for {@link fetchText}. */
export interface FetchTextOptions {
  /** Redirects to follow. Defaults to none. */
  readonly maxRedirects?: number;
  /**
   * Whether the host of the URL is the visitor's handle or DID. `safeFetch` logs
   * the host of a request that it refuses, and those must not get into a log.
   */
  readonly hostIsVisitor?: boolean;
}

/** Fetch `url` and read its body. Throws on a network failure or a blocked host. */
export async function fetchText(
  config: ResolvedConfig,
  url: string,
  init: RequestInit,
  options: FetchTextOptions = {},
): Promise<FetchedText> {
  // `safeFetch` stops its own timer when the headers arrive, so a server that
  // then sends nothing more needs this one.
  const timeout = createTimeoutSignal(undefined, TIMEOUT_MS);
  try {
    const { response } = await safeFetch(
      config.fetch,
      url,
      { ...init, signal: timeout.signal },
      {
        allowedSchemes: ["https:"],
        maxRedirects: options.maxRedirects ?? 0,
        timeoutMs: TIMEOUT_MS,
        logEvent: AtprotoOauthLogEvent.SsrfBlocked,
        ...(options.hostIsVisitor
          ? withoutHost(config)
          : { logger: config.logger, metrics: config.metrics }),
      },
    );
    const body = response.body && abortable(response.body, timeout.signal);
    const text = await readBodyCapped(
      new Response(body, { headers: response.headers }),
      MAX_BODY_BYTES,
    );
    if (text === null) {
      throw new Error("response body too large, too slow or unreadable");
    }
    return { status: response.status, headers: response.headers, text };
  } finally {
    timeout.cancel();
  }
}

/**
 * `body`, but it fails and is cancelled when `signal` aborts. (The `signal` option
 * of `pipeThrough` does not interrupt a read that waits in workerd.)
 */
function abortable(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const aborted = new Promise<never>((_resolve, reject) => {
    const abort = (): void => reject(new Error("timeout"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  // It can also settle when no read waits for it.
  aborted.catch(() => undefined);
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await Promise.race([reader.read(), aborted]);
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        // Not awaited: the server that stalls can stall this too.
        reader.cancel(error).catch(() => undefined);
        throw error;
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/** The observability seams of `config`, but blind to the `host` field. */
function withoutHost(config: ResolvedConfig): {
  readonly logger: Logger;
  readonly metrics: Metrics;
} {
  const drop = ({ host: _host, ...rest }: Record<string, unknown> = {}): Record<
    string,
    unknown
  > => rest;
  const { logger, metrics } = config;
  return {
    logger: {
      debug: (event, fields) => logger.debug(event, drop(fields)),
      info: (event, fields) => logger.info(event, drop(fields)),
      warn: (event, fields) => logger.warn(event, drop(fields)),
      error: (event, fields) => logger.error(event, drop(fields)),
    },
    metrics: {
      count: (event, fields) => metrics.count(event, drop(fields)),
      observe: (event, value, fields) =>
        metrics.observe(event, value, drop(fields)),
    },
  };
}

/** Parse a JSON object; `null` for anything else. */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return isObject(value) ? value : null;
}

/** Whether `value` is a plain JSON object. */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a `Content-Type` is `application/json`, parameters aside. */
export function isJson(headers: Headers): boolean {
  const essence = headers.get("content-type")?.split(";")[0]?.trim();
  return essence?.toLowerCase() === "application/json";
}

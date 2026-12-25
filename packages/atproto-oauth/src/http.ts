/**
 * Outbound requests. Every host here is chosen by a visitor (their handle, their
 * DID document, their server's metadata), so all of them go through
 * `@dwk/safe-fetch`: https only, public hosts only, a timeout and a body cap.
 */

import { readBodyCapped, safeFetch } from "@dwk/safe-fetch";

import type { ResolvedConfig } from "./config.js";
import { AtprotoOauthLogEvent } from "./log.js";

const TIMEOUT_MS = 5_000;
/** DID documents and server metadata are a few kilobytes. */
const MAX_BODY_BYTES = 128 * 1024;

/** The parts of a response that callers need. */
export interface FetchedText {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

/** Fetch `url` and read its body. Throws on a network failure or a blocked host. */
export async function fetchText(
  config: ResolvedConfig,
  url: string,
  init: RequestInit,
  maxRedirects = 0,
): Promise<FetchedText> {
  const { response } = await safeFetch(config.fetch, url, init, {
    allowedSchemes: ["https:"],
    maxRedirects,
    timeoutMs: TIMEOUT_MS,
    logger: config.logger,
    metrics: config.metrics,
    logEvent: AtprotoOauthLogEvent.SsrfBlocked,
  });
  const text = await readBodyCapped(response, MAX_BODY_BYTES);
  if (text === null) throw new Error("response body too large or unreadable");
  return { status: response.status, headers: response.headers, text };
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

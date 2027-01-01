/**
 * `@dwk/safe-fetch` — capped response body readers.
 *
 * Reading an attacker- or user-supplied URL's response body without a cap
 * risks buffering an unbounded payload against a Worker's 128 MB isolate
 * memory limit. These readers refuse a declared `Content-Length` over the
 * cap up front, then read the stream incrementally and abort the moment the
 * cap is exceeded — so a missing or lying `Content-Length` cannot force the
 * whole body into memory. They also have a time limit, because the timeout of
 * `safeFetch` ends when the headers are in. See `spec/non-functional-requirements.md`.
 *
 * @packageDocumentation
 */

import { decodeText } from "./encoding.js";
import { DEFAULT_TIMEOUT_MS } from "./safe-fetch.js";

/** Tunables for the body readers, such as {@link readBodyCapped}. */
export interface ReadBodyOptions {
  /** Time limit in ms for the complete body (default {@link DEFAULT_TIMEOUT_MS}). */
  readonly timeoutMs?: number;
}

/** Default cap on a fetched body (2 MB) when no explicit cap is given. */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;

async function readChunks(
  response: Response,
  maxBytes: number,
  timeoutMs: number,
): Promise<Uint8Array | null> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const length = Number.parseInt(declared, 10);
    if (Number.isFinite(length) && length > maxBytes) {
      return null;
    }
  }

  const body = response.body;
  if (body === null) {
    try {
      const buffer = await response.arrayBuffer();
      return buffer.byteLength > maxBytes ? null : new Uint8Array(buffer);
    } catch {
      return null;
    }
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timer!: ReturnType<typeof setTimeout>;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), late]);
      if (next === null) {
        // Not awaited: a sender that stalls can also stall this.
        void reader.cancel().catch(() => undefined);
        return null;
      }
      const { done, value } = next;
      if (done) {
        break;
      }
      if (value !== undefined) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * The same incoming request, with a limit on its body: every way to read it
 * (`json()`, `formData()`, …) fails after `maxBytes`. A stated `Content-Length` over the limit fails before
 * anything is read. The body is streamed, not held.
 */
export function limitRequestBody(request: Request, maxBytes: number): Request {
  if (request.body === null) return request;
  const { url, method, headers } = request;
  const tooLarge = () =>
    new RangeError(`the request body is larger than ${maxBytes} bytes`);
  const isStatedTooLarge = Number(headers.get("content-length")) > maxBytes;
  const reader = request.body.getReader();
  let left = maxBytes;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = isStatedTooLarge
        ? { done: false, value: undefined }
        : await reader.read();
      if (done) {
        controller.close();
        return;
      }
      left -= value?.byteLength ?? Infinity;
      if (left < 0) {
        controller.error(tooLarge());
        // Not awaited: a sender that stalls can also stall this.
        void reader.cancel().catch(() => undefined);
        return;
      }
      controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  // Node needs `duplex` for a stream, and not every type of `RequestInit` has it.
  return new Request(url, {
    method,
    headers,
    body,
    duplex: "half",
  } as RequestInit);
}

/**
 * Read a response body as UTF-8 text, refusing bodies larger than `maxBytes`.
 * For a page or a feed of another site, use {@link readTextCapped}.
 * Returns `null` when the body is too large, too slow or cannot be read.
 */
export async function readBodyCapped(
  response: Response,
  maxBytes: number = MAX_BODY_BYTES,
  options?: ReadBodyOptions,
): Promise<string | null> {
  const bytes = await readChunks(
    response,
    maxBytes,
    options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  if (bytes === null) {
    return null;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * {@link readBodyCapped} for a page or a feed of another site, which may not be
 * UTF-8: the text is in the encoding that the response or the document names.
 * Not for a body that is parsed as JSON: that is UTF-8, whatever the `charset`
 * of its `Content-Type` says.
 */
export async function readTextCapped(
  response: Response,
  maxBytes: number = MAX_BODY_BYTES,
  options?: ReadBodyOptions,
): Promise<string | null> {
  const bytes = await readBytesCapped(response, maxBytes, options);
  return bytes === null
    ? null
    : decodeText(bytes, response.headers.get("content-type"));
}

/**
 * Read a response body as a `Uint8Array`, refusing bodies larger than
 * `maxBytes`. Returns `null` when the body is too large, too slow or cannot be
 * read.
 */
export async function readBytesCapped(
  response: Response,
  maxBytes: number = MAX_BODY_BYTES,
  options?: ReadBodyOptions,
): Promise<Uint8Array | null> {
  return readChunks(
    response,
    maxBytes,
    options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
}

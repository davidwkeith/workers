/**
 * How much of a request body is read before the request takes its turn. Each
 * package reads less than this from a client that it does not know.
 */
export const READ_AHEAD_BYTES = 2 * 1024 * 1024;

/**
 * The same request, with its body read up to {@link READ_AHEAD_BYTES}. Requests to
 * one object run one after the other here, while on Cloudflare another one
 * continues when a body is slow to come. So a slow body has to come before the
 * turn of its request. The rest of a larger body is streamed, never held.
 */
export async function readAhead(request: Request): Promise<Request> {
  if (request.body === null) return request;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (length < READ_AHEAD_BYTES) {
    const { done, value } = await reader.read();
    if (done) {
      return new Request(request, { body: Buffer.concat(chunks) });
    }
    chunks.push(value);
    length += value.byteLength;
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const held = chunks.shift();
      if (held) {
        controller.enqueue(held);
        return;
      }
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  // Node needs `duplex` for a stream, and the DOM types do not have it.
  return new Request(request, { body, duplex: "half" } as RequestInit);
}

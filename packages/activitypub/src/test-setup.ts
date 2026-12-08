/**
 * Vitest setup for `@dwk/activitypub`: no real network in tests.
 *
 * A `Follow` or `Join` arms the actor's Durable Object alarm, and the alarm
 * resolves the remote actor's inbox with a real `fetch` to the test's
 * `*.example` hosts. The pool waits for that in-flight work before a test
 * ends, so a slow DNS answer for a name that does not exist (about 5 s on a
 * CI runner) timed tests out. The Durable Object runs in the tests' isolate,
 * so replacing the global `fetch` here makes every fetch a test does not stub
 * reject at once, as for an unreachable host. Tests that need responses still
 * swap in their own `fetch` (`withFetch`) and restore this one after.
 *
 * A test must never save the real `fetch` before this file runs (for
 * example at module scope in a helper loaded earlier), and must restore the
 * value it found, not the real one: either would bring real network calls
 * back (including a `vi.unstubAllGlobals()` after `vi.stubGlobal("fetch")`
 * if the stub here is ever moved to `vi.stubGlobal`).
 *
 * Not shipped: excluded from the build and from the published files.
 */
globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  throw new TypeError(`outbound network is disabled in tests: ${url}`);
};

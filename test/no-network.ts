/**
 * Shared vitest setup for every package whose tests run under `workerd`
 * (`@cloudflare/vitest-pool-workers`): no real network in tests.
 *
 * Code under test, including Durable Object alarms, queue consumers and
 * `waitUntil` work, runs in the tests' isolate, so it uses this global
 * `fetch`. Without this stub, a background `fetch` to a test host such as
 * `remote.example` makes a real DNS lookup. The pool waits for that in-flight
 * work before a test ends, and a slow DNS answer on a CI runner (about 5 s)
 * times the test out (#602, #603). With it, every `fetch` a test does not stub
 * rejects at once, as for an unreachable host.
 *
 * Tests that need responses swap in their own `fetch` and restore the one
 * they found. A test must never save the real `fetch` before this file runs
 * (for example at module scope in a helper loaded earlier), and must restore
 * the value it found, not the real one: either would bring real network calls
 * back.
 *
 * Each workerd package lists this file in `setupFiles` in its
 * `vitest.config.ts`. It is outside every package's `src`, so it is never
 * built or published.
 */
globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  throw new TypeError(`outbound network is disabled in tests: ${url}`);
};

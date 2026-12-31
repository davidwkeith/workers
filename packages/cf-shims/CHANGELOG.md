# @dwk/cf-shims

## 1.0.2

### Patch Changes

- 876d5fb: A Durable Object on Node reads the first 2 MiB of a request body before the request takes its turn, so a slow client does not hold the other requests to that object. The rest of a larger body is streamed, as before.

## 1.0.1

### Patch Changes

- 96262f7: Run D1 batches that start at the same moment. On a Node host, all requests share one SQLite connection, and a batch waited before the end of its transaction. A second batch in that moment failed with `cannot start a transaction within a transaction`.

## 1.0.1-beta.0

### Patch Changes

- 96262f7: Run D1 batches that start at the same moment. On a Node host, all requests share one SQLite connection, and a batch waited before the end of its transaction. A second batch in that moment failed with `cannot start a transaction within a transaction`.

## 1.0.0

### Minor Changes

- 713e3de: Add `@dwk/cf-shims` (#381): Node-backed implementations of the Cloudflare
  Workers binding interfaces — `D1Database` → `node:sqlite`, `R2Bucket` →
  filesystem, `KVNamespace` → SQLite/memory, an in-process durable `Queue`, a
  cron/`scheduled` timer, and Durable Object emulation (`SqlStorage`, per-id
  single-writer mutex, alarms, WebSocket hibernation) — plus the runtime-global
  seams a Worker gets for free and Node does not: the `cloudflare:workers`
  module stand-in and its `module.register` loader hook, a WASM `HTMLRewriter`
  polyfill, a `crypto.DigestStream` polyfill, and `WebSocketPair`/hibernatable-
  `WebSocket` globals.

  Extracted verbatim from `@dwk/server`'s internal `./shims` (already mechanical
  per `spec/self-hosting.md` §16 decision 6), so any Node host — a bare
  `node:http` server, a test harness, a future Deno-compat host — can reuse
  them without copying source. `@dwk/server` now depends on `@dwk/cf-shims` via
  `workspace:*` and is its first consumer, not its owner; `web-socket-upgrade.ts`
  (bridging the emulated `WebSocketPair` to a real HTTP `Upgrade` socket over the
  `ws` package) stays in `@dwk/server` since it is genuinely host-specific. No
  behavior change — `@dwk/server`'s public exports are unchanged (now re-exported
  from `@dwk/cf-shims`), and its full `phase*.integration.test.ts` suite
  continues to pass unmodified as `@dwk/cf-shims`'s de facto integration test.

### Patch Changes

- ec0f4a2: Add `installTimingSafeEqual`, a Node polyfill for
  `crypto.subtle.timingSafeEqual`. That method is a real, synchronous
  `SubtleCrypto` extension but is Cloudflare-Workers-proprietary — it does not
  exist on Node or Deno. `@dwk/indieauth`, `@dwk/webauthn`, `@dwk/mastodon-api`,
  and `@dwk/conformance-target` all use it for constant-time PKCE/HMAC/
  challenge/client-secret comparisons, so without this shim every package
  composed into `@dwk/server` (the Node self-hosting host) that reaches one of
  those code paths throws a `TypeError`. The polyfill is a pure-JS
  constant-time XOR-accumulator comparison, idempotent (installed via `??=`,
  matching `installCryptoDigestStream`'s pattern) and a no-op wherever a native
  implementation already exists.
- ff698af: Parity fixes ported from the `@dwk/deno-host` review (#403): nested
  `transactionSync`/`transaction` calls now fail loudly with a clear "does
  not support nesting" error instead of the inner `BEGIN`/`ROLLBACK` silently
  discarding the outer transaction's writes and obscuring the original error;
  and `exec()`'s reported `D1ExecResult.count` no longer counts semicolons
  inside string/comment literals.
- ec0f4a2: Add `serializeAttachment`/`deserializeAttachment` to `EmulatedWebSocket`, the
  Node shim `installWebSocketGlobals` installs for workerd's WebSocket
  Hibernation API. A Durable Object (e.g. `@dwk/solid-pod`'s WAC-filtered
  broadcast) calling `server.serializeAttachment(...)` on an accepted socket
  previously threw `TypeError: server.serializeAttachment is not a function`
  on Node, since the shim implemented `send`/`close`/`accept` but not the
  attachment methods. Since this shim never actually hibernates, a plain
  in-memory field is a faithful-enough emulation: `serializeAttachment` sets
  it, `deserializeAttachment` reads it back (`null` if never set).
- 4cd36af: Add a `bugs` field to every publishable package manifest, so the npm package
  page links to the repository issue tracker instead of omitting the "report
  issues" link entirely. Metadata only — no runtime or API change.

## 1.0.0-beta.2

### Patch Changes

- ec0f4a2: Add `installTimingSafeEqual`, a Node polyfill for
  `crypto.subtle.timingSafeEqual`. That method is a real, synchronous
  `SubtleCrypto` extension but is Cloudflare-Workers-proprietary — it does not
  exist on Node or Deno. `@dwk/indieauth`, `@dwk/webauthn`, `@dwk/mastodon-api`,
  and `@dwk/conformance-target` all use it for constant-time PKCE/HMAC/
  challenge/client-secret comparisons, so without this shim every package
  composed into `@dwk/server` (the Node self-hosting host) that reaches one of
  those code paths throws a `TypeError`. The polyfill is a pure-JS
  constant-time XOR-accumulator comparison, idempotent (installed via `??=`,
  matching `installCryptoDigestStream`'s pattern) and a no-op wherever a native
  implementation already exists.
- ec0f4a2: Add `serializeAttachment`/`deserializeAttachment` to `EmulatedWebSocket`, the
  Node shim `installWebSocketGlobals` installs for workerd's WebSocket
  Hibernation API. A Durable Object (e.g. `@dwk/solid-pod`'s WAC-filtered
  broadcast) calling `server.serializeAttachment(...)` on an accepted socket
  previously threw `TypeError: server.serializeAttachment is not a function`
  on Node, since the shim implemented `send`/`close`/`accept` but not the
  attachment methods. Since this shim never actually hibernates, a plain
  in-memory field is a faithful-enough emulation: `serializeAttachment` sets
  it, `deserializeAttachment` reads it back (`null` if never set).

## 1.0.0-beta.1

### Major Changes

- Synchronized `v1.0.0-beta.1` release: every package in the workspace is bumped
  to the same version for this coordinated beta milestone. After this release,
  `.changeset/config.json`'s `fixed` group is removed so packages resume
  independent versioning and drift apart again.

## 0.1.0-beta.0

### Minor Changes

- 713e3de: Add `@dwk/cf-shims` (#381): Node-backed implementations of the Cloudflare
  Workers binding interfaces — `D1Database` → `node:sqlite`, `R2Bucket` →
  filesystem, `KVNamespace` → SQLite/memory, an in-process durable `Queue`, a
  cron/`scheduled` timer, and Durable Object emulation (`SqlStorage`, per-id
  single-writer mutex, alarms, WebSocket hibernation) — plus the runtime-global
  seams a Worker gets for free and Node does not: the `cloudflare:workers`
  module stand-in and its `module.register` loader hook, a WASM `HTMLRewriter`
  polyfill, a `crypto.DigestStream` polyfill, and `WebSocketPair`/hibernatable-
  `WebSocket` globals.

  Extracted verbatim from `@dwk/server`'s internal `./shims` (already mechanical
  per `spec/self-hosting.md` §16 decision 6), so any Node host — a bare
  `node:http` server, a test harness, a future Deno-compat host — can reuse
  them without copying source. `@dwk/server` now depends on `@dwk/cf-shims` via
  `workspace:*` and is its first consumer, not its owner; `web-socket-upgrade.ts`
  (bridging the emulated `WebSocketPair` to a real HTTP `Upgrade` socket over the
  `ws` package) stays in `@dwk/server` since it is genuinely host-specific. No
  behavior change — `@dwk/server`'s public exports are unchanged (now re-exported
  from `@dwk/cf-shims`), and its full `phase*.integration.test.ts` suite
  continues to pass unmodified as `@dwk/cf-shims`'s de facto integration test.

### Patch Changes

- ff698af: Parity fixes ported from the `@dwk/deno-host` review (#403): nested
  `transactionSync`/`transaction` calls now fail loudly with a clear "does
  not support nesting" error instead of the inner `BEGIN`/`ROLLBACK` silently
  discarding the outer transaction's writes and obscuring the original error;
  and `exec()`'s reported `D1ExecResult.count` no longer counts semicolons
  inside string/comment literals.
- 4cd36af: Add a `bugs` field to every publishable package manifest, so the npm package
  page links to the repository issue tracker instead of omitting the "report
  issues" link entirely. Metadata only — no runtime or API change.

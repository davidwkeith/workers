# Conformance & testing

Interop is the bar. Partial LDP / WAC / content-negotiation support quietly
breaks real clients, so conformance is treated as a release gate, not a
nice-to-have.

## IndieWeb conformance

- [micropub.rocks](https://micropub.rocks/) — Micropub server tests.
- [webmention.rocks](https://webmention.rocks/) — Webmention sender/receiver
  tests.
- [Implementation reports](https://micropub.net/implementation-reports/) —
  publish results for `@dwk/micropub`.

## Solid conformance

- The Solid conformance test suites and real Solid clients. Interop with actual
  clients is the acceptance bar; the spec-derived requirements in
  [packages/solid-pod.md](packages/solid-pod.md) exist to reach it.

## WebDAV conformance

- [litmus](http://www.webdav.org/neon/litmus/) — the WebDAV (RFC 4918) test
  suite (`basic`, `copymove`, `props`, `locks`) — plus real Finder / Windows
  Explorer / davfs2 read-write mounts, against a deployed `@dwk/webdav` door
  (`createSolidPodWebdav`). litmus is a CLI, so the conformance dispatcher runs
  it directly (`run-suite.mjs webdav --target … `) given an app-password.

## ActivityPub / Fediverse conformance

- Real-world federation against Mastodon (target `mastodon` in `status.json`,
  tested manually) plus a [Fedify](https://fedify.dev/)-based interop peer
  (target `fedify`) — a second, automatable federation implementation that
  runs in CI without a full Mastodon instance (issue #246). Fedify is a
  scripted peer here, not the implementation of `@dwk/activitypub` (see the
  package spec's non-goals); the conformance dispatcher drives it directly
  (`run-suite.mjs activitypub --target … --peer-url …`), the same way it
  drives litmus for WebDAV.

## Local testing

- [`wrangler dev`](https://developers.cloudflare.com/workers/wrangler/) +
  Miniflare / `workerd` under **vitest**.
- **Per-package unit tests.** Because `@dwk/wac`, `@dwk/rdf`, and `@dwk/dpop`
  take plain-data inputs, they unit-test without a Workers runtime.
- **Integration tests** that exercise the verb lifecycles, including at minimum:
  - authenticated `GET` routed through WAC,
  - `PATCH` with a `solid:where` match,
  - `PATCH` whose `where` does not bind (expect **409**),
  - `If-Match` / ETag preconditioned writes.

## Release gate

A package SHOULD NOT be published at a stable (`>=1.0.0`) version until it
passes the conformance suite(s) relevant to its standard and its integration
lifecycle tests are green.

### How the gate is wired (issue #12)

- **Source of truth:** [`conformance/status.json`](../conformance/status.json)
  records, per package, the status of each conformance suite and of the
  integration lifecycle tests (`pending` | `failing` | `passing` |
  `not-applicable`). See [`conformance/README.md`](../conformance/README.md).
- **Guard:** [`scripts/release-gate.mjs`](../scripts/release-gate.mjs)
  (`pnpm release:gate`) cross-checks every package's declared version against
  that file. Any package at a stable version (`major >= 1`, no prerelease tag)
  whose suites or integration status are not `passing`/`not-applicable` is a
  violation, and the gate exits non-zero. It is a step of the `pack` job of the
  Release workflow, **before** anything is packed or published (and the first step
  of `pnpm release`), so a stable publish is impossible until conformance is
  recorded green. 0.x packages are exempt. The guard is unit-tested via
  `pnpm test:gate`.
- **Evidence for the integration row:** the tests that CI runs. Each case in a
  `passing` row is the exact title of a test, and the guard checks that the test
  exists.
- **Node host:** its rows are information and do not block an npm release,
  because `@dwk/server` is private.
- **Groups:** packages can go stable in groups. See
  [`RELEASING.md`](../RELEASING.md).
- **CI:** [`.github/workflows/conformance.yml`](../.github/workflows/conformance.yml)
  runs the gate and the integration lifecycle tests (`pnpm test:integration`) on
  every PR/push, and the published suites for the libraries. The hosted suites
  require a deployed, publicly reachable Worker. WebDAV and ActivityPub run on
  `workflow_dispatch`/schedule via
  [`scripts/conformance/run-suite.mjs`](../scripts/conformance/run-suite.mjs)
  against a target URL. micropub.rocks, webmention.rocks and the Solid harness
  are manual. Results are recorded by hand into `status.json`, which the release
  gate reads.
- **Target:** the hosted suites run against the composed conformance Worker
  ([`packages/conformance-target`](../packages/conformance-target/README.md)),
  deployed to `conformance.dwk.io` by the `deploy-target` job.

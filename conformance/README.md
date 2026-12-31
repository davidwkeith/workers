# Conformance & release gate

Interop is the release bar (see
[`spec/conformance-and-testing.md`](../spec/conformance-and-testing.md)). This
directory holds the machine-readable status that turns "conformance" from a
nice-to-have into an enforced gate.

## Deployed target

The suites run against `packages/conformance-target` — a private Worker
composing every endpoint package, deployed to https://conformance.dwk.io via
the `deploy-target` job in `.github/workflows/conformance.yml`. See
`packages/conformance-target/README.md` for setup and per-suite runbooks.

## `status.json`

A single source of truth for every workspace package:

```jsonc
"@dwk/micropub": {
  "standard": "Micropub",
  "suites": {
    "micropub.rocks": {
      "status": "pending", "report": null, "lastRun": null,
      "targets": { "node": { "status": "pending", "report": null, "lastRun": null } },
    },
  },
  "integration": {
    "status": "pending", "cases": [],
    "targets": { "node": { "status": "passing" } },
  },
},
```

`status` is one of `pending`, `failing`, `passing`, `not-applicable`. A suite
that is `not-applicable` needs a `reason`.

### When `integration` is `passing`

The tests that CI runs are the evidence, so each entry in `cases` is the exact
title of a test. The test is in the package itself or in
`packages/conformance-target`, which runs every endpoint package in the Workers
runtime. The gate refuses a `passing` row that names no test, or a test that does
not exist, at any version. If a case has no test, write the test first.

For a row that is still `pending`, `cases` says in words what the tests must
show.

### When `integration` is `not-applicable`

`integration` describes a **deployed lifecycle** — a package brought up behind
its bindings and exercised over the wire. The cross-standard reusable libs that
take plain-data inputs and declare no bindings have no such lifecycle to run:
their colocated unit tests _are_ the whole story, and leaving them `pending`
would block a stable release on a run that can never happen. Those packages
carry `integration.status = "not-applicable"`:

`@dwk/dpop`, `@dwk/rdf`, `@dwk/wac`, `@dwk/log`, `@dwk/ldn`,
`@dwk/http-signatures`, `@dwk/oauth`, `@dwk/calendar`, `@dwk/safe-fetch`,
`@dwk/esi`, `@dwk/mf2`.

This exempts **only** the integration lifecycle. A lib that has a conformance
suite still has to pass it (`@dwk/ldn`'s `ldn-test-suite`, for one), and every
endpoint package — plus the binding-bound libs (`@dwk/store`, `@dwk/cf-shims`,
`@dwk/deno-host`) — stays gated on a real run.

It is also **not** on its own enough to let one of these libs go stable. The
gate refuses a stable package whose `suites` are empty _and_ whose integration
is `not-applicable`, because that combination would pass vacuously — zero
recorded evidence:

```
@dwk/dpop@1.0.0: stable package with no conformance suites and integration
"not-applicable" — mark at least one suite as "not-applicable" to gate the release.
```

So each of these libs needs a deliberate call on the **suites** side:

- `@dwk/rdf`, `@dwk/mcp` and `@dwk/http-signatures` have a published suite. See
  [Library suites](#library-suites).
- `@dwk/dpop`, `@dwk/wac`, `@dwk/log`, `@dwk/oauth`, `@dwk/safe-fetch`,
  `@dwk/esi` and `@dwk/calendar` have an `external` suite entry with the status
  `not-applicable`. Its `reason` says why no published suite fits.

## Targets: Cloudflare (primary) and the Node self-host

Conformance is tracked per **target**, declared at the top of `status.json`:

- **`cloudflare`** — Cloudflare Workers, the primary, recommended,
  conformance-certified target. The flat `status` on each suite/integration is
  this target.
- **`node`** — the self-hosted Node/Express host (the `@dwk/server` Docker image
  or `dwk-serve` bin). Recorded in the optional `targets.node` slot on a suite or
  integration block, plus the `@dwk/server` package's own row. This target has
  `"gates": false`: `@dwk/server` is private, so its rows are information and do
  not block an npm release.

The Node host's **integration lifecycle is already green** for every package it
brings up end to end (the `@dwk/server` `phase2`–`phase5` tests), so those carry
`integration.targets.node = "passing"`. The **hosted suites** (micropub.rocks,
etc.) against a deployed Node host stay `pending` until a public `@dwk/server`
target is wired in — record them with
`run-suite.mjs <standard> --target <url> --target-id node`. The gate checks the
status of every other target, so a stable package must be green on each of them.

**`fedify`** is a third kind of entry, specific to
`@dwk/activitypub.suites.activitypub-federation.targets`: unlike `cloudflare`/
`node` (which deployment serves the package under test), `fedify` names the
*interop peer* the suite was run against — a scripted
[Fedify](https://fedify.dev/) actor
(`scripts/conformance/fedify-peer.mjs`), a second, automatable federation
implementation alongside manually-tested Mastodon (`mastodon`), Pixelfed
(`pixelfed`) and Lemmy (`lemmy`) (issue #246). These targets gate.

## The gate

`scripts/release-gate.mjs` (run via `pnpm release:gate`) reads each package's
version and this file. A package is **gated** once its version is stable
(`major >= 1`, no prerelease tag). A gated package whose suites or integration
status is not `passing`/`not-applicable` blocks the release:

- It is a step of the `pack` job of the Release workflow, **before** anything is
  packed or published, and the first step of `pnpm release`.
- It runs in CI on every PR/push (`.github/workflows/conformance.yml`).
- `pnpm release:gate -- --report` prints the status table without enforcing.

The packages of groups 1 and 2 are stable, so they are gated. The others are on a
`1.0.0-beta.N` prerelease and are exempt until their group goes stable. A bump to
`1.0.0` fails if the package's conformance is not recorded as green.

## Suites per standard

| Package           | Standard  | Suite(s)                                             |
| ----------------- | --------- | ---------------------------------------------------- |
| `@dwk/micropub`   | Micropub  | [micropub.rocks](https://micropub.rocks/)            |
| `@dwk/webauthn`   | WebAuthn  | the test vectors of [Level 3](https://www.w3.org/TR/webauthn-3/), in the package's tests |
| `@dwk/vc`         | Verifiable Credentials | the W3C vectors for [`eddsa-jcs-2022`](https://github.com/w3c/vc-di-eddsa) and [`ecdsa-jcs-2019`](https://github.com/w3c/vc-di-ecdsa), in the package's tests |
| `@dwk/http-signatures` | RFC 9421 | the request examples of Appendix B.2, in the package's tests |
| `@dwk/mf2`        | Microformats2 | the h-entry part of the [microformats tests](https://github.com/microformats/tests), in the package's tests |
| `@dwk/webmention` | Webmention| [webmention.rocks](https://webmention.rocks/) (recv + send) |
| `@dwk/websub`     | WebSub    | [websub.rocks](https://websub.rocks/hub) hub tests, by hand (see [`packages/conformance-target/README.md`](../packages/conformance-target/README.md#running-websubrocks-hub)) |
| `@dwk/remotestorage` | remoteStorage | [API test suite](https://github.com/remotestorage/api-test-suite) |
| `@dwk/ldn`        | Linked Data Notifications | the receiver tests of [ldn-tests](https://github.com/csarven/ldn-tests) |
| `@dwk/solid-pod`  | Solid     | Solid conformance test harness + real-client interop |
| `@dwk/webdav`     | WebDAV    | [litmus](http://www.webdav.org/neon/litmus/) (basic, copymove, props, locks) |
| `@dwk/activitypub`| ActivityPub | Mastodon (manual, target `mastodon`) + [Fedify](https://fedify.dev/) interop peer (target `fedify`) + Pixelfed/Lemmy (manual, targets `pixelfed`/`lemmy`, fediverse interop #273) |
| `@dwk/indieauth`  | IndieAuth | integration, plus a manual run of [indieauth.rocks](https://github.com/aaronpk/indieauth.rocks) (server tests; the gate does not need it) |
| `@dwk/atproto-oauth` | AT Protocol OAuth | a manual sign-in with a real account: [`atproto-oauth-qa.md`](./atproto-oauth-qa.md) |
| `@dwk/standard-site` | Standard.site | a manual run with a real site and account: [`standard-site-qa.md`](./standard-site-qa.md) |
| `@dwk/rdf`        | RDF 1.1   | [W3C RDF tests](https://github.com/w3c/rdf-tests) (Turtle, TriG, N-Triples, N-Quads) |
| `@dwk/mcp`        | MCP       | [MCP conformance suite](https://github.com/modelcontextprotocol/conformance) (lifecycle, ping and tools) |
| other libraries   | —         | unit/integration only, with a `reason` in `status.json` |

## Library suites

The `library-suites` job of `.github/workflows/conformance.yml` runs these on
every PR. They need no deployed Worker. After `pnpm build`:

```bash
# A checkout of w3c/rdf-tests; the workflow has the commit that CI uses.
node scripts/conformance/rdf-suite.mjs ../rdf-tests
# Serves @dwk/mcp on localhost, and gets the suite from npm at a fixed version.
node scripts/conformance/mcp-suite.mjs
```

`@dwk/mcp` is tools-only, so the script leaves out the scenarios for resources,
prompts, logging, sampling, elicitation and SSE streams. It lists what it runs.
`@dwk/rdf`'s JSON-LD code is a documented subset, so it is not in the W3C run.

## Running a hosted suite

The hosted suites exercise a **deployed, publicly reachable** Worker, so they
cannot run against in-process Miniflare. Point them at a deployed target:

```bash
node scripts/conformance/run-suite.mjs micropub --target https://example.com/micropub
```

Without `--target` the dispatcher prints the procedure and exits 0 (a documented
no-op, so ordinary CI stays green). After a suite passes, record the result —
including the published implementation-report URL for Micropub — by setting the
relevant entry in `status.json` to `passing`. The next release gate run will
then allow that package to go stable.

**The workflow runs WebDAV, ActivityPub, remoteStorage and LDN.** Nothing there can
drive Micropub, Webmention or Solid. A job for them went green without a test, so the
workflow no longer has one.

**Micropub and Webmention are manual, hosted-web-app suites** — see
[`micropub-qa.md`](./micropub-qa.md) and [`webmention-qa.md`](./webmention-qa.md)
for the fillable, step-by-step QA runbooks (exact endpoints, a results
checklist, and troubleshooting). Both are meant to be re-run before every
release that touches the respective package, not just once.

**WebDAV/litmus is executable, not just documented.** litmus is a real CLI, so
the dispatcher actually runs it when given a target and Basic credentials (an app
password minted via the owner-gated endpoint), exiting with litmus's status:

```bash
WEBDAV_USERNAME=… WEBDAV_PASSWORD=… \
  node scripts/conformance/run-suite.mjs webdav --target https://pod.example
```

The `hosted-suite` workflow installs litmus and, on manual dispatch or the
weekly schedule, mints a fresh app password for the run with the
`CONFORMANCE_ADMIN_TOKEN` repo secret, seeds the pod, and revokes the password
afterwards. Without that secret (or with a `target_url` that is not on
`conformance.dwk.io`) it falls back to the `WEBDAV_USERNAME` /
`WEBDAV_PASSWORD` repo secrets. See [`webdav-qa.md`](./webdav-qa.md) for the fillable,
step-by-step QA runbook (credential minting, both invocation paths, a
results checklist, and troubleshooting).

**remoteStorage and LDN are executable too**, from a checkout of each suite. See
[`packages/conformance-target/README.md`](../packages/conformance-target/README.md#running-the-remotestorage-api-suite)
for the commands, and for the three remoteStorage tests that cannot pass on
Cloudflare.

**ActivityPub/Fedify is executable too.** The Fedify peer needs a public URL to
receive callbacks for every case but the read-only `webfinger` one. The
`hosted-suite` workflow **auto-provisions a Cloudflare Quick Tunnel on the
runner** (override by passing `peer_url` at dispatch), and the job fails if the
tunnel does not come up, because the callback cases were then skipped; for a
local run start one yourself (`cloudflared tunnel --url http://localhost:8765`):

```bash
node scripts/conformance/run-suite.mjs activitypub \
  --target https://example.com/actor --peer-url https://<tunnel>.trycloudflare.com
```

`scripts/conformance/fedify-peer.mjs` can also be run standalone (see its own
usage comment) for
`--case webfinger,follow,activities,page,announce-unwrap,fanout,rsvp`;
`rsvp` is reported `skipped`, not silently dropped, without `--event` (an
event of the target that accepts replies automatically; the workflow gives the
test event of `conformance.dwk.io`), and
`fanout` + `announce-unwrap` (the FEP-1b12 group-relay lifecycle: the target
follows the peer's `Group`, receives the `Accept`, then accepts the group's
`Announce(Create(Page))`) are likewise `skipped` without the owner publish
channel — `--publish-url` (the target's `POST <actor>/outbox`) and
`--publish-token` (or `FEDIFY_PUBLISH_TOKEN`; the workflow derives the URL
from `target_url` — which for this suite is the actor URL, defaulting to
`https://conformance.dwk.io/users/conformance` on the weekly schedule and a
bare dispatch — and reads the token from the `FEDIFY_PUBLISH_TOKEN` repo
secret, which mirrors the target's `ACTIVITYPUB_PUBLISH_TOKEN` deploy
secret). Record `activitypub-federation` -> `targets` -> `fedify` as
`passing` once every non-skipped case passes.

### Manual run: Pixelfed (target `pixelfed`)

Fediverse interop #273 phase 1 acceptance, against any live Pixelfed instance
(e.g. an account on pixelfed.social). See
[`pixelfed-qa.md`](./pixelfed-qa.md) for the fillable, step-by-step QA runbook
(exact commands, a results checklist, and troubleshooting) — the summary below
is the quick reference:

1. From the Pixelfed account, search the actor's handle
   (`@user@your.domain`) and **follow** it; confirm the follow is accepted
   (the follower appears in the actor's `followers` collection).
2. Publish a media note through the shaped-publish endpoint:
   `POST <actor>/publish` with
   `{"kind": "note", "content": "…", "sensitive": true, "attachments":
   [{"type": "Image", "url": "…", "mediaType": "image/jpeg", "name": "alt
   text"}]}` (bearer `publishToken`).
3. Verify in the Pixelfed timeline: the post **renders with its image**
   (text-only posts never appear in Pixelfed), the alt text is preserved on
   the media, and the content warning (`summary`/`sensitive`) conceals it.
4. Like and reply from Pixelfed; confirm both land in the actor's inbox
   (`activitypub_list_inbox` or the DO's inbox table).
5. Record `activitypub-federation` -> `targets` -> `pixelfed` as `passing`
   with the run date.

### Manual run: Lemmy (target `lemmy`)

Fediverse interop #273 phase 2/3 acceptance, against any live Lemmy instance.
See [`lemmy-qa.md`](./lemmy-qa.md) for the fillable, step-by-step QA runbook
(exact commands, a results checklist, and troubleshooting) — the summary
below is the quick reference:

1. **Follow a community by handle**: publish
   `{"type": "Follow", "object": "https://<instance>/c/<community>"}` via
   `POST <actor>/outbox`, or use the `activitypub_resolve` MCP tool to
   resolve `!community@instance` first. Confirm the `following` row reaches
   `accepted` with `actor_type = 'Group'`.
2. Wait for community activity (or post something there from another
   account): confirm announced posts are **unwrapped** — inbox rows for the
   inner activities carrying `relayed_by` = the community IRI — and that
   their `verify_state` advances to `verified`.
3. **Post into the community**: `POST <actor>/publish` with
   `{"kind": "page", "name": "Title", "content": "…", "audience":
   "!community@instance"}`; confirm it appears as a post in the community
   (title intact) once the community announces it.
4. Reply to a community post (`note` + `inReplyTo` + the community
   `audience`) and vote — `POST <actor>/outbox` with `{"type": "Like"/
   "Dislike", "object": "<post-iri>", "audience": "<community-iri>"}` (the
   `audience` is required: a vote's `object` names content, not an actor, so
   there is no inbox to derive delivery from without it — omitting it means
   the vote never reaches the community at all); confirm both register on
   Lemmy.
5. Record `activitypub-federation` -> `targets` -> `lemmy` as `passing` with
   the run date.

## Vector suites

A suite made of published test vectors runs in-process with `pnpm test`, so CI runs
it on every PR and it has no deployed target. It is `passing` while those tests are
in the package and green. The test file names its source and says which vectors the
package refuses on purpose.

## Central mode (scale-out) live verification

Central mode (spec/scale-out.md) is packaging/tooling-complete but
**experimental, not supported** (host-contract §9) until its own
live-verification checklist and hosted-suite run pass against a real ≥2-replica
deployment — the in-memory fakes the colocated `@dwk/server` tests use can't
prove real-service behavior (hrana read-your-writes, sqld under concurrent
writers, MinIO read-after-write, …). See
[`scale-out-qa.md`](./scale-out-qa.md) for the fillable runbook, run against
[`packages/server/docker-compose.yml`](../packages/server/docker-compose.yml)
(sqld + MinIO + 2 replicas + nginx) — that compose file doubles as the test
bed and the central-mode deployment example. Re-run it before every release
that touches central mode's mechanism (`central-bindings.ts`,
`central-mode.ts`, `central-durable-object.ts`, `central-do-poller.ts`,
`libsql-kv.ts`, or `@dwk/deno-host`'s D1/R2/lease/alarm/queue modules).

## Mastodon client API: shapes and unsupported calls

The `mastodon-schema` job compares the answers of `@dwk/mastodon-api` with an
OpenAPI schema of the Mastodon client API, and keeps the list of calls that the
package does not support. It needs no deployed Worker. See
[`mastodon-client-api/README.md`](./mastodon-client-api/README.md).

It does not replace the runs with real clients in
[`mastodon-client-qa.md`](./mastodon-client-qa.md): Mastodon's documentation, from
which the schema comes, is not always what an app accepts.

## Integration lifecycle tests

The four verb-lifecycle cases the spec requires live as colocated integration
tests in `packages/solid-pod/src/index.test.ts` and run under `workerd` via
`@cloudflare/vitest-pool-workers` (`pnpm test:integration`):

1. authenticated `GET` routed through WAC,
2. `PATCH` with a `solid:where` match,
3. `PATCH` whose `where` does not bind (expect **409**),
4. `If-Match` / ETag preconditioned writes.

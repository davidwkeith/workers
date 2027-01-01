# WebDAV / litmus — QA runbook

Acceptance test for `@dwk/webdav`/`@dwk/solid-pod`'s WebDAV door against the
[litmus](http://www.webdav.org/neon/litmus/) conformance suite. This is the
fillable, step-by-step companion to the terse checklist in
[`README.md`](./README.md#running-litmus-webdav-conformance) and the fuller
setup notes in
[`packages/conformance-target/README.md`](../packages/conformance-target/README.md#running-litmus-webdav-conformance)
— run this doc, record results here, then update `status.json` per the last
section. Intended to be re-run before every release that touches
`@dwk/webdav`, not just once.

Unlike micropub.rocks/webmention.rocks, litmus **is** wired into
`scripts/conformance/run-suite.mjs` and the CI `hosted-suite` job. When the
`CONFORMANCE_ADMIN_TOKEN` repo secret is set, the CI job does Steps 1, 2,
and 4 by itself on every run (#446): it mints an app password that expires
after an hour, seeds the pod, runs litmus, and revokes the password. Do
Steps 1–4 by hand only for a local run, or for CI without that secret.

## Scope

- **In scope:** basic PUT/GET/DELETE round-trips, `COPY`/`MOVE` (resource +
  collection, `Depth`/`Overwrite`), `PROPFIND` (`Depth` 0/1, live properties),
  and Class 2 `LOCK`/`UNLOCK` semantics against the `/dav` door — the
  litmus suite's `basic`, `copymove`, `props`, and `locks` test groups.
- **Out of scope:** anything the litmus suite doesn't cover — e.g. the
  owner-gated app-password mint/list/revoke endpoints
  (`createSolidPodWebdavCredentials`) are exercised by this runbook only as
  a means to get credentials, not as their own test target (they have
  colocated unit tests instead).

## Environment

|                 |                                                             |
| --------------- | ----------------------------------------------------------- |
| WebDAV mount    | `https://conformance.dwk.io/dav/`                           |
| Credential mint | `POST https://conformance.dwk.io/dav-credentials`           |
| Credential auth | Bearer `CONFORMANCE_ADMIN_TOKEN` (Cloudflare Worker secret) |
| Mount auth      | Basic, using the minted app password                        |

## Prerequisites

- [ ] The `CONFORMANCE_ADMIN_TOKEN` value for the deployed target.
- [ ] For CI: the `CONFORMANCE_ADMIN_TOKEN` repo secret, set to the same
      value as the Worker secret. Then nothing below needs doing by hand
      except Step 3b and recording the result.
- [ ] Otherwise, either `litmus` installed locally (`apt-get install litmus` / `brew
install litmus`) **or** the `WEBDAV_USERNAME`/`WEBDAV_PASSWORD` GitHub
      Actions repo secrets set, so the CI `hosted-suite` job can run it
      instead (Settings → Secrets and variables → Actions). Without either,
      neither invocation path below works — the CI job fails fast with
      `litmus needs Basic credentials` if the secrets are unset, it doesn't
      silently skip.

## Procedure

### Step 1 — Mint a read-write app password

```bash
curl -sS -X POST https://conformance.dwk.io/dav-credentials \
  -H "Authorization: Bearer $CONFORMANCE_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"label":"litmus","scope":{"modes":["read","write"]}}'
```

Save the response's `username`, `secret` (shown once), and `credentialId` —
you'll need all three later.

- [x] **Pass** — credential minted
- [ ] **Fail** — status/body: **************\_\_\_\_**************

### Step 2 — Seed the pod

Only for a deployment from before
[#806](https://github.com/davidwkeith/workers/issues/806), where `PROPFIND` on an
empty pod gives `404`. The CI job still does it. Write one resource first:

```bash
curl -sS -X PUT https://conformance.dwk.io/dav/seed.txt \
  -u "<username>:<secret>" \
  -H "Content-Type: text/plain" \
  -d seed
```

- [x] **Pass** — `2xx`
- [ ] **Fail** — status/body: **************\_\_\_\_**************

### Step 3 — Run litmus

Pick **one** of these two paths per run (both exercise the same suite; the
CI path is preferred for a repeatable pre-release record since its result
lands in Actions history):

**3a. Locally**, if litmus is installed:

```bash
node scripts/conformance/run-suite.mjs webdav \
  --target https://conformance.dwk.io/dav/ \
  --username <username> --password <secret>
```

**3b. Via CI** — dispatch the `Conformance` workflow (Actions → Conformance →
Run workflow) with:

| Input        | Value                             |
| ------------ | --------------------------------- |
| `standard`   | `webdav`                          |
| `target_url` | `https://conformance.dwk.io/dav/` |
| `target_id`  | `cloudflare` (default)            |

With `target_url` left empty (and on the weekly schedule) the workflow
defaults to this mount. An explicit `target_url` must include the `/dav/`
mount path, not just the domain —
`run-suite.mjs` passes it straight to `litmus` with no per-standard suffix
logic (unlike the ActivityPub path, which appends `/outbox` itself), so a
bare domain 404s on litmus's very first `MKCOL` and the run aborts before
any real group runs.

With the `CONFORMANCE_ADMIN_TOKEN` repo secret set, the job mints, seeds,
and revokes its own credential, so skip Steps 1, 2, and 4. Without it, this
only succeeds if the `WEBDAV_USERNAME`/`WEBDAV_PASSWORD` repo secrets
are already set to the values from Step 1 — the workflow reads them from
secrets, not from dispatch inputs (Basic credentials aren't something you'd
want in a workflow_dispatch form field anyway). Update the secrets before
dispatching if you minted a fresh credential this run.

Record which path was used and the outcome (litmus reports a per-group
pass/fail/skip summary at the end of its run — `basic`, `copymove`, `props`,
`locks`):

| litmus group | Pass/Fail/Skip | Notes                                                                                                                                                                              |
| ------------ | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `basic`      | Fail (15/16)   | Only failure: `mkcol_over_plain` — `MKCOL` on the UTF-8-named plain resource `res-%e2%82%ac` (created by the preceding `put_get_utf8_segment` test) succeeded instead of refusing. |
| `copymove`   | Skip           | Never ran — this packaged litmus binary stops after the first group with any failure, so `basic` failing means `copymove`/`props`/`locks` are still completely unverified.         |
| `props`      | Skip           | Same as above.                                                                                                                                                                     |
| `locks`      | Skip           | Same as above.                                                                                                                                                                     |

Manually reproducing `mkcol_over_plain`'s exact shape via direct `curl` calls (PUT a plain
resource, then `MKCOL` the identical percent-encoded path, both at the mount root and
nested a level deep) correctly returned `405` every time — so the RFC-compliant check
(`packages/webdav/src/webdav.ts`'s `mkcol()`) is doing the right thing for the request
shape tested by hand. Whatever litmus's `neon` HTTP client actually sends across the two
separate test functions (`put_get_utf8_segment` then `mkcol_over_plain`) reusing that
UTF-8 segment differs in some way not yet isolated — likely a percent-encoding
case/normalization mismatch between the two requests — but the debug detail needed to
confirm this (litmus's own `debug.log`) lives only on the ephemeral CI runner and wasn't
captured. All four of the _other_ litmus-driven `basic` bugs found this session
(`mkcol_no_parent`, `put_no_parent`, `mkcol_over_plain`'s general case, `delete_null`) are
confirmed fixed and passing.

- [ ] **Pass** — every group passes (litmus exits `0`)
- [x] **Fail** — which group(s) and why: `basic` fails on `mkcol_over_plain`'s UTF-8-segment
      reuse case (see Notes above); `copymove`/`props`/`locks` never ran as a result.

### Step 4 — Revoke the credential

Always do this after the run, pass or fail — app passwords minted for
testing shouldn't linger:

```bash
curl -sS -X DELETE "https://conformance.dwk.io/dav-credentials?id=<credentialId>" \
  -H "Authorization: Bearer $CONFORMANCE_ADMIN_TOKEN"
```

- [x] **Pass** — credential revoked
- [ ] **Fail** — status/body: **************\_\_\_\_**************

## Result

|                    |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Overall result     | ☐ Passing / ☑ Failing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Run date           | 2026-07-23                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Tester             | Claude (on behalf of David W. Keith)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Invocation path    | ☐ Local / ☑ CI ([run 30052950880](https://github.com/davidwkeith/workers/actions/runs/30052950880))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Notes / follow-ups | This run followed #407 (fixed `mintAppPassword`'s PBKDF2 iteration count exceeding workerd's ceiling, which blocked credential minting entirely) and #409 (fixed four RFC 4918 conformance bugs: `MKCOL`/`PUT`/`COPY`/`MOVE` onto a missing parent silently succeeding instead of `409`, `MKCOL` over a plain resource silently succeeding instead of `405`, `DELETE` of a nonexistent resource silently succeeding instead of `404`). `basic` now passes 15/16 (up from 12/16 pre-#409, and 0/16 pre-#407); the one remaining failure is a narrower UTF-8-segment-reuse edge case in `mkcol_over_plain` — see the Step 3 table. `copymove`/`props`/`locks` are still unrun since litmus stops after the first group with failures. Filed as a residual gap, not a fresh regression — worth its own follow-up increment. |

## Follow-up: 2027-01-01 hosted CI run — fully green (`mountPath`, QA for `webdav` 1.2.0)

The first hosted run after #813, where the `/dav` mount of `conformance.dwk.io`
uses the `mountPath` setting of `createSolidPodWebdav`. Dispatched with
`standard=webdav` on `main` at `be3eb13`, which the push run had already
deployed. All 102 tests passed: `basic` 16/16, `copymove` 13/13, `props` 33/33
and `locks` 40/40, with the two known warnings that the 2026-12-16 entry
explains. The job minted its own password and revoked it.

Not tested: a mount in a real Finder.

|                 |                                                                                           |
| --------------- | ----------------------------------------------------------------------------------------- |
| Overall result  | ☑ Passing                                                                                 |
| Run date        | 2027-01-01                                                                                |
| Tester          | Claude (on behalf of David W. Keith)                                                      |
| Invocation path | ☑ CI ([run 53126214859](https://github.com/davidwkeith/workers/actions/runs/53126214859)) |

`status.json` records this run.

## Follow-up: 2026-12-16 hosted CI run — fully green (per-run credential)

The first run to mint its own app password. #609 (#446) added that to the
`hosted-suite` job, but it needs the `CONFORMANCE_ADMIN_TOKEN` repo secret,
which was still unset for the 2026-12-09 dispatch
([run 48227287601](https://github.com/davidwkeith/workers/actions/runs/48227287601))
and the 2026-12-14 weekly run
([run 49424108098](https://github.com/davidwkeith/workers/actions/runs/49424108098)).
Both logged `CONFORMANCE_ADMIN_TOKEN unset`, fell back to the stored
`WEBDAV_USERNAME`/`WEBDAV_PASSWORD`, which held a revoked password, and
failed at litmus `begin`, as the weekly runs had since 2026-11-02 (seven
Mondays in a row). The mint step passes when it falls back, so check its log
for `Minted app password`. Dispatched with `standard=webdav`,
`target_url=https://conformance.dwk.io/dav/`, on `main` at `668e92b`. The job
did Steps 1, 2, and 4 by itself: `Mint WebDAV app password`, then litmus,
then `Revoke WebDAV app password` all passed.

| litmus group | Result           |
| ------------ | ---------------- |
| `basic`      | **Pass** (16/16) |
| `copymove`   | **Pass** (13/13) |
| `props`      | **Pass** (33/33) |
| `locks`      | **Pass** (40/40) |

litmus 0.17 (Ubuntu package `0.17-1`, from the `Install litmus` step). The
earlier runs in this file used other versions (0.14 for the local runs), so
the group counts differ: `props` 33 and `locks` 40 here, against 30 and 41 on
2026-07-30.

litmus printed two warnings, which it does not count as failures. Both appear
again in the 2026-12-21 run, so they are repeatable:

- `basic` `delete_fragment`: a `DELETE` whose Request-URI has a
  `#fragment` removed the collection. litmus calls this unsafe.
  Expected on `conformance.dwk.io` (#635): workerd strips the fragment
  from `request.url`, so the Worker logs `DELETE …/dav/litmus/frag/` and cannot tell the
  two requests apart. `@dwk/webdav` answers `400` where the fragment does
  arrive, for example on `@dwk/server`.
- `copymove` `move`: could not clean up `/dav/litmus/movecoll`. The next
  group's `begin` deletes the leftover `/litmus/` tree in the same run.

|                 |                                                                                           |
| --------------- | ----------------------------------------------------------------------------------------- |
| Overall result  | ☑ Passing                                                                                 |
| Run date        | 2026-12-16                                                                                |
| Tester          | Claude (on behalf of David W. Keith)                                                      |
| Invocation path | ☑ CI ([run 49703599667](https://github.com/davidwkeith/workers/actions/runs/49703599667)) |

The weekly scheduled run on 2026-12-21
([run 50815125638](https://github.com/davidwkeith/workers/actions/runs/50815125638),
`main` at `911a951`) passed the same way, with the same group counts and its
own minted and revoked password. Every other suite in that run passed too.

## Follow-up: 2026-07-30 hosted CI run — fully green (pre-release QA)

The hosted re-run anticipated by the local run below, executed as release QA
for the `@dwk/webdav`/`@dwk/solid-pod` beta cut. Full Procedure pass: the
`CONFORMANCE_ADMIN_TOKEN` Worker secret was rotated (the previous token was
not on record), a fresh read-write app password minted and stored in the
`WEBDAV_USERNAME`/`WEBDAV_PASSWORD` repo secrets, the pod seeded, and the
`Conformance` workflow dispatched with `standard=webdav`,
`target_url=https://conformance.dwk.io/dav/` (the bare-domain default 404s
on litmus's first `MKCOL` — see Step 3b's note). The credential was revoked
after the run (Step 4).

| litmus group | Result           |
| ------------ | ---------------- |
| `basic`      | **Pass** (16/16) |
| `copymove`   | **Pass** (13/13) |
| `props`      | **Pass** (30/30) |
| `locks`      | **Pass** (41/41) |

|                 |                                                                                           |
| --------------- | ----------------------------------------------------------------------------------------- |
| Overall result  | ☑ Passing                                                                                 |
| Run date        | 2026-07-30                                                                                |
| Tester          | Claude (on behalf of David W. Keith)                                                      |
| Invocation path | ☑ CI ([run 30569154067](https://github.com/davidwkeith/workers/actions/runs/30569154067)) |

`status.json` now records the hosted litmus suite as `passing` with this
run's URL.

## Follow-up: 2026-07-30 local full-group run — fully green (dead-property store)

The spec §4 dead-property decision from the 2026-07-29 run below was resolved
by **implementing the store** (the same litmus-overturns-the-cut path shared
locks and the full `If:` grammar took): `@dwk/webdav` now persists dead
properties in a DO-SQLite `PropertyStore` surfaced through the
`WebdavBackend` seam, with document-order + atomic PROPPATCH, dead props in
named/`allprop`/`propname` PROPFINDs, carry-across-COPY/MOVE, and
drop-on-DELETE from either door. Same environment and per-group invocation as
the 2026-07-29 run (litmus 0.14 from source, target under
`wrangler dev --local-protocol https`). Results:

| litmus group | Result           | Notes                                                             |
| ------------ | ---------------- | ----------------------------------------------------------------- |
| `basic`      | **Pass** (16/16) | No regression.                                                    |
| `copymove`   | **Pass** (13/13) | No regression.                                                    |
| `locks`      | **Pass** (41/41) | No regression.                                                    |
| `props`      | **Pass** (30/30) | Was 22/30; all 8 dead-property failures cleared by the new store. |

`status.json` still records the hosted suite as `failing` — the hosted re-run
(fresh app password via `CONFORMANCE_ADMIN_TOKEN`, `WEBDAV_USERNAME`/
`WEBDAV_PASSWORD` secrets updated, `Conformance` workflow dispatched with
`standard=webdav`, `target_url=https://conformance.dwk.io/dav/`) is the step
that flips it, and is expected fully green once this lands on main and
auto-deploys.

## Follow-up: 2026-07-29 local full-group run (issue #467)

All four groups were run locally — litmus 0.14 built from source with OpenSSL,
against the conformance target under `wrangler dev --local-protocol https`
(the door is HTTPS-only, so plain-HTTP local dev cannot authenticate) — and
each group run **individually** so one failing group could no longer hide the
rest (`scripts/conformance/run-suite.mjs` now does the same in CI). Results:

| litmus group | Result           | Notes                                                                                                                                                           |
| ------------ | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `basic`      | **Pass** (16/16) | `mkcol_over_plain` root-caused for real: neon's `ne_mkcol()` always appends a trailing slash, so the un-slashed-only existence check missed the plain resource. |
| `copymove`   | **Pass** (13/13) | Unblocked by making collection `DELETE` recursive (`Depth: infinity`, RFC 4918 §9.6.1) — every group's `begin` DELETEs the leftover `/litmus/` tree first.      |
| `locks`      | **Pass** (41/41) | Needed the full (bounded) `If:` grammar — tagged lists, multiple OR'd lists, `Not`, `DAV:no-lock`, real 412 evaluation — plus shared write locks.               |
| `props`      | Fail (22/30)     | The 8 failures are all dead-property storage, excluded from v1 by spec §4 — the remaining blocker for a fully green run.                                        |

Corrections to the 2026-07-24 note below: the percent-encoding-case fix
(#421) was real but was **not** `mkcol_over_plain`'s failure — litmus sends
the identical lowercase string in both requests; the trailing slash was the
difference all along. Also, the packaged litmus's stop-at-first-failing-group
behaviour is now bypassed by running groups individually (its `-k` flag keeps
going but then always exits 0, which would lie to CI).

`status.json` still records the hosted suite as `failing` (2026-07-23 run):
the hosted re-run needs a fresh app password minted with
`CONFORMANCE_ADMIN_TOKEN` (operator-held), the `WEBDAV_USERNAME`/
`WEBDAV_PASSWORD` repo secrets updated, and the `Conformance` workflow
dispatched with `standard=webdav`, `target_url=https://conformance.dwk.io/dav/`.
Expected hosted outcome with these fixes: `basic`/`copymove`/`locks` pass,
`props` fails on dead properties only, so litmus stays `failing` until the
spec §4 dead-property decision is revisited (or the exclusion is accepted and
the gate re-scoped).

## Follow-up: 2026-07-24 fix, re-run still needed

The `mkcol_over_plain` failure from the 2026-07-23 run (see **Result** →
Notes above) was root-caused without needing litmus's `debug.log`: `pathOf`
resolved each request's path straight from `URL#pathname`, which passes an
already-percent-encoded triplet through verbatim rather than normalizing its
case. `put_get_utf8_segment` and `mkcol_over_plain` name the same UTF-8
segment but litmus's own request construction gives the two requests
different percent-encoding hex case for it (e.g. `%e2%82%ac` vs
`%E2%82%AC`) — RFC 3986 §2.1 says these are the same octets, but the
backend's exact-string-match lookup didn't treat them that way, so the
`stat()` check in `mkcol()` missed the existing resource and let the
`MKCOL` through instead of 405ing. Fixed by uppercasing every
percent-encoded triplet in `pathOf` before the resolved path is used
anywhere downstream; covered by a new colocated unit test
(`webdav.test.ts`) reproducing the case-mismatch directly. Not yet
re-verified against the hosted target — this doc's **Result** table and
`status.json` stay at `failing`/`pending` until a fresh litmus run
(Step 3) confirms `basic` passes and `copymove`/`props`/`locks` get to run
for the first time.

## Recording the result

Fill in the **Result** table above first — date, tester, and which path was
used — before touching `status.json`. A `"passing"` entry with no
corresponding filled-in run here has no paper trail behind it.

Once every litmus group passes, record it in `conformance/status.json`:

```
packages["@dwk/webdav"].suites["litmus"]
  = { "status": "passing", "report": "<CI run URL or null>", "lastRun": "<ISO-8601 timestamp>" }
```

If any group fails, leave the suite at `"pending"` (or set `"failing"` with
a note in this doc under **Result** → Notes) and file a follow-up issue
referencing this run.

## Troubleshooting

- **CI job fails immediately with "litmus needs Basic credentials"** — the
  `WEBDAV_USERNAME`/`WEBDAV_PASSWORD` repo secrets aren't set, or are stale
  from a revoked credential. Set the `CONFORMANCE_ADMIN_TOKEN` repo secret so
  the job mints its own, or mint a fresh one (Step 1) and update the
  secrets before re-dispatching.
- **The `Mint WebDAV app password` step fails with `401`** — the
  `CONFORMANCE_ADMIN_TOKEN` repo secret does not match the deployed Worker's
  secret (for example, after the Worker secret was rotated). Set both to the
  same value.
- **`PROPFIND` on `/dav/` 404s** — the pod hasn't been seeded yet (Step 2);
  this is expected for an empty deployment from before #806, not a bug.
- **`401` on the mount** — wrong username/secret, or the credential was
  already revoked (Step 4 of a previous run); mint a new one.
- **`423 Locked` on a write that should have succeeded** — confirm you're
  not reusing a lock token from a previous, separately-run litmus session;
  litmus manages its own lock lifecycle within a single run but a stray
  external lock can wedge a resource until it expires or is force-unlocked
  by the owner.
- **Deploy is stale / results don't reflect a recent code change** — the CI
  `hosted-suite` job depends on `deploy-target`, which redeploys
  `packages/conformance-target` from the dispatched ref first; a _local_
  litmus run against `conformance.dwk.io` does not redeploy anything, so
  confirm the last deploy actually included your change (see
  `packages/conformance-target/README.md`'s Deploy section) before trusting
  a local-path failure as new.
- **litmus prints a `Usage: .../litmus/basic [OPTIONS] URL [username
password]` message and every test fails/aborts immediately** — the minted
  secret happens to start with `-` (a plausible outcome of the base64url
  alphabet), and litmus's C-style `getopt` argument parser reads it as an
  unrecognized option flag rather than the positional password argument.
  `run-suite.mjs` now passes `--` before the URL, so this only happens when
  you call `litmus` directly: put `--` before the URL yourself, or mint a
  fresh credential (Step 1). It is not a bug in `@dwk/webdav`.
- **`begin` fails with `Could not create new collection '/dav/litmus/':
405 Method Not Allowed` even though nothing looks wrong** — `begin` DELETEs
  the leftover `/dav/litmus/` (ignoring the status) before its `MKCOL`, and
  since #468 collection `DELETE` is recursive (`Depth: infinity`), so a plain
  leftover tree self-heals. The one thing that still wedges it is a **live
  lock** somewhere inside the leftover tree from an aborted `locks` run — the
  DELETE then 423s and the MKCOL 405s. Wait out the lock timeout (litmus
  requests short ones) or `UNLOCK` it with the token from the aborted run's
  output, then retry.
- **Building litmus from source on macOS** (Homebrew has no litmus formula):
  use [litmus 0.14](https://notroj.github.io/litmus/litmus-0.14.tar.gz), and
  configure with clang-compat flags plus a seeded cache var — the stock
  `SSL_library_init` probe predates OpenSSL 1.1 (the symbol is a macro now)
  even though the bundled neon compiles fine against OpenSSL 3:
  `CFLAGS="-Wno-implicit-function-declaration -Wno-implicit-int -Wno-deprecated-declarations -O2" CPPFLAGS="-I$(brew --prefix openssl@3)/include" LDFLAGS="-L$(brew --prefix openssl@3)/lib" ne_cv_libsfor_SSL_library_init="-lssl" ./configure --with-ssl=openssl`.
  Run each group binary from the source tree (it needs `./htdocs/`), e.g.
  `TESTS=locks ./litmus <url> <user> <pass>`.
- **Running litmus against local dev** — the door is HTTPS-only, so start the
  target with `wrangler dev --local-protocol https` (litmus ignores the
  self-signed cert), create the GC table once in the local D1
  (`wrangler d1 execute dwk-conformance-gc --local --command "<GC_SCHEMA from
@dwk/store gc.ts>"`), and note local workerd crashes if a request body is
  left unread across the DO boundary — the webdav router drains refused
  writes for exactly this reason.

# Releasing

How the `@dwk/*` packages get published to npm. Read this before cutting a
release — the repo is in a **Changesets pre-release ("beta") mode** that changes
the normal flow, and there are a couple of non-obvious npm behaviours documented
at the bottom.

## TL;DR

1. Record changes as you go: `pnpm changeset` (commit the generated `.changeset/*.md`).
2. Version locally: `pnpm changeset version` → commit the bumps + changelogs.
3. Push to `main`.
4. **Dry run** the publish: Actions → **Release** → Run workflow → `dry_run: true`.
5. **Publish**: same workflow with `dry_run: false`.
6. Verify on npm and confirm the git tags landed on origin.

You never run `pnpm release` / `changeset publish` from a laptop — publishing
happens only through the gated **Release** GitHub Actions workflow. The one
exception is the [first release of a new package](#first-release-of-a-new-package).

## Pre-release conformance QA

Before cutting a release that touches an endpoint package, re-run the hosted
conformance suite(s) for any package that changed — not just once ever, but
every time, since these suites exercise the real deployed target and a
regression there won't show up in unit/integration tests. The mechanical
release gate (`pnpm release:gate`) only enforces this for **stable**
(`>=1.0.0`) versions, so today only for the packages of groups 1 and 2. Treat it as
required practice regardless of what the gate currently allows. See [`conformance/README.md`](./conformance/README.md) for
the full suite list and:

- [`conformance/micropub-qa.md`](./conformance/micropub-qa.md) — micropub.rocks
- [`conformance/webmention-qa.md`](./conformance/webmention-qa.md) — webmention.rocks
- [`conformance/webdav-qa.md`](./conformance/webdav-qa.md) — litmus
- [`conformance/pixelfed-qa.md`](./conformance/pixelfed-qa.md) / [`conformance/lemmy-qa.md`](./conformance/lemmy-qa.md) — ActivityPub fediverse interop
- [`conformance/mastodon-client-qa.md`](./conformance/mastodon-client-qa.md) — Mastodon-compatible client API
- [`conformance/atproto-oauth-qa.md`](./conformance/atproto-oauth-qa.md) — sign-in with a real Bluesky account
- [`conformance/standard-site-qa.md`](./conformance/standard-site-qa.md) — Standard.site records with a real site and account
- [`conformance/scale-out-qa.md`](./conformance/scale-out-qa.md) — central
  mode (`@dwk/server`) live verification, if a release touches central
  mode's mechanism; not gated by `status.json` since `@dwk/server` is
  private/unpublished, but central mode stays experimental until this one
  passes

Record each result in `conformance/status.json` per that runbook's last
section before proceeding to the version bump below.

## The setup (what's already wired up)

- **Changesets**, independent semver per package. Config in `.changeset/config.json`
  (`access: public`, `commit: false`, changelog via `scripts/changeset-changelog.mjs`).
- **Pre mode is active.** `.changeset/pre.json` exists and holds only
  `"mode": "pre"` and `"tag": "beta"`. The packages of groups 1 and 2 are
  stable since `1.0.0` (December 2026). The others sit at `1.0.0-beta.N` (each package has
  its own `N`). A newly added package (at `0.0.0`) joins at whatever its first
  changeset implies: `minor` gives `0.1.0-beta.0`, `major` gives `1.0.0-beta.0`.
  Changesets 3 keeps the changesets already applied in this pre-release line
  as files in `.changeset/pre/`, not in `pre.json`. A pending changeset is a
  file directly in `.changeset/`.
  **Dist-tag caveat:** despite the `beta` pre-mode tag, `changeset publish`
  publishes packages that have _never had a stable release_ to the **`latest`**
  dist-tag, not `beta` (see the "Dist-tags" gotcha below). So until a package has
  its `1.0.0`, its `latest` tracks the newest beta and plain `npm i @dwk/<pkg>`
  installs it.
- **Version history: `0.1.0-beta.N`, then `1.0.0-beta.N`.** Until July 2026
  most packages were on `0.1.0-beta.N` (`@dwk/conformance-target` was on
  `0.0.1-beta.N`). PR #463 (2026-07-28) moved all 33 workspace packages to
  the `1.0.0` beta line in one release: `1.0.0-beta.1`, or `1.0.0-beta.2` for
  `@dwk/activitypub`, `@dwk/server` and `@dwk/conformance-target`, which also
  had pending changesets. It used a temporary `fixed` group that it removed
  after versioning, so each package then went back to its own version. The
  older versions of the 31 publishable packages are on npm (`@dwk/server` and
  `@dwk/conformance-target` are private, so theirs never were). The CHANGELOG
  entries for every package (headings and "Updated dependencies" lines) are
  correct history: do not change `0.1.0-beta.N` or `0.0.1-beta.N` entries to
  `1.0.0-beta.N`.
- **Release gate.** `pnpm release:gate` (`scripts/release-gate.mjs`) blocks any
  package at a **stable** version (`major >= 1`, no prerelease tag) whose
  conformance/integration status in `conformance/status.json` isn't `passing` or
  `not-applicable`. Prerelease (`-beta.N`) versions are **exempt**. It also
  skips `"private": true` packages.
- **`pnpm release`** = `release:gate` → `pnpm build` → `changeset publish`.
- **CI publish workflow** `.github/workflows/release.yml`:
  - Manual `workflow_dispatch` only, with a `dry_run` boolean input.
  - The **`pack`** job has read access only. It runs the full CI gate (lint →
    format:check → typecheck → **build → test**) — build precedes test because
    package tests import sibling `@dwk/*` deps through their `exports` map
    (`dist/`). Then `changeset pack` writes a tarball of each package whose
    version is not on npm, and a plan with the dist-tag of each. The summary of
    the run lists them, also in a dry run.
  - The **`publish`** job has the npm identity. It installs nothing and has no
    checkout: it publishes the tarballs with the npm of its Node.
  - The **`tag`** job has write access to the repository, for the git tags and the
    GitHub Release of `@dwk/server`.
  - `publish` runs in the **`npm-publish`** GitHub Environment, which holds any
    protection rules (required reviewers, allowed branches). The environment
    is gated to the `main` branch.
  - Authenticates to npm via **Trusted Publishing (OIDC)** — no stored npm
    token. `permissions: id-token: write` lets `publish` mint a short-lived
    OIDC token that npm exchanges for a publish credential, scoped to this
    exact repo + workflow file + environment. This also satisfies
    **provenance** (`--provenance`) for a public repo.
    After publishing, `tag` tags origin by re-deriving `name@version` tags from
    each non-private `package.json` and pushing.
- **`@dwk/server` is `"private": true`** — the Node/Express self-hosting host
  ships only as a Docker image and is never published to npm.
  `privatePackages.version` in `.changeset/config.json` lets Changesets bump
  it (the Changesets 3 default skips private packages). With a new version, the
  Release workflow makes a GitHub Release. That release does not start
  `docker.yml`, because events from `GITHUB_TOKEN` start no other workflow. So
  then push the image by hand (step 5 of the routine path).

### Prerequisites (one-time)

- **npm Trusted Publisher**, configured individually for **every**
  publishable `@dwk/*` package (npm has no bulk/org-wide setting — one
  config per package, and a package can only have one Trusted Publisher at a
  time). On each package's npmjs.com page → Settings → Trusted Publisher →
  GitHub Actions:
  - Org/user: `davidwkeith`, repo: `workers`
  - Workflow filename: `release.yml` (filename only, not the full path)
  - Environment: `npm-publish`
  - Allowed actions: `npm publish`
  - Requires npm CLI `>= 11.5.1` and Node `>= 22.14.0` in the publishing
    environment; `release.yml` uses Node 24 and checks the version of npm.
  - Once verified working, retire the fallback path per package: Settings →
    Publishing access → "Require two-factor authentication and disallow
    tokens". This is also the mechanism npm is phasing out — see
    [the GitHub changelog post on the GAT bypass-2FA deprecation](https://github.blog/changelog/2026-07-08-npm-install-time-security-and-gat-bypass2fa-deprecation/):
    2FA-bypass tokens lose account/access-management ability in early August
    2026, and lose the ability to publish directly at all in January 2027.
- The `npm-publish` environment must allow the `main` branch (so a
  `workflow_dispatch` from `main` isn't rejected).

## Cutting a beta release (the routine path)

1. **Record changesets** for the work (if not already done):

   ```bash
   pnpm changeset          # pick affected packages + bump type; commit the .md
   ```

2. **Apply versions locally.** In pre mode this bumps each affected package
   from `1.0.0-beta.N` to `1.0.0-beta.(N+1)`, writes its CHANGELOG entry, and
   moves each applied changeset file from `.changeset/` into `.changeset/pre/`.
   `pre.json` does not change. Packages that depend on a bumped package also
   get a bump and an "Updated dependencies" entry
   (`updateInternalDependencies: patch`). With no pending changesets, it
   changes nothing:

   ```bash
   pnpm changeset version
   git add -A && git commit -m "chore(release): version packages"
   git push origin main      # or via PR
   ```

3. **Dry run the workflow** (build + full gate, no publish):

   ```bash
   gh workflow run release.yml -f dry_run=true --ref main
   gh run watch "$(gh run list --workflow=release.yml --limit 1 --json databaseId --jq '.[0].databaseId')" --exit-status
   ```

   Expect a green **pack** job, with **publish** and **tag** _skipped_. The summary
   of the run lists the versions and dist-tags that a real run would publish.

4. **Publish for real:**

   ```bash
   gh workflow run release.yml -f dry_run=false --ref main
   ```

   Watch it; the same two jobs now _run_. **publish** publishes each package
   whose local version isn't yet on npm (to the `latest` dist-tag while no stable
   release exists — see the dist-tag caveat above).

5. **Push the self-host image**, only if `@dwk/server` has a new version. Build it
   from the tag of its GitHub Release, so that the image and the release have the
   same source:

   ```bash
   gh workflow run docker.yml -f push=true --ref "dwk-server-v<version>"
   ```

   The workflow starts the image and checks its answers before and after the push.

6. **Verify** (see below).

## First release of a new package

The Release workflow cannot make a new package on npm: it has no token, and a
Trusted Publisher is a setting of a package that exists. So the first version, and
only that one, goes out by hand:

1. Merge the version bump (steps 1 and 2 above). Check that `package.json` has
   the new version, `1.0.0-beta.0`. **Never publish the `0.0.0` of a new package.**
   That gave `@dwk/mcp` a `latest` that stayed on a broken version (see
   [Gotchas](#gotchas-learned-the-hard-way)).
2. Do this **before** you start the Release workflow, on a clean `main`. The
   `@dwk/*` dependencies of the package must be on npm already. Use `pnpm`, not
   `npm`, because `pnpm` writes real versions in place of `workspace:*`:

   ```bash
   npm login                       # interactive, with 2FA
   pnpm install --frozen-lockfile && pnpm build
   pnpm --filter @dwk/<pkg> publish --access public --tag latest
   ```

   `latest` is the tag that the workflow uses for a package with no stable release.

   If the new package needs a version of another `@dwk/*` package that is not on npm
   yet, publish that one by hand too, first and in the same way. Otherwise nobody
   can install the new package until the workflow has published the other one.
   Do not publish a placeholder such as `0.0.0-stage`: see
   [Gotchas](#gotchas-learned-the-hard-way).

3. Add the Trusted Publisher (see [Prerequisites](#prerequisites-one-time)) when the
   next release is near. npm
   [removes one](https://docs.npmjs.com/trusted-publishers) that has no publish in
   its first two days.
4. Run the Release workflow for the other packages. It skips the versions that are on
   npm, and adds their git tags.

## Cutting a stable release (exiting beta)

Packages go stable in **groups**, so that a slow package does not hold back the
others. `scripts/release-group.mjs` has the groups. A package can only depend on
its own group or an earlier one.

`changeset pre exit` moves every package to its stable version, so the packages
outside the group must be ignored. Changesets refuses a changeset that names
both an ignored package and one that is not, and `.changeset/pre/` has some. The
script splits those first.

> Groups 1 and 2 went out this way in December 2026, with Changesets 3.2.0.
>
> Use a full clone. In a shallow one, `changeset version` does not finish:
> `git fetch --unshallow` corrects that.

1. Publish a beta of everything that is pending (the routine path above). Between
   steps 4 and 7 no other release can go out.
2. Check the group. This applies the release gate to it at `1.0.0` and looks for
   dependencies outside the group:

   ```bash
   node scripts/release-group.mjs 1
   ```

3. Split the changesets, and commit the result. The command then prints the two
   commands for step 4, with the packages to ignore:

   ```bash
   node scripts/release-group.mjs 1 --write
   git add .changeset && git commit -m "chore(release): split changesets for group 1"
   ```

4. Exit pre mode and version, with the commands from step 3. Then check the diff:
   each package of the group is at `1.0.0`, a package of an earlier group changed
   only if it had a fix (`1.0.1`), no other version changed, `pre.json`
   is gone, and `.changeset/pre/` still has the changesets of the other packages.

   ```bash
   pnpm changeset pre exit
   pnpm changeset version --ignore @dwk/activitypub …   # the full list from step 3
   git add -A && git commit -m "chore(release): 1.0.0 for group 1"
   ```

   A squash merge removes the commit of step 3, so
   `scripts/changeset-changelog.mjs` cites the commit of the original changeset in
   the changelogs.

5. Merge to `main`, dry run, then publish, exactly as above. Outside pre mode
   `changeset publish` uses the **`latest`** dist-tag, and `release:gate` fails
   the run if a stable package is non-conformant.
6. Verify the publish.
7. Go back to pre mode, so that the other packages continue their beta line:

   ```bash
   pnpm changeset pre enter beta
   git add -A && git commit -m "chore(release): continue the beta line"
   ```

**A fix for a package that is already stable** takes the same steps, and gives
`1.0.1`. If a routine beta release contains the fix, the package goes to
`1.0.1-beta.0` on the `beta` dist-tag, and `latest` stays at `1.0.0` until the
next group release.

When no package is left on the beta line, do not enter pre mode again. A plain
`pnpm changeset version` then gives stable versions.

## Verifying a publish

```bash
# Each package on the expected dist-tag (registry is authoritative):
for p in dpop rdf log store wac solid-pod solid-oidc activitypub micropub \
         microsub indieauth webmention websub webfinger host-meta webauthn \
         vc ldn oauth http-signatures remotestorage atproto-pds atproto-oauth calendar \
         webdav esi safe-fetch mcp mastodon-api mf2 cf-shims deno-host \
         standard-site; do
  printf '%-22s beta=%s latest=%s\n' "@dwk/$p" \
    "$(npm view @dwk/$p dist-tags.beta 2>/dev/null)" \
    "$(npm view @dwk/$p dist-tags.latest 2>/dev/null)"
done

# @dwk/server must NOT exist (private):
npm view @dwk/server version            # expect E404

# Git tags reached origin:
git ls-remote --tags origin | grep -c '@dwk'   # >= 31, one per publishable package per release
```

For a package with no stable release, the meaningful tag is **`latest`** — it
should equal the version you just released (`beta` stays pinned at
`0.1.0-beta.0` and is not advanced; see the dist-tag gotcha). If `npm view` 404s or shows the old version for a package you
_just_ published, give it a minute — registry GET-propagation lags. Confirm the
run's **Publish to npm** step has the line `+ @dwk/<pkg>@<version>`, and check the
published **version list** (`npm view @dwk/<pkg> versions`) which updates before
the dist-tag pointer does.

## Gotchas (learned the hard way)

- **Registry GET-propagation can lag several minutes.** Immediately after a
  successful publish, `npm view` / a direct `curl https://registry.npmjs.org/...`
  may 404 for minutes even though the publish succeeded. Sanity-check your read
  path against a known-public package (e.g. `@types/node` → 200) before
  concluding a publish failed. Trust the `+ @dwk/<pkg>@<version>` line of the
  workflow first.
- **Dist-tags: betas land on `latest`, not `beta`.** In pre mode, `changeset
publish` sends packages that have _never had a stable release_ to the `latest`
  dist-tag (it only uses the pre-mode `beta` tag for packages that already have a
  normal release). So a package that is not stable yet publishes its betas to
  `latest`, and its `beta` tag stays frozen at `0.1.0-beta.0` (a leftover from
  the first publish). **Net effect before its `1.0.0`:** the install channel is plain
  `npm i @dwk/<pkg>` (→ newest beta); `@dwk/<pkg>@beta` is stale — don't advertise
  it. At `1.0.0`, `latest` moves to the stable version, and later betas of that
  package go to `beta`. We deliberately do **not** maintain the `beta` tag in
  the meantime.
- **`@dwk/mcp`'s stale `latest` (resolved, 2026-07-28).** The partial publish
  repaired in PR #321 (see "Recovering from a bad publish" above) left `0.0.0`
  on npm; a later good publish landed on `beta` instead of `latest`, because by
  then the package _did_ have a prior release for `changeset publish` to treat
  as stable, so `npm i @dwk/mcp` kept installing the broken `0.0.0`. Fixed with
  a one-off dist-tag move (a registry operation, not a repo change — needs an
  **interactive, 2FA-backed** `npm login`, not a bypass-2FA token, see the
  Trusted Publishing prerequisite above):

  ```sh
  npm dist-tag add @dwk/mcp@<latest-published-version> latest
  npm view @dwk/mcp dist-tags     # expect latest === <latest-published-version>
  ```

  Verify this whenever a package's first real publish followed a bad one;
  every other `@dwk` package's `latest` matches its local version today.

- **`@dwk/atproto-oauth` betas go to `beta`, not to `latest`.** Its first publish
  left the placeholder `0.0.0-stage` on npm. Changesets sends a beta to `latest`
  only if every version on npm is a `beta` one, so it uses `beta` for this package.
  Until its `1.0.0`, move the tag after each release that has it (interactive
  `npm login`, as above):

  ```sh
  npm dist-tag add @dwk/atproto-oauth@<version> latest
  ```

- **The workflow makes the git tags itself.** The tags of `changeset publish` did
  not survive to the next step (`git push origin --tags` → "Everything
  up-to-date"), so the `tag` job **re-derives** `name@version` tags from each
  non-private `package.json` and pushes those. If a release's tags ever go missing, recreate
  them at the publish commit and push:
  `git tag "@dwk/<pkg>@<version>" <sha> && git push origin "refs/tags/@dwk/*"`.
- **A release is a no-op for already-published versions**, in the workflow and with
  `changeset publish`. Re-running a publish without bumping versions publishes nothing and still exits 0. Bump
  versions (`changeset version`) first.
- **Build before test.** Any CI step that runs the test suite must build first;
  vitest resolves sibling `@dwk/*` deps through their `dist/` `exports`.

## Recovering from a bad publish / inconsistent pre-release state

If a package's `package.json` version and the applied changesets disagree — e.g.
a package sits at `0.0.0` (a bad/partial publish) while one of its changesets is
already in `.changeset/pre/` (applied) but the version was never bumped — do
**not** just run `changeset version` to fix it: in pre mode
that consumes _every_ pending changeset across the whole workspace (bumping many
unrelated packages) and still skips the already-applied changeset, silently
losing its changelog entry. Instead reconstruct the intended end-state by hand
for that one package (this is what PR #321 did for `@dwk/mcp`, when the
older Changesets layout still listed `initialVersions` and the applied
`changesets` in `pre.json`):

1. Identify **only** the changesets that bump the affected package — grep the
   frontmatter, since an `mcp-*`-named changeset may actually bump a different
   package (e.g. the endpoint packages that contribute tools).
2. Set `package.json` `version` to what those changesets imply: apply the
   highest bump type to the last stable version (e.g. `0.0.0` + `minor` →
   `0.1.0-beta.0`, `0.0.0` + `major` → `1.0.0-beta.0`); each later prerelease
   of the same version adds 1 to `N`.
3. Move any of that package's not-yet-applied changesets from `.changeset/`
   into `.changeset/pre/` (`git mv`), so all of them are marked consumed into
   that version. Do not edit `pre.json`; it holds only `mode` and `tag`.
4. Write/extend the package's `CHANGELOG.md` with the new version's entry,
   copying the changeset bodies verbatim and prefixing each bullet with the short
   hash of the commit that added the changeset
   (`git log --diff-filter=A --format=%h -- .changeset/<name>.md | tail -1`), so
   it matches the auto-generated sibling format.
5. Verify with `pnpm exec changeset status` (the repaired package must show **no**
   pending bump), then `pnpm release:gate` and `pnpm catalog:check`.

Note: an already-published bad version (e.g. `0.0.0` on npm) can't be
unpublished; this repairs the repo state so the _next_ publish is correct and
dependents re-pin to the good version.

## Related

- `CLAUDE.md` → "Conformance & release gate" and the commands table.
- `spec/conformance-and-testing.md` — the conformance bar for stable releases.
- `.github/workflows/release.yml` — the publish workflow.
- `.github/workflows/conformance.yml` — release-gate + integration on every PR;
  hosted suites on schedule/dispatch.

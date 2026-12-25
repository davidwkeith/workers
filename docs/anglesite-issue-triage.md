# Anglesite issue triage

Anglesite sites can opt in to reporting production errors from the `@dwk/*`
packages they run. The design and privacy rules are in
[Anglesite/Anglesite#2095](https://github.com/Anglesite/Anglesite/issues/2095),
with the full spec in the Anglesite repo at
`docs/superpowers/specs/2026-09-30-worker-issues-autofix-design.md`. This repo
receives the result: attributed, redacted issues, and an agent that triages
them. Tracking issue: [#529](https://github.com/davidwkeith/workers/issues/529).

## What arrives

A relay at `issues.anglesite.dwk.io` receives
[Workers Issues](https://developers.cloudflare.com/workers/observability/issues/)
webhooks from registered sites. It files an issue here only when the innermost
in-app stack frame is in a `@dwk/*` package and no site-owner code called into
it.

Each issue carries:

- the exception class (for example `TypeError`)
- stack frames from `@dwk/*` and the Anglesite template, as path, line and
  column only
- the occurrence count on the reporting site, plus first-seen and last-seen
  times
- the catalog commit the site was built from
- a hidden `anglesite-issues fingerprint=…` marker, which the relay uses to
  de-duplicate across sites

Issues never contain the error message, request data, logs, span attributes,
the site's address or its Cloudflare account.

The relay creates each issue and its labels (`source:anglesite-issues`,
`pkg:<name>`) in a single API call. For an issue that is already open, it adds
at most one "reported again" comment a day.

Volume is capped at the relay, not here. Each site has a daily delivery limit,
there is a global daily limit on new issues, and errors are de-duplicated
across sites. Each run of the workflow is limited to 80 agent turns and 45
minutes.

## How the workflow is built

[`.github/workflows/anglesite-issue-triage.yml`](../.github/workflows/anglesite-issue-triage.yml)
has two jobs. The agent reads untrusted input, so it never holds a write token,
and every limit on what it can change is enforced mechanically rather than by
the prompt.

### `triage`

This job has a read-only `GITHUB_TOKEN` and no GitHub access for the agent.

1. **Provenance check.** The issue must have been opened by
   `${ANGLESITE_ISSUES_BOT}[bot]` and carry `source:anglesite-issues`. This
   applies to manual runs too. Without it, the job fails.
2. **Duplicate check.** For event-driven runs, an issue that already has
   `agent:triaged` is skipped, so the `opened` and `labeled` events from one
   issue cause a single run.
3. **Hand-off.** The issue is written to `.agent/issue.json` for the agent, with
   only the comments of the relay and of people with write access to this repo.
4. **Agent run.**
   [`anthropics/claude-code-action`](https://github.com/anthropics/claude-code-action)
   runs with an exact tool allowlist. It can use file tools, specific `pnpm`
   gate commands (`build`, `lint`, `format`, `format:check`, `typecheck`,
   `test`, `test --project …`) and read-only `git`. It has no `push`, `gh`,
   `dlx` or `exec`. The agent reproduces the error with a failing colocated
   test, may fix it, and writes `.agent/result.json`.
5. **Staging.** Only `packages/*/src/` files, `.changeset/*.md` files and the
   result are copied out, with `rsync --no-links` and no `git`. Symlinks, and
   anything the agent wrote into `.git/` such as hooks or config, never leave
   the job. The agent ran code in this job, so `publish` checks all of it again.

The job stores nothing in the Actions cache, because other workflows on `main`
restore from it.

### `publish`

This job has a write token and no agent. It starts from a clean checkout of
`main` and lists the staged files that differ from it, without a copy into the
checkout. Then [`scripts/anglesite-triage.mjs`](../scripts/anglesite-triage.mjs)
decides what may be published; it is unit-tested by `pnpm test:triage` in CI.
The job copies the listed files only after that decision, and runs none of them.

- **A fix** is published only if every changed path is under
  `packages/<the package>/src/` or is a new `.changeset/*.md`. It must also
  include both a source change and a changeset, and have a title of the form
  `fix(<package>): …`. Anything else becomes an `agent:needs-human` comment that
  lists the rejected paths.
- **How a fix is published.** Fixed commands commit as `github-actions[bot]`,
  force-push only `agent/anglesite-issue-<N>`, and open the PR with `Fixes #N`.
  A PR opened with `GITHUB_TOKEN` doesn't start workflows, so the job then
  dispatches `ci.yml` on that branch.
- **Comments and labels.** The job comments on the issue (with @-mentions
  neutralized) and adds `agent:triaged`, plus `agent:needs-human` when needed.

## What you see on an issue

| Outcome       | Comment                                                                    | Labels                               |
| ------------- | -------------------------------------------------------------------------- | ------------------------------------ |
| Fix proposed  | Links the `agent/anglesite-issue-<N>` PR, with `fix(<name>): …` and a test | `agent:triaged`                      |
| Already fixed | Names the commit after the site's catalog commit                           | `agent:triaged`                      |
| Configuration | Explains why, and recommends closing with `config`                         | `agent:triaged`                      |
| Needs a human | Diagnosis, or why a proposed fix was rejected                              | `agent:triaged`, `agent:needs-human` |

What to do with each:

| To                                          | Do                                                                                         |
| ------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Ship a fix                                  | Review and merge the agent's PR. `Fixes #N` closes the issue.                              |
| Stop reports for a site-configuration error | Close the issue with the `config` label. The relay stops filing that fingerprint for good. |
| Handle a real bug the agent couldn't fix    | Keep `agent:needs-human` and fix it by hand.                                               |
| Re-run triage after adding context          | **Actions ▸ Anglesite issue triage ▸ Run workflow**, then enter the issue number.          |

If a fixed error happens again after its issue closed, the relay opens a new
issue that links back as a regression.

## Setup (one time)

1. **Install the relay's GitHub App** on this repo with Issues read and write
   permission only. The Anglesite spec, ▸ "Deploying the relay", covers creating
   it.
2. **Set the repository variable** `ANGLESITE_ISSUES_BOT` to that App's slug,
   without the `[bot]` suffix. While it's unset, the workflow never runs.
3. **Add exactly one secret:** `CLAUDE_CODE_OAUTH_TOKEN` (from
   `claude setup-token`) or `ANTHROPIC_API_KEY`.
4. **Create the labels** `source:anglesite-issues`, `agent:triaged`,
   `agent:needs-human` and `config`. The relay creates `pkg:<name>` labels as
   needed.
5. **Let Actions open PRs.** Turn on **Settings ▸ Actions ▸ General ▸ Allow
   GitHub Actions to create and approve pull requests**, so the publish job can
   open the fix PR with `GITHUB_TOKEN`. It never approves or merges anything.
6. **Keep `main` protected.** Require pull requests, so that nothing, including
   `GITHUB_TOKEN`, can push to it directly. The publish job only ever pushes
   `agent/anglesite-issue-*` branches, but branch protection is the backstop.
   `CODEOWNERS` already assigns everything, `.github/` included, to the
   maintainer.

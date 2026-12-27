# Security Policy

## Reporting a vulnerability

Please **do not** open a public issue for security vulnerabilities. Instead,
use [GitHub private vulnerability reporting](https://github.com/davidwkeith/workers/security/advisories/new)
to report it privately. Include:

- The package(s) and version(s) affected (this is a monorepo of independently
  versioned `@dwk/*` packages — see [`RELEASING.md`](../RELEASING.md)).
- Reproduction steps or a proof of concept.
- The potential impact as you understand it.

You should receive an acknowledgement within a few days. We'll work with you
to understand and address the issue before any public disclosure.

## Supported versions

Only the newest version of each `@dwk/*` package gets security fixes, and that is
the version on the `latest` dist-tag. There are no older maintained release
lines.

- **A stable package** (`1.0.0` or later) gets the fix in a stable release, for
  example `1.0.1`.
- **A package on `1.0.0-beta.N`** gets the fix in its next beta.

[`scripts/release-group.mjs`](../scripts/release-group.mjs) lists the groups in
which packages go stable. Groups 1 and 2 are stable.

## Scope

This project ships as source packages that end users deploy to their **own**
Cloudflare account — there is no hosted service operated by this project to
report infrastructure issues against. Vulnerability reports should concern the
code in this repository (e.g. authz bypass, injection, SSRF, token handling)
rather than a deployed instance you don't control.

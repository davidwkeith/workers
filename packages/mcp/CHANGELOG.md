# @dwk/mcp

## 1.0.2

### Patch Changes

- Updated dependencies [8303f1f]
  - @dwk/safe-fetch@1.2.0

## 1.0.1

### Patch Changes

- f1fbc2a: Each endpoint has a limit on the size of a JSON or form body: 64 KiB for the IndieAuth, OAuth, WebSub and Webmention forms, 256 KiB for Microsub, 1 MiB for the Mastodon API (a form with pictures has its own limit, as before), and 2 MiB for MCP and Micropub (`maxMediaBytes` for a multipart body, as before). A larger body gets the answer of a body that cannot be parsed. MCP reads the body after the token check. `@dwk/safe-fetch` exports `limitRequestBody(request, maxBytes)` for this.
- Updated dependencies [f1fbc2a]
  - @dwk/safe-fetch@1.1.0

## 1.0.0

### Minor Changes

- f39ebfd: Add the MCP auth bridge (#240): `createDpopBearerAuthenticator` builds the
  `authenticate(request)` hook `createMcp` accepts, wiring bearer +
  **DPoP-bound** access tokens per spec/packages/mcp.md. It never verifies a
  token's signature or looks it up itself — the composing package supplies a
  `TokenIntrospector` closure (e.g. `@dwk/indieauth`'s `verifyAccessToken`, or a
  remote RFC 7662 call) — but it does complete the DPoP proof-of-possession
  binding via `@dwk/dpop` and record the proof `jti` in a caller-supplied
  strongly-consistent `DpopReplayStore` (never KV), rejecting a replayed proof.

  Also adds `buildProtectedResourceMetadata` (RFC 9728), and
  `McpHandlerConfig.protectedResourceMetadataUrl` so a `401` carries a
  `WWW-Authenticate: Bearer resource_metadata="…"` challenge pointing an MCP
  client at the authorization server. `McpAuthContext` gains an optional
  `subject` field, surfaced from the introspected token.

  `@dwk/mcp` now depends on `@dwk/dpop` (both cross-standard libs, so this does
  not leak cohort-standard knowledge into the package). The endpoint packages'
  tool contributions remain the last increment tracked in #240.

- e1120e8: Add `@dwk/mcp` — a [Model Context Protocol](https://modelcontextprotocol.io/specification)
  server core, so an AI agent authorized by the owner can operate the composed
  Worker on their behalf (publish via Micropub, read the Microsub timeline, list
  received Webmentions, and eventually read/write the pod). Prompted by a review
  of Cloudflare's [agentic-inbox](https://github.com/cloudflare/agentic-inbox);
  this cohort's version fixes its single-trust-boundary weak point with
  per-tool scope checks instead.

  This first beta ships the **protocol core** (dependency-free, no
  `@modelcontextprotocol/sdk`), all unit-tested under Node:

  - **`createMcp(config)`** — the Streamable HTTP request handler for a
    **tools-only v1** subset: `initialize` (protocol-version negotiation),
    `ping`, `tools/list`, `tools/call`, JSON-RPC 2.0 batch + notification
    handling, and JSON-RPC error mapping. `GET`/`DELETE` are `405` — this v1 is
    stateless, one `POST` at a time, no `Mcp-Session-Id`/SSE resumability.
  - **Per-tool least-privilege scopes** — every `ToolDefinition` carries a
    `requiredScope`; `tools/call` checks it against the caller's granted scopes
    via a pluggable `authenticate(request)` hook, never a single perimeter
    check.

  The auth bridge (real DPoP/OAuth token validation feeding `authenticate`, via
  `@dwk/dpop`/`@dwk/oauth`/`@dwk/indieauth`) and the endpoint packages' tool
  contributions (`@dwk/micropub`, `@dwk/microsub`, `@dwk/webmention` first) are
  the remaining increments — see `spec/packages/mcp.md` for the load-bearing
  decisions. Tracked in #240.

### Patch Changes

- 4cd36af: Add a `bugs` field to every publishable package manifest, so the npm package
  page links to the repository issue tracker instead of omitting the "report
  issues" link entirely. Metadata only — no runtime or API change.
- Updated dependencies [dc59912]
- Updated dependencies [cdda653]
- Updated dependencies [171749e]
- Updated dependencies [28a1693]
- Updated dependencies [6d14fc3]
- Updated dependencies [65cab2c]
- Updated dependencies [25d9cec]
- Updated dependencies [4cd36af]
- Updated dependencies [ac90fce]
  - @dwk/dpop@1.0.0

## 1.0.0-beta.1

### Major Changes

- Synchronized `v1.0.0-beta.1` release: every package in the workspace is bumped
  to the same version for this coordinated beta milestone. After this release,
  `.changeset/config.json`'s `fixed` group is removed so packages resume
  independent versioning and drift apart again.

### Patch Changes

- Updated dependencies
  - @dwk/dpop@1.0.0-beta.1

## 0.1.0-beta.1

### Patch Changes

- 4cd36af: Add a `bugs` field to every publishable package manifest, so the npm package
  page links to the repository issue tracker instead of omitting the "report
  issues" link entirely. Metadata only — no runtime or API change.
- Updated dependencies [dc59912]
- Updated dependencies [4cd36af]
  - @dwk/dpop@0.1.0-beta.4

## 0.1.0-beta.0

### Minor Changes

- e1120e8: Add `@dwk/mcp` — a [Model Context Protocol](https://modelcontextprotocol.io/specification)
  server core, so an AI agent authorized by the owner can operate the composed
  Worker on their behalf (publish via Micropub, read the Microsub timeline, list
  received Webmentions, and eventually read/write the pod). Prompted by a review
  of Cloudflare's [agentic-inbox](https://github.com/cloudflare/agentic-inbox);
  this cohort's version fixes its single-trust-boundary weak point with
  per-tool scope checks instead.

  This first beta ships the **protocol core** (dependency-free, no
  `@modelcontextprotocol/sdk`), all unit-tested under Node:
  - **`createMcp(config)`** — the Streamable HTTP request handler for a
    **tools-only v1** subset: `initialize` (protocol-version negotiation),
    `ping`, `tools/list`, `tools/call`, JSON-RPC 2.0 batch + notification
    handling, and JSON-RPC error mapping. `GET`/`DELETE` are `405` — this v1 is
    stateless, one `POST` at a time, no `Mcp-Session-Id`/SSE resumability.
  - **Per-tool least-privilege scopes** — every `ToolDefinition` carries a
    `requiredScope`; `tools/call` checks it against the caller's granted scopes
    via a pluggable `authenticate(request)` hook, never a single perimeter
    check.

  Tracked in #240.

- f39ebfd: Add the MCP auth bridge (#240): `createDpopBearerAuthenticator` builds the
  `authenticate(request)` hook `createMcp` accepts, wiring bearer +
  **DPoP-bound** access tokens per spec/packages/mcp.md. It never verifies a
  token's signature or looks it up itself — the composing package supplies a
  `TokenIntrospector` closure (e.g. `@dwk/indieauth`'s `verifyAccessToken`, or a
  remote RFC 7662 call) — but it does complete the DPoP proof-of-possession
  binding via `@dwk/dpop` and record the proof `jti` in a caller-supplied
  strongly-consistent `DpopReplayStore` (never KV), rejecting a replayed proof.

  Also adds `buildProtectedResourceMetadata` (RFC 9728), and
  `McpHandlerConfig.protectedResourceMetadataUrl` so a `401` carries a
  `WWW-Authenticate: Bearer resource_metadata="…"` challenge pointing an MCP
  client at the authorization server. `McpAuthContext` gains an optional
  `subject` field, surfaced from the introspected token.

  `@dwk/mcp` now depends on `@dwk/dpop` (both cross-standard libs, so this does
  not leak cohort-standard knowledge into the package).

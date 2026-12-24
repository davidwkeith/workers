---
"@dwk/calendar": patch
"@dwk/cf-shims": patch
"@dwk/dpop": patch
"@dwk/esi": patch
"@dwk/host-meta": patch
"@dwk/http-signatures": patch
"@dwk/indieauth": patch
"@dwk/log": patch
"@dwk/mcp": patch
"@dwk/mf2": patch
"@dwk/microsub": patch
"@dwk/oauth": patch
"@dwk/rdf": patch
"@dwk/safe-fetch": patch
"@dwk/solid-oidc": patch
"@dwk/store": patch
"@dwk/wac": patch
"@dwk/webdav": patch
"@dwk/webfinger": patch
"@dwk/webmention": patch
---

Add a `bugs` field to every publishable package manifest, so the npm package
page links to the repository issue tracker instead of omitting the "report
issues" link entirely. Metadata only — no runtime or API change.

---
"@dwk/activitypub": patch
"@dwk/atproto-pds": patch
"@dwk/deno-host": patch
"@dwk/ldn": patch
"@dwk/mastodon-api": patch
"@dwk/micropub": patch
"@dwk/remotestorage": patch
"@dwk/solid-pod": patch
"@dwk/vc": patch
"@dwk/webauthn": patch
"@dwk/websub": patch
---

Add a `bugs` field to every publishable package manifest, so the npm package
page links to the repository issue tracker instead of omitting the "report
issues" link entirely. Metadata only — no runtime or API change.

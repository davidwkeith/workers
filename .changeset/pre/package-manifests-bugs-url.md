---
"@dwk/activitypub": patch
"@dwk/atproto-pds": patch
"@dwk/deno-host": patch
"@dwk/mastodon-api": patch
"@dwk/micropub": patch
"@dwk/solid-pod": patch
---

Add a `bugs` field to every publishable package manifest, so the npm package
page links to the repository issue tracker instead of omitting the "report
issues" link entirely. Metadata only — no runtime or API change.

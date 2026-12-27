---
"@dwk/ldn": patch
"@dwk/remotestorage": patch
"@dwk/vc": patch
"@dwk/webauthn": patch
"@dwk/websub": patch
---

Add a `bugs` field to every publishable package manifest, so the npm package
page links to the repository issue tracker instead of omitting the "report
issues" link entirely. Metadata only — no runtime or API change.

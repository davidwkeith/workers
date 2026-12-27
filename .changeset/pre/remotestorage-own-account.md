---
"@dwk/remotestorage": major
---

**Breaking:** a token opens only its own account: its subject must be the account name. If your issuer names its users in another way, set the new `authorizeAccount` option, or each request with a token gets `403`. A document is also served with `Content-Security-Policy: sandbox`, so an HTML or SVG document cannot run scripts on the storage origin.

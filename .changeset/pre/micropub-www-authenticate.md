---
"@dwk/micropub": patch
---

Send a `WWW-Authenticate` challenge on every 401 (RFC 6750 §3, RFC 9449 §7.1): the `DPoP` or `Bearer` scheme the token needs, with `error` and, for `insufficient_scope`, the accepted `scope`, so clients can tell a bad token from one lacking scope. The header is CORS-exposed.

---
"@dwk/solid-oidc": patch
---

Accept a bare-origin `redirect_uri` at the token endpoint. `/authorize` stores the code's redirect in its WHATWG URL serialization (`https://app.example` becomes `https://app.example/`), but `/token` compared the raw form value, so a client that sent the same bare origin at both endpoints (for example Penny) got `invalid_grant`. The token request's `redirect_uri` is now serialized the same way before the comparison; a value that does not parse never matches.

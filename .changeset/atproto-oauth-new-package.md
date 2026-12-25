---
"@dwk/atproto-oauth": minor
---

New package: sign-in for a site's visitors with an Atmosphere (Bluesky) handle. `createAtprotoOauth` is an AT Protocol OAuth client (PAR, PKCE, DPoP, handle and DID resolution) that proves that a visitor controls an account. It keeps no access to that account, and makes its own session in D1 (`AUTH_DB`). `createAtprotoSessionReader` tells other handlers in the Worker who the visitor is.

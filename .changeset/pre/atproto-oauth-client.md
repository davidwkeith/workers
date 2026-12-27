---
"@dwk/atproto-oauth": minor
---

New entry point `@dwk/atproto-oauth/client`: the protocol steps of the AT Protocol OAuth profile, for a package that is an OAuth client of its own. New there: confidential clients (`private_key_jwt`), refresh tokens, and DPoP proofs for requests with an access token. The sign-in for visitors does not change: it still asks for no access and keeps no token.

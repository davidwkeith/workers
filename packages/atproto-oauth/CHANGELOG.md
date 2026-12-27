# @dwk/atproto-oauth

## 1.0.0-beta.1

### Minor Changes

- a242d9a: New entry point `@dwk/atproto-oauth/client`: the protocol steps of the AT Protocol OAuth profile, for a package that is an OAuth client of its own. New there: confidential clients (`private_key_jwt`), refresh tokens, and DPoP proofs for requests with an access token. The sign-in for visitors does not change: it still asks for no access and keeps no token.

## 1.0.0-beta.0

### Major Changes

- 5693103: New package: sign-in for a site's visitors with an Atmosphere (Bluesky) handle. `createAtprotoOauth` is an AT Protocol OAuth client (PAR, PKCE, DPoP, handle and DID resolution) that proves that a visitor controls an account. It keeps no access to that account, and makes its own session in D1 (`AUTH_DB`). `createAtprotoSessionReader` tells other handlers in the Worker who the visitor is.

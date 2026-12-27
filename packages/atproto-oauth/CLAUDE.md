# @dwk/atproto-oauth

Sign-in for a site's visitors with an Atmosphere (Bluesky) handle — endpoint.

## What this is

The client side of the AT Protocol OAuth profile, used only to prove that a
visitor controls an account. Not a PDS, and independent of `@dwk/atproto-pds`.
Not for the site's owner: that is `@dwk/indieauth`.

## Spec

`spec/packages/atproto-oauth.md` — authoritative requirements.

## Key constraints

- **`sub` must equal the DID from the start.** This check is why the flow exists.
  The issuer was found from that DID, so only the responsible server can pass.
- **A callback belongs to one browser.** `state` alone is not enough: the pending
  row also has the hash of a cookie. Read it only with `takePending`, which
  deletes it.
- **Keep no access.** Scope `atproto` only, no refresh token, access token revoked
  and never stored. Do not widen the scope here. `src/client.ts` exports the
  protocol steps for a package that is a client of its own, with its own scope.
- **`POST` + same origin** for login and logout. An attacker's server can approve
  by itself, so a cross-site start would sign a visitor in as the attacker.
- **No redirect from `/atproto/login` to another site.** `form-action 'self'` on
  the site's pages blocks it in Chromium; the handler answers with a page.
- **Never log** a handle, DID, `state`, code, token or key.
- **D1 for all state** (`AUTH_DB`, shared with `indieauth`), browser tokens as
  hashes only.
- `src/test-network.ts` is a strict fake authorization server for the tests. When
  the profile changes, change it first.

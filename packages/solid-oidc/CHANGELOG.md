# @dwk/solid-oidc

## 1.1.1

### Patch Changes

- Updated dependencies [8303f1f]
  - @dwk/safe-fetch@1.2.0
  - @dwk/oauth@1.0.2

## 1.1.0

### Minor Changes

- 13efca0: **Behaviour change.** The authorization endpoint reads the [Client ID Document](https://solidproject.org/TR/solid-oidc) of an app: a `redirect_uri` must be in the `redirect_uris` of the document at the `client_id`. For an app that publishes no document, it must be on the origin of the `client_id`. Another one gets a `400`, before `approveAuthorization` runs.

  This is the rule of the specification, which the package had listed as not done yet, so the version is minor and not major.

  What to do: nothing for an app that publishes a document, or that has its redirect on its own origin. An address that redirects to the document does not count. For another app, set the new `redirectUriPolicy(clientId, redirectUri)`, which replaces the rule. `fetch` and `fetchAllowedHosts` are new too.

### Patch Changes

- Updated dependencies [f1fbc2a]
  - @dwk/safe-fetch@1.1.0
  - @dwk/oauth@1.0.1

## 1.0.1

### Patch Changes

- c7cbbb4: Keep sign-in codes that are still valid, and make the tables one time.

  - `@dwk/solid-oidc`: a new authorization code no longer deletes the older ones that are still valid. Before, a sign-in failed with `invalid_grant` when a second one started after it. The store deletes only expired codes. `CodeStore.save` takes the present time as an optional third argument.
  - `@dwk/solid-oidc`: when D1 fails at the first request, the next one tries to make the table again. Before, each sign-in failed until Cloudflare started the Worker again.
  - `@dwk/mastodon-api`: the package makes its tables one time for each database and isolate, in one request. Before, each signed-in call from an app sent 8 `CREATE` statements first, one after the other.

## 1.0.1-beta.0

### Patch Changes

- c7cbbb4: Keep sign-in codes that are still valid, and make the tables one time.

  - `@dwk/solid-oidc`: a new authorization code no longer deletes the older ones that are still valid. Before, a sign-in failed with `invalid_grant` when a second one started after it. The store deletes only expired codes. `CodeStore.save` takes the present time as an optional third argument.
  - `@dwk/solid-oidc`: when D1 fails at the first request, the next one tries to make the table again. Before, each sign-in failed until Cloudflare started the Worker again.
  - `@dwk/mastodon-api`: the package makes its tables one time for each database and isolate, in one request. Before, each signed-in call from an app sent 8 `CREATE` statements first, one after the other.

## 1.0.0

### Minor Changes

- 48ef265: New package `@dwk/solid-oidc`: a Solid-OIDC OpenID Provider so a site owner can run their own identity provider instead of delegating token issuance to a third party. First increment implements the authorization-code + PKCE (S256) + DPoP flow, minting ES256-signed access tokens whose claims (`iss`, `webid`, `aud`, `cnf.jkt`, `typ: at+jwt`) are exactly what `@dwk/solid-pod` validates, plus OIDC ID tokens, an OIDC discovery document (`solid_oidc_supported`), and a JWKS endpoint. Codes are single-use (D1, conditional `UPDATE … RETURNING`, hashed at rest); the DPoP proof at the token endpoint binds `cnf.jkt`; the injected `approveAuthorization` hook keeps owner login/consent out of the library; the ES256 signing key is a composer-injected secret. This resolves `spec/open-questions.md` §1 toward a separate package composing `@dwk/oauth`'s primitives. Deferred to follow-ups: client-identifier document validation, refresh tokens, DCR/PAR/introspection wiring, DPoP server nonce, and UserInfo.

### Patch Changes

- 4cd36af: Add a `bugs` field to every publishable package manifest, so the npm package
  page links to the repository issue tracker instead of omitting the "report
  issues" link entirely. Metadata only — no runtime or API change.
- 7f28713: Accept a bare-origin `redirect_uri` at the token endpoint. `/authorize` stores the code's redirect in its WHATWG URL serialization (`https://app.example` becomes `https://app.example/`), but `/token` compared the raw form value, so a client that sent the same bare origin at both endpoints (for example Penny) got `invalid_grant`. The token request's `redirect_uri` is now serialized the same way before the comparison; a value that does not parse never matches.
- ec0f4a2: Call the injected `logger`/`metrics` seam at the token endpoint's
  security-relevant rejection points (DPoP proof rejected, invalid/replayed
  code, PKCE mismatch) — previously wired but never invoked anywhere in the
  package.
- ec0f4a2: Construct `CodeStore` once per Worker isolate instead of once per request,
  avoiding a redundant D1 schema-check round trip on every `/authorize` and
  `/token` call (and skipping it entirely for discovery/JWKS requests, which
  never touch it).
- ec0f4a2: Cap the token endpoint's form-body read at 8 KiB before PKCE/code/DPoP
  validation runs, instead of buffering an unbounded body on this public,
  unauthenticated endpoint.
- Updated dependencies [dc59912]
- Updated dependencies [cdda653]
- Updated dependencies [171749e]
- Updated dependencies [28a1693]
- Updated dependencies [6d14fc3]
- Updated dependencies [65cab2c]
- Updated dependencies [78f1a6f]
- Updated dependencies [3e505be]
- Updated dependencies [6963674]
- Updated dependencies [25d9cec]
- Updated dependencies [7b4349c]
- Updated dependencies [3e505be]
- Updated dependencies [bde0341]
- Updated dependencies [36a3be1]
- Updated dependencies [99a90b3]
- Updated dependencies [4cd36af]
- Updated dependencies [ac90fce]
  - @dwk/dpop@1.0.0
  - @dwk/log@1.0.0
  - @dwk/oauth@1.0.0

## 1.0.0-beta.3

### Patch Changes

- 7f28713: Accept a bare-origin `redirect_uri` at the token endpoint. `/authorize` stores the code's redirect in its WHATWG URL serialization (`https://app.example` becomes `https://app.example/`), but `/token` compared the raw form value, so a client that sent the same bare origin at both endpoints (for example Penny) got `invalid_grant`. The token request's `redirect_uri` is now serialized the same way before the comparison; a value that does not parse never matches.

## 1.0.0-beta.2

### Patch Changes

- ec0f4a2: Call the injected `logger`/`metrics` seam at the token endpoint's
  security-relevant rejection points (DPoP proof rejected, invalid/replayed
  code, PKCE mismatch) — previously wired but never invoked anywhere in the
  package.
- ec0f4a2: Construct `CodeStore` once per Worker isolate instead of once per request,
  avoiding a redundant D1 schema-check round trip on every `/authorize` and
  `/token` call (and skipping it entirely for discovery/JWKS requests, which
  never touch it).
- ec0f4a2: Cap the token endpoint's form-body read at 8 KiB before PKCE/code/DPoP
  validation runs, instead of buffering an unbounded body on this public,
  unauthenticated endpoint.

## 1.0.0-beta.1

### Major Changes

- Synchronized `v1.0.0-beta.1` release: every package in the workspace is bumped
  to the same version for this coordinated beta milestone. After this release,
  `.changeset/config.json`'s `fixed` group is removed so packages resume
  independent versioning and drift apart again.

### Patch Changes

- Updated dependencies
  - @dwk/dpop@1.0.0-beta.1
  - @dwk/log@1.0.0-beta.1
  - @dwk/oauth@1.0.0-beta.1

## 0.1.0-beta.1

### Minor Changes

- 48ef265: New package `@dwk/solid-oidc`: a Solid-OIDC OpenID Provider so a site owner can run their own identity provider instead of delegating token issuance to a third party. First increment implements the authorization-code + PKCE (S256) + DPoP flow, minting ES256-signed access tokens whose claims (`iss`, `webid`, `aud`, `cnf.jkt`, `typ: at+jwt`) are exactly what `@dwk/solid-pod` validates, plus OIDC ID tokens, an OIDC discovery document (`solid_oidc_supported`), and a JWKS endpoint. Codes are single-use (D1, conditional `UPDATE … RETURNING`, hashed at rest); the DPoP proof at the token endpoint binds `cnf.jkt`; the injected `approveAuthorization` hook keeps owner login/consent out of the library; the ES256 signing key is a composer-injected secret. This resolves `spec/open-questions.md` §1 toward a separate package composing `@dwk/oauth`'s primitives. Deferred to follow-ups: client-identifier document validation, refresh tokens, DCR/PAR/introspection wiring, DPoP server nonce, and UserInfo.

### Patch Changes

- 4cd36af: Add a `bugs` field to every publishable package manifest, so the npm package
  page links to the repository issue tracker instead of omitting the "report
  issues" link entirely. Metadata only — no runtime or API change.
- Updated dependencies [dc59912]
- Updated dependencies [4cd36af]
  - @dwk/dpop@0.1.0-beta.4
  - @dwk/log@0.1.0-beta.5
  - @dwk/oauth@0.1.0-beta.5

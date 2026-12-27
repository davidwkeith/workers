# `@dwk/atproto-oauth`

| | |
|---|---|
| **Type** | endpoint |
| **Ships a DO?** | no |
| **Standard** | [OAuth for AT Protocol](https://atproto.com/specs/oauth) (client side) · [handles](https://atproto.com/specs/handle) · [DIDs](https://atproto.com/specs/did) |
| **Status** | beta — tracked in [Anglesite#1237](https://github.com/Anglesite/Anglesite/issues/1237) |

"Sign in with your Bluesky handle" for the **visitors** of a site. The package is
an AT Protocol OAuth client that does one job: it proves that a visitor controls
an account. Other handlers in the composed Worker then read who the visitor is.

[`@dwk/indieauth`](indieauth.md) is the other direction. It is a *server*, which
signs the site's **owner** in to apps. The two do not depend on each other.

## Relationship to `@dwk/atproto-pds`

None is needed. This package is only a client: each visitor signs in at their own
server. A site can mount this package, the PDS, both, or neither. The PDS does not
have an OAuth authorization server, so an account that lives on a
`@dwk/atproto-pds` cannot sign in here yet.

The identity resolution here is separate from the PDS's `resolve.ts` on purpose.
The PDS reads a signing key and accepts `did:web` with a path. AT Protocol sign-in
needs the handle and the PDS address, and allows only a hostname in `did:web`.

## Functional requirements

- Export `createAtprotoOauth(config)`, a handler for five endpoints:

  | Endpoint | Method | Purpose |
  |---|---|---|
  | `/oauth-client-metadata.json` | `GET`, `HEAD` | The client metadata document. Its URL is the `client_id`. |
  | `/atproto/login` | `POST` | Start. Form fields `handle` and `return_to`. |
  | `/atproto/callback` | `GET` | Where the authorization server sends the visitor back. |
  | `/atproto/logout` | `POST` | End the session. Form field `return_to`. |
  | `/atproto/session` | `GET` | `{"session": {did, handle, expiresAt} \| null}` for the site's own scripts. |

- Export `createAtprotoSessionReader`, with which other handlers learn who the
  visitor is, and `isSameOriginRequest`, which they MUST use before an action that
  relies on the session.
- Accept a handle or a DID. Resolve a handle by DNS (over HTTPS, because Workers
  have no DNS lookup for TXT records). If DNS has no record, resolve it by
  `/.well-known/atproto-did`. Two different DNS records MUST fail.
- A handle MUST verify in both directions. If a visitor signs in with a DID whose
  handle does not verify, the sign-in works and the handle is `null`.
- Discover the authorization server from the account: DID document → PDS →
  protected-resource metadata → authorization-server metadata. Apply each check
  that the profile gives for these documents.
- Use PAR, PKCE (`S256`), DPoP (`ES256`) with server nonces, and a new DPoP key for
  each sign-in.
- On the callback, in this order: match `state` to a sign-in that **this browser**
  started, compare `iss`, exchange the code, then compare `sub` with the DID from
  the start. Only then make a session.

## Decisions

- **Public client.** A confidential client gets longer sessions at the
  authorization server. This package keeps no such session, so a client key would
  only be one more secret for the site owner to look after. There is no secret to
  configure.
- **No access is kept.** The only scope is `atproto`, which identifies the account
  and permits nothing. The metadata does not list `refresh_token`. The access token
  is revoked after the exchange, also when a check refuses the answer, and is never
  stored. A feature that acts for a
  visitor (a post, a like) needs a different design, not a wider scope here.
- **Own session.** The site's session is a random token in a `__Host-` cookie; D1
  has only its hash. The default lifetime is 14 days.
- **A page, not a redirect, to the authorization server.** Chromium applies the
  `form-action` policy of the page with the form to the redirects after it. The
  visitor's server is not known in advance, so a site with `form-action 'self'`
  (Anglesite's default) would block a redirect. `/atproto/login` answers with a
  small page that moves on by itself and has a link.
- **`POST` and same-origin only.** If another site could start a sign-in, it could
  sign a visitor in to an account of the attacker, whose server approves by itself.

## Other clients

`@dwk/atproto-oauth/client` exports the protocol steps without the sign-in:
identity resolution, discovery, PAR, the code and refresh exchanges, revocation and
DPoP proofs. It is for a `@dwk` package that needs *access* to the account of the
site's **owner**, such as [`@dwk/standard-site`](standard-site.md). Such a package is
an OAuth client of its own, with its own `client_id`, scope, client key and storage.
The steps take an `OauthClient` and store nothing.

The sign-in in this package MUST NOT use them for more access: its scope is a
constant, and it has no refresh token and no client key.

## Errors

After a failure, the visitor returns to `return_to` with `atproto_error` in the
query. The values are stable:

| Value | Meaning |
|---|---|
| `invalid_handle` | The text is not a handle or a DID. |
| `handle_not_found` | The handle does not resolve, or does not verify in both directions. |
| `server_error` | The account's server did not answer, or does not follow the profile. |
| `access_denied` | The visitor said no. |
| `verification_failed` | The answer did not prove control of the account. |

A callback that does not match a sign-in of this browser gets a `400` page, because
there is no trusted address to return to.

## Design constraints

- State lives in D1, never KV
  ([non-functional-requirements.md](../non-functional-requirements.md#consistency-rules-load-bearing)).
  A sign-in in progress is read with `DELETE … RETURNING`, so a callback works
  once. It expires after 10 minutes.
- Each outbound request goes through [`@dwk/safe-fetch`](safe-fetch.md) with
  `https:` only, and has 5 seconds for the headers and the body together. Metadata,
  PAR and token requests follow no redirects.
- `return_to` MUST stay on the site's origin.
- Permissions MUST use the DID. A handle can move to another account.
- Logs have reason codes and the authorization server's host. A blocked request to
  the host of a handle or a `did:web` is logged without the host. They have no handle,
  DID, `state`, code, token or key.

## Bindings (declared `Env` fragment)

- **D1** `AUTH_DB`: tables `atproto_oauth_pending` and `atproto_oauth_sessions`,
  made on first use. It is the same binding name as `@dwk/indieauth`'s, and the two
  can share the database.

## Config

- `baseUrl` (required): the site's origin, with no port. In local development,
  `http://127.0.0.1:<port>` or `http://[::1]:<port>`. The profile does not allow
  `localhost` as a redirect address.
- `basePath`, `clientMetadataPath`, `clientName`, `sessionLifetimeSeconds`.
- `plcDirectoryUrl` and `dohUrl` (default: Cloudflare's resolver), `fetch`, `now`,
  `logger`, `metrics`.

## Conformance / testing

- No published test suite covers OAuth clients. The unit tests run the whole flow
  against an in-process authorization server, which checks each request with
  `@dwk/dpop` and reads the client metadata from the handler itself.
- `atproto-oauth-live` in `conformance/status.json` is a manual run with a real
  Bluesky account against the conformance target
  ([`conformance/atproto-oauth-qa.md`](../../conformance/atproto-oauth-qa.md)). It
  is `pending`, and it blocks a stable release.

## Not covered

- Limits on the number of sign-in attempts. `/atproto/login` makes seven
  outbound requests or more, so a composer SHOULD put a
  [rate limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/)
  on it.
- Repeated checks of a handle during a session.

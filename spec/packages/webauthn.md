# `@dwk/webauthn`

| | |
|---|---|
| **Type** | endpoint + Durable Object |
| **Ships a DO?** | **yes** (challenge state) |
| **Standard** | [WebAuthn Level 3](https://www.w3.org/TR/webauthn-3/) |
| **Status** | stable (`1.0.0`); no real passkey has tested it yet — tracked in [#64](https://github.com/davidwkeith/workers/issues/64) |

A WebAuthn / passkeys relying party. Filed for completeness, **not** as a
near-term recommendation: it is a technically clean Workers fit but a step *away*
from the "implement open *web-presence* standards" thesis and *toward* generic
authentication. The open question below (does an auth method belong in this scope
at all?) remains open; prefer [`@dwk/indieauth`](indieauth.md) as a site's
primary identity mechanism.

## Worker vs. Anglesite (the static split)

Fully **dynamic** — registration / authentication options, challenge issuance,
and attestation / assertion verification all require server logic and
per-ceremony state. Nothing here is a static document, so none of it can live in
Anglesite.

## Functional requirements

- Export `createWebAuthn(config)` returning the standard handler exposing
  `/register/options`, `/register/verify`, `/authenticate/options`,
  `/authenticate/verify`.
- Issue and consume short-TTL challenges; verify attestation (registration) and
  assertion (authentication) via WebCrypto.
- Persist credential records: credential id, public key, signature counter, and
  transports.

**As implemented:** the relying party requests `attestation: "none"`, so
attestation verification covers the `none` and `packed` *self*-attestation
formats (no `x5c`); full attestation-certificate-chain verification is out of
scope (it proves authenticator provenance, which a personal-site RP does not
need). Challenge state **and** credential records live together in the per-RP
Durable Object's SQLite. Accepted signature algorithms mirror `@dwk/dpop`
(ES256/ES384, RS256/PS256), offered as `pubKeyCredParams` `[-7, -257]` by
default. A non-increasing signature counter is rejected (cloned-authenticator
detection), tolerating the all-zero counter authenticators that do not implement
one.

## Design constraints

- **Registration is closed by default:** with no `authorize` hook, the handler
  MUST answer `401` to `/register/*` and log a warning at startup.
  `/authenticate/*` stays open, because a sign-in has no session yet.
- **Request limit:** `/authenticate/*` is open to all, so the front door reads at
  most 64 KB of a request body, before the Durable Object gets anything. A larger
  `Content-Length` gets `413`; a body that goes over the limit without one, is too
  slow or breaks off gets `400` (`body_unreadable`).
- **Challenge state** lives in a per-relying-party Durable Object (short TTL,
  strongly consistent); credential records in the DO or D1. Authn state **MUST
  NOT** use KV — staleness is a security bug
  ([non-functional-requirements.md](../non-functional-requirements.md#consistency-rules-load-bearing)).
- Configurable RP ID / origin, passed via config — no global-environment reads
  (composition contract).

## Bindings (declared `Env` fragment)

- **Durable Object namespace** for challenge state.
- **D1** (or the same DO) for credential records.

## Config

- `baseUrl` / domain, RP ID, and expected origin(s).
- Challenge TTL and supported algorithms.

## Conformance / testing

- **W3C test vectors** (`webauthn-l3` in `conformance/status.json`): the "Test
  Vectors" section of [Web Authentication Level 3](https://www.w3.org/TR/webauthn-3/),
  in `src/w3c-vectors.test.ts`. The `none` and packed self-attestation vectors
  MUST verify. The vectors with a certificate chain, or with a key type that the
  relying party does not offer, MUST be refused with their stated reason. They run
  in-process with every `pnpm test`, so they have no deployed target.

## Open questions

- Does an authentication method belong in this scope at all, or is it an
  out-of-band Anglesite / host concern?
- Relationship to [`@dwk/indieauth`](indieauth.md) as the site's primary
  identity mechanism.

# `@dwk/indieauth`

> IndieAuth authorization, token, and metadata endpoints with PKCE and DPoP-bound tokens.

Part of the [`@dwk` IndieWeb + Solid cohort](../../README.md). See the
[package specification](../../spec/packages/indieauth.md) for the full requirements.

The identity layer rooted at the user's own domain. It runs the
authorization-code + PKCE flow, issues **DPoP-bound** access tokens (bound via
[`@dwk/dpop`](../dpop)'s `cnf.jkt`), and publishes an OAuth 2.0 / IndieAuth
server-metadata document so clients can discover the endpoints and PKCE methods.
The tokens it mints are **HS256**, self-issued with a shared secret, and are
consumed downstream by [`@dwk/micropub`](../micropub) and other IndieAuth
resource servers via `verifyAccessToken`. `@dwk/solid-pod`'s Resource Server
does **not** accept these tokens — it validates asymmetrically-signed
Solid-OIDC tokens (`webid` claim, issuer JWKS) instead, issued by the separate
[`@dwk/solid-oidc`](../solid-oidc) package (see
[`spec/open-questions.md`](../../spec/open-questions.md#1-solid-oidc-op--resolved)).

## Endpoints

| Endpoint               | Default path                               | Purpose                                              |
| ---------------------- | ------------------------------------------ | ---------------------------------------------------- |
| Metadata               | `/.well-known/oauth-authorization-server`  | Discovery: issuer, endpoints, `S256`, DPoP algs.     |
| Authorization (`GET`)  | `/authorize`                               | Validate request, authenticate/consent, issue code.  |
| Authorization (`POST`) | `/authorize`                               | Profile-URL exchange (identity only, no token).      |
| Token (`POST`)         | `/token`                                   | Redeem code → DPoP-bound access token.               |
| Revocation (`POST`)    | `/revocation`                              | Revoke an issued token (RFC 7009).                   |
| Introspection (`POST`) | `/introspect`                              | Verify a token for a resource server (RFC 7662). Only with `authorizeIntrospection`. |

Every endpoint path is derived from `baseUrl` but can be overridden with an
absolute URL, and routing matches on pathname — so the handler is mountable
under any prefix.

## Usage

```ts
import { createIndieAuth } from "@dwk/indieauth";

const indieauth = createIndieAuth({
  baseUrl: "https://example.com",
  // The scopes of your resource servers; any other is dropped from the token.
  // `@dwk/microsub` needs `read`, `follow` and `channels`.
  scopesSupported: ["create", "update", "media", "read", "follow", "channels"],
  // The library owns all protocol mechanics; you own authentication + consent.
  async approveAuthorization(req) {
    const user = await authenticateCurrentUser(req); // your concern
    if (!user) return new Response("login", { status: 401 }); // take over
    return { me: user.profileUrl, scopes: req.scopes, profile: user.profile };
  },
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return indieauth(request, env, ctx);
  },
};
```

`approveAuthorization` returns either an approval (`{ me, scopes?, profile? }`)
to mint a code and redirect, or a `Response` to take over the exchange (render a
login/consent page, redirect to an external IdP, etc.). The hook fires on
`GET /authorize` only — `POST /authorize` is the profile-URL redemption grant,
so a consent form must post to a deployer-owned endpoint that redirects back to
`GET /authorize`. See ["Implementing
consent"](../../spec/packages/indieauth.md#implementing-consent) in the spec for
the full contract and recommended patterns.

### Audience-restricted tokens (RFC 8707 / RFC 9700 §2.3)

When a client supplies one or more [RFC 8707](https://www.rfc-editor.org/rfc/rfc8707)
`resource` parameters on the authorization (and, to narrow, the token) request,
the issued token is **audience-restricted**: it carries an `aud` claim naming the
resource server(s) it may be presented to, so a token leaked to one resource
server cannot be replayed at another. Each requested `resource` must be a
well-formed absolute URI and pass the optional `resourceIndicatorPolicy`
(defaults to accepting any well-formed resource); an unacceptable value is
rejected with `invalid_target`. Resource servers complete the restriction by
passing their own identifier as the expected `audience` on verify (below).

### Bindings

Declared as a TypeScript `Env` fragment; the handler **fails loudly** if either
is missing:

- `AUTH_DB` — a **D1** database holding authorization codes and issued-token
  records. Authorization state is strongly consistent (never KV); single-use
  redemption is enforced with a conditional `UPDATE ... RETURNING`.
- `TOKEN_SIGNING_KEY` — secret signing-key material for the HS256 access tokens.

### Validating tokens (Resource Server)

```ts
import { verifyAccessToken } from "@dwk/indieauth";
import { verifyDpopProof } from "@dwk/dpop";

const result = await verifyAccessToken(token, env.TOKEN_SIGNING_KEY, {
  issuer: "https://example.com",
  // Optional: when set, the token MUST carry an `aud` (RFC 8707) including this
  // resource server's identifier, else it fails with `audience_mismatch`.
  audience: "https://media.example.com/",
});
// A token without `cnf` is an opt-in Bearer token (see Bearer tokens below);
// reject it unless this resource server accepts those.
if (result.valid && result.claims.cnf) {
  const dpop = await verifyDpopProof({
    proof: request.headers.get("DPoP")!,
    htm: request.method,
    htu: request.url,
    accessToken: token,
    expectedJkt: result.claims.cnf.jkt, // completes the DPoP binding
  });
}
```

With `audience`, a token without an `aud` is refused. To accept it too, leave
`audience` out and check the claims: `tokenIsForResource(result.claims, [url])`
is `true` for a token without an `aud`, and for one that names `url` or a base URL
of it on the same origin.

An authorization with no scope gives no access token (`invalid_scope`): it is a
sign-in only, which the client finishes at the authorization endpoint.

### Client ID Metadata Documents (opt-in)

By default, a `redirect_uri` must be on the origin of the `client_id`. With
`clientIdMetadataDocuments: true`, the server reads the JSON
[metadata document](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document)
at the `client_id`, and accepts only an address that its `redirect_uris` lists. On
`127.0.0.1`, `[::1]` and `localhost` the port can differ. A client that
publishes no list keeps the same-origin rule. A client whose document cannot be
read (an error, a timeout, a redirect) is refused, and the log has the reason.

```ts
createIndieAuth({
  // ...
  clientIdMetadataDocuments: true,
});
```

[MCP](https://modelcontextprotocol.io/specification/latest/basic/authorization/client-registration)
apps such as Claude sign in this way, and only when the metadata has
`client_id_metadata_document_supported`, which this option adds. The fetch goes
through [`@dwk/safe-fetch`](../safe-fetch). A `redirectUriPolicy` of your own replaces
this check.

With this option, your consent page must show the host of the `redirectUri`, and
should warn when it is a loopback host. The document cannot prove which program
listens there, so each program on that computer can use the `client_id` of another
one and get the code. Never approve such a request because of its `clientId` alone. See
[the security considerations of MCP](https://modelcontextprotocol.io/specification/latest/basic/authorization/security-considerations).

### Bearer tokens (opt-in)

Every token is DPoP-bound by default. For IndieWeb clients that predate DPoP,
a deployment can opt in to issuing an unbound [RFC 6750][rfc6750] Bearer token
to a token request that carries no `DPoP` header:

```ts
createIndieAuth({
  // ...
  bearerTokens: {
    lifetimeSeconds: 3600, // default and maximum: accessTokenLifetimeSeconds
    scopes: ["create", "update", "media", "read"], // default: scopesSupported
  },
});
```

This is a policy, not a negotiation: with `bearerTokens` set, **any** token
request without a `DPoP` header gets a Bearer token, including one from a
DPoP-capable client that simply left the header off. Enable it only if you
accept that every client may end up holding a replayable token.

The token has no `cnf` claim and `token_type: "Bearer"`, carries only the
granted scopes the policy allows (none left is `invalid_scope`), and is recorded
so it can be revoked. A request that does send a proof is always held to it.
Resource servers opt in separately (`acceptBearerTokens` in
[`@dwk/micropub`](../micropub) and [`@dwk/microsub`](../microsub)). See the
[spec](../../spec/packages/indieauth.md#auth--security).

[rfc6750]: https://www.rfc-editor.org/rfc/rfc6750

## License

[ISC](../../LICENSE)

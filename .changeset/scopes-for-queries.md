---
"@dwk/micropub": minor
"@dwk/microsub": minor
"@dwk/indieauth": minor
---

**Behaviour change for clients with narrow tokens.** Each query now needs a scope that fits it, and a token with an `aud` is accepted only at the resource that it names.

- Microsub: reads need `read`. The channel list also takes `channels`, and the follow list, preview and search take `follow`. The MCP tools need `read` by default too.
- Micropub: `q=source`, `q=category`, `q=contact` and `q=geo` need one of `create`, `post`, `update`, `delete` or `undelete`. `q=config` and `q=syndicate-to` need no particular scope, as before.
- IndieAuth: an authorization with no scope gives no access token, as the specification says. The new export `tokenIsForResource(claims, resources)` compares the `aud` of a token with the URLs of a resource server.

These are the rules of the specifications, so the versions of the stable packages are minor and not major.

What to do:

- On a site with `@dwk/microsub`, add `read` to the `scopesSupported` of `createIndieAuth`, with `follow` and `channels` for a reader that manages feeds and channels, and also to `bearerTokens.scopes` when you set it. A scope that is not in these lists is dropped from the token.
- In a reader, ask for the `read` scope. A client that asks for a `resource` must use the URL of the endpoint, or a base URL of it such as the site.

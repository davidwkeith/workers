---
"@dwk/micropub": patch
"@dwk/microsub": minor
"@dwk/indieauth": minor
---

**Behaviour change for clients with narrow tokens.** Each query now needs a scope that fits it, and a token with an `aud` is accepted only at the resource that it names.

- Microsub: reads need `read`. The channel list also takes `channels`, and the follow list, preview and search take `follow`.
- Micropub: `q=source`, `q=category`, `q=contact` and `q=geo` need one of `create`, `post`, `update`, `delete` or `undelete`. `q=config` and `q=syndicate-to` need no particular scope, as before.
- IndieAuth: an authorization with no scope gives no access token, as the specification says. The new export `tokenIsForResource(claims, resources)` compares the `aud` of a token with the URLs of a resource server.

What to do: ask for the `read` scope in a reader. A client that asks for a `resource` must use the URL of the endpoint, or a base URL of it such as the site.

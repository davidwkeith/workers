---
"@dwk/solid-oidc": patch
"@dwk/mastodon-api": patch
---

Keep sign-in codes that are still valid, and make the tables one time.

- `@dwk/solid-oidc`: a new authorization code no longer deletes the older ones that are still valid. Before, a sign-in failed with `invalid_grant` when a second one started after it. The store deletes only expired codes. `CodeStore.save` takes the present time as an optional third argument.
- `@dwk/solid-oidc`: when D1 fails at the first request, the next one tries to make the table again. Before, each sign-in failed until Cloudflare started the Worker again.
- `@dwk/mastodon-api`: the package makes its tables one time for each database and isolate, in one request. Before, each signed-in call from an app sent 8 `CREATE` statements first, one after the other.

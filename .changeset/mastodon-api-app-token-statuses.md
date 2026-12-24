---
"@dwk/mastodon-api": patch
---

Refuse an app-level token on `GET /api/v1/accounts/1/statuses`

Any app can register and get an app-level (`client_credentials`) token with no
approval from the owner. With it, an app could read all of the owner's posts,
also those sent only to some people. The route now answers `422`, as the home
timeline does. An app that the owner approved is not affected.

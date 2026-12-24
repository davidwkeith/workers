---
"@dwk/mastodon-api": minor
---

Add `GET /api/v2/search` and `GET /api/v1/accounts/search` for the owner, over a new optional `MastodonBackend.search`. Both answered `404`, and Ice Cubes then waits without end. `GET /api/v1/accounts/relationships` now also answers the owner's own id, as Mastodon does.

---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

A Mastodon app shows who follows an account, and whom it follows. Before, `GET /api/v1/accounts/:id/followers` and `/following` were always empty, also where the profile showed a count. The owner's lists come from the site itself. The list of an account on another server is read from that server, when it gives the list to anyone, with limits on requests and time, and kept for 10 minutes. An account that hides its list still shows an empty one. Only a token that the owner approved gets the lists.

New calls: `GET /api/v1/accounts` (several accounts by id; without a token that the owner approved, only the owner's), `GET /api/v1/accounts/lookup`, `GET /api/v1/accounts/familiar_followers` (always empty lists), and with `allowWrites`, `POST /api/v1/accounts/:id/remove_from_followers` and `POST /api/v1/accounts/:id/note`. A private note is never sent to anyone.

`GET /api/v1/accounts/:id` no longer gives the cached profile of a remote account to an app-level token, which any app gets with no approval: it showed whom the site knows.

For authors of a `MastodonBackend`: new optional members `accountFollows`, `removeFollower` and `setNote`, and `note` in `BackendRelationship`.

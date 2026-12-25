---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

An app can make lists of accounts that you follow, and show the posts of each list alone. Before, the list of lists was always empty. New calls: `GET /api/v1/lists/:id`, `GET /api/v1/lists/:id/accounts`, `GET /api/v1/accounts/:id/lists` and `GET /api/v1/timelines/list/:id`, and with `allowWrites`, the calls to make, change and delete a list and to add and remove accounts.

`replies_policy` selects which replies a list shows, and `exclusive` takes the accounts of a list out of the home timeline. An account leaves all lists when you stop following it. Nothing about a list is sent to anyone. As in the home timeline, boosts do not show.

For authors of a `MastodonBackend`: a new optional member `lists`.

---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

Collections of accounts, as in Mastodon 4.6: `GET /api/v1/accounts/:id/collections` and `/in_collections`, `GET /api/v1/collections/:id`, and with `allowWrites` the calls that make, change and delete a collection and its items.

- An account is in a collection only after its own server agreed. Until then nobody but the owner and that account knows that it was asked.
- **Your actor document now says who can put you in a collection, and your server answers the requests.** As in Mastodon, that is everyone; only followers with `manuallyApprovesFollowers`; or nobody with `discoverable: false`. You can leave each collection. The new text in the document alone sends nothing to your followers.
- Apps show collections only for `api_versions.mastodon` 10 or higher. This package still reports a lower version, so apps do not show them yet.

For authors of a `MastodonBackend`: new optional member `collections`, `featureApproval` in `BackendActorProfile` and `BackendAccountSettings`, and `403` in `BackendRefusal`.

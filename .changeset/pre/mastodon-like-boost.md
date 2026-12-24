---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

Like and boost from a Mastodon app, with `allowWrites` on: `POST /api/v1/statuses/:id/favourite`, `/unfavourite`, `/reblog` and `/unreblog`, delivered to the author's server. Two presses at the same time act once, and a press that changes nothing sends nothing. A like goes to the author alone; a boost also goes to the followers and into the outbox until it is taken back. A post that is not public or unlisted cannot be boosted.

`Status.favourited` and `reblogged` show what the owner did, `GET /api/v1/favourites` lists the liked posts, and the owner's boosts are on the owner's profile. A boosted and a quoted status now have their counts too. New optional `MastodonBackend.setInteraction` and `interactedWith`, and `BackendEntry.viewer`.

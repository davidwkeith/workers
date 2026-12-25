---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

You can show accounts and hashtags on your profile from a Mastodon app. With `allowWrites`, these calls are new:

- Accounts that you follow: `POST /api/v1/accounts/:id/endorse` and `/unendorse` (also under the older names `/pin` and `/unpin`), `GET /api/v1/endorsements` and `GET /api/v1/accounts/:id/endorsements`. The last one needs no token, as in Mastodon: anyone can read whom you show. An account goes from the list when you stop following it, or when it moves.
- Hashtags, 10 at most: `GET` and `POST /api/v1/featured_tags`, `DELETE /api/v1/featured_tags/:id`, `GET /api/v1/featured_tags/suggestions`, and `POST /api/v1/tags/:name/feature` and `/unfeature`. `GET /api/v1/accounts/:id/featured_tags` was always empty before. The number with each hashtag counts your public posts only.
- `GET /api/v1/accounts/:id/statuses` takes `tagged`, which an app sends when you tap a featured hashtag.

Neither list goes to other servers, so a visitor there does not see them.

For authors of a `MastodonBackend`: a new optional member `featured`, `endorsed` in `BackendRelationship`, `featuring` in `BackendHashtag`, and `hashtag` in `BackendStatusFilter`. A backend with `accountStatuses` or `ownStatuses` must apply that filter.

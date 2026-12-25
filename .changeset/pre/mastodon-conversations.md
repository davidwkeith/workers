---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

An app shows your direct messages as conversations. Before, the list was always empty. `GET /api/v1/conversations` gives them, and `GET /api/v1/timelines/direct` gives the same posts one by one. With `allowWrites`, `POST /api/v1/conversations/:id/read` marks one as read, and `DELETE /api/v1/conversations/:id` takes it out of the list and keeps the posts.

Your older direct messages are there after the upgrade, all of them marked as read. Only you can see any of this, and nothing about it is sent to anyone.

For authors of a `MastodonBackend`: a new optional member `conversations`.

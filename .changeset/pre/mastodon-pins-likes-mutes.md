---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

An app can show who liked and boosted a post, pin a post to the profile, and mute a thread. New calls: `GET /api/v1/statuses` (several posts by id), `GET /api/v1/statuses/:id/favourited_by` and `/reblogged_by`, and with `allowWrites`, `POST /api/v1/statuses/:id/pin`, `/unpin`, `/mute` and `/unmute`. `GET /api/v1/accounts/:id/statuses?pinned=true` gives the owner's pinned posts.

- The lists of likes and boosts have only the accounts that your server knows of. For a post of someone else that is a part.
- You can pin 5 public or unlisted posts. Other servers show them on your profile: the actor document now names a `featured` collection, at `<actor>/collections/featured`. The first pin sends your profile to the servers of your followers one time, because they do not know the collection yet.
- A muted thread gives no notifications and no push. Nobody else learns of it.

For authors of a `MastodonBackend`: new optional members `interactedBy`, `setPinned`, `pinnedStatuses` and `setThreadMuted`, and `muted` and `pinned` in `BackendViewer`.

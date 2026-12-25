---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

A tap on a push alert opens the post in Ice Cubes, and an app can dismiss notifications. New calls: `GET /api/v1/notifications/:id`, `GET /api/v1/notifications/unread_count`, `POST /api/v1/notifications/:id/dismiss` and `POST /api/v1/notifications/clear`. The last two need `allowWrites` and the `write:notifications` scope. A dismissed notification does not come back; the reply, like or boost stays on the post.

The notification of a like or a boost now has the owner's post in `status`. A post that the owner edited shows its last text there, and also when an app opens it.

A `MastodonBackend` of your own can add `notification`, `unreadNotifications`, `dismissNotification` and `clearNotifications`. Without one of them, its call answers `404`. `BackendEntry.boost` is now also the post of a `Like`, and of a boost that has a copy of the post in it.

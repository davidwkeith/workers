---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

An app can show notifications in groups: the likes of one post, the boosts of one post, and new followers, each for 12 hours at most. `GET /api/v2/notifications` now has these groups, and each one counts all its notifications. New calls: `GET /api/v2/notifications/:group_key`, `GET /api/v2/notifications/:group_key/accounts`, `GET /api/v2/notifications/unread_count` and `POST /api/v2/notifications/:group_key/dismiss`. The last one needs `allowWrites` and the `write:notifications` scope.

The reported version stays at 4.2.0, so most apps make their own groups for now. The Metrics view of Ice Cubes uses these. It keeps the numbers that it read before, so it can count the likes, boosts and follows of the day of the upgrade two times.

A `MastodonBackend` of your own can add `notificationGroups`, `notificationGroup`, `notificationGroupAccounts`, `unreadNotificationGroups` and `dismissNotificationGroup`. Without the first one, each notification stays in a group of its own; without another one, its call answers `404`.

At the first start after the upgrade, the actor makes an index of its stored activities. You do not have to do anything.

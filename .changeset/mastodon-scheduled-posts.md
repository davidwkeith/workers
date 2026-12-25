---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

You can write a post in an app and choose when it goes out. Before, a post with `scheduled_at` was refused. With `allowWrites`, `POST /api/v1/statuses` with `scheduled_at` keeps the post, and your server publishes it at that time, one time. New calls: `GET /api/v1/scheduled_statuses`, and `GET`, `PUT` and `DELETE /api/v1/scheduled_statuses/:id` to see a post that waits, to change its time and to cancel it.

- The time must be more than 5 minutes from now, and 300 posts can wait at most. A time in the past is refused; Mastodon publishes such a post at once.
- Nobody else can see a post before its time.
- A post that waits still goes out after you turn `allowWrites` off. Cancel it first.

For authors of a `MastodonBackend`: a new optional member `scheduled`.

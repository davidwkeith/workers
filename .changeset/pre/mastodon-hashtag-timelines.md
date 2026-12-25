---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

An app can open a hashtag and see its posts, and it can show the public timeline. New calls: `GET /api/v1/timelines/tag/:hashtag`, `GET /api/v1/timelines/public`, `GET /api/v1/tags/:name`, `POST /api/v1/tags/:name/follow` and `/unfollow` (with `allowWrites`), and `GET /api/v1/followed_tags`.

Both timelines have only the public posts that your server holds: your own, and those that other servers sent to it. They are not all posts of the network. Only your own token can read them. A hashtag that you follow shows as followed in the app, but it brings no more posts.

At the first start after the upgrade, the actor reads its stored posts once to make an index of their hashtags. You do not have to do anything.

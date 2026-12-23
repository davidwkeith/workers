---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

Show remote profiles in Mastodon clients. `accounts/relationships` now answers the real follow, follower, request and block state (it was always empty, so Ice Cubes showed an endless spinner). A remote account shows its join date, profile fields, `locked`/`bot`/`group` flags and its post, following and follower counts, which the actor's alarm reads from the remote collections at most every 6 hours. `accounts/:id/statuses` lists the posts by that account that are already held, applies `exclude_replies`, `exclude_reblogs` and `only_media`, and answers `pinned=true` with an empty page. The first start after the upgrade queues one refresh of every cached actor.

Add `GET /api/v1/statuses/:id/context` with the held posts above and below a post in its thread. Without it, Ice Cubes closed a post as soon as it was opened.

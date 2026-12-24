---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

Post, reply and delete from a Mastodon app, with `allowWrites` on. `POST /api/v1/statuses` now obeys `visibility` and `in_reply_to_id`, resolves the mentions in the text and delivers to those accounts, links web addresses and mentions, and tags hashtags. It refuses with `422` what it cannot do (media, polls, quotes, scheduled posts), where it published the post without it before. The same post twice within 10 seconds, or with the same `Idempotency-Key` within one hour, is published one time. New `DELETE /api/v1/statuses/:id`.

`Status.visibility` and `Status.mentions` now have their real values. `MastodonBackend.publishStatus` can answer a `BackendRefusal`, and gets `visibility`, `inReplyToId` and `idempotencyKey`; `deleteStatus` is new and optional.

In `@dwk/activitypub`, `PostInput` has `visibility` and `mentions`. A post through `POST <actor>/publish` is now also delivered to each account in its `to` and `cc`, and one that is not addressed to the public is no longer served in the outbox collection. Nor is a post after its `Delete`. The number of posts (`statuses`, NodeInfo `localPosts`) now counts only posts, not follows and other activities in the outbox.

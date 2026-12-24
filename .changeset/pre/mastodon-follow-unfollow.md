---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

Follow and unfollow accounts from a Mastodon app: `POST /api/v1/accounts/:id/follow` and `/unfollow`, part of the opt-in write surface (`allowWrites`). They need the owner's token with `write`, `write:follows` or Mastodon's older `follow` scope, and answer the new `Relationship`. Two presses at the same time send one activity, and a press that changes nothing sends none. New optional `MastodonBackend.setFollowing`.

In `@dwk/activitypub`, for every owner follow and unfollow: a new `Follow` or `Undo(Follow)` drops the queued ones for the same account, so a delayed `Follow` can no longer arrive after the `Undo`. An unfollow from an app names the `Follow` that was sent, and reaches the new address of an account that moved.

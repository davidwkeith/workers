---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

Bookmark, mute and block from a Mastodon app, with `allowWrites` on: `POST /api/v1/statuses/:id/bookmark`, `POST /api/v1/accounts/:id/mute` and `/block`, and their undos. `GET /api/v1/bookmarks`, `/mutes` and `/blocks` list them. Two presses at the same time act once.

A bookmark and a mute stay on the site and are sent to nobody. A mute can end by itself. A block ends the follows in both directions and sends a `Block` to the server of the account, as Mastodon does. The home timeline, the notifications and threads leave out blocked and muted accounts; before, posts that came before a block stayed there.

`Relationship.muting` and `muting_notifications` and `Status.bookmarked` now have their real values. New optional `MastodonBackend.setBlocking`, `setMuting` and `hiddenAccounts`. In `@dwk/activitypub`, an `Undo(Block)` now carries the id of the `Block`, and a `Block` or its `Undo` drops the queued one that it replaces.

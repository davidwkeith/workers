---
"@dwk/activitypub": minor
---

`listInteractions` returns the replies, likes and boosts that currently stand on the actor's own posts, for backfeed onto the original posts. An `Undo` of an `Announce` now removes the boost, and a `Delete` of a post removes the stored reply, in both cases only when the same actor sent them.

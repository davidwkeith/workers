---
"@dwk/activitypub": minor
---

Follow the new address of an account that has moved. Before, a `Follow` of a moved account went to the old address, Mastodon refused it, and the follow disappeared with no message. Now the actor's Durable Object reads `movedTo` before it sends the `Follow`. If the new account lists the old one in `alsoKnownAs`, the actor follows the new account and replaces the entry in `following`. It follows `movedTo` one time only. If a check fails, the new account is not followed, the `Follow` goes to the old address as before, and `activitypub.move.rejected` records why, with new `reason` values: `target_moved`, `target_invalid`, `target_blocked`, and `target_unreachable`.

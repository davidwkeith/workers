---
"@dwk/activitypub": minor
---

Remove a follower whose account is gone. When an inbound activity's signing key answers `410 Gone` (see `key_gone`), the inbox reports the activity's claimed `actor` to the actor's Durable Object; if that actor is a follower, the DO re-fetches the actor IRI from its alarm and removes the follower only when that IRI's own origin answers `410` (a redirect to another origin does not count). A finished check ignores new reports of the same actor for 24 hours. Also fixes a `Delete` handling bug: a signed peer could remove any follower by naming it as the `object` of the peer's own `Delete`. A `Delete` now removes a follower only when its `object` is its own `actor`.

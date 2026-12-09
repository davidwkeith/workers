---
"@dwk/activitypub": minor
---

Remove a follower whose own origin answers `410 Gone` for its actor document. Mastodon answers `410` for a deleted account; before, that follower stayed and every later delivery went to its inbox. The default key resolver now returns `keyGone(iri)` (new export) when the `410` came from the key document's own origin, and verification reports it as the new optional `goneActor` field of a `key_gone` failure, only when the IRI is `https:` on the `keyId`'s origin. The inbox still answers `202` at once and reports the IRI to the actor's Durable Object in the background. If the IRI is a follower, the DO queues a `gone` row, and its alarm removes the follower only if its own fetch also gets `410` from that origin, and deletes the queued deliveries to that follower's personal inbox. New log event: `activitypub.follower.gone`. `KeyGone` gains an optional `actor` field.

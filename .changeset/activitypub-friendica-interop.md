---
"@dwk/activitypub": patch
---

Correct two faults with Friendica. Outbound deliveries are now signed with draft-cavage first, and with RFC 9421 only when a peer rejects that (`400`/`401`/`403`): Friendica 2026.05 answers `202` to an RFC 9421 signature that it cannot read, and then lost the edits, likes and `Undo`s in those deliveries. When a follower goes (their `Undo`, or your `Reject` or `Block`), the id of their follow is now free again, because Friendica sends the next follow with the same id, and it was dropped as a duplicate.

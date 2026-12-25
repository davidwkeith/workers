---
"@dwk/activitypub": patch
---

Correct two faults with Friendica and Pixelfed. Outbound deliveries are now signed with draft-cavage first, and with RFC 9421 only when a peer rejects that (`400`/`401`/`403`): Friendica 2026.05 and Pixelfed 0.15.2 answer `2xx` to an RFC 9421 signature that they cannot read, and then drop the activity. A `Follow` and its `Undo` are no longer deduped by `id`, because these servers send the next one with the same id, and it was lost.

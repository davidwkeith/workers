---
"@dwk/activitypub": patch
---

The inbox answers `202`, not `503`, to an account's `Delete` of itself whose signing key cannot be resolved. A deleted account's server is often slow to answer for it, so the key fetch times out, and a `503` made the peer redeliver the `Delete` for days. The activity is dropped unprocessed. When the actor has the `keyId`'s origin and is a follower, it is queued for the same background `410` check as a `key_gone` actor. `verifyInboxSignature` now returns the unresolved `keyId` with `key_unresolved`.

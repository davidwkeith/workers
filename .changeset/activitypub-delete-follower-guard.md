---
"@dwk/activitypub": patch
---

Fix: a signed peer could remove any follower by naming it as the `object` of the peer's own `Delete`. A `Delete` now removes a follower only when its `object` is its own (signer-bound) `actor`, as when an account deletes itself.

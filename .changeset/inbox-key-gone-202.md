---
"@dwk/activitypub": patch
---

Answer `202` instead of `503` when an inbound signer's key document is permanently gone (`404`/`410`). Mastodon broadcasts a deleted account's `Delete`, signed by a key whose actor document now answers `410`; the `503` + `Retry-After` made the peer redeliver each one about eight times. The default key resolver now returns the new `KEY_GONE` value for `404`/`410` (a custom `KeyResolver` may too), verification reports the new `key_gone` reason, and the inbox drops the activity unprocessed with `202`. Network errors and other statuses still answer `503`.

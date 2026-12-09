---
"@dwk/activitypub": minor
---

Answer `202` instead of `503` when an inbound signer's key document is permanently gone (`410 Gone`). Mastodon broadcasts a deleted account's `Delete`, signed by a key whose actor document now answers `410`; the `503` + `Retry-After` made the peer redeliver each one about eight times. New public API: `KEY_GONE`, `isKeyGone` and the `KeyGone` type. The exported `KeyResolver` return type widens to `ResolvedKey | KeyGone | null`, so code that calls a `KeyResolver` itself must handle `KeyGone`. The default key resolver returns `KEY_GONE` for a `410`, verification reports the new `key_gone` reason, and the inbox drops the activity unprocessed with `202`. A `404`, network errors and other statuses still answer `503`.

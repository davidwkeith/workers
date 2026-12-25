---
"@dwk/activitypub": patch
---

The inbox takes only ids of the sender's own server. It refuses a `Create` or `Update` with an object on another origin (`403`), and ignores an activity `id` on another origin. The stored `actor` is always the address of the signer.

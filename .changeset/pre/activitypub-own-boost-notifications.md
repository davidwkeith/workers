---
"@dwk/activitypub": patch
---

List a boost as a `reblog` notification in the Mastodon client API only when it is a boost of the owner's own post. Each boost by a followed account of someone else's post was listed too.

---
"@dwk/activitypub": minor
---

`actor.image` federates a header (banner) image as the actor document's `image`, which Mastodon shows across the top of the profile. It must be an absolute `http(s)` URL without credentials; any other value fails at startup.

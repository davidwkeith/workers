---
"@dwk/activitypub": patch
---

Emit an `actor.url` that is a bare origin with its trailing slash
(`https://example.com` becomes `https://example.com/`). Mastodon compares a
page's `rel="me"` links with this value as text, so the two forms did not match.

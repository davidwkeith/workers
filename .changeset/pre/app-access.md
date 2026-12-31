---
"@dwk/mastodon-api": minor
---

- `createAppAccess(env, { streams })` lists the apps that the owner approved, and ends the access of one on every device. Call it from a page that only the owner can open.
- There can be 100 filters, and 500 keywords in all of them together. The comparison of a post with the filters is faster.

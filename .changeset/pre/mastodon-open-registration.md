---
"@dwk/mastodon-api": patch
---

Apps that the owner did not authorize take only a small, fixed part of the database.

- `POST /api/v1/apps`, `/oauth/token` and `/oauth/revoke` accept a body of 8 KB.
- Only the newest 200 apps without the owner's approval are kept, for 30 days at most. A token that an app got without the owner no longer keeps the app.
- An app keeps the 5 newest tokens that it got without the owner.

Put a rate limit in front of these routes too.

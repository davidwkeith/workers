---
"@dwk/mastodon-api": patch
---

Correct answers that a comparison with the Mastodon API schema found:

- `Account` has `uri`, the actor IRI (Mastodon 4.2.0).
- The `url` of a boost is the boost's own address, or `null`. It was the internal row id.
- `GET /api/v1/instance` has `rules`.
- `GET /api/v2/instance` has `configuration.translation`, and `thumbnail.url` is never `null`.

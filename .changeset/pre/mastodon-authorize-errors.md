---
"@dwk/mastodon-api": patch
---

`GET /oauth/authorize` answers a wrong `response_type` or `code_challenge_method` with `400` and does not redirect. An app cannot register a `javascript:`, `data:`, `file:` or similar redirect URI.

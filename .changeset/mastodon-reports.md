---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

An app can report an account, and posts of it, to the server of that account. New call, with `allowWrites`: `POST /api/v1/reports`.

- When the app forwards the report, it goes to that one server. Tusky and Elk call the copy "anonymized", but the moderators there see that it comes from you: your server has no other account to sign with.
- When the app does not forward it, your server only keeps the report. Ice Cubes never forwards, so a report from Ice Cubes reaches nobody.
- No report is in your public outbox. Your server deletes each one after `reportRetentionDays` of `@dwk/activitypub` (30 days). No call reads it before that.

For authors of a `MastodonBackend`: a new optional member `report`.

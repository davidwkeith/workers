---
"@dwk/mastodon-api": patch
---

Answer the requests behind the Trending, Explore and Metrics views of Ice Cubes, which got a `404`:

- `GET /api/v1/trends/tags`, `/api/v1/trends/statuses` and `/api/v1/trends/links`, and `GET /api/v1/suggestions` and `/api/v2/suggestions`, answer an empty list. A single-owner server has nothing to rank.
- `GET /api/v2/notifications` answers `GroupedNotificationsResults`, with each notification as a group of one. It applies `types[]`, `exclude_types[]` and `account_id`.

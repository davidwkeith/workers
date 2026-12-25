---
"@dwk/mastodon-api": minor
---

Filters work: an app can create, change and delete a filter with keywords or with single posts (the 13 calls under `/api/v2/filters`, the changes with `allowWrites`). Before, the list was always empty.

Each post now has `filtered`, with the filters that match it, in all timelines, threads, notifications, lists and search results. The server only marks the post, as Mastodon does, and the app hides it or shows a warning. Push messages do not change.

You do not have to do anything: the tables are made in `AUTH_DB` at the first use.

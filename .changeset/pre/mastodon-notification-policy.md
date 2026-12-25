---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

The owner can choose in an app which notifications to filter: from accounts that they do not follow, from accounts that do not follow them, from new accounts, and direct mentions that nobody asked for. A filtered notification waits in a request, one for each account, that the owner accepts or dismisses. A dropped one does not show at all. **Until the owner changes the policy, everything shows as before.**

New calls: `GET` and `PATCH /api/v2/notifications/policy`, `GET /api/v1/notifications/requests`, `/requests/:id` and `/requests/merged`, and `POST /api/v1/notifications/requests/:id/accept` and `/dismiss`, or `/requests/accept` and `/dismiss` for more than one. The calls that change something need `allowWrites` and the `write:notifications` scope. The lists of notifications accept `include_filtered`.

`GET /api/v1/timelines/link?url=` shows the public posts on this server with a link to that address.

A `MastodonBackend` of your own can add `notificationFilter`. Without it, the policy shows everything and cannot be changed. `publicTimeline` can get a `link`, and `notifications` an `actor` and `includeFiltered`.

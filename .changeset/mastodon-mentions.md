---
"@dwk/mastodon-api": minor
"@dwk/activitypub": patch
---

The Mentions list of a Mastodon app shows the posts that mention the owner. A post with a `Mention` tag for the owner is now a `mention` notification, also when it is not a reply to a post of the owner. When the owner follows the author, the post stays in the home timeline too. Posts that are already stored show without a change to the data.

`GET /api/v1/notifications` now applies `types[]`, `exclude_types[]` and `account_id`, as the v2 route does. Before, the Mentions list of Ice Cubes got follows and likes. Older notifications no longer disappear behind many posts of followed accounts. `MastodonBackend.notifications()` gets the wanted `types`; a backend can ignore them.

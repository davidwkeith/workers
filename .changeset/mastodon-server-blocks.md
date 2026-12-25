---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

An app can block a whole server: `GET`, and with `allowWrites` `POST` and `DELETE`, `/api/v1/domain_blocks`.

- Your server takes nothing more from the blocked one, and apps hide its posts and notifications. A boost or a quote of its posts by someone else stays hidden too, and a word search does not find them. These are now also hidden when you block one account.
- It ends the follows in both directions, as Mastodon does. They do not come back when you end the block. The other server is not told that you block it.
- Only the server with the whole name is blocked: `b.example` does not block `a.b.example`.
- When an account that you follow moves to an account or a server that you block, the follow does not go there.

For authors of a `MastodonBackend`: new optional member `serverBlocks`, and `blockingServer` in `BackendRelationship`.

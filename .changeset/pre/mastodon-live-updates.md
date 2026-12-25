---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

An open Mastodon app shows new posts and notifications at once, without a refresh. It keeps one WebSocket open at `GET /api/v1/streaming`, which both instance documents now give. `GET /api/v1/streaming/health` answers `OK`.

- The streams are `user` and `user:notification`. An app gets new posts, edits, deleted posts and notifications, for what its home timeline and its notifications show. Muted and blocked accounts send nothing.
- `createActivitypubMastodonApi` does this with no configuration. The Worker that has the `ActivityPubObject` Durable Object needs the `AUTH_DB` binding. The connections use WebSocket hibernation, so the Durable Object can leave memory while nothing happens.
- When you revoke a token, its connections close.
- If your Worker makes a new `Response` from each answer, keep the WebSocket: `new Response(null, response)` does, for a `101`.
- Fixed: when the origin of a post that a group relayed did not have the post, the hashtags of the post stayed in the index.

For authors of a `MastodonBackend`: a new optional member, `streams`. `readStreamMessage` and `sendStreamEvent` have the protocol.

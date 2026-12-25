---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

An app can edit a post that came from an app. New calls: `PUT /api/v1/statuses/:id` (with `allowWrites`), `GET /api/v1/statuses/:id/source` and `GET /api/v1/statuses/:id/history`. Each account that got the post gets the new text. An edit cannot change who sees the post. A status now has `edited_at`.

**An app can no longer delete a post that came from your site**, and it cannot edit one: the site has the original. Both answer `422`. Before, a delete in an app took such a post away from other servers, but the page on your site stayed.

An edited post of your own now shows once in the app, at its place, with its new text. Before, the edit was a second post.

At the first start after the upgrade, the actor marks the posts that came from an app: each stored `Note` that has no `url`. If your site sent posts without a `url`, an app can edit and delete those older posts. You do not have to do anything.

A `MastodonBackend` of your own can add `editStatus`, `statusSource` and `statusHistory`. `deleteStatus` can now also answer a `BackendRefusal`.

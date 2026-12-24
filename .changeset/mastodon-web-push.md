---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

A Mastodon app that is closed can tell the owner about a mention, a like, a boost or a new follower. Set the new option `webPush` of `@dwk/activitypub` to a VAPID key (a private P-256 JWK in a secret) and a contact address, and bind `AUTH_DB` in the Worker that has the Durable Object. The README tells how to make the key. Without the option nothing changes: the push routes answer `404`, and nothing is sent.

`/api/v1/push/subscription` has `POST`, `GET`, `PUT` and `DELETE`, and needs the owner's token with the `push` scope. Messages are encrypted for the app, in the older format that Ice Cubes reads or in the standard one if the app asks for it. A push that fails is tried again; a subscription that the push service refuses is deleted, and so is that of an app that is signed out.

The list of notifications in the app no longer has likes of other people's posts, which a followed group relays, or the owner's own activities that a group sends back.

`@dwk/mastodon-api` exports `createPushSender` for a different backend, and now depends on `@dwk/safe-fetch`.

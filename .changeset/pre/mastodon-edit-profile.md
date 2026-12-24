---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

Let the owner edit the profile from a Mastodon app. With the new
`editableProfile` option of `@dwk/activitypub` (off by default),
`PATCH /api/v1/accounts/update_credentials` changes the display name, the bio
and the profile fields. The bio is Markdown, and is published as safe HTML. The
change is stored in the actor's Durable Object and wins over the configured
profile, part by part. The actor document, the client API and the `Update` to
followers all show it. It needs the owner's token with the `write` or
`write:accounts` scope.

In the client API, `source.note` is now text and not HTML, so the edit screen of
an app no longer shows tags. For authors of a `MastodonBackend`: `account()` can
return a `profile`, and `updateProfile` is a new optional member.

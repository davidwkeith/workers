---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

An app can take away the avatar and the header that you uploaded, and use Mastodon's newer calls for the profile. New calls: `GET /api/v1/profile`, and with `editableProfile`, `PATCH /api/v1/profile`, `DELETE /api/v1/profile/avatar` and `DELETE /api/v1/profile/header`.

- They change the same profile as `PATCH /api/v1/accounts/update_credentials`, and followers are told in the same way.
- When you take a picture away, the one in your configuration shows again. An app cannot take that one away.
- Correction: the owner's account now says whether you approve followers (`locked`) and want to be found (`discoverable`). Before, it always said no and yes.

For authors of a `MastodonBackend`: `avatar` and `header` in `BackendProfileUpdate` can be `null`, which means that the configured picture applies again. `BackendAccount` has a new optional member `settings`.

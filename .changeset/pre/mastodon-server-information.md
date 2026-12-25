---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

Apps can ask your site about itself. New calls:

- `GET /api/v1/instance/rules`, `/privacy_policy` and `/extended_description` give the new optional `rules`, `privacyPolicy` and `extendedDescription` of the `instance` config. The rules are in the instance documents too, and a report (`POST /api/v1/reports`) can name them. Without a privacy policy, its call answers `404`.
- `GET /api/v1/instance/activity` gives the number of your public posts in each of the last 12 weeks.
- `GET /api/v1/directory` lists only you.
- `GET /api/v1/instance/peers` and `/domain_blocks` are always empty, so that nobody can see whom you know. `/translation_languages` is empty too.
- `GET /oauth/userinfo` gives your name and picture to an app with the `profile` scope. **This path is not below `/api/`**: if your Worker sends paths to the handler one by one, add it.

For authors of a `MastodonBackend`: a new optional member `weeklyPosts`.

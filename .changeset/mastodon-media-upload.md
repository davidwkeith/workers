---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

Post pictures with alternative text from a Mastodon app, with `allowWrites` on and an R2 bucket at the new, optional binding `MEDIA` (the one that `@dwk/micropub` uses will do; a site that has both already needs no change). For a site without `@dwk/micropub`, `MastodonMediaEnv` is the type of the binding. New `POST /api/v2/media` and `/api/v1/media`, `GET`, `PUT` and `DELETE /api/v1/media/:id`, and the files at `/api/v1/media/files/`. `POST /api/v1/statuses` takes `media_ids`, also without text. JPEG, PNG, GIF and WebP are accepted, up to 10 MiB. EXIF data (with the position of the camera) and other data about the owner are taken out before a file is stored. A picture that no post uses is gone after one day.

`PATCH /api/v1/accounts/update_credentials` now also changes the avatar and the header, where the bucket is there.

Both instance documents give the media limits, and v1 has `configuration`. `MediaAttachment.meta` has the size and the focus of a picture. For authors of a `MastodonBackend`: `publishStatus` gets `pictures`, `updateProfile` gets `avatar` and `header`, and `account().profile` can return them.

In `@dwk/activitypub`, a post attachment can have a `focalPoint`, and `content` can be empty when a post has attachments.

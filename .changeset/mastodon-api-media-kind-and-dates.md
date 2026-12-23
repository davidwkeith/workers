---
"@dwk/mastodon-api": patch
---

Render pictures, video and audio from Mastodon with their real `media_attachments` type, and always give a status's `created_at` with milliseconds in UTC. Mastodon federates all media as `Document` with the kind in `mediaType`, which rendered as `"unknown"`, so Ice Cubes did not show it. It federates `published` without milliseconds, which Ice Cubes cannot parse, so it showed the current time.

---
"@dwk/mastodon-api": patch
---

Leave attachments without an absolute http(s) `url` out of `media_attachments`. Mastodon federates a post's link preview as a `Link` attachment with an `href` and no `url`, which rendered as `url: ""`. Ice Cubes refuses an empty URL and showed "An error occurred while loading posts" for the whole home timeline.

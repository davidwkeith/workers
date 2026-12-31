---
"@dwk/webdav": patch
---

Files are sent with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`, so an HTML page or an SVG picture opens without scripts. A site that adds its own policy must send both.

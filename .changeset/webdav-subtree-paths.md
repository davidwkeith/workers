---
"@dwk/store": patch
"@dwk/webdav": patch
"@dwk/solid-pod": patch
---

Folder operations over WebDAV touch only the folder that was named.

- `list(prefix)` and the dead properties match a path exactly. Letter case counts, and a long path is no longer an error.
- A `COPY` or `MOVE` onto a folder that contains the source gives `409` and changes nothing.

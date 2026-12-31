---
"@dwk/solid-pod": patch
---

A WebDAV `COPY` or `MOVE` runs in one SQLite transaction. Before, it deleted the
destination and then copied each file through R2, so an error in the middle left a
part of the folder and lost the old destination. Now the destination and the source
stay as they were. A copy also sends no R2 request; before, it sent some for each
file.

---
"@dwk/solid-pod": patch
---

A WebDAV `MOVE` keeps the auxiliary resources (`.acl` and `.meta`) of what it moves,
also those of the members of a collection. The IRIs in them follow the new name. A
`COPY` works as before.

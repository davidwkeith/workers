---
"@dwk/solid-pod": patch
---

A WebDAV `MOVE` keeps the auxiliary resources (`.acl` and `.meta`) of what it moves,
also those of the members of a collection. In them, the IRI of the resource follows
the new name; the other IRIs, such as a WebID, stay. A `COPY` works as before.

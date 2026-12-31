---
"@dwk/solid-pod": patch
---

A pod keeps its folders and access rules consistent.

- A `DELETE` removes the `.acl` and `.meta` of the resource too, over Solid and WebDAV. A collection that a `COPY` or a `MOVE` replaces keeps its own `.acl`, unless the `MOVE` brings one.
- `PATCH` gives `409` for a file that is not RDF, and for a change to the members of a container.
- A body that is not RDF gives `415` on a container, unless it is empty.
- A `POST` gives `409` when another request took the name in the meantime. A `Slug` of `.` or `..` is not used.
- Files are sent with `Content-Security-Policy: sandbox`, so an HTML page or an SVG picture opens without scripts. A site that adds its own policy must send both.

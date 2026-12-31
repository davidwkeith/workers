---
"@dwk/webdav": minor
---

A `Depth: 0` lock on a collection protects the list of its members
([RFC 4918 §7.4](https://www.rfc-editor.org/rfc/rfc4918#section-7.4)). Before,
another client could add a file to the collection, or delete or move one. Now a
`PUT`, `MKCOL`, `COPY`, `MOVE` or `LOCK` that adds a member, and a `DELETE` or
`MOVE` that removes one, gets `423 Locked` without the lock token. A write to a
member that is there still passes.

`WritePreconditions.guard` takes an optional argument: whether the path is new in
the transaction. A backend that does not pass it still works.

---
"@dwk/solid-pod": minor
---

A Solid write respects a WebDAV lock. Before, a Solid `PUT`, `POST`, `PATCH` or
`DELETE` changed a resource that a WebDAV client had locked, so that client could
lose or overwrite the change. Now the write gets `423 Locked`, unless its `If:` header
has the lock token. A write to an `.acl` is never locked out. The other conditions in
`If:` count too: a false header gives `412`, and one that does not parse gives `400`.
Before, the pod ignored this header.

A delete or a move also removes the locks of the old name, so that name is free at
once and not only after the timeout of the lock.

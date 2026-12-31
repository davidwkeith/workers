---
"@dwk/webdav": minor
---

`MKCOL` checks the locks. Before, it made a collection below one that another
client had locked with `Depth: infinity`. Now it answers `423 Locked`, as a `PUT`
does, unless the `If:` header has the lock token.

`LockStore` has three new methods. `governingLock` finds the lock that blocks a write
of one resource, without the locks of its members. `removeTree` drops the locks of a
deleted or moved resource, and `removeMembers` only those of its members.

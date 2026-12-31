---
"@dwk/solid-pod": minor
---

A WebDAV lock on a container, with `Depth: 0` too, also stops a Solid write that
adds or removes a member. Such a `PUT`, `POST`, `PATCH` or `DELETE` gets
`423 Locked`, unless its `If:` header has the lock token.

A WebDAV `PUT` whose collection another client deletes during the upload gets
`409 Conflict`. Before, it made that collection again.

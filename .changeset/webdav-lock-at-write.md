---
"@dwk/webdav": minor
---

Check the lock again when the body of a `PUT` has arrived, in the transaction of
the write. Before, a client could lock a file during a slow upload, and the upload
still replaced the file. Now it gets `423 Locked`. `PROPPATCH` checks the lock after
its body arrived.

A `WebdavBackend` of your own gets the check as the new optional `guard` in
`WritePreconditions`: call it in `write`, just before you change the file. A backend
that does not call it works as before.

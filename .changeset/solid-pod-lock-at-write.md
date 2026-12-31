---
"@dwk/solid-pod": patch
---

A WebDAV `PUT` no longer replaces a file that another client locked during the
upload. The pod checks the lock in the transaction of the write.

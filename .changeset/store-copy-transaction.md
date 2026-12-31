---
"@dwk/store": minor
---

Add `Store.copy(from, to)` and `Store.transaction(fn)`. `copy` copies the record
of a resource: the copy of a blob points at the same R2 object, so no byte is read
or written. `transaction` commits the synchronous writes in `fn` together, or none
of them. Stored data and the other methods do not change.

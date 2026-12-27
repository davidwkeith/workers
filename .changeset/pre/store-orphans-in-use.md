---
"@dwk/store": patch
"@dwk/solid-pod": patch
"@dwk/remotestorage": patch
---

Keep a file that is in use again, and answer success for a write that is stored.

- `@dwk/store` uploads a streamed body again when no resource points at the object that is already in R2. Before, the object kept its old upload date, and the clean-up job could delete it when a large file was deleted and stored again more than an hour later.
- `@dwk/store` writes the time of the upload in the metadata of each object (`stored-at`). The clean-up job uses it to keep an object that is in use again, also when a message to `GC_DB` was lost.
- `@dwk/store` makes the `orphan_blobs` table when the first replaced or deleted file comes before the first run of the clean-up job.
- `@dwk/solid-pod` and `@dwk/remotestorage` answer success when a write is stored but `GC_DB` does not take its old file. An alarm sends it again after 5 minutes. The new events `solid.gc.forward_failed` and `remotestorage.gc.forward_failed` tell you about it.

---
"@dwk/store": patch
"@dwk/solid-pod": patch
"@dwk/remotestorage": patch
---

Keep a file that is in use again, and answer success for a write that is stored.

- `@dwk/store` uploads a streamed body again when no resource points at the object that is already in R2. Before, the object kept its old upload date, and the clean-up job could delete it when a large file was deleted and stored again more than an hour later.
- `@dwk/store` makes the `orphan_blobs` table when the first replaced or deleted file comes before the first run of the clean-up job.
- `@dwk/solid-pod` and `@dwk/remotestorage` answer success when a write is stored but its old file cannot be put on the clean-up list yet. The next write puts it there.

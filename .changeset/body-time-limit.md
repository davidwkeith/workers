---
"@dwk/safe-fetch": patch
"@dwk/activitypub": patch
---

An answer of another server that does not end no longer holds the work after it.

- `readBodyCapped` and `readBytesCapped` have a time limit for the complete body: 10 seconds, or the new option `timeoutMs`. They return `null` after it.
- In `@dwk/activitypub`, each queue that reads from other servers takes at most about one minute of an alarm. The rest stays due, and the deliveries go out in between.

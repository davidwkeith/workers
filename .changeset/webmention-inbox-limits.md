---
"@dwk/webmention": patch
---

The inbox has limits, so that other sites cannot fill the database.

- `source`, `target` and the links of an author can have 2048 characters, and the name of an author 200. An author link that is not `http(s)` is left out.
- `createD1Inbox` takes 1000 mentions in 24 hours, and `list()` gives the newest 1000. Change this with `dailyLimit` and `listLimit`.

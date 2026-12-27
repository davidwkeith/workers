---
"@dwk/webmention": patch
"@dwk/micropub": patch
---

Read from D1 in one request. Before, each new store checked its tables first, one statement after the other: `createD1Inbox` sent 4 requests for a read, `createMicropubStore` sent 3. A page that makes a store for each request, far away from its database, thus waited 3 or 4 times as long.

Now the stores make their tables one time for each database and isolate. The first read sends those statements in the same request. An inbox from an earlier version still gets its new columns. `init()` of a `@dwk/micropub` store sends its statements each time you call it, so it also makes a table that was deleted. The `@dwk/webmention` stores have no `init()`: after you delete one of their tables, deploy the Worker again.

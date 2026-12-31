---
"@dwk/indieauth": patch
"@dwk/websub": patch
"@dwk/vc": patch
---

Read from D1 in one request. Before, each new store checked its tables first, one statement after the other. A check of a token in `@dwk/indieauth` sent 6 requests, a read of the subscriptions in `@dwk/websub` sent 4, and a status list in `@dwk/vc` sent 3. `@dwk/micropub` and `@dwk/microsub` check a token with the `@dwk/indieauth` store, so their requests are faster too.

Now the stores make their tables one time for each database and isolate, as those of `@dwk/webmention` and `@dwk/micropub` do. The first read sends those statements in the same request. A database from an earlier version still gets its new columns. A new code or token and the removal of the expired ones also go in one request. The check of a credential's status in `@dwk/vc` still fails when its table is missing.

`init()` of the `@dwk/indieauth` and `@dwk/vc` stores sends its statements each time you call it, so it also makes a table that was deleted. The `@dwk/websub` store has no `init()`: after you delete one of its tables, deploy the Worker again.

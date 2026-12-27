---
"@dwk/cf-shims": patch
---

Run D1 batches that start at the same moment. On a Node host, all requests share one SQLite connection, and a batch waited before the end of its transaction. A second batch in that moment failed with `cannot start a transaction within a transaction`.

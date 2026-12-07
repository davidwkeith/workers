---
"@dwk/rdf": patch
---

`writeTurtle` resolves an empty string, not `undefined`, when n3's writer yields no result (typed as possible by `@types/n3` 1.26.6).

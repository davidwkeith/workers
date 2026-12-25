---
"@dwk/vc": patch
---

A check of a credential has limits: 256 KB for the request, 10 proofs, 1024 characters for a base58 value and 4 MB for a decoded status list. The status list is read only when the proof is correct.

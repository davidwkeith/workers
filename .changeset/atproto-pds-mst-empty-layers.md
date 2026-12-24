---
"@dwk/atproto-pds": patch
---

Fix the repository root when a layer of the Merkle Search Tree has no key of its
own. The tree skipped that layer, so other AT Protocol software computed a
different root for the same records. The published interop test files now pin the
roots. The root of an existing repository can change: `getRepo` now signs a new
commit first when the stored commit does not point to the current tree.

`verifyData` now also refuses a P-256 signature that is not low-S, as it already
did for secp256k1, and `isValidTid` refuses a TID with the top bit set.

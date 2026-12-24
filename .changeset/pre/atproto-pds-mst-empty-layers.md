---
"@dwk/atproto-pds": patch
---

Two faults made other AT Protocol software refuse a repository. The published
interop test files now run in the tests and pin both.

- The Merkle Search Tree skipped a layer that has no key of its own, so the
  repository root was wrong for many repositories.
- A signature with a `secp256k1` key used SHA-256 two times instead of one, and
  the verifier did the same. P-256, the default, was not affected.

A repository from an earlier version signs its head again, once, before it serves
the first request. It announces the new head with a `#sync` event on the
firehose. A `did:plc` that an earlier version created has a genesis operation with
such a signature, and the PLC directory refuses it. Create that account again.

`verifyData` now also refuses a P-256 signature that is not low-S, as it already
did for secp256k1, and `isValidTid` refuses a TID with the top bit set.

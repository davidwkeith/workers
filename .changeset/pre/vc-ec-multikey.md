---
"@dwk/vc": minor
---

`verifyProof` accepts P-256 and P-384 keys published as a Multikey
(`publicKeyMultibase`) for `ecdsa-jcs-2019`, not only as a `publicKeyJwk`.
`decodeMultikey` decodes them too: its `keyType` can now be `"P-256"` or `"P-384"`,
with the uncompressed point in `rawPublicKey`. The published W3C vectors for both JCS
cryptosuites run with the tests.

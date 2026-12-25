---
"@dwk/vc": patch
---

A credential is verified only with a key of its issuer: the DID of the verification method must be the issuer's, and the issuer's DID document must have the method in `assertionMethod`. A `did:web` identifier with a URL delimiter in its host or path is refused.

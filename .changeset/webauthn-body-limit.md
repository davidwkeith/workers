---
"@dwk/webauthn": patch
---

A request body has a limit of 64 KB. A larger `Content-Length` gets `413`, and a body that cannot be read in full gets `400` with `body_unreadable`.

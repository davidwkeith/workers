---
"@dwk/micropub": patch
---

Answer `insufficient_scope` with HTTP 401, as the Micropub error table specifies (not RFC 6750's 403); micropub.rocks test 804 checks for it.

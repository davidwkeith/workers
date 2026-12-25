---
"@dwk/webmention": patch
---

A stored mention stays when its source has a problem. The queue consumer removes it only when the source has no link any more, or answers `404` or `410`. When the source does not answer, or answers `408`, `429` or `5xx`, the check runs again later.

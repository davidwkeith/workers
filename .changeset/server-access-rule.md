---
"@dwk/server": patch
---

Use the current packages in the self-host image. The image asks for an access rule before a passkey is registered: set `authorize` in your composition. D1 batches that start at the same moment no longer fail with `cannot start a transaction within a transaction`.

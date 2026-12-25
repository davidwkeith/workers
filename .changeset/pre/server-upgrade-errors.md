---
"@dwk/server": patch
---

The server continues when a WebSocket upgrade request has a target that is not a URL (it answers `400`) and when a client disconnects during the upgrade.

---
"@dwk/server": patch
---

The self-hosted server takes less from a request, and nothing from an example.

- `request.url` always has the configured public origin, whatever the request target is. The choice of the mount and WebSocket upgrades follow the same rule.
- The reference `docker-compose.yml` starts only with your own `DWK_S3_ACCESS_KEY_ID`, `DWK_S3_SECRET_ACCESS_KEY` and `DWK_TOKEN_SIGNING_KEY`, and `.env.example` leaves them empty. The ports of sqld and MinIO are open on `127.0.0.1` only.

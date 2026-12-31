---
"@dwk/cf-shims": patch
---

A Durable Object on Node reads the first 2 MiB of a request body before the request takes its turn, so a slow client does not hold the other requests to that object. The rest of a larger body is streamed, as before.

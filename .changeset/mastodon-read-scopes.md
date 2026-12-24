---
"@dwk/mastodon-api": patch
---

An app can read only what the owner approved. Before, the read calls checked that the token was valid, but not its scope: an app that was approved only for `push` could read the home timeline, private posts included. Each read call now needs the scope that Mastodon's documentation gives for it (`read`, or for example `read:statuses`), and `POST /api/v1/markers` needs `write:statuses`. Without the scope the answer is `403`. An app that asked for `read write follow push`, as Ice Cubes, Tusky, Phanpy and Elk do, works as before.

Web apps can now read the `Link` header, which has the address of the next page, and send `Idempotency-Key` with a new post.

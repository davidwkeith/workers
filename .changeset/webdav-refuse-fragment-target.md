---
"@dwk/webdav": patch
---

Refuse a request whose URL carries a `#fragment` with `400` instead of acting on
the URL without it (RFC 9112 §3.2, litmus `delete_fragment`, issue #635). Before,
`DELETE /frag/#ment` removed the whole `/frag/` collection on a host that passes
the raw request-target through, such as `@dwk/server`. The Workers
runtime (workerd) strips the fragment before the Worker runs, so a Worker cannot
detect it.

---
"@dwk/solid-pod": patch
---

Answer `400` when the RDF body of an LDP `PUT` or `POST` does not parse. Before,
the pod answered `500`. The WebDAV door does not change.

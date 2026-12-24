---
"@dwk/solid-pod": patch
---

Answer `400` when the RDF body of a `PUT` or a `POST` does not parse. Before,
the pod answered `500`.

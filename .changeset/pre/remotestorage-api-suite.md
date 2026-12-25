---
"@dwk/remotestorage": patch
---

Correct what the remoteStorage API test suite found on Cloudflare:

- Reads ask the network not to compress the body. Cloudflare compressed it, which made the `ETag` weak and removed `Content-Length`, so an app that sent the `ETag` back in `If-Match` got `412`.
- A document keeps its whole `Content-Type`. Before, the parameters were lost.
- A folder listing gives decoded names, and the `Content-Length` and `Last-Modified` of each document. All percent-encoded spellings of a name are now the same document. Documents that are already stored get the new form of their name at the first request, with a new `ETag`; if two of them had the same name, the one written last stays. A path with an encoded slash or a malformed encoding gives `400`.
- A `PUT` with `Content-Range` gives `400` and changes nothing. Before, the part replaced the whole document.
- A `DELETE` with `If-Match` for a document that does not exist gives `412`, not `404`.

---
"@dwk/micropub": patch
---

With `fediverse` set, a `syndication` URL in the outbox of the actor comes only from the server, which records each copy that it publishes. Such a URL from a client is left out, so a delete or a private update of a post retracts only the copies of that post.

---
"@dwk/activitypub": patch
---

The key of a signature must come from the account that it names. The key document needs an ActivityPub media type, and a key in a document of its own must also be in the document of the account. The check of a relayed object at its origin asks for the same media type.

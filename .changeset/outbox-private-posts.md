---
"@dwk/activitypub": patch
---

Keep a post for named readers private when it is published as raw ActivityPub (`POST <actor>/outbox`). A `Create` or `Update` whose `to`/`cc` name someone but not the public went to every follower, and anyone could read it in the outbox collection and at its address. It now goes only to those whom it names, and is not served in public; so does an `Update`, `Delete` or `Announce` of it. Posts that are in the outbox already are corrected on the first start. An activity with no addressing stays public. An addressing entry without an id is now refused with `400`.

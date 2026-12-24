---
"@dwk/activitypub": patch
---

`listInteractions` returns only replies that are for the public (public or unlisted), also after an edit, and leaves out followers-only boosts. It also returned followers-only and direct replies, so a site that shows this list on its pages showed a private reply to everyone. A site that keeps a copy of the list removes such a reply when it reads the list again.

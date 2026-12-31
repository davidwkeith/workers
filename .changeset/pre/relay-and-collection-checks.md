---
"@dwk/activitypub": patch
---

Public answers follow the state of the actor more closely.

- What a followed group relays is stored with the text of its origin, after the origin confirmed the post, its author and its address.
- `followers` and the follower count have only accepted followers.
- `listInteractions` leaves out blocked accounts and servers.
- The address of an edit answers `410` after the post is deleted, as the address of the post does.

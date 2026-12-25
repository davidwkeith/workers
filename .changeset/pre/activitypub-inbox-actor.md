---
"@dwk/activitypub": patch
---

The inbox is stricter about the sender of an activity, and forwards fewer unusual activities. Update to this version.

- An activity must name the account that signed it as its `actor`. Others get `403`.
- The inbox forwards an activity to the followers only when it has the usual names and a known `@context`. It still stores one that it does not forward. Activities with the `@context` documents of Pleroma, Akkoma, Lemmy or GoToSocial are not forwarded.

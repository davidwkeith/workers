---
"@dwk/activitypub": minor
---

Add `createRemoteInteraction`, the page that another fediverse site opens when
its visitor presses Follow and names this site as their home server
(`/authorize_interaction?uri=…`, until now a 404). It shows the account to the
owner and follows it when they press Follow. The composer mounts it and supplies
the owner sign-in (`authenticateOwner`). `remoteInteractionLinks(url)` gives the
WebFinger templates for it. For a post, the page says that reply, like and boost
are not possible there yet.

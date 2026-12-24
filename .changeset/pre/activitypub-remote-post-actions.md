---
"@dwk/activitypub": minor
---

The page of `createRemoteInteraction` can reply to a post, like it and boost it, and take a like or a boost back. Before, it only said that this was not possible yet. The actor need not hold the post. A reply is never for more people than the post that it answers, and only a public or unlisted post can be boosted. `remoteInteractionLinks` also gives the FEP-3b86 `Object` intent.

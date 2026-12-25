---
"@dwk/websub": patch
---

The hub sends less on behalf of strangers.

- A ping distributes the content of a topic only when it is not the same as last time.
- A delivery does not follow redirects.
- A topic can have 1000 subscriptions, and 100 with a callback on the same origin. Change this with `maxPerTopic` and `maxPerOrigin` of `createD1SubscriptionStore`.

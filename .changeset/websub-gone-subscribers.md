---
"@dwk/websub": patch
---

Stop the retries to a subscriber that is gone. Before each try of a delivery, the hub reads the subscription again: it drops the delivery when the subscriber left or the lease ended, and it signs with the secret of the last renewal. A `410` from the callback ends the subscription, as [WebSub § 7](https://www.w3.org/TR/websub/) permits. Before, each retry still went out, for about 4 hours with 10 retries.

`DeliverJob` has no `secret` now. Jobs that wait on the queue work with this version, but an earlier version cannot send the new jobs: before you go back to one, let the queue drain. `SubscriptionStore.remove` gets an optional third parameter, `createdAt`; a store that ignores it works.

---
"@dwk/activitypub": minor
---

Let the owner see what happened to a follow that was not accepted. `GET <actor>/following/pending`, behind the publish token, lists each one as `pending` (delivered, no answer), `undelivered` (with the HTTP status of the last try, and whether it still retries) or `rejected`, with the date of the follow and of the last try. Before, a rejected follow was deleted and a failed delivery was only logged, so both looked like a follow that was never sent. A rejection is kept for 30 days. A follow sent before this version can read `unknown`, because its result was not stored: follow again to find out. In the Mastodon client API, a follow whose delivery was given up is no longer `requested`. The public `/following` collection does not change.

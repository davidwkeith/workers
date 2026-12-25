---
"@dwk/activitypub": patch
---

The inbox has limits, so that other servers cannot fill the storage of the actor.

- An activity can have 256 KB. Before, it was 2 MB. Stored activities above that stay stored, but are not shown any more.
- Accounts that you do not follow can store 10 MB per server and 100 MB together each day. After that, the inbox answers `429`, and the server can try again.
- The inbox forwards only answers to something that you published. A forward goes one time to each server, after your own posts, and no longer stores a copy for each follower.

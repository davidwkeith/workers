---
"@dwk/webmention": patch
---

Read only the mentions of one page. `createD1Inbox(db).list(target)` has a new index on the target. Before, each such read examined all mentions, and D1 charges for each row that it reads. The index writes one more row for each mention that arrives or is verified again. An existing inbox gets the index with its first request.

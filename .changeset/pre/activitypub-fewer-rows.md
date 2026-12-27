---
"@dwk/activitypub": patch
---

Read and write fewer rows, and send one copy of a post to each inbox.

- The home, public and account timelines of an app read one page of the inbox in order. Before, SQLite read and sorted almost the full inbox for each page. The timeline of a list is also in order, but still passes over the posts of other accounts.
- A request that changes nothing writes no rows. Before, each request to the actor's Durable Object wrote its delivery settings again, 7 rows or more. The free plan has a limit of 100,000 written rows a day.
- A post, and a group's boost, goes one time to an inbox that many followers share. Before, a server got one copy for each follower that it has.

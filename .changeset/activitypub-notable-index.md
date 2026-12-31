---
"@dwk/activitypub": patch
---

Read the notifications of a Mastodon app without the posts in between. The first page, the unread count that an app asks for again and again, and the groups of notifications examined the full inbox. In a test with 50,000 inbox rows and 50 notifications, the first page took 213 ms and now takes 11 ms, and the count took 19 ms and now takes 1 ms.

The inbox has a new column `notable` with an index of only those rows. Each notification that arrives writes two more rows, and any other activity writes none. The first read after the upgrade marks the older rows, one time, so it still takes as long as before. If you go back to an earlier version and upgrade again later, the list does not have the notifications that came in between.

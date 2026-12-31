---
"@dwk/microsub": minor
---

Read from D1 in one request, and read fewer rows.

- The store makes its tables one time for each database and isolate, and the first read sends those statements in the same request. Before, each new store sent them in a request of their own. `init()` sends its statements each time you call it, so it also makes a table that was deleted.
- The list of channels gets all unread counts in one read. Before, it sent one count for each channel. `listChannels({ unread: true })` gives each channel its `unread` count; a store of your own can be without that option.
- A new index finds the channels that follow a feed. Before, each poll of a feed read all follows. The index writes one more row when you follow or unfollow a feed. An existing database gets it with the first request.

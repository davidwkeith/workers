---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

Polls work in Mastodon apps. An app shows the polls of others with their results, and with `allowWrites` you can vote (`POST /api/v1/polls/:id/votes`) and post a poll of your own (`poll` in `POST /api/v1/statuses`). `GET /api/v1/polls/:id` gives one poll.

- Only the author of a poll gets your vote. It is not in your public outbox.
- Votes for your poll are counted once for each person, and are not replies or notifications. Other servers get the results 3 minutes after a vote and at the end. Then the list of who voted is deleted.
- New results of a poll go into the post that you see already. The first start after the upgrade removes the stored copies that an older version made of them.
- An edit keeps the poll of a post as it is. Different options are refused.
- A scheduled post can have a poll. The time to vote starts when the post goes out.
- An open app gets new results as a live update.
- There is no notification when a poll ends.

For authors of a `MastodonBackend`: new optional member `vote`, `pollVotes` in `BackendViewer`, and `poll` in `BackendPublishInput`. A backend with `publishStatus` now gets posts with a `poll`, and must publish the poll or refuse the post. `readPoll`, `isPollEnded` and `isSamePoll` read an ActivityStreams `Question`.

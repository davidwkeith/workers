# @dwk/activitypub

## 1.0.0-beta.36

### Patch Changes

- 051ecf3: Read the notifications of a Mastodon app without the posts in between. The first page, the unread count that an app asks for again and again, and the groups of notifications examined the full inbox. In a test with 50,000 inbox rows and 50 notifications, the first page took 213 ms and now takes 11 ms, and the count took 19 ms and now takes 1 ms.

  The inbox has a new column `notable` with an index of only those rows. Each notification that arrives writes two more rows, and any other activity writes none. The first read after the upgrade marks the older rows, one time, so it still takes as long as before. If you go back to an earlier version and upgrade again later, the list does not have the notifications that came in between.

- 31d8932: Public answers follow the state of the actor more closely.

  - What a followed group relays is stored with the text of its origin, after the origin confirmed the post, its author and its address.
  - `followers` and the follower count have only accepted followers.
  - `listInteractions` leaves out blocked accounts and servers.
  - The address of an edit answers `410` after the post is deleted, as the address of the post does.

- Updated dependencies [6b21a1b]
- Updated dependencies [f1fbc2a]
  - @dwk/mastodon-api@1.0.0-beta.16

## 1.0.0-beta.35

### Patch Changes

- 4cdcc09: Use the stable versions of `@dwk/ldn` and `@dwk/vc`.

## 1.0.0-beta.34

### Patch Changes

- c9e9872: An alarm that wakes the actor's Durable Object knows the actor's addresses, also when it is the first work after an upgrade. Before, two things could fail when no request came first: an open app missed the live update of a quote that its author had just permitted, and a push alert for a quote came late or not at all.
- ec58789: Read and write fewer rows, and send one copy of a post to each inbox.

  - The home, public and account timelines of an app read one page of the inbox in order. Before, SQLite read and sorted almost the full inbox for each page. The timeline of a list is also in order, but still passes over the posts of other accounts.
  - A request that changes nothing writes no rows. Before, each request to the actor's Durable Object wrote its delivery settings again, 7 rows or more. The free plan has a limit of 100,000 written rows a day.
  - A post, and a group's boost, goes one time to an inbox that many followers share. Before, a server got one copy for each follower that it has.

- Updated dependencies [defedd4]
- Updated dependencies [c7cbbb4]
- Updated dependencies [defedd4]
  - @dwk/vc@1.0.0-beta.7
  - @dwk/mastodon-api@1.0.0-beta.15

## 1.0.0-beta.33

### Minor Changes

- 22163ba: Quotes work in Mastodon apps, with the permission of the quoted author ([FEP-044f](https://codeberg.org/fediverse/fep/src/branch/main/fep/044f/fep-044f.md)). With `allowWrites`, you can quote a post (`quoted_status_id` in `POST /api/v1/statuses`) and say who can quote yours (`quote_approval_policy`, or `PUT /api/v1/statuses/:id/interaction_policy`). `GET /api/v1/statuses/:id/quotes` lists who quoted a post, and `POST /api/v1/statuses/:id/quotes/:quoting_status_id/revoke` takes a quote back.

  - Another server that asks to quote your post gets its answer at once from the policy of the post. **A new public or unlisted post from an app permits everyone**, as in Mastodon. A post from your site permits nobody until you change that in an app.
  - Your quote is `pending` until the author's server answers. Then everyone who has your post gets the permission.
  - A quote in a post of someone else shows only after the quoted author's server confirms the permission. Before, it showed without one. Quotes from Misskey and Pleroma have no permission, and show as before.
  - A quote of your post is a notification of the type `quote`, also as a push alert. It is in your home timeline only when you follow its author.
  - An `Update` that changes only the permission or the policy goes into the post that you see already, and is no second post.
  - The first start after the upgrade reads the stored posts once to find their quotes.

  `GET <actor>/quote_authorizations/<id>` is a new public address. A Worker that sends only some of the addresses under the actor to `createActivityPub` must send this one too.

  For authors of a `MastodonBackend`: new optional members `setQuotePolicy`, `quotes` and `revokeQuote`; `quoteState` and `quoteApproval` in `BackendEntry`; `quotes` in its `interactions`; `quotedStatusId` and `quotePolicy` in `BackendPublishInput`. A backend with `publishStatus` now gets posts with a `quotedStatusId`, and must publish the quote or refuse the post. `NOTIFICATION_TYPES` has `quote`.

### Patch Changes

- b5ce250: Correct two faults with Friendica and Pixelfed. Outbound deliveries are now signed with draft-cavage first, and with RFC 9421 only when a peer rejects that (`400`/`401`/`403`): Friendica 2026.05 and Pixelfed 0.15.2 answer `2xx` to an RFC 9421 signature that they cannot read, and then drop the activity. A `Follow` and its `Undo` are no longer deduped by `id`, because these servers send the next one with the same id, and it was lost.
- Updated dependencies [22163ba]
  - @dwk/mastodon-api@1.0.0-beta.14

## 1.0.0-beta.32

### Patch Changes

- cc02b07: A document with more than 100 levels is not stored. The inbox answers `400`, and the profile of such an account is not kept. The database cannot read a row like that, so one stopped searches and other calls. The first start deletes such profiles from the cache.
- 5d21340: The home timeline and its live stream show only posts from accounts, or relayed by groups, that the owner followed when the post came or follows now. Posts that are already stored show as before.
- 3266585: The inbox has limits, so that other servers cannot fill the storage of the actor.

  - An activity can have 256 KB. Before, it was 2 MB. Stored activities above that stay stored, but are not shown any more.
  - Accounts that you do not follow can store 10 MB per server and 100 MB together each day. After that, the inbox answers `429`, and the server can try again.
  - The inbox forwards only answers to something that you published. A forward goes one time to each server, after your own posts, and no longer stores a copy for each follower.

- 655241f: `listInteractions` gives only links on the server of the remote author, for the author and for the interaction. An account counts one time as a like, and one time as a boost, for each post.
- bc3cf7c: The key of a signature must come from the account that it names. The key document needs an ActivityPub media type, and a key in a document of its own must also be in the document of the account. The check of a relayed object at its origin asks for the same media type.
- c494d89: The inbox takes only ids of the sender's own server. It refuses a `Create` or `Update` with an object on another origin (`403`), and ignores an activity `id` on another origin. The stored `actor` is always the address of the signer.
- 78a5c2b: An answer of another server that does not end no longer holds the work after it.

  - `readBodyCapped` and `readBytesCapped` have a time limit for the complete body: 10 seconds, or the new option `timeoutMs`. They return `null` after it.
  - In `@dwk/activitypub`, each queue that reads from other servers takes at most about one minute of an alarm. The rest stays due, and the deliveries go out in between.

- Updated dependencies [8d6b89b]
- Updated dependencies [d7458ba]
- Updated dependencies [6f22771]
- Updated dependencies [de966ae]
  - @dwk/mastodon-api@1.0.0-beta.13
  - @dwk/vc@1.0.0-beta.6

## 1.0.0-beta.31

### Minor Changes

- feac5e2: Collections of accounts, as in Mastodon 4.6: `GET /api/v1/accounts/:id/collections` and `/in_collections`, `GET /api/v1/collections/:id`, and with `allowWrites` the calls that make, change and delete a collection and its items.

  - An account is in a collection only after its own server agreed. Until then nobody but the owner and that account knows that it was asked.
  - **Your actor document now says who can put you in a collection, and your server answers the requests.** As in Mastodon, that is everyone; only followers with `manuallyApprovesFollowers`; or nobody with `discoverable: false`. You can leave each collection. The new text in the document alone sends nothing to your followers.
  - Apps show collections only for `api_versions.mastodon` 10 or higher. This package still reports a lower version, so apps do not show them yet.

  For authors of a `MastodonBackend`: new optional member `collections`, `featureApproval` in `BackendActorProfile` and `BackendAccountSettings`, and `403` in `BackendRefusal`.

- 68a7b66: An app shows your direct messages as conversations. Before, the list was always empty. `GET /api/v1/conversations` gives them, and `GET /api/v1/timelines/direct` gives the same posts one by one. With `allowWrites`, `POST /api/v1/conversations/:id/read` marks one as read, and `DELETE /api/v1/conversations/:id` takes it out of the list and keeps the posts.

  Your older direct messages are there after the upgrade, all of them marked as read. Only you can see any of this, and nothing about it is sent to anyone.

  For authors of a `MastodonBackend`: a new optional member `conversations`.

- 466fcfc: You can show accounts and hashtags on your profile from a Mastodon app. With `allowWrites`, these calls are new:

  - Accounts that you follow: `POST /api/v1/accounts/:id/endorse` and `/unendorse` (also under the older names `/pin` and `/unpin`), `GET /api/v1/endorsements` and `GET /api/v1/accounts/:id/endorsements`. The last one needs no token, as in Mastodon: anyone can read whom you show. An account goes from the list when you stop following it, or when it moves.
  - Hashtags, 10 at most: `GET` and `POST /api/v1/featured_tags`, `DELETE /api/v1/featured_tags/:id`, `GET /api/v1/featured_tags/suggestions`, and `POST /api/v1/tags/:name/feature` and `/unfeature`. `GET /api/v1/accounts/:id/featured_tags` was always empty before. The number with each hashtag counts your public posts only.
  - `GET /api/v1/accounts/:id/statuses` takes `tagged`, which an app sends when you tap a featured hashtag.

  Neither list goes to other servers, so a visitor there does not see them.

  For authors of a `MastodonBackend`: a new optional member `featured`, `endorsed` in `BackendRelationship`, `featuring` in `BackendHashtag`, and `hashtag` in `BackendStatusFilter`. A backend with `accountStatuses` or `ownStatuses` must apply that filter.

- 98e430a: An open Mastodon app shows new posts and notifications at once, without a refresh. It keeps one WebSocket open at `GET /api/v1/streaming`, which both instance documents now give. `GET /api/v1/streaming/health` answers `OK`.

  - The streams are `user` and `user:notification`. An app gets new posts, edits, deleted posts and notifications, for what its home timeline and its notifications show. Muted and blocked accounts send nothing.
  - `createActivitypubMastodonApi` does this with no configuration. The Worker that has the `ActivityPubObject` Durable Object needs the `AUTH_DB` binding. The connections use WebSocket hibernation, so the Durable Object can leave memory while nothing happens.
  - When you revoke a token, its connections close.
  - If your Worker makes a new `Response` from each answer, keep the WebSocket: `new Response(null, response)` does, for a `101`.
  - Fixed: when the origin of a post that a group relayed did not have the post, the hashtags of the post stayed in the index.

  For authors of a `MastodonBackend`: a new optional member, `streams`. `readStreamMessage` and `sendStreamEvent` have the protocol.

- b1ef50c: An app can show notifications in groups: the likes of one post, the boosts of one post, and new followers, each for 12 hours at most. `GET /api/v2/notifications` now has these groups, and each one counts all its notifications. New calls: `GET /api/v2/notifications/:group_key`, `GET /api/v2/notifications/:group_key/accounts`, `GET /api/v2/notifications/unread_count` and `POST /api/v2/notifications/:group_key/dismiss`. The last one needs `allowWrites` and the `write:notifications` scope.

  The Metrics view of Ice Cubes keeps the numbers that it read before, so it can count the likes, boosts and follows of the day of the upgrade two times.

  A `MastodonBackend` of your own can add `notificationGroups`, `notificationGroup`, `notificationGroupAccounts`, `unreadNotificationGroups` and `dismissNotificationGroup`. Without the first one, each notification stays in a group of its own; without another one, its call answers `404`.

  At the first start after the upgrade, the actor makes an index of its stored activities. You do not have to do anything.

- 52642ea: The owner can choose in an app which notifications to filter: from accounts that they do not follow, from accounts that do not follow them, from new accounts, and direct mentions that nobody asked for. A filtered notification waits in a request, one for each account, that the owner accepts or dismisses. A dropped one does not show at all. **Until the owner changes the policy, everything shows as before.**

  New calls: `GET` and `PATCH /api/v2/notifications/policy`, `GET /api/v1/notifications/requests`, `/requests/:id` and `/requests/merged`, and `POST /api/v1/notifications/requests/:id/accept` and `/dismiss`, or `/requests/accept` and `/dismiss` for more than one. The calls that change something need `allowWrites` and the `write:notifications` scope. The lists of notifications accept `include_filtered`.

  `GET /api/v1/timelines/link?url=` shows the public posts on this server with a link to that address.

  A `MastodonBackend` of your own can add `notificationFilter`. Without it, the policy shows everything and cannot be changed. `publicTimeline` can get a `link`, and `notifications` an `actor` and `includeFiltered`.

- de7b6f2: An app can show who liked and boosted a post, pin a post to the profile, and mute a thread. New calls: `GET /api/v1/statuses` (several posts by id), `GET /api/v1/statuses/:id/favourited_by` and `/reblogged_by`, and with `allowWrites`, `POST /api/v1/statuses/:id/pin`, `/unpin`, `/mute` and `/unmute`. `GET /api/v1/accounts/:id/statuses?pinned=true` gives the owner's pinned posts.

  - The lists of likes and boosts have only the accounts that your server knows of. For a post of someone else that is a part.
  - You can pin 5 public or unlisted posts. Other servers show them on your profile: the actor document now names a `featured` collection, at `<actor>/collections/featured`. The first pin sends your profile to the servers of your followers one time, because they do not know the collection yet.
  - A muted thread gives no notifications and no push. Nobody else learns of it.

  For authors of a `MastodonBackend`: new optional members `interactedBy`, `setPinned`, `pinnedStatuses` and `setThreadMuted`, and `muted` and `pinned` in `BackendViewer`.

- 714b799: Polls work in Mastodon apps. An app shows the polls of others with their results, and with `allowWrites` you can vote (`POST /api/v1/polls/:id/votes`) and post a poll of your own (`poll` in `POST /api/v1/statuses`). `GET /api/v1/polls/:id` gives one poll.

  - Only the author of a poll gets your vote. It is not in your public outbox.
  - Votes for your poll are counted once for each person, and are not replies or notifications. Other servers get the results 3 minutes after a vote and at the end. Then the list of who voted is deleted.
  - New results of a poll go into the post that you see already. The first start after the upgrade removes the stored copies that an older version made of them.
  - An edit keeps the poll of a post as it is. Different options are refused.
  - A scheduled post can have a poll. The time to vote starts when the post goes out.
  - An open app gets new results as a live update.
  - There is no notification when a poll ends.

  For authors of a `MastodonBackend`: new optional member `vote`, `pollVotes` in `BackendViewer`, and `poll` in `BackendPublishInput`. A backend with `publishStatus` now gets posts with a `poll`, and must publish the poll or refuse the post. `readPoll`, `isPollEnded` and `isSamePoll` read an ActivityStreams `Question`.

- d0fa76e: An app can take away the avatar and the header that you uploaded, and use Mastodon's newer calls for the profile. New calls: `GET /api/v1/profile`, and with `editableProfile`, `PATCH /api/v1/profile`, `DELETE /api/v1/profile/avatar` and `DELETE /api/v1/profile/header`.

  - They change the same profile as `PATCH /api/v1/accounts/update_credentials`, and followers are told in the same way.
  - When you take a picture away, the one in your configuration shows again. An app cannot take that one away.
  - Correction: the owner's account now says whether you approve followers (`locked`) and want to be found (`discoverable`). Before, it always said no and yes.

  For authors of a `MastodonBackend`: `avatar` and `header` in `BackendProfileUpdate` can be `null`, which means that the configured picture applies again. `BackendAccount` has a new optional member `settings`.

- 6428ae7: The site reports Mastodon version 4.3.0, and `2` in the new `api_versions.mastodon`. It was 4.2.0. Apps read this and then use what the last changes added:

  - Ice Cubes, Phanpy and the official Mastodon apps show the notifications in groups.
  - Ice Cubes and Phanpy show the settings of the notification filter, and the requests.
  - Phanpy gets the posts above the replies in a timeline in one call.

  An app that is open during the upgrade can need a restart to see the new version.

  New fields: `group_key` on each notification, also on a live one; `indexable` and `hide_collections` on accounts; `icon` on the instance, always empty.

  Fixed: Phanpy cannot hold the id of a notification exactly, so one that you read could stay unread.

  For authors of a `MastodonBackend`: give each notification its `groupKey`, the `key` of its group in `notificationGroups`. Without it, Ice Cubes shows a live notification on a line of its own.

- 48080e0: An app can report an account, and posts of it, to the server of that account. New call, with `allowWrites`: `POST /api/v1/reports`.

  - When the app forwards the report, it goes to that one server. Tusky and Elk call the copy "anonymized", but the moderators there see that it comes from you: your server has no other account to sign with.
  - When the app does not forward it, your server only keeps the report. Ice Cubes never forwards, so a report from Ice Cubes reaches nobody.
  - No report is in your public outbox. Your server deletes each one after `reportRetentionDays` of `@dwk/activitypub` (30 days). No call reads it before that.

  For authors of a `MastodonBackend`: a new optional member `report`.

- 67301b9: You can write a post in an app and choose when it goes out. Before, a post with `scheduled_at` was refused. With `allowWrites`, `POST /api/v1/statuses` with `scheduled_at` keeps the post, and your server publishes it at that time, one time. New calls: `GET /api/v1/scheduled_statuses`, and `GET`, `PUT` and `DELETE /api/v1/scheduled_statuses/:id` to see a post that waits, to change its time and to cancel it.

  - The time must be more than 5 minutes from now, and 300 posts can wait at most. A time in the past is refused; Mastodon publishes such a post at once.
  - Nobody else can see a post before its time.
  - A post that waits still goes out after you turn `allowWrites` off. Cancel it first.

  For authors of a `MastodonBackend`: a new optional member `scheduled`.

- c32c4f6: An app can block a whole server: `GET`, and with `allowWrites` `POST` and `DELETE`, `/api/v1/domain_blocks`.

  - Your server takes nothing more from the blocked one, and apps hide its posts and notifications. A boost or a quote of its posts by someone else stays hidden too, and a word search does not find them. These are now also hidden when you block one account.
  - It ends the follows in both directions, as Mastodon does. They do not come back when you end the block. The other server is not told that you block it.
  - Only the server with the whole name is blocked: `b.example` does not block `a.b.example`.
  - When an account that you follow moves to an account or a server that you block, the follow does not go there.

  For authors of a `MastodonBackend`: new optional member `serverBlocks`, and `blockingServer` in `BackendRelationship`.

- 9a59e44: Apps can ask your site about itself. New calls:

  - `GET /api/v1/instance/rules`, `/privacy_policy` and `/extended_description` give the new optional `rules`, `privacyPolicy` and `extendedDescription` of the `instance` config. The rules are in the instance documents too, and a report (`POST /api/v1/reports`) can name them. Without a privacy policy, its call answers `404`.
  - `GET /api/v1/instance/activity` gives the number of your public posts in each of the last 12 weeks.
  - `GET /api/v1/directory` lists only you.
  - `GET /api/v1/instance/peers` and `/domain_blocks` are always empty, so that nobody can see whom you know. `/translation_languages` is empty too.
  - `GET /oauth/userinfo` gives your name and picture to an app with the `profile` scope. **This path is not below `/api/`**: if your Worker sends paths to the handler one by one, add it.

  For authors of a `MastodonBackend`: a new optional member `weeklyPosts`.

### Patch Changes

- 52ee5c9: The inbox is stricter about the sender of an activity, and forwards fewer unusual activities. Update to this version.

  - An activity must name the account that signed it as its `actor`. Others get `403`.
  - The inbox forwards an activity to the followers only when it has the usual names and a known `@context`. It still stores one that it does not forward. Activities with the `@context` documents of Pleroma, Akkoma, Lemmy or GoToSocial are not forwarded.

- Updated dependencies [feac5e2]
- Updated dependencies [68a7b66]
- Updated dependencies [466fcfc]
- Updated dependencies [33fca8b]
- Updated dependencies [98e430a]
- Updated dependencies [b1ef50c]
- Updated dependencies [52642ea]
- Updated dependencies [de7b6f2]
- Updated dependencies [714b799]
- Updated dependencies [d0fa76e]
- Updated dependencies [6428ae7]
- Updated dependencies [48080e0]
- Updated dependencies [67301b9]
- Updated dependencies [c32c4f6]
- Updated dependencies [9a59e44]
  - @dwk/mastodon-api@1.0.0-beta.12

## 1.0.0-beta.30

### Minor Changes

- 664048f: Show the right join date of an account in Mastodon apps.

  - `@dwk/activitypub`: new option `actor.published`, the date on which the account
    was created (`2026-07-05`, or a date-time with an offset). The actor document
    sends it, so other servers show it as the join date. Set it to the same date as
    `account.createdAt` of `@dwk/mastodon-api`. Followers' servers get one profile
    `Update` when you add it.
  - An account whose server sends no date showed "Joined December 31, 1969" (or
    January 1, 1970). It now shows when this site first saw the account, as Mastodon
    does.

- 2c9f696: An app can edit a post that came from an app. New calls: `PUT /api/v1/statuses/:id` (with `allowWrites`), `GET /api/v1/statuses/:id/source` and `GET /api/v1/statuses/:id/history`. Each account that got the post gets the new text. An edit cannot change who sees the post. A status now has `edited_at`.

  **An app can no longer delete a post that came from your site**, and it cannot edit one: the site has the original. Both answer `422`. Before, a delete in an app took such a post away from other servers, but the page on your site stayed.

  An edited post of your own now shows once in the app, at its place, with its new text. Before, the edit was a second post.

  At the first start after the upgrade, the actor marks the posts that came from an app: each stored `Note` that has no `url`. If your site sent posts without a `url`, an app can edit and delete those older posts. You do not have to do anything.

  A `MastodonBackend` of your own can add `editStatus`, `statusSource` and `statusHistory`. `deleteStatus` can now also answer a `BackendRefusal`.

- 639af70: A Mastodon app shows who follows an account, and whom it follows. Before, `GET /api/v1/accounts/:id/followers` and `/following` were always empty, also where the profile showed a count. The owner's lists come from the site itself. The list of an account on another server is read from that server, when it gives the list to anyone, with limits on requests and time, and kept for 10 minutes. An account that hides its list still shows an empty one. Only a token that the owner approved gets the lists.

  New calls: `GET /api/v1/accounts` (several accounts by id; without a token that the owner approved, only the owner's), `GET /api/v1/accounts/lookup`, `GET /api/v1/accounts/familiar_followers` (always empty lists), and with `allowWrites`, `POST /api/v1/accounts/:id/remove_from_followers` and `POST /api/v1/accounts/:id/note`. A private note is never sent to anyone.

  `GET /api/v1/accounts/:id` no longer gives the cached profile of a remote account to an app-level token, which any app gets with no approval: it showed whom the site knows.

  For authors of a `MastodonBackend`: new optional members `accountFollows`, `removeFollower` and `setNote`, and `note` in `BackendRelationship`.

- db9dfd8: An app can open a hashtag and see its posts, and it can show the public timeline. New calls: `GET /api/v1/timelines/tag/:hashtag`, `GET /api/v1/timelines/public`, `GET /api/v1/tags/:name`, `POST /api/v1/tags/:name/follow` and `/unfollow` (with `allowWrites`), and `GET /api/v1/followed_tags`.

  Both timelines have only the public posts that your server holds: your own, and those that other servers sent to it. They are not all posts of the network. Only your own token can read them. A hashtag that you follow shows as followed in the app, but it brings no more posts.

  At the first start after the upgrade, the actor reads its stored posts once to make an index of their hashtags. You do not have to do anything.

- e97f8b1: An app can make lists of accounts that you follow, and show the posts of each list alone. Before, the list of lists was always empty. New calls: `GET /api/v1/lists/:id`, `GET /api/v1/lists/:id/accounts`, `GET /api/v1/accounts/:id/lists` and `GET /api/v1/timelines/list/:id`, and with `allowWrites`, the calls to make, change and delete a list and to add and remove accounts.

  `replies_policy` selects which replies a list shows, and `exclusive` takes the accounts of a list out of the home timeline. An account leaves all lists when you stop following it. Nothing about a list is sent to anyone. As in the home timeline, boosts do not show.

  For authors of a `MastodonBackend`: a new optional member `lists`.

- 6febfb2: A tap on a push alert opens the post in Ice Cubes, and an app can dismiss notifications. New calls: `GET /api/v1/notifications/:id`, `GET /api/v1/notifications/unread_count`, `POST /api/v1/notifications/:id/dismiss` and `POST /api/v1/notifications/clear`. The last two need `allowWrites` and the `write:notifications` scope. A dismissed notification does not come back; the reply, like or boost stays on the post.

  The notification of a like or a boost now has the owner's post in `status`. A post that the owner edited shows its last text there, and also when an app opens it.

  A `MastodonBackend` of your own can add `notification`, `unreadNotifications`, `dismissNotification` and `clearNotifications`. Without one of them, its call answers `404`. `BackendEntry.boost` is now also the post of a `Like`, and of a boost that has a copy of the post in it.

### Patch Changes

- Updated dependencies [664048f]
- Updated dependencies [2c9f696]
- Updated dependencies [1805497]
- Updated dependencies [639af70]
- Updated dependencies [db9dfd8]
- Updated dependencies [e97f8b1]
- Updated dependencies [6febfb2]
- Updated dependencies [48ca411]
  - @dwk/mastodon-api@1.0.0-beta.11

## 1.0.0-beta.29

### Minor Changes

- 73ddea3: The page of `createRemoteInteraction` can reply to the owner's own post, like it and boost it. Before, the page said only "This is your own site", for example when the owner pressed Reply on their own post on another Mastodon site.
- 138c596: A Mastodon app that is closed can tell the owner about a mention, a like, a boost or a new follower. Set the new option `webPush` of `@dwk/activitypub` to a VAPID key (a private P-256 JWK in a secret) and a contact address, and bind `AUTH_DB` in the Worker that has the Durable Object. The README tells how to make the key. Without the option nothing changes: the push routes answer `404`, and nothing is sent.

  `/api/v1/push/subscription` has `POST`, `GET`, `PUT` and `DELETE`, and needs the owner's token with the `push` scope. Messages are encrypted for the app, in the older format that Ice Cubes reads or in the standard one if the app asks for it. A push that fails is tried again; a subscription that the push service refuses is deleted, and so is that of an app that is signed out.

  The list of notifications in the app no longer has likes of other people's posts, which a followed group relays, or the owner's own activities that a group sends back.

  `@dwk/mastodon-api` exports `createPushSender` for a different backend, and now depends on `@dwk/safe-fetch`.

### Patch Changes

- Updated dependencies [138c596]
- Updated dependencies [c3852ca]
  - @dwk/mastodon-api@1.0.0-beta.10
  - @dwk/vc@1.0.0-beta.5

## 1.0.0-beta.28

### Minor Changes

- dbbecfe: Post pictures with alternative text from a Mastodon app, with `allowWrites` on and an R2 bucket at the new, optional binding `MEDIA` (the one that `@dwk/micropub` uses will do; a site that has both already needs no change). For a site without `@dwk/micropub`, `MastodonMediaEnv` is the type of the binding. New `POST /api/v2/media` and `/api/v1/media`, `GET`, `PUT` and `DELETE /api/v1/media/:id`, and the files at `/api/v1/media/files/`. `POST /api/v1/statuses` takes `media_ids`, also without text. JPEG, PNG, GIF and WebP are accepted, up to 10 MiB. EXIF data (with the position of the camera) and other data about the owner are taken out before a file is stored. A picture that no post uses is gone after one day.

  `PATCH /api/v1/accounts/update_credentials` now also changes the avatar and the header, where the bucket is there.

  Both instance documents give the media limits, and v1 has `configuration`. `MediaAttachment.meta` has the size and the focus of a picture. For authors of a `MastodonBackend`: `publishStatus` gets `pictures`, `updateProfile` gets `avatar` and `header`, and `account().profile` can return them.

  In `@dwk/activitypub`, a post attachment can have a `focalPoint`, and `content` can be empty when a post has attachments.

### Patch Changes

- 08d9f36: The Mentions list of a Mastodon app shows the posts that mention the owner. A post with a `Mention` tag for the owner is now a `mention` notification, also when it is not a reply to a post of the owner. When the owner follows the author, the post stays in the home timeline too. Posts that are already stored show without a change to the data.

  `GET /api/v1/notifications` now applies `types[]`, `exclude_types[]` and `account_id`, as the v2 route does. Before, the Mentions list of Ice Cubes got follows and likes. Older notifications no longer disappear behind many posts of followed accounts. `MastodonBackend.notifications()` gets the wanted `types`; a backend can ignore them.

- Updated dependencies [dbbecfe]
- Updated dependencies [08d9f36]
- Updated dependencies [2e73a7d]
  - @dwk/mastodon-api@1.0.0-beta.9

## 1.0.0-beta.27

### Patch Changes

- f0b2eb2: `listInteractions` returns only replies that are for the public (public or unlisted), also after an edit, and leaves out followers-only boosts. It also returned followers-only and direct replies, so a site that shows this list on its pages showed a private reply to everyone. A site that keeps a copy of the list removes such a reply when it reads the list again.

## 1.0.0-beta.26

### Minor Changes

- fa8b721: The page of `createRemoteInteraction` updates itself when a follow is answered: "Follow request sent" becomes "You follow this account", or says that the follow no longer waits. A composer has nothing to change: the page asks for the state at its own address, with `?check=`.
- 5d6687d: The page of `createRemoteInteraction` can reply to a post, like it and boost it, and take a like or a boost back. Before, it only said that this was not possible yet. The actor need not hold the post. A reply is never for more people than the post that it answers, and only a public or unlisted post can be boosted. `remoteInteractionLinks` also gives the FEP-3b86 `Object` intent.
- de9a769: Bookmark, mute and block from a Mastodon app, with `allowWrites` on: `POST /api/v1/statuses/:id/bookmark`, `POST /api/v1/accounts/:id/mute` and `/block`, and their undos. `GET /api/v1/bookmarks`, `/mutes` and `/blocks` list them. Two presses at the same time act once.

  A bookmark and a mute stay on the site and are sent to nobody. A mute can end by itself. A block ends the follows in both directions and sends a `Block` to the server of the account, as Mastodon does. The home timeline, the notifications and threads leave out blocked and muted accounts; before, posts that came before a block stayed there.

  `Relationship.muting` and `muting_notifications` and `Status.bookmarked` now have their real values. New optional `MastodonBackend.setBlocking`, `setMuting` and `hiddenAccounts`. In `@dwk/activitypub`, an `Undo(Block)` now carries the id of the `Block`, and a `Block` or its `Undo` drops the queued one that it replaces.

- 17ece4f: Let the owner edit the profile from a Mastodon app. With the new
  `editableProfile` option of `@dwk/activitypub` (off by default),
  `PATCH /api/v1/accounts/update_credentials` changes the display name, the bio
  and the profile fields. The bio is Markdown, and is published as safe HTML. The
  change is stored in the actor's Durable Object and wins over the configured
  profile, part by part. The actor document, the client API and the `Update` to
  followers all show it. It needs the owner's token with the `write` or
  `write:accounts` scope.

  In the client API, `source.note` is now text and not HTML, so the edit screen of
  an app no longer shows tags. For authors of a `MastodonBackend`: `account()` can
  return a `profile`, and `updateProfile` is a new optional member.

- d42b8b6: Follow and unfollow accounts from a Mastodon app: `POST /api/v1/accounts/:id/follow` and `/unfollow`, part of the opt-in write surface (`allowWrites`). They need the owner's token with `write`, `write:follows` or Mastodon's older `follow` scope, and answer the new `Relationship`. Two presses at the same time send one activity, and a press that changes nothing sends none. New optional `MastodonBackend.setFollowing`.

  In `@dwk/activitypub`, for every owner follow and unfollow: a new `Follow` or `Undo(Follow)` drops the queued ones for the same account, so a delayed `Follow` can no longer arrive after the `Undo`. An unfollow from an app names the `Follow` that was sent, and reaches the new address of an account that moved.

- 5d6687d: Like and boost from a Mastodon app, with `allowWrites` on: `POST /api/v1/statuses/:id/favourite`, `/unfavourite`, `/reblog` and `/unreblog`, delivered to the author's server. Two presses at the same time act once, and a press that changes nothing sends nothing. A like goes to the author alone; a boost also goes to the followers and into the outbox until it is taken back. A post that is not public or unlisted cannot be boosted.

  `Status.favourited` and `reblogged` show what the owner did, `GET /api/v1/favourites` lists the liked posts, and the owner's boosts are on the owner's profile. A boosted and a quoted status now have their counts too. New optional `MastodonBackend.setInteraction` and `interactedWith`, and `BackendEntry.viewer`.

- 5d6687d: Post, reply and delete from a Mastodon app, with `allowWrites` on. `POST /api/v1/statuses` now obeys `visibility` and `in_reply_to_id`, resolves the mentions in the text and delivers to those accounts, links web addresses and mentions, and tags hashtags. It refuses with `422` what it cannot do (media, polls, quotes, scheduled posts), where it published the post without it before. The same post twice within 10 seconds, or with the same `Idempotency-Key` within one hour, is published one time. New `DELETE /api/v1/statuses/:id`.

  `Status.visibility` and `Status.mentions` now have their real values. `MastodonBackend.publishStatus` can answer a `BackendRefusal`, and gets `visibility`, `inReplyToId` and `idempotencyKey`; `deleteStatus` is new and optional.

  In `@dwk/activitypub`, `PostInput` has `visibility` and `mentions`. A post through `POST <actor>/publish` is now also delivered to each account in its `to` and `cc`, and one that is not addressed to the public is no longer served in the outbox collection. Nor is a post after its `Delete`. The number of posts (`statuses`, NodeInfo `localPosts`) now counts only posts, not follows and other activities in the outbox.

### Patch Changes

- 5d6687d: Keep a post for named readers private when it is published as raw ActivityPub (`POST <actor>/outbox`). A `Create` or `Update` whose `to`/`cc` name someone but not the public went to every follower, and anyone could read it in the outbox collection and at its address. It now goes only to those whom it names, and is not served in public; so does an `Update`, `Delete` or `Announce` of it. Posts that are in the outbox already are corrected on the first start. An activity with no addressing stays public. An addressing entry without an id is now refused with `400`.
- Updated dependencies [5165ab8]
- Updated dependencies [de9a769]
- Updated dependencies [17ece4f]
- Updated dependencies [d42b8b6]
- Updated dependencies [5d6687d]
- Updated dependencies [5d6687d]
  - @dwk/mastodon-api@1.0.0-beta.8

## 1.0.0-beta.25

### Minor Changes

- d287340: Search in the Mastodon client API: the accounts and posts that the site knows, and an account that is not known yet by its full handle (`@name@host`) or its `https:` address. It does not search the network or hashtags.

### Patch Changes

- 1676dfb: List a boost as a `reblog` notification in the Mastodon client API only when it is a boost of the owner's own post. Each boost by a followed account of someone else's post was listed too.
- Updated dependencies [d287340]
- Updated dependencies [1676dfb]
  - @dwk/mastodon-api@1.0.0-beta.7

## 1.0.0-beta.24

### Patch Changes

- Updated dependencies [45cb929]
  - @dwk/mastodon-api@1.0.0-beta.6

## 1.0.0-beta.23

### Minor Changes

- 4fdf5b5: Add `createRemoteInteraction`, the page that another fediverse site opens when
  its visitor presses Follow and names this site as their home server
  (`/authorize_interaction?uri=…`, until now a 404). It shows the account to the
  owner and follows it when they press Follow. The composer mounts it and supplies
  the owner sign-in (`authenticateOwner`). `remoteInteractionLinks(url)` gives the
  WebFinger templates for it. For a post, the page says that reply, like and boost
  are not possible there yet.

## 1.0.0-beta.22

### Minor Changes

- 76a66b1: Follow the new address of an account that has moved. Before, a `Follow` of a moved account went to the old address, Mastodon refused it, and the follow disappeared with no message. Now the actor's Durable Object reads `movedTo` before it sends the `Follow`. If the new account lists the old one in `alsoKnownAs`, the actor follows the new account and replaces the entry in `following`. It follows `movedTo` one time only. If a check fails, the new account is not followed, the `Follow` goes to the old address as before, and `activitypub.move.rejected` records why, with new `reason` values: `target_moved`, `target_invalid`, `target_blocked`, and `target_unreachable`.
- aac291b: Let the owner see what happened to a follow that was not accepted. `GET <actor>/following/pending`, behind the publish token, lists each one as `pending` (delivered, no answer), `undelivered` (with the HTTP status of the last try, and whether it still retries) or `rejected`, with the date of the follow and of the last try. Before, a rejected follow was deleted and a failed delivery was only logged, so both looked like a follow that was never sent. A rejection is kept for 30 days. A follow sent before this version can read `unknown`, because its result was not stored: follow again to find out. In the Mastodon client API, a follow whose delivery was given up is no longer `requested`. The public `/following` collection does not change.

## 1.0.0-beta.21

### Minor Changes

- 3c2fbb2: Tell followers' servers when the actor's profile changes. Before, the new actor document was served but never sent, so Mastodon could show the old profile for about a week. Now the actor's Durable Object keeps the last profile it sent and, when the configured one differs, sends one `Update` with the full actor to each follower's inbox, after the profile has stayed the same for 5 minutes. These `Update`s are never added to the outbox. The first run after the upgrade records the current profile and sends nothing. To send the profile by hand, publish `{ "type": "Update", "object": "<actor IRI>" }` to `POST <actor>/outbox`; this now sends the served actor document and is no longer stored in the outbox. New log event: `activitypub.profile.update`.
- a148656: Show remote profiles in Mastodon clients. `accounts/relationships` now answers the real follow, follower, request and block state (it was always empty, so Ice Cubes showed an endless spinner). A remote account shows its join date, profile fields, `locked`/`bot`/`group` flags and its post, following and follower counts, which the actor's alarm reads from the remote collections at most every 6 hours. `accounts/:id/statuses` lists the posts by that account that are already held, applies `exclude_replies`, `exclude_reblogs` and `only_media`, and answers `pinned=true` with an empty page. The first start after the upgrade queues one refresh of every cached actor.

  Add `GET /api/v1/statuses/:id/context` with the held posts above and below a post in its thread. Without it, Ice Cubes closed a post as soon as it was opened.

### Patch Changes

- Updated dependencies [a148656]
  - @dwk/mastodon-api@1.0.0-beta.5

## 1.0.0-beta.20

### Patch Changes

- Updated dependencies [c1f7231]
- Updated dependencies [a2441c4]
  - @dwk/mastodon-api@1.0.0-beta.4

## 1.0.0-beta.19

### Patch Changes

- 8b9bf72: Emit an `actor.url` that is a bare origin with its trailing slash
  (`https://example.com` becomes `https://example.com/`). Mastodon compares a
  page's `rel="me"` links with this value as text, so the two forms did not match.

## 1.0.0-beta.18

### Minor Changes

- bf712df: `actor.image` federates a header (banner) image as the actor document's `image`, which Mastodon shows across the top of the profile. It must be an absolute `http(s)` URL without credentials; any other value fails at startup.

### Patch Changes

- bf712df: Fix: Mastodon can verify a profile field's link. Its text content is now the whole URL, the same as its `href`; Mastodon does not try to verify a link when the two differ. The scheme, a bare trailing slash, the query and the fragment are in `<span class="invisible">`, so the text people see does not change.

## 1.0.0-beta.17

### Patch Changes

- 48bd1ec: The inbox answers `202`, not `503`, to an account's `Delete` of itself whose signing key cannot be resolved. A deleted account's server is often slow to answer for it, so the key fetch times out, and a `503` made the peer redeliver the `Delete` for days. The activity is dropped unprocessed. When the actor has the `keyId`'s origin and is a follower, it is queued for the same background `410` check as a `key_gone` actor. `verifyInboxSignature` now returns the unresolved `keyId` with `key_unresolved`.

## 1.0.0-beta.16

### Minor Changes

- ae27257: Remove a follower whose own origin answers `410 Gone` for its actor document. Mastodon answers `410` for a deleted account; before, that follower stayed and every later delivery went to its inbox. The default key resolver now returns `keyGone(iri)` (new export) when the `410` came from the key document's own origin, and verification reports it as the new optional `goneActor` field of a `key_gone` failure, only when the IRI is `https:` on the `keyId`'s origin. The inbox still answers `202` at once and reports the IRI to the actor's Durable Object in the background. If the IRI is a follower, the DO queues a `gone` row, and its alarm removes the follower only if its own fetch also gets `410` from that origin, and deletes the queued deliveries to that follower's personal inbox. New log event: `activitypub.follower.gone`. `KeyGone` gains an optional `actor` field.

### Patch Changes

- 6567c2b: Fix: a signed peer could remove any follower by naming it as the `object` of the peer's own `Delete`. A `Delete` now removes a follower only when its `object` is its own (signer-bound) `actor`, as when an account deletes itself.

## 1.0.0-beta.15

### Minor Changes

- 39314c1: Answer `202` instead of `503` when an inbound signer's key document is permanently gone (`410 Gone`). Mastodon broadcasts a deleted account's `Delete`, signed by a key whose actor document now answers `410`; the `503` + `Retry-After` made the peer redeliver each one about eight times. New public API: `KEY_GONE`, `isKeyGone` and the `KeyGone` type. The exported `KeyResolver` return type widens to `ResolvedKey | KeyGone | null`, so code that calls a `KeyResolver` itself must handle `KeyGone`. The default key resolver returns `KEY_GONE` for a `410`, verification reports the new `key_gone` reason, and the inbox drops the activity unprocessed with `202`. A `404`, network errors and other statuses still answer `503`.

## 1.0.0-beta.14

### Minor Changes

- d08b57d: `listInteractions` returns the replies, likes and boosts that currently stand on the actor's own posts, for backfeed onto the original posts. An `Undo` of an `Announce` now removes the boost, and a `Delete` of a post removes the stored reply, in both cases only when the same actor sent them.

## 1.0.0-beta.13

### Minor Changes

- d71578a: Add a per-host delivery circuit breaker. After 5 consecutive retryable failures to a host, its deliveries are deferred, without spending retry attempts, for a cooldown that starts at 10 minutes and doubles on each failed probe up to 24 hours. A success or a signed inbound activity from the host closes the circuit, and a host failing for 7 days has its deliveries dropped while the circuit is open. New log/metric events: `activitypub.delivery.deferred`, `activitypub.delivery.circuit_opened`, `activitypub.delivery.circuit_closed`.
- d71578a: Sign outbound deliveries with RFC 9421 HTTP Message Signatures first, falling back to draft-cavage when a peer rejects them ("double-knock"). Peers that only accept draft-cavage are remembered per actor for 7 days. Adds `signRequestRfc9421`; `deliverActivity`'s trailing `now`/`timeoutMs` arguments move into a `DeliveryOptions` object (with the new `preference`), and `DeliveryResult` now reports the accepted `profile` on success.
- 12925db: Accept Pleroma/Akkoma `EmojiReact` activities: they are stored like a `Like` and count toward `favourites_count`. An `Undo` of a `Like` or `EmojiReact` now removes the stored reaction; previously un-favouriting was ignored. Only the reaction's own actor can undo it.
- e92aa5b: Add outbound FEP-8b32 object integrity proofs. A new optional `integrityKey` config (an Ed25519 private JWK) publishes a FEP-521a `assertionMethod` `Multikey` on the actor document and adds an `eddsa-jcs-2022` `DataIntegrityProof` to every activity the actor authors when it is delivered. Forwarded activities are never signed. A malformed key fails at startup, and a key that still fails to import in the Durable Object is logged (`activitypub.integrity.key_invalid`) and deliveries continue without a proof.
- 43e7a0f: Handle inbound `Move` (Mastodon account migration). When an account this actor follows announces a move, the actor follows the target and sends the old account an `Undo(Follow)`, but only after the target's `alsoKnownAs` is verified to list the old account. The target fetch runs from the alarm, off the inbound request path. New log events: `activitypub.move.followed` and `activitypub.move.rejected`.
- 38a82ee: Show inbound quote posts in the Mastodon client API. A `Note` that quotes another post (FEP-044f `quote`, Pleroma `quoteUrl`, Fedibird `quoteUri`, Misskey `_misskey_quote`, or a FEP-e232 object link) has the quoted post hydrated from a locally-held copy, like a boost, and rendered as Mastodon 4.5's `Status.quote`. Every status now carries `quote` (`null` when there is none). Adds `BackendEntry.quote` to `@dwk/mastodon-api`.

  Reply, boost and quote hydration now trust only the author's own `Create`/`Update` (same origin as the post, newest first), so a peer can no longer show forged, misattributed or pre-edit content under another server's post. The inbox lookup is indexed.

### Patch Changes

- Updated dependencies [38a82ee]
- Updated dependencies [12925db]
- Updated dependencies [e92aa5b]
  - @dwk/mastodon-api@1.0.0-beta.3
  - @dwk/vc@1.0.0-beta.4
  - @dwk/ldn@1.0.0-beta.2

## 1.0.0-beta.12

### Minor Changes

- 3d9232f: `actor.fields` federates profile metadata (Mastodon's profile "fields") as `PropertyValue` attachments on the actor document. URL values render as `rel="me"` links, so a peer can show them verified.

## 1.0.0-beta.11

### Patch Changes

- 5f52c51: The front door no longer follows a Durable Object redirect: a browser asking for an outbox object now gets its `302` to the post's `url`, where before the stub fetch followed it itself (a `404`, or a `522` on a Worker's own Custom Domain).

## 1.0.0-beta.10

### Minor Changes

- d2387d2: POSSE back-links between a Micropub post and its fediverse copy. `@dwk/activitypub`: a shaped `PostInput` takes `url` (emitted as the object's AS2 `url`), and outbox activities and their objects now dereference at their IRIs (`410` Tombstone once deleted, latest `Update` served, browsers redirected to `url`). `@dwk/micropub`: syndicated posts send their permalink as `url` and record the copy's object IRI as the entry's `syndication`.

## 1.0.0-beta.9

### Patch Changes

- e4f8432: Sign outbound `GET`s (key resolution, inbox resolution, actor-profile refresh, relayed-object verification, and the `activitypub_resolve` MCP tool's actor fetch) as the actor with draft-cavage `(request-target) host date` when `privateKeyPem` is configured. Peers in Mastodon's authorized-fetch mode, such as mastodon.social, answer unsigned actor fetches with `401`, so their Follows (and every other activity) failed verification with `key_unresolved` and Accepts to them could not resolve an inbox.
- Updated dependencies [e4f8432]
  - @dwk/safe-fetch@1.0.0-beta.2
  - @dwk/webfinger@1.0.0-beta.3

## 1.0.0-beta.8

### Patch Changes

- bada544: README: the "redirect back to the same URL" `key_unresolved` symptom is not only a bot-challenge page. On Cloudflare, a key fetch to a hostname in the Worker's own zone goes through the zone's SSL/TLS encryption mode even for a DNS-only record, and Flexible loops the origin's HTTP→HTTPS redirect; the fix is Full (strict) on the zone, not a `User-Agent`. Documents both causes next to the `activitypub.key_resolution.failed` log line.

## 1.0.0-beta.7

### Major Changes

- edd6e4e: Send a descriptive `User-Agent` on every outbound fediverse request (key resolution, delivery, discovery): some peers — and the anti-scraper challenge layers (e.g. Anubis) a growing number of hosts run in front of federated software — treat an unidentified client as a bot and block it, which previously surfaced only as an opaque `key_unresolved` signature rejection. New `ActivityPubConfig.userAgent` (defaults to the new `DEFAULT_USER_AGENT` export) lets a deployment identify itself specifically, per the composition contract. The default key resolver now also logs the actual failure (`activitypub.key_resolution.failed`: `reason`, `host`, and `status` when available, at `warn` for operator-actionable failures and `debug` for the attacker-trivial-to-trigger ones) so an operator can tell a network/HTTP failure apart from a bot-challenge redirect loop without custom instrumentation — never the raw error message, which can embed full request URLs.

  `deliverActivity`, `resolveHandleGuarded`, and `fetchActorGuarded` (all exported from the package root) each gain a new required `userAgent` parameter — for `deliverActivity`, inserted after `fetchImpl` and before the existing optional `now`/`timeoutMs`. Direct callers of these exports need updating.

## 1.0.0-beta.6

### Minor Changes

- 1851415: Add `actor.alsoKnownAs` so an `@dwk/activitypub` actor can be the target of a Mastodon account migration (`Move`): set it to the origin account's actor IRI and the actor document federates it as `alsoKnownAs`, which Mastodon's move flow and followers' servers require before honoring the move.

## 1.0.0-beta.5

### Minor Changes

- 9994f8c: Emit the actor document's `url` — the human-facing profile page a peer's "open
  original profile" action follows — defaulting to the `baseUrl` root (v1 serves
  one actor per `baseUrl`, so the site's home page is the profile) and overridable
  via `actor.url` (validated as an absolute URL at startup — a relative or
  malformed override throws, like the other config checks). Without it every platform fell back to the actor `id`, i.e. the
  AS2 JSON document itself.

## 1.0.0-beta.4

### Minor Changes

- 484e1c9: Add `GET <actor>/follow_requests`, a bearer-gated equivalent of the
  internal-marker-gated `__client/follow_requests` route `@dwk/mastodon-api`
  uses, so an owner-facing client (e.g. a moderation UI) can list pending
  followers without standing up a separate OAuth flow (#487).
- b107de6: Blind-addressed (`bto`/`bcc`) restricted delivery from the outbox (#496):
  both owner publish seams accept blind recipients (`PostInput` gains `bto`),
  each delivered individually to the recipient's **own** inbox — never a shared
  inbox, since the payload has its blind addressing stripped per AP §6.1. An
  activity addressed only blindly is restricted: no follower fan-out, no
  community `audience` delivery, and it never surfaces in the public outbox
  collection or NodeInfo counts. Blind delivery remains best-effort,
  honor-system distribution — addressing is a delivery hint, not access
  control.
- 492dd3d: Store inbound `Flag` (report) activities instead of silently dropping
  them, add a bearer-gated paginated `GET <actor>/reports` to list open
  reports, and let the owner resolve one via `POST <actor>/outbox` with
  `{ "type": "Ignore", "object": "<flag-id>" }` (#489).
- 548d8cd: Hard-delete a resolved (`Ignore`d) inbound `Flag` report after a
  configurable retention window (`reportRetentionDays`, default 30) instead
  of keeping it forever — `Ignore` previously only tombstoned the report
  (`resolved_at`), so a hostile peer's dismissed reports could accumulate in
  DO SQLite storage indefinitely. The delete runs off the alarm, on the same
  schedule as delivery retries, pending accepts, relay verification, and
  actor-profile hydration (#502).

### Patch Changes

- a25084f: Add composite indexes on the `inbox` table so `GET <actor>/reports` and the
  `activitypub_list_inbox` MCP tool no longer full-table-scan: `idx_inbox_type_resolved_seq
ON inbox (type, resolved_at, seq)` backs `#listReports`'s `Flag`/unresolved
  filter and `idx_inbox_removed_seq ON inbox (removed_at, seq)` backs
  `#listInbox`'s tombstone filter, both covering the `ORDER BY seq DESC` too
  (#501).

## 1.0.0-beta.3

### Minor Changes

- 096d04b: Add owner-admin endpoints: `Accept` (confirm a pending follower) and `Remove`
  (ban a `Group` member / un-announce a post) via `POST <actor>/outbox`, and a
  `@dwk/mastodon-api` `follow_requests` write surface (`GET`/`POST
.../authorize`/`POST .../reject`) so off-the-shelf Mastodon clients can manage
  pending follows too.

### Patch Changes

- ec0f4a2: Enforce `readBodyCapped` at the two remaining unbounded remote-fetch sites in
  `object.ts` (`#processVerifications`, `#resolveInbox`), matching the capped
  read discipline the rest of the file already follows. Both parsed a remote
  actor/verification document via `response.json()` directly, which buffers the
  full body regardless of a lying or missing `Content-Length`; they now read
  through `readBodyCapped(response, ACTOR_PROFILE_MAX_BODY_BYTES)` before
  `JSON.parse`, so an oversized body is rejected up front instead of buffered.
- d54ad2d: Close three gaps found in a Cloudflare Workers best-practices audit:

  - `@dwk/solid-pod`: `PATCH` now checks WAC Append authorization (which every
    patch requires; `Write` implies `Append`) _before_ buffering or parsing the
    request body, and caps the read at `store.maxInlineBytes` (413 on overflow)
    instead of an unbounded `request.text()`. Previously any caller — even an
    unauthenticated one — could force the single-threaded per-pod Durable
    Object to buffer and N3-parse an arbitrarily large body before any
    permission check ran.
  - `@dwk/activitypub`: `deliverActivity`'s outbound `POST` now routes through
    `@dwk/safe-fetch`'s `safeFetch` instead of a bare `fetch`, so redirect hops
    get the same SSRF re-validation as the pre-flight target check. A hostile
    inbox that 3xx-redirects a signed delivery to a private/internal target is
    now rejected the same way an unsafe initial target already was (dropped,
    not retried).
  - `@dwk/webfinger`: `resolveHandle` now reads the WebFinger response through
    `readBodyCapped` (2 MB default) before parsing it as JSON, instead of an
    unbounded `response.json()` — a malicious or compromised host could
    otherwise return an arbitrarily large body.

- Updated dependencies [096d04b]
- Updated dependencies [ec0f4a2]
- Updated dependencies [ec0f4a2]
- Updated dependencies [d54ad2d]
  - @dwk/mastodon-api@1.0.0-beta.2
  - @dwk/webfinger@1.0.0-beta.2

## 1.0.0-beta.2

### Minor Changes

- db6d3f1: Give an actor's owner a way to remove and block a follower (#447). Previously
  the owner-publish path special-cased only `Follow` and `Undo(Follow)`, both of
  which operate on `following`; an owner-published `Reject` or `Block` was fanned
  out to the entire follower set and left the target's `followers` row in place,
  so the only remedy against an abusive follower was rotating the actor identity.

  - **Follower-control activities** — `Reject` (of a `Follow`), `Block`, and
    `Undo(Block)` published to `POST <actor>/outbox` — are routed to the named
    actor's inbox alone through the same targeted queue an owner `Follow` uses,
    and are never written to the publicly-served outbox (an outbox row would
    publish the owner's moderation decisions). They answer `202` with the
    normalized activity.
  - **`Reject`** drops the `followers` row and delivers a canonical
    `Reject(Follow)` naming the original `Follow`'s IRI when one was recorded.
    The target may be given as the embedded `Follow`, the follower's actor IRI,
    or the recorded `Follow`'s IRI.
  - **`Block`** additionally persists a durable blocklist entry and severs both
    the `followers` and `following` rows. Every subsequent inbound activity from
    a blocked actor is refused with `403`, before dedup — not only a re-`Follow`.
    `Undo(Block)` reverses it and notifies the peer.
  - **`?skipDelivery=1`** applies the local state change without federating it,
    for a silent removal.
  - **`GET <actor>/blocked`** lists the blocklist behind the same bearer token as
    publishing, so a block can be reviewed and undone. It is never public.

- 820ae87: Add backfill support to the outbox Durable Object (#451): `?skipDelivery=1`
  on `POST <actor>/outbox` and `POST <actor>/publish` inserts the activity into
  the outbox without follower fan-out, relationship routing, community
  delivery, or arming the delivery alarm, and a caller-supplied `published`
  (ISO-8601) is preserved instead of always being stamped to `now`. The outbox
  `OrderedCollection` now orders by `published_at` instead of insertion order,
  so a backfilled post sorts into its historical position.

## 1.0.0-beta.1

### Major Changes

- Synchronized `v1.0.0-beta.1` release: every package in the workspace is bumped
  to the same version for this coordinated beta milestone. After this release,
  `.changeset/config.json`'s `fixed` group is removed so packages resume
  independent versioning and drift apart again.

### Patch Changes

- Updated dependencies
  - @dwk/calendar@1.0.0-beta.1
  - @dwk/http-signatures@1.0.0-beta.1
  - @dwk/ldn@1.0.0-beta.1
  - @dwk/log@1.0.0-beta.1
  - @dwk/mastodon-api@1.0.0-beta.1
  - @dwk/mcp@1.0.0-beta.1
  - @dwk/safe-fetch@1.0.0-beta.1
  - @dwk/webfinger@1.0.0-beta.1

## 0.1.0-beta.6

### Minor Changes

- 49e29f8: Host FEP-1b12 `Group` actors — the producer side of a fediverse community
  (#376), the concrete use case being Anglesite V-5 communities. Set
  `actor.type: "Group"` (default `"Person"`) to serve a community rather than an
  individual: membership is recorded exactly like following (a `Follow`, or a
  `Join`/`Leave` that targets the Group actor itself rather than one of its owned
  events, honors the existing `manuallyApprovesFollowers` gate); a `Create` from a
  current member is wrapped in a Group-authored `Announce` and fanned out to the
  whole membership; and a new `moderators` actor-IRI allowlist authorizes AS2
  `Remove`-based moderation — banning a member (dropped from followers, future
  activities rejected) or un-announcing a post (tombstoned, `Undo(Announce)`
  broadcast to members).
- 20c4e9e: Serve the owner's own posts on account profiles, and stop 404ing the profile
  companion endpoints real clients call — the fixes for the quirks surfaced by
  the 2026-07-23 Ice Cubes client-QA run (conformance/mastodon-client-qa.md,
  issue #327).

  - **`@dwk/mastodon-api`:** new `GET /api/v1/accounts/:id/statuses` route —
    the owner id answers their own posts (newest-first, standard `Link`
    pagination) via the new optional `MastodonBackend.ownStatuses` seam
    method; remote account ids answer a valid-but-empty page (no remote
    status history is stored). `GET /api/v1/accounts/relationships` joins the
    exact-route stub roster (previously the dynamic `accounts/:id` pattern
    misread `relationships` as an account id and 404ed), and the dynamic
    profile companions `accounts/:id/{followers,following,featured_tags}`
    answer valid-but-empty pages.
  - **`@dwk/activitypub`:** the DO's `__client/timeline` accepts `source=1`
    to restrict a page to owner outbox posts (skipping the inbox scan
    entirely), and `buildMastodonBackend` implements `ownStatuses` over it.

- dc59912: Implement `follow` notifications (the deferred phase-2 gap): `@dwk/activitypub`'s `#onFollow` now stores a _new_ follower's `Follow` (or FEP-1b12 `Group` membership `Join`) in the actor's inbox — a re-Follow from a still-recorded follower is not a fresh notification — and the `__client/notifications` classifier surfaces those rows; `@dwk/mastodon-api`'s `notificationEntity` maps them to Mastodon's `type: "follow"` (account attached, `status: null`), so clients like Tusky and Pixelfed now see new-follower notifications. Storing via the existing inbox path also queues the follower's actor-profile fetch, so the notification renders with a real display name and avatar once hydrated.
- 07fc404: Resolve two Mastodon read-surface fidelity gaps for locally-held targets. The actor DO gains `#resolveLocalObject` (pure SQL over its owner outbox then inbox, never an outbound fetch): a reply whose `inReplyTo` names a post the DO holds now carries that post's snowflake as `in_reply_to_id` plus its author as `in_reply_to_account_id` (the owner account when replying to the owner's own post), and a bare-IRI `Announce` of a locally-held post now hydrates its reblog with the real content and author instead of rendering content-less. Targets the DO does not hold still degrade to `null`/content-less as before — dereferencing a remote object is the remaining increment. New optional `BackendEntry.inReplyTo`/`BackendEntry.boost` fields carry the resolution through the adapter into `statusEntity`.
- 77d929a: Add an opt-in owner-scoped write surface to the Mastodon client API (`config.allowWrites`, default off). When enabled, `POST /api/v1/statuses` lets the single owner account author a status through a `write`-scoped bearer: the plain-text `status` is rendered to `Note` HTML (with `spoiler_text`/`sensitive` carried through), published via `@dwk/activitypub`'s existing outbox/fan-out path over a new internal `__client/publish` DO route, and returned as the owner-attributed `Status`. This deliberately widens the documented plain-bearer DPoP-everywhere exception from read-only to owner-scoped write — but only when opted in; the default keeps every write route `404`, so the exception stays strictly read-only. Enforcement: owner account required (`422` for app-level tokens), `write`/`write:statuses` scope required (`403` otherwise), 500-char ceiling. New seam `MastodonBackend.publishStatus?` and `tokenHasScope` helper. Delete, interaction verbs, follow, and reply-on-create are follow-up increments.

### Patch Changes

- 4cd36af: Add a `bugs` field to every publishable package manifest, so the npm package
  page links to the repository issue tracker instead of omitting the "report
  issues" link entirely. Metadata only — no runtime or API change.
- Updated dependencies [20c4e9e]
- Updated dependencies [dc59912]
- Updated dependencies [07fc404]
- Updated dependencies [77d929a]
- Updated dependencies [4cd36af]
  - @dwk/mastodon-api@0.1.0-beta.1
  - @dwk/calendar@0.1.0-beta.3
  - @dwk/http-signatures@0.1.0-beta.4
  - @dwk/ldn@0.1.0-beta.4
  - @dwk/log@0.1.0-beta.5
  - @dwk/mcp@0.1.0-beta.1
  - @dwk/safe-fetch@0.1.0-beta.4
  - @dwk/webfinger@0.1.0-beta.5

## 0.1.0-beta.5

### Minor Changes

- d7f90d8: `@dwk/activitypub`'s inbox now verifies RFC 9421 (`Signature`/`Signature-Input`)
  HTTP Message Signatures in addition to the legacy draft-cavage profile, auto-detected
  per request. Delegates the RFC 9421 wire format and crypto to `@dwk/http-signatures`
  (now a real dependency, per issue #59) while keeping the existing draft-cavage
  path — and its exact `VerifyFailureReason` vocabulary — unchanged, so no caller
  needs to change. Traced from a live conformance run against Fedify (issue #273):
  Fedify signs `Follow` with draft-cavage but `Create`/other activities with RFC
  9421, so a target that only understood draft-cavage rejected those deliveries
  as `missing_signature`.
- 2870b43: Typed post objects + shaped publish endpoint (fediverse interop phase 1, #274).

  - New `objects.ts`: the canonical `PostInput` shape (`note` / `article` /
    `page`, media attachments with alt text, `sensitive`, blurhash, `to`/`cc`
    overrides) and pure builders producing correctly-addressed AS2
    `Note`/`Article`/`Page` objects — the content shapes Pixelfed (media notes)
    and Lemmy (titled `Page`s) render.
  - New owner-gated `POST <actor>/publish` endpoint accepting a bare `PostInput`
    body (same `publishToken` gate as the outbox seam); `POST <actor>/outbox`
    stays purely AS2.
  - Inbound activities are now stored with nullable `object_type` / `audience`
    classification columns (annotation only — the liberal store-and-ignore
    behavior for unknown shapes is unchanged).
  - Follower rows now record the remote instance's `sharedInbox` alongside the
    delivery inbox, enabling future per-instance fan-out batching.

- 96cc2d3: FEP-1b12 group participation (fediverse interop phase 2, #275) and the
  WebFinger client half (#277).

  `@dwk/webfinger` gains `lookup.ts` — the pure client half of RFC 7033:
  `parseHandle` (bare / `@user@host` / `!community@host` / `acct:` forms),
  `webfingerQueryUrl`, `selectActorLink`, and `resolveHandle` with an injected
  `fetch` (the package still makes no network calls of its own).

  `@dwk/activitypub` participates in FEP-1b12 communities:

  - **Follow-target typing (§2.1):** `following` rows record `actor_type`,
    `inbox`, and `shared_inbox`, resolved from the actor document off the
    critical path; pre-existing rows are lazily backfilled by the alarm tick
    (permanent failures mark `Unknown`), so old Group follows qualify without
    re-following. Owner-published `Follow` / `Undo(Follow)` now record the
    relationship and deliver to the target actor instead of fanning out.
  - **Announce unwrapping (§2.2):** an `Announce` from a followed `Group`
    wrapping a member activity stores the inner activity attributed to its real
    author — deduped by inner id, tagged `relayed_by` + group `audience`.
  - **Async two-tier origin verification, on by default (§2.2):** relayed
    content (`Create`/`Update`/`Delete`) verifies against its origin on the
    next alarm tick; votes (`Like`/`Dislike`) verify in batched sweeps.
    `verify_state` tracks `pending → verified`; a refuted row is deleted.
    Config: `verifyRelayedObjects: "tiered" (default) | "immediate" | "off"`.
  - **Community posting (§2.3):** a shaped post with an `audience` Group is
    additionally delivered to the group's inbox (resolved from the alarm when
    unknown); the group announces it to members per FEP-1b12.
  - **Community discovery (§2.4):** a handle-shaped `audience`
    (`!birding@lemmy.ml`) on `POST <actor>/publish` resolves to its Group actor
    IRI at the stateless front door via the `@dwk/webfinger` helper behind the
    SSRF guard.
  - **`Dislike`** accepted inbound (stored like `Like`) and publishable
    outbound (with `Undo`).

- 48d56a4: Fediverse interop phase 3 (#276): client wiring.

  `@dwk/micropub` (#278):

  - `syndicateTo` config now also accepts an **async provider**, so target
    lists can change at runtime (e.g. followed fediverse communities);
    `q=config` / `q=syndicate-to` await it.
  - New `fediverse.ts` adapter: `entryToFediversePost` maps an `h-entry` onto
    the `POST <actor>/publish` wire shape (`photo`/`video`/`audio` → typed
    attachments with alt text, `name`+`content` → `article`, plain `content` →
    `note`, community target → titled `page` + `audience`), and `syndicateEntry`
    delivers to `@dwk/activitypub`'s publish endpoint when `mp-syndicate-to`
    names the reserved `fediverse` uid or an advertised community. Failures
    are logged per target, never fatal to the post creation. No
    `@dwk/activitypub` import — the JSON wire format is the contract.

  `@dwk/activitypub` (#278/#279):

  - `createCommunitySyndicationTargets` — an async `{uid, name}` provider of
    accepted `Group` follows (display handles like `!birding@lemmy.ml`),
    pluggable straight into micropub's `syndicateTo`; backed by a new
    internal-only `__following` DO route.
  - MCP tools (v3): `activitypub_publish` (write-scoped, `PostInput` in,
    handle-shaped audiences resolved via the SSRF-guarded WebFinger lookup)
    and the read-only `activitypub_resolve` (handle → actor IRI + type +
    profile basics), beside the existing `activitypub_list_inbox`.
  - New `discovery.ts` shared by the front door and the tools: guarded handle
    resolution and actor-document dereferencing.

- 90f1bc6: Phase 2 of the Mastodon-compatible client API (#349): the DO-backed read
  surface. `@dwk/activitypub` gains additive internal routes
  (`__client/timeline`, `__client/notifications`, `__client/entry`, extended
  `__stats`) and one new export, `createActivitypubMastodonApi`, composing
  `@dwk/mastodon-api`'s router over them (mirrors the `createSolidPodWebdav`
  precedent). `@dwk/mastodon-api` gains `GET /api/v1/timelines/home`, `GET
/api/v1/notifications`, `GET /api/v1/statuses/:id`, `GET
/api/v1/accounts/:id`, Mastodon-shaped snowflake IDs, RFC 8288 `Link`
  pagination, an allowlist HTML sanitizer for inbound status content, and the
  AS2 → Mastodon entity mapping (including FEP-1b12 reblog provenance for
  group-relayed posts). Remote account ids are a reversible encoding of the
  actor IRI, so `accounts/:id` resolves them with no backend call and no
  outbound fetch. Follow notifications are deferred to phase 3 (#350) —
  inbound `Follow` activities aren't currently stored in a form this read
  surface can classify; see the phase-2 implementation notes for why.
- 1c179ac: Hydrate remote Mastodon client accounts from an alarm-driven ActivityPub actor
  cache, include the owner's outbox posts in the home timeline, and expose
  stored reply, favourite, and reblog counts on statuses. Outbox timeline IDs
  use the snowflake source bit, preserving existing inbox IDs and marker
  positions.
- 3a60a5c: Add `createActivitypubMcpTools` (#262): a `@dwk/mcp` tool contribution
  exposing the read-only `activitypub_list_inbox`, listing this actor's
  received activities newest-first. The public `/inbox` route stays
  write-only to peers (ActivityPub §7.1), so this reads through a new
  internal-only Durable Object route (`__inbox`, parallel to the existing
  `__stats`/`__resolve`/`__deliver` routes) rather than reusing any existing
  HTTP surface. `forwardedConfig` is now exported from `handler.ts` so the
  tool factory can build the same internal request shape the front door
  sends, without duplicating it.

### Patch Changes

- e6fee8e: Consolidate the outbound-delivery SSRF guard onto `@dwk/safe-fetch`'s
  `assertPublicUrl` instead of a second, hand-rolled IPv4/IPv6 check, closing a
  bypass where a mapped, 6to4, or Teredo IPv6 address (e.g. `[::ffff:127.0.0.1]`)
  was not recognized as private. The Durable Object's `#resolveInbox` and
  `#processVerifications` fetches now route through `safeFetch` as well, so a
  redirect on an already-validated target is re-validated hop by hop instead of
  trusting the initial check alone.
- a722a2e: Give alarm-driven delivery outcomes `Metrics` counter parity with their log
  lines (issue #336). The Durable Object cannot call the injected `Metrics`
  seam across the isolate boundary, and — unlike logging, where `console` is a
  direct `wrangler tail`-visible escape hatch — there is no direct-to-metrics
  equivalent. `activitypub.delivery.succeeded` / `.failed` / `.blocked` counter
  deltas now accumulate durably in the DO's SQLite (coalesced by
  `(event, fields)`, cardinality-capped with an explicit
  `activitypub.metrics.overflow` counter) and are drained to the front door on
  the next forwarded request via an internal `x-ap-metrics` response header;
  the front door replays them into the injected `Metrics` and strips the
  header. Drains are opt-in per request (`x-ap-metrics-drain`) so internal
  callers that would not relay the header never consume deltas, and are
  bounded per response so a backlog spreads across requests instead of
  bursting.
- 8e5ac84: Emit `activitypub.delivery.*` log events for alarm-driven outbound delivery
  (and pending-accept inbox resolution) directly via `console.log`/
  `console.error`, visible in `wrangler tail`. Previously these events were
  defined in the log vocabulary but never emitted anywhere — an alarm-driven
  delivery attempt has no HTTP response to hang the front door's
  `x-ap-outcome` header off, so success, retryable failure, permanent failure,
  and SSRF-blocked targets were completely unobservable in production. Each
  line reports the target host, HTTP status, attempt count, and whether the
  row was dropped — never activity bodies, keys, or tokens.
- 3e505be: `#ensureColumn`'s migration-detection now checks `PRAGMA table_info` instead
  of swallowing an `ALTER TABLE` error by matching `"duplicate column"` in its
  message, matching `@dwk/store`'s existing pattern. The substring match was
  fragile — a driver or SQLite version that phrases the error differently would
  have silently swallowed a real failure instead of surfacing it.
- 36a3be1: Gate the owner-only internal Durable Object routes (`__inbox`, `__following`)
  behind an explicit internal marker header (#310). These routes have no public
  front-door equivalent, but the DO served them on path match to any request
  carrying the front-door config header — so a future front-door route that
  forwarded such a path could expose the owner's inbox. The trusted callers (the
  `@dwk/mcp` tool and the community-syndication provider) now set an
  `x-ap-internal` marker, and the DO refuses those routes with `404` without it —
  defense in depth, mirroring `@dwk/solid-pod`'s internal-route markers.
- 0e65ce3: Cap the number of batches scanned per client-list page — both the outbox
  owner-post merge into a Mastodon timeline and the inbox notifications scan —
  so a like/announce-dominated outbox or a plain-post-dominated inbox can no
  longer force a near-full-table scan per request. Also de-duplicate the
  cancellable timeout-signal helper: `@dwk/safe-fetch` now exports
  `createTimeoutSignal`, reused by `@dwk/activitypub` and `@dwk/webfinger`
  instead of each carrying its own copy.
- 35830e6: Fix: an owner-published `Like`/`Dislike` sent via `POST <actor>/outbox` (a
  Lemmy vote) only ever reached the actor's own followers — it never reached
  the community or post being voted on, since a vote's `object` names content,
  not an actor, so there was no inbox to route to the way `Follow`'s `object`
  (an actor) already gets single-target delivery. The raw outbox now also
  delivers to a named `audience` Group's inbox, the same mechanism community
  posts (`POST <actor>/publish`) already use. A vote must set `audience` to
  reach the community; without it, delivery is unchanged (followers only).
- bde0341: Close two critical identity-binding gaps found in the pre-1.0 code review, both
  on unauthenticated / attacker-controlled paths:

  - **`@dwk/activitypub`: actor impersonation via the default key resolver
    (#287, #288).** Inbound HTTP-signature verification trusted the `owner`
    field of whatever document the attacker-supplied `keyId` served, so a key
    document hosted at `https://evil.example/key` could declare
    `owner: https://victim.example/users/alice` and have signed activities
    attributed to the victim. The default resolver now binds the resolved
    `owner` to the origin that **actually served** the key — the final URL after
    any redirects, not the requested `keyId`, so an open redirect on the
    requested origin cannot smuggle attacker-served content in under it — and the
    `keyId` fetch runs through `@dwk/safe-fetch`'s
    `safeFetch` — `https:`-only, with private/loopback/link-local hosts blocked
    and **every redirect hop re-validated** (so a public host cannot `302` the
    fetch onto an internal address), plaintext `http:` no longer accepted, and a
    bounded, size-capped body read — instead of an unguarded `fetch`.

  - **`@dwk/vc`: credential forgery via unbound `verificationMethod` (#289).**
    Proof verification never tied the proof's `verificationMethod` to the
    credential's `issuer`, so a credential naming any `issuer` could be signed
    with an attacker's own key and still verify. `verifySingleProof` now
    requires the verification method's controller (its declared `controller`,
    or the DID/URL portion of the method id) to equal the credential's issuer
    before the key is trusted. A new optional `expectedController` on
    `VerifyProofOptions` allows overriding the bound party for non-issuance
    proof purposes (e.g. a presentation's `authentication` proof).

- Updated dependencies [0e65ce3]
- Updated dependencies [d7f90d8]
- Updated dependencies [36a3be1]
- Updated dependencies [96cc2d3]
- Updated dependencies [bde0341]
- Updated dependencies [3e505be]
- Updated dependencies [3e505be]
- Updated dependencies [7b4349c]
- Updated dependencies [90f1bc6]
- Updated dependencies [1c179ac]
- Updated dependencies [36a3be1]
- Updated dependencies [39f6d61]
- Updated dependencies [3e505be]
  - @dwk/safe-fetch@0.1.0-beta.3
  - @dwk/webfinger@0.1.0-beta.4
  - @dwk/http-signatures@0.1.0-beta.3
  - @dwk/calendar@0.1.0-beta.2
  - @dwk/log@0.1.0-beta.4
  - @dwk/mastodon-api@0.1.0-beta.0
  - @dwk/ldn@0.1.0-beta.3

## 0.1.0-beta.4

### Minor Changes

- 65264d2: Federate calendar events and RSVPs over ActivityPub (the Fediverse layer of the
  calendar/events epic, #171). Add `calendarEventToActivityStreams`, the
  `CalendarEvent → ActivityStreams 2.0 Event` adapter that reads the canonical
  `@dwk/calendar` model so an `h-event`, a `VEVENT`, and an AS2 `Event` are three
  serializations of one record; the owner publishes it through the existing
  outbox seam. The inbox now handles `Join`/`Leave` — the ActivityPub mirror of an
  Indie RSVP — recording participation as authoritative Durable Object state for
  events this actor owns, auto-`Accept`ing a `Join` (signed `Accept` to the
  participant's inbox) unless the new `manuallyApprovesJoins` config holds it
  `pending`.

### Patch Changes

- 7b86416: Reject `.onion` inboxes in the outbound-delivery SSRF guard
  (`assertPublicHttpsTarget`). Workers cannot reach Tor onion services (RFC 7686
  keeps `.onion` out of public DNS), so such targets are now dropped
  non-retryably as `blocked_host` instead of failing at the network layer.
- 1d13d8a: Auto-`Accept`-on-`Follow`/`Join` no longer resolves the remote actor's inbox
  inline while handling the inbound POST. Resolving a remote actor document is
  an outbound fetch bounded by a 10s timeout; running it inline held the
  single-threaded Durable Object's input gate open for the duration, stalling
  every other request to that actor (including unrelated inbox deliveries and
  the sending server's own POST). Resolution is now queued and resolved from
  the alarm-driven delivery pass, alongside ordinary delivery retries.
- 18a5310: Harden two unauthenticated/attacker-controlled fetch paths found in a
  Cloudflare Workers best-practices review:

  - `@dwk/activitypub`: the inbox and owner-publish endpoints now cap the
    request body (2 MB) before buffering it, rejecting oversized bodies with
    413 instead of letting an unauthenticated federation peer control how much
    memory the Worker allocates.
  - `@dwk/vc`: verifying a foreign `credentialStatus.statusListCredential` URL
    (attacker-controlled, taken from the credential under verification) now
    goes through an SSRF-safe fetch — https-only, private/reserved hosts
    blocked (previously only the scheme was checked), a bounded timeout, and a
    capped response body read — instead of an unguarded `fetch`.

- Updated dependencies [fc4f47b]
- Updated dependencies [6d14fc3]
  - @dwk/calendar@0.1.0-beta.1
  - @dwk/log@0.1.0-beta.3

## 0.1.0-beta.3

### Minor Changes

- c63d205: Mastodon 4.6 federation updates. The actor document now carries the FEP-2c59
  `webfinger` back-link — its canonical `acct:<username>@<domain>` handle, the
  domain defaulting to the actor-URL host and overridable via the new `acctDomain`
  config — so a peer can validate the handle ↔ actor mapping without a reverse
  lookup. When the owner sets them, the actor also federates the Mastodon 4.6
  profile-preference flags `showFeatured` / `showMedia` / `showRepliesInMedia`
  (toot namespace) via new `ActorProfile` fields; unset flags are omitted. On the
  inbox, a temporary signature-verification failure (the signer's key could not be
  resolved, e.g. their server was briefly unreachable) now answers `503` +
  `Retry-After` so the peer redelivers, rather than `401` which permanently drops
  the activity; cryptographic/format failures still return `401`.

## 0.1.0-beta.2

### Patch Changes

- Coordinated beta iteration: roll all published packages to the next prerelease
  (`0.1.0-beta.2`). No public API changes.
- Updated dependencies
  - @dwk/ldn@0.1.0-beta.2
  - @dwk/log@0.1.0-beta.2

## 0.1.0-beta.1

### Patch Changes

- 25d9cec: Coordinated beta iteration: roll all published packages to the next prerelease
  (`0.1.0-beta.1`). No public API changes.
- Updated dependencies [25d9cec]
  - @dwk/ldn@0.1.0-beta.1
  - @dwk/log@0.1.0-beta.1

## 0.1.0-beta.0

### Minor Changes

- 1fd8857: Add `@dwk/activitypub` — a native ActivityPub actor rooted at the user's own
  domain. The second `@dwk` package to ship a Durable Object, mirroring the
  `@dwk/solid-pod` architecture: a stateless front door over a per-actor DO that
  is the consistency authority for dedup, collections, and the delivery queue.
  - **`createActivityPub(config)`** returns the standard
    `(request, env, ctx) => Promise<Response>` handler and the package exports the
    `ActivityPubObject` Durable Object class. The actor profile, key material, and
    delivery policy are config-supplied — never read from the global environment —
    and the handler fails loudly when the `ACTOR` Durable Object binding is
    missing.
  - **Actor + collections:** the `Person` actor document (public key inline) plus
    `outbox` / `followers` / `following` as paged `OrderedCollection`s; the inbox
    is write-only to peers.
  - **Server-to-server federation:** inbound `POST /inbox` with edge HTTP-signature
    verification, activity-`id` dedup, and handling of `Follow` / `Undo` /
    `Accept` / `Create` / `Update` / `Like` / `Announce` / `Delete`; outbound
    auto-`Accept` of follows and signed fan-out delivery to follower inboxes with
    retry/backoff via DO alarms.
  - **HTTP Message Signatures** (`draft-cavage`, RSA-SHA256, body integrity via
    `Digest`) are implemented inline against an RSA-only algorithm allow-list and
    sit behind the `verifyInboxSignature` seam, so the forthcoming cross-standard
    `@dwk/http-signatures` package (#59) can be swapped in unchanged.
  - **Delivery safety:** every target passes a syntactic SSRF guard (HTTPS only;
    private/loopback/link-local/metadata hosts refused) before any request leaves.
  - **NodeInfo** discovery + a mostly-static `nodeinfo/2.1` document (live `usage`
    counts from the DO), and an owner-only, bearer-gated publish endpoint
    (`POST <actor>/outbox`) as the `@dwk/micropub` publish → `Create` fan-out seam.
    Full client-to-server authoring is out of scope for v1.

- 6011241: Spec-compliance follow-ups (#93): advertise and serve an instance-level shared
  inbox at `${baseUrl}/inbox` via `endpoints.sharedInbox` (ActivityPub §4.1 /
  §7.1.3, enabled by default, toggle with the new `sharedInbox` config flag);
  content-negotiate the actor document to the
  `application/ld+json; profile="…activitystreams"` variant when a strict client
  asks for it (§3.2, via the new `as2ContentType` helper); advertise both the
  NodeInfo `schema/2.0` and `schema/2.1` documents and serve `/nodeinfo/2.0`
  (new `buildNodeInfo20`); and reject an inbound `Create`/`Update` whose embedded
  object is `attributedTo` an actor other than the verified signer (§3 SHOULD).
- 7cb9c05: Add `@dwk/ldn` — RDF-only, protocol-agnostic Linked Data Notifications (W3C LDN)
  primitives, and wire `@dwk/solid-pod` and `@dwk/activitypub` to consume them
  (resolves the "extract / leave / close" decision in #63 as **extract**).
  - **`@dwk/ldn`** implements the three LDN roles as plain-data functions over
    `@dwk/rdf`'s flat `StoredQuad` representation, with no Cloudflare bindings, no
    transport, and no Solid/WAC assumptions: **discovery** (`inboxLinkHeader` /
    `inboxTriple` to advertise, `parseInboxLinks` / `discoverInboxIris` to find an
    inbox), **receiver** (`parseNotification` validates a posted RDF notification,
    throwing a `NotificationProblem` carrying the HTTP status — `415` for a non-RDF
    media type, `400` for an unparseable/empty body), and **consumer**
    (`inboxListingQuads` / `listInboxMembers` for the `ldp:Container` +
    `ldp:contains` listing). The discovery helpers depend on `@dwk/rdf` for types
    only, so they are reachable as the n3-free entry point `@dwk/ldn/discovery`
    that a Workers-runtime consumer imports without pulling in the RDF parser.
  - **`@dwk/solid-pod`** now surfaces any `ldp:inbox` a resource's graph declares
    as a `Link rel="http://www.w3.org/ns/ldp#inbox"` header on `GET`/`HEAD`,
    implementing LDN discovery on top of its existing LDP container receiver.
  - **`@dwk/activitypub`** advertises the actor's inbox via the same LDN `Link`
    header on the actor document, so a plain LDN sender can discover it without
    parsing the ActivityStreams body.

### Patch Changes

- 44e82b5: Fix three ActivityPub conformance gaps. Implement §7.1.2 inbox forwarding so a
  received activity addressed to our `followers` collection that references a
  locally-owned object (`object`/`target`/`inReplyTo`/`tag`) is re-delivered
  verbatim to followers the first time it is seen — closing the "ghost replies"
  interop hole where replies to a local post never reached the local actor's
  other followers. Handle inbound `Reject` of a `Follow` we sent by removing the
  stuck `following` row (previously it fell through and was ignored). Always mint
  the activity `id` server-side for owner-published outbox activities, ignoring a
  client-supplied `id` as required by §6/§3.1.
- ac90fce: Tidy package metadata for cross-package consistency.
  - **`@dwk/microsub`:** exclude `src/test-harness.ts` from the published `files`
    array so the Miniflare test harness no longer ships in the tarball, matching
    every other Durable-Object/`workerd` package.
  - **`keywords`:** backfill an npm `keywords` array on the packages that lacked
    one, so all published packages carry discovery keywords in the same style.
  - **`index.ts` doc comments:** normalize the spec pointer to the
    `@see spec/packages/<name>.md` tag (instead of prose or a missing pointer) on
    the libs whose headers had drifted, per the repo convention.

- 88dfd8e: Parse the HTTP Signature `keyId` with the WHATWG `URL` object instead of
  splitting on `#`. The default key resolver now strips the IRI fragment per the
  URL spec and rejects an unparseable `keyId` before issuing a network fetch,
  rather than reproducing fragment-stripping with string surgery. It also
  restricts the `keyId` to `http(s)` schemes, so a crafted `data:`/`file:` IRI
  cannot smuggle an attacker-chosen key past signature verification on runtimes
  whose `fetch` dereferences such URIs.
- Updated dependencies [78f1a6f]
- Updated dependencies [7cb9c05]
- Updated dependencies [bf285a1]
- Updated dependencies [6963674]
- Updated dependencies [ac90fce]
  - @dwk/log@0.1.0-beta.0
  - @dwk/ldn@0.1.0-beta.0

# @dwk/mastodon-api

## 1.0.0-beta.16

### Minor Changes

- 6b21a1b: - `createAppAccess(env, { streams })` lists the apps that the owner approved, and ends the access of one on every device. Call it from a page that only the owner can open.
  - There can be 100 filters, and 500 keywords in all of them together. The comparison of a post with the filters is faster.

### Patch Changes

- f1fbc2a: Each endpoint has a limit on the size of a JSON or form body: 64 KiB for the IndieAuth, OAuth, WebSub and Webmention forms, 256 KiB for Microsub, 1 MiB for the Mastodon API (a form with pictures has its own limit, as before), and 2 MiB for MCP and Micropub (`maxMediaBytes` for a multipart body, as before). A larger body gets the answer of a body that cannot be parsed. MCP reads the body after the token check. `@dwk/safe-fetch` exports `limitRequestBody(request, maxBytes)` for this.

## 1.0.0-beta.15

### Patch Changes

- c7cbbb4: Keep sign-in codes that are still valid, and make the tables one time.

  - `@dwk/solid-oidc`: a new authorization code no longer deletes the older ones that are still valid. Before, a sign-in failed with `invalid_grant` when a second one started after it. The store deletes only expired codes. `CodeStore.save` takes the present time as an optional third argument.
  - `@dwk/solid-oidc`: when D1 fails at the first request, the next one tries to make the table again. Before, each sign-in failed until Cloudflare started the Worker again.
  - `@dwk/mastodon-api`: the package makes its tables one time for each database and isolate, in one request. Before, each signed-in call from an app sent 8 `CREATE` statements first, one after the other.

## 1.0.0-beta.14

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

## 1.0.0-beta.13

### Patch Changes

- 8d6b89b: `GET /oauth/authorize` answers a wrong `response_type` or `code_challenge_method` with `400` and does not redirect. An app cannot register a `javascript:`, `data:`, `file:` or similar redirect URI.
- d7458ba: Apps that the owner did not authorize take only a small, fixed part of the database.

  - `POST /api/v1/apps`, `/oauth/token` and `/oauth/revoke` accept a body of 8 KB.
  - Only the newest 200 apps without the owner's approval are kept, for 30 days at most. A token that an app got without the owner no longer keeps the app.
  - An app keeps the 5 newest tokens that it got without the owner.

  Put a rate limit in front of these routes too.

## 1.0.0-beta.12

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

- 33fca8b: Older apps can use filters too, with the five calls under `/api/v1/filters`. They show and change the same filters as `/api/v2/filters`: each keyword is one filter there.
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

## 1.0.0-beta.11

### Minor Changes

- 2c9f696: An app can edit a post that came from an app. New calls: `PUT /api/v1/statuses/:id` (with `allowWrites`), `GET /api/v1/statuses/:id/source` and `GET /api/v1/statuses/:id/history`. Each account that got the post gets the new text. An edit cannot change who sees the post. A status now has `edited_at`.

  **An app can no longer delete a post that came from your site**, and it cannot edit one: the site has the original. Both answer `422`. Before, a delete in an app took such a post away from other servers, but the page on your site stayed.

  An edited post of your own now shows once in the app, at its place, with its new text. Before, the edit was a second post.

  At the first start after the upgrade, the actor marks the posts that came from an app: each stored `Note` that has no `url`. If your site sent posts without a `url`, an app can edit and delete those older posts. You do not have to do anything.

  A `MastodonBackend` of your own can add `editStatus`, `statusSource` and `statusHistory`. `deleteStatus` can now also answer a `BackendRefusal`.

- 1805497: Filters work: an app can create, change and delete a filter with keywords or with single posts (the 13 calls under `/api/v2/filters`, the changes with `allowWrites`). Before, the list was always empty.

  Each post now has `filtered`, with the filters that match it, in all timelines, threads, notifications, lists and search results. The server only marks the post, as Mastodon does, and the app hides it or shows a warning. Push messages do not change.

  You do not have to do anything: the tables are made in `AUTH_DB` at the first use.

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

- 664048f: Show the right join date of an account in Mastodon apps.

  - `@dwk/activitypub`: new option `actor.published`, the date on which the account
    was created (`2026-07-05`, or a date-time with an offset). The actor document
    sends it, so other servers show it as the join date. Set it to the same date as
    `account.createdAt` of `@dwk/mastodon-api`. Followers' servers get one profile
    `Update` when you add it.
  - An account whose server sends no date showed "Joined December 31, 1969" (or
    January 1, 1970). It now shows when this site first saw the account, as Mastodon
    does.

- 48ca411: A post gives its hashtags in `tags`, with the name and the address of each one. Before, the list was always empty, so Ice Cubes did not show the hashtags at the end of a post, and Tusky opened a hashtag in the browser.

## 1.0.0-beta.10

### Minor Changes

- 138c596: A Mastodon app that is closed can tell the owner about a mention, a like, a boost or a new follower. Set the new option `webPush` of `@dwk/activitypub` to a VAPID key (a private P-256 JWK in a secret) and a contact address, and bind `AUTH_DB` in the Worker that has the Durable Object. The README tells how to make the key. Without the option nothing changes: the push routes answer `404`, and nothing is sent.

  `/api/v1/push/subscription` has `POST`, `GET`, `PUT` and `DELETE`, and needs the owner's token with the `push` scope. Messages are encrypted for the app, in the older format that Ice Cubes reads or in the standard one if the app asks for it. A push that fails is tried again; a subscription that the push service refuses is deleted, and so is that of an app that is signed out.

  The list of notifications in the app no longer has likes of other people's posts, which a followed group relays, or the owner's own activities that a group sends back.

  `@dwk/mastodon-api` exports `createPushSender` for a different backend, and now depends on `@dwk/safe-fetch`.

## 1.0.0-beta.9

### Minor Changes

- dbbecfe: Post pictures with alternative text from a Mastodon app, with `allowWrites` on and an R2 bucket at the new, optional binding `MEDIA` (the one that `@dwk/micropub` uses will do; a site that has both already needs no change). For a site without `@dwk/micropub`, `MastodonMediaEnv` is the type of the binding. New `POST /api/v2/media` and `/api/v1/media`, `GET`, `PUT` and `DELETE /api/v1/media/:id`, and the files at `/api/v1/media/files/`. `POST /api/v1/statuses` takes `media_ids`, also without text. JPEG, PNG, GIF and WebP are accepted, up to 10 MiB. EXIF data (with the position of the camera) and other data about the owner are taken out before a file is stored. A picture that no post uses is gone after one day.

  `PATCH /api/v1/accounts/update_credentials` now also changes the avatar and the header, where the bucket is there.

  Both instance documents give the media limits, and v1 has `configuration`. `MediaAttachment.meta` has the size and the focus of a picture. For authors of a `MastodonBackend`: `publishStatus` gets `pictures`, `updateProfile` gets `avatar` and `header`, and `account().profile` can return them.

  In `@dwk/activitypub`, a post attachment can have a `focalPoint`, and `content` can be empty when a post has attachments.

- 08d9f36: The Mentions list of a Mastodon app shows the posts that mention the owner. A post with a `Mention` tag for the owner is now a `mention` notification, also when it is not a reply to a post of the owner. When the owner follows the author, the post stays in the home timeline too. Posts that are already stored show without a change to the data.

  `GET /api/v1/notifications` now applies `types[]`, `exclude_types[]` and `account_id`, as the v2 route does. Before, the Mentions list of Ice Cubes got follows and likes. Older notifications no longer disappear behind many posts of followed accounts. `MastodonBackend.notifications()` gets the wanted `types`; a backend can ignore them.

### Patch Changes

- 2e73a7d: An app can read only what the owner approved. Before, the read calls checked that the token was valid, but not its scope: an app that was approved only for `push` could read the home timeline, private posts included. Each read call now needs the scope that Mastodon's documentation gives for it (`read`, or for example `read:statuses`), and `POST /api/v1/markers` needs `write:statuses`. Without the scope the answer is `403`. An app that asked for `read write follow push`, as Ice Cubes, Tusky, Phanpy and Elk do, works as before.

  Web apps can now read the `Link` header, which has the address of the next page, and send `Idempotency-Key` with a new post.

## 1.0.0-beta.8

### Minor Changes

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

- 5165ab8: Correct answers that a comparison with the Mastodon API schema found:

  - `Account` has `uri`, the actor IRI (Mastodon 4.2.0).
  - The `url` of a boost is the boost's own address, or `null`. It was the internal row id.
  - `GET /api/v1/instance` has `rules`.
  - `GET /api/v2/instance` has `configuration.translation`, and `thumbnail.url` is never `null`.

## 1.0.0-beta.7

### Minor Changes

- d287340: Add `GET /api/v2/search` and `GET /api/v1/accounts/search` for the owner, over a new optional `MastodonBackend.search`. Both answered `404`, and Ice Cubes then waits without end. `GET /api/v1/accounts/relationships` now also answers the owner's own id, as Mastodon does.

### Patch Changes

- 1676dfb: Answer the requests behind the Trending, Explore and Metrics views of Ice Cubes, which got a `404`:

  - `GET /api/v1/trends/tags`, `/api/v1/trends/statuses` and `/api/v1/trends/links`, and `GET /api/v1/suggestions` and `/api/v2/suggestions`, answer an empty list. A single-owner server has nothing to rank.
  - `GET /api/v2/notifications` answers `GroupedNotificationsResults`, with each notification as a group of one. It applies `types[]`, `exclude_types[]` and `account_id`.

## 1.0.0-beta.6

### Patch Changes

- 45cb929: Refuse an app-level token on `GET /api/v1/accounts/1/statuses`

  Any app can register and get an app-level (`client_credentials`) token with no
  approval from the owner. With it, an app could read all of the owner's posts,
  also those sent only to some people. The route now answers `422`, as the home
  timeline does. An app that the owner approved is not affected.

## 1.0.0-beta.5

### Minor Changes

- a148656: Show remote profiles in Mastodon clients. `accounts/relationships` now answers the real follow, follower, request and block state (it was always empty, so Ice Cubes showed an endless spinner). A remote account shows its join date, profile fields, `locked`/`bot`/`group` flags and its post, following and follower counts, which the actor's alarm reads from the remote collections at most every 6 hours. `accounts/:id/statuses` lists the posts by that account that are already held, applies `exclude_replies`, `exclude_reblogs` and `only_media`, and answers `pinned=true` with an empty page. The first start after the upgrade queues one refresh of every cached actor.

  Add `GET /api/v1/statuses/:id/context` with the held posts above and below a post in its thread. Without it, Ice Cubes closed a post as soon as it was opened.

## 1.0.0-beta.4

### Patch Changes

- c1f7231: Leave attachments without an absolute http(s) `url` out of `media_attachments`. Mastodon federates a post's link preview as a `Link` attachment with an `href` and no `url`, which rendered as `url: ""`. Ice Cubes refuses an empty URL and showed "An error occurred while loading posts" for the whole home timeline.
- a2441c4: Render pictures, video and audio from Mastodon with their real `media_attachments` type, and always give a status's `created_at` with milliseconds in UTC. Mastodon federates all media as `Document` with the kind in `mediaType`, which rendered as `"unknown"`, so Ice Cubes did not show it. It federates `published` without milliseconds, which Ice Cubes cannot parse, so it showed the current time.

## 1.0.0-beta.3

### Minor Changes

- 38a82ee: Show inbound quote posts in the Mastodon client API. A `Note` that quotes another post (FEP-044f `quote`, Pleroma `quoteUrl`, Fedibird `quoteUri`, Misskey `_misskey_quote`, or a FEP-e232 object link) has the quoted post hydrated from a locally-held copy, like a boost, and rendered as Mastodon 4.5's `Status.quote`. Every status now carries `quote` (`null` when there is none). Adds `BackendEntry.quote` to `@dwk/mastodon-api`.

  Reply, boost and quote hydration now trust only the author's own `Create`/`Update` (same origin as the post, newest first), so a peer can no longer show forged, misattributed or pre-edit content under another server's post. The inbox lookup is indexed.

### Patch Changes

- 12925db: Render an `EmojiReact` backend entry as a `favourite` notification. Mastodon has no reaction notification type.

## 1.0.0-beta.2

### Minor Changes

- 096d04b: Add owner-admin endpoints: `Accept` (confirm a pending follower) and `Remove`
  (ban a `Group` member / un-announce a post) via `POST <actor>/outbox`, and a
  `@dwk/mastodon-api` `follow_requests` write surface (`GET`/`POST
.../authorize`/`POST .../reject`) so off-the-shelf Mastodon clients can manage
  pending follows too.

### Patch Changes

- ec0f4a2: Wrap route dispatch in try/catch so a D1 failure or internal invariant throw
  returns the documented Mastodon JSON error shape (`{"error": "..."}`,
  via `mastodonError`) instead of an unhandled exception.
- ec0f4a2: Use `crypto.subtle.timingSafeEqual` for client-secret/token hex comparison
  instead of a hand-rolled constant-time loop.

## 1.0.0-beta.1

### Major Changes

- Synchronized `v1.0.0-beta.1` release: every package in the workspace is bumped
  to the same version for this coordinated beta milestone. After this release,
  `.changeset/config.json`'s `fixed` group is removed so packages resume
  independent versioning and drift apart again.

### Patch Changes

- Updated dependencies
  - @dwk/oauth@1.0.0-beta.1

## 0.1.0-beta.1

### Minor Changes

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
- Updated dependencies [4cd36af]
  - @dwk/oauth@0.1.0-beta.5

## 0.1.0-beta.0

### Minor Changes

- 7b4349c: Add `@dwk/mastodon-api` — phase 1 of the Mastodon-compatible client API
  (spec/mastodon-client-api.md, #348): app registration (`POST /api/v1/apps`),
  Mastodon-shaped OAuth (`/oauth/authorize`, `/oauth/token` with
  `authorization_code` + `client_credentials`, `/oauth/revoke`), instance
  documents (v1 + v2), `verify_credentials` (apps + accounts), marker
  persistence, and the valid-but-empty stub roster. Opaque SHA-256-hashed
  bearer tokens in D1 (`AUTH_DB`) are the documented exception to the
  DPoP-everywhere rule: read-only surface, isolated audience, revocable.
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

### Patch Changes

- Updated dependencies [7b4349c]
- Updated dependencies [3e505be]
- Updated dependencies [bde0341]
- Updated dependencies [36a3be1]
  - @dwk/oauth@0.1.0-beta.4

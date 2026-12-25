# @dwk/activitypub

ActivityPub actor — endpoint + Durable Object for fediverse federation.

## What this is

Native ActivityPub actor rooted at the user's domain. Per-actor Durable Object
manages inbox/outbox/followers/following collections with SQLite. Handles
inbound `POST /inbox` with HTTP signature verification (RFC 9421 + draft-cavage),
activity deduplication, and activity-type handlers (Follow, Undo, Create, Update,
Like, EmojiReact, Announce, Delete, Move). Outbound delivery retries via DO alarms with backoff.
Serves actor documents, collection pages, and NodeInfo for fediverse discovery.
Also contributes a read-only `@dwk/mcp` tool (`createActivitypubMcpTools` →
`activitypub_list_inbox`) over a new internal-only DO route — the public
`/inbox` stays write-only to peers.

## Spec

`spec/packages/activitypub.md` — authoritative requirements.

## Key constraints

- **HTTP signature verification on inbox.** Every inbound activity must have a
  valid HTTP signature. The `KeyResolver` callback fetches the sender's public
  key (typically from their actor document). Signature verification covers
  method, target URI, host, date, and content digest.
- **Activity deduplication.** Inbound activities are deduped by their `id` in
  the DO's SQLite store to prevent replay. A `Follow` and its `Undo` are exempt:
  Friendica and Pixelfed send the next one with the same id.
- **draft-cavage before RFC 9421 (outbound).** Never change the order of the
  double-knock (`delivery.ts`): Friendica and Pixelfed answer `2xx` to a
  signature that they cannot read, so nothing starts the second knock.
- **FEP-8b32 integrity proofs (outbound).** An optional `integrityKey`
  (Ed25519 private JWK) publishes a FEP-521a `assertionMethod` Multikey on the
  actor and makes `#processDeliveries` add an `eddsa-jcs-2022` proof via
  `integrity.ts` `signOwnActivity`, only to activities whose `actor` is this
  actor. Never sign a forwarded or relayed activity: a proof asserts
  authorship. A key that fails to import must degrade to unsigned delivery,
  never stall the queue. The proof pipeline is `@dwk/vc/data-integrity`'s; don't
  reimplement JCS or Multikey here.
- **Delivery retries.** Outbound delivery failures trigger DO alarm-based retries
  with exponential backoff. Failed deliveries are not silently dropped.
- **Inbox resolution off the critical path.** Auto-`Accept`-on-`Follow`/`Join`
  never resolves the remote actor's inbox inline — that's an outbound fetch
  that would hold the single-threaded DO's input gate open against every other
  request to that actor. It's queued (`pending_accept`) and resolved from the
  alarm alongside ordinary delivery retries (`object.ts` `#processPendingAccepts`).
- **JSON-LD AS2 content type.** Requests and responses use
  `application/activity+json` or `application/ld+json; profile="https://www.w3.org/ns/activitystreams"`.
  The `wantsActivityJson` helper detects Accept header preference.
- **NodeInfo.** Serves `/.well-known/nodeinfo` and NodeInfo 2.0/2.1 documents
  for fediverse software discovery (software name, version, usage counts).
- **No WAC leakage.** This is an ActivityPub package — WAC/Solid concepts must
  not leak in, even though both share `@dwk/ldn` for inbox primitives.
- **Owner follower control (#447).** `Reject`(Follow), `Block` and
  `Undo(Block)` published to `POST <actor>/outbox` are _follower-control_
  activities: they route to one actor's inbox through the targeted queue
  (`#routeFollowerControl`), never the follower fan-out, and are never written
  to the publicly-served outbox. A `Block` also persists to the `blocked` table,
  and every inbound activity from a blocked actor is refused `403` — distinct
  from `banned`, which is a `Group` moderator's decision and is not reversible
  through this path. Owner `Accept` (confirm a pending follower) and
  `Group`-moderation `Remove` (ban a member / un-announce a post) follow the
  identical `POST <actor>/outbox` pattern (#473) — see `object.ts`
  `#routeFollowerControl`'s `Accept` branch and `#applyModerationRemove`.
  `GET <actor>/follow_requests` (#487) lists pending followers behind the same
  bearer token, mirroring `/blocked` — a bearer-gated equivalent of the
  internal-marker-gated `__client/follow_requests` route `@dwk/mastodon-api`
  uses, so an owner client doesn't need OAuth just to see who is pending.
  `GET <actor>/reports` (#489) lists open inbound `Flag` reports the same
  way (paginated, unlike `/blocked`/`/follow_requests`, since reports arrive
  from arbitrary peers); the owner resolves one via `POST <actor>/outbox`
  with `{ "type": "Ignore", "object": "<flag-id>" }`, mirroring `Accept`/
  `Remove`. `Ignore` only tombstones the report (`resolved_at`); it stays
  hard-deleted only once `reportRetentionMs` (config `reportRetentionDays`,
  default 30) elapses — a `report_prune` queue row scheduled at resolution
  time and swept from the alarm (#502), the same off-critical-path pattern
  as `pending_accept`/`verify_queue`/`actor_profile_queue`.
- **Follows that are not accepted (#646).** `GET <actor>/following/pending`
  shows the owner, behind the same bearer token, which of their follows wait,
  were not delivered or were rejected. `#recordFollowTry` keeps the result of
  each try on the `following` row, so call it after every try to deliver a
  queued activity. Whether a `Follow` still retries comes from the queues
  (`#queuedFollows`), never from the row: two can be queued for one actor. A rejection moves the row to
  `rejected_follow`; never keep it in `following` under another `state`, because
  the other readers of that table take a row to mean that the follow stands.
- **Replaced follow activities.** Each queued row retries on its own, so a new
  owner `Follow`/`Undo(Follow)` first drops the queued ones for that account
  (`#dropQueued`). Re-check that a `pending_accept` row still exists after an
  `await`, before you queue its delivery.
- **Profile changes (#644).** The front door reports the profile to the DO's
  internal `__profile` route once per isolate; the DO compares it with the last
  one sent (`kv` `profileSource`) and sends one `Update` of the actor from the
  `profile_update` queue. `profileSource` (`profile.ts`) is built from the
  config as the owner wrote it, never from the emitted document: a release that
  changes only our own output must not make every site message its followers.
  Add a new option that reaches the actor document there, absent when unset.
  Never write these `Update`s to the outbox.
- **Profile edits by the owner.** With `editableProfile`, the DO's `kv`
  `profileEdit` goes over the configured profile. Every reader must apply it with
  the functions in `profile.ts` (`applyProfileEdit`, `ownerProfile`), never on
  its own, or the actor document, the client API and the `Update` disagree. Only
  the DO adds it to a reported profile (`editedProfileSource`): the front door
  and the adapter report the config alone. With no edit stored, that string must
  stay the plain `profileSource`, or turning the option on messages all
  followers.
- **Web Push.** With `webPush`, `#storeInbox` queues a notification in
  `push_queue`, and the alarm sends it (`#processPushes`). What is a notification
  is decided by `notificationRows`, as for the list that the app shows; do not add
  a second rule. What the owner dismissed is part of it (`NOT_DISMISSED`): never
  delete the `inbox` row, because threads and counts read it. A push cannot be taken back, so `#pushNotification` reads the row
  again before each try. The encryption, the message and the D1 table are
  `@dwk/mastodon-api`'s (`createPushSender`). Never log a push address: it names
  the owner's device. Log only the host.
- **Notification policy.** `notification-policy.ts` decides when an activity arrives,
  and keeps the result in `inbox.filtered`. A new read of notifications MUST go
  through `#shownNotifications`, which leaves the filtered ones out. In the alarm
  `#config` can be `null`: the held ones are decided there, so do not read it.
- **Grouped notifications.** `notification-groups.ts` finds the rows of a group from
  its key, and stores nothing. Apps keep the keys, so never change how one is made.
  Read `inbox` there through `INBOX`, which names the index: without it, SQLite
  reads the whole table for each group.
- **Live updates.** `client-streams.ts` holds the WebSockets of the apps, with
  hibernation: keep nothing about a connection in memory, only in its attachment.
  `#streamRow` sends what the lists show, with their own tests (`#isInHome`,
  `#findNotification`); do not add a second rule. Code that stores, changes or
  removes a post must send its event too. Never `await` one in the path of a
  request, and read or cancel the body of each answer of the object, because an
  open one keeps it in memory. `#config` can be `null` in `#streamPublished`, as for
  scheduled posts.
- **Scheduled posts.** `client-scheduled.ts` has the posts from an app that go out
  later; `#publishScheduled` publishes them from the alarm with the same
  `#storePost` as `#clientPublish`. Its transaction must stay free of an `await`, or
  a post can go out twice or not at all. `#config` can be `null` there: use
  `#iris()` in `#storePost` and in what it calls.
- **Lists of accounts.** `client-lists.ts` has the owner's lists. A member must be
  followed: the trigger `client_list_unfollow` removes it with its `following` row,
  so never replace that `DELETE` with an update of the row. Code that follows a new
  address in place of an old one calls `#lists.move` first.
- **Featured accounts and hashtags.** `client-featured.ts` has what the owner shows on
  the profile in an app. Anyone can read both lists: count only what `#publicPost` lets
  through, and queue no profile request in a read. The trigger `client_featured_unfollow`
  removes an account with its `following` row, as for the lists.
- **Conversations.** `client_direct` is an index of the direct posts, and
  `#keepDirectPost` alone decides what gets there: call it wherever a `Create` is
  stored. Triggers delete its rows with the post.
- **Blocked servers.** `server-blocks.ts` has the servers that the owner blocked. Ask
  `#isBlocked` (or `#isHidden`) for one actor and use `notHidden` or
  `onBlockedServer` in SQL; never read the `blocked` table alone to hide or refuse
  something. `#isAccountBlocked` is only for the block of one account. Never put the
  activities of a server block in the outbox, which is public.
- **Public and hashtag timelines.** `post_tag` is an index of the hashtags of all
  stored posts, private ones too. Never answer from it alone: `#publicPost` decides
  what is public. Write to it wherever a `Create` or `Update` is stored
  (`#storeInbox`, `#insertOwnActivity`), and call `#forgetHashtags` where an inbox
  row with a post is deleted.
- **Pinned posts.** `<actor>/collections/featured` is public. `#pinnedPosts` checks
  at each read that anyone can read the post; never serve the `Pin` rows without it.
- **Polls.** The results are in the stored `Question` itself: change them only with
  `ClientPolls.store`, never in a second place. A vote is a secret: `#receiveVote` and
  `#receivePollResults` run before `#storeInbox`, `#maybeForward` and the `Group`
  announce, so keep them first. Never write a vote or an `Update` with results to the
  outbox. The alarm sends results with no `#config`, so use `#iris()` there. A post
  from an app is read with `parseAppPost`: `parsePostInput` drops the poll.
- **Quotes.** The table `quote` decides whether a quote shows (`client-quotes.ts`),
  never what a post says about itself: anyone can write a `quoteAuthorization`. An
  `Accept` or `Reject` of a `QuoteRequest` must not reach `#onAccept`, which would
  confirm a follow. The permission and the policy go into the stored versions with
  `ClientQuotes.patch`, and out with `#sendAgain`: never as an outbox row. Our own
  `Delete` of a permission is not an outbox row either.
- **Reports by the owner.** `#clientReport` sends the `Flag` straight to the
  account's own inbox. Never write one to the outbox, or send it with
  `#deliverAddressed`: followers would get it. `GET <actor>/reports` has only what
  others report.
- **Muted threads.** `#storeInbox` dismisses what arrives in one, so nothing else
  has to know about the mute. Do not add a check to `notificationRows`.
- **Remote interactions.** `createRemoteInteraction` (`remote-interaction.ts`) is
  the `/authorize_interaction` page that other fediverse sites open for the
  owner. `uri` is a stranger's choice: call `authenticateOwner` before any
  fetch, never act on a `GET`, and keep the form token bound to one target. For
  a post, sign everything that decides who gets the action (`PostFacts`), and
  never let a reply be wider than the post. Keep
  `Referrer-Policy: same-origin`: with `no-referrer`, browsers send
  `Origin: null` with the form and the page refuses it.
- **Lists of other accounts' followers.** `remote-list.ts` reads what another
  server says about who follows whom, for the owner's app only. Keep it in the
  front door, on the origin of the account and within its limits. Never use such
  a list for a decision: nothing in it is proof.
- **Collections of accounts (FEP-7aa9).** Nobody is in a collection before their own
  server said so. `ClientCollections.agreed` is the one source for what others see;
  never put a `pending` account in a document or in a message to someone else. All
  messages go through `CollectionExchange`, never through the outbox. `onAnswer` must
  run before `#onAccept`, which takes each other `Accept` for the answer to a follow.
  Mastodon sends a `FeatureRequest` without an `actor`: use the signer. For a
  collection of someone else, only what its server serves counts, never the text of an
  `Add` or an `Update`.
  The address of an agreement of the owner has a random token, never a row id: a count
  would list the collections that have the owner.
- **Hosting `Group` actors (#376).** `actor.type: "Group"` hosts a FEP-1b12
  community: members are `followers` (a `Follow`, or a `Join`/`Leave` targeting
  the Group actor itself rather than one of its owned events, is the same
  `Follow`/`Undo(Follow)` path); a member's `Create` is wrapped in a
  Group-authored `Announce` and fanned out to the membership; and a
  `moderators` actor-IRI allowlist authorizes AS2 `Remove`-based moderation
  (ban a member / un-announce a post — see `object.ts` `#onModerationRemove`).

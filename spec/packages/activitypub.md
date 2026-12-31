# `@dwk/activitypub`

| | |
|---|---|
| **Type** | endpoint + Durable Object |
| **Ships a DO?** | **yes** — the per-actor Durable Object class |
| **Standard** | [ActivityPub](https://www.w3.org/TR/activitypub/) + [ActivityStreams 2.0](https://www.w3.org/TR/activitystreams-core/) |
| **Status** | implemented (unreleased) — tracked in [#58](https://github.com/davidwkeith/workers/issues/58) |

A native ActivityPub actor rooted at the user's own domain — making the
self-owned presence a first-class fediverse citizen (followers, replies, boosts)
rather than a bridged guest. ActivityStreams 2.0 is JSON-LD, so it reuses
[`@dwk/rdf`](rdf.md) directly, and the package mirrors the architecture proven
in [`@dwk/solid-pod`](solid-pod.md).

## Architecture fit

This is the **second package after `@dwk/solid-pod` to ship a Durable Object**.
A stateless Worker front door serves `GET` actor/collection reads and routes
`POST /inbox`; the per-actor DO is the consistency authority for the inbox,
outbox, follower/following collections, delivery queue, and activity-`id` dedup.
Per [non-functional-requirements.md](../non-functional-requirements.md#consistency-rules-load-bearing),
authoritative state **MUST** live in the DO (SQLite) — **never KV**. R2 holds any
large media; bodies **MUST** stream and **MUST NOT** be buffered in the DO.

- **Depends on [`@dwk/http-signatures`](http-signatures.md)** to sign outbound
  deliveries and verify inbound `POST /inbox` signatures.
- **Depends on [`@dwk/webfinger`](webfinger.md)** for actor discovery.

## Functional requirements

### Actor & collections

- Serve the **actor** document and the `inbox`, `outbox`, `followers`,
  `following` collections as paged `OrderedCollection`s. The actor document is
  served as `application/activity+json`, content-negotiating to the
  `application/ld+json; profile="…activitystreams"` variant when a strict client
  asks for it (§3.2).
- The actor document carries a **FEP-2c59 `webfinger` back-link** — its
  canonical `acct:<username>@<domain>` handle — so a peer can validate the
  handle ↔ actor mapping without a reverse lookup. The handle domain defaults to
  the actor-URL hostname (no port) and is overridable via `acctDomain` config
  (Mastodon 4.6).
- The actor document has the address of the owner's
  [collections of accounts](#collections-of-accounts), and says who can put the owner
  in a collection.
- The actor document links its human-facing profile page via **`url`**, so a
  peer's "open original profile" action lands on a web page rather than on the
  AS2 JSON at the actor `id`. Defaults to the `baseUrl` root (one actor per
  `baseUrl`, so the site's home page is the profile); overridable via
  `actor.url`. A bare origin is emitted with its `/`, and nothing else is
  rewritten: peers compare the value as text, so a path keeps its trailing
  slash, or lack of one, and an IDN host or non-ASCII path keeps its form.
- Every outbox activity and the object its `Create` carries **dereference at
  their IRIs** (`<outbox>/<id>` and `<outbox>/<id>/object`, AP §3.1), served
  as AS2 without blind addressing. Restricted (blind-only) rows answer `404`;
  an object the owner has since `Delete`d answers `410` with a `Tombstone`
  (for the `Create` and each `Update` too), and the owner's public `Update`s to it are merged
  in order (partial, AP §6.3; a restricted `Update` is never applied). A
  non-AS2 request (a browser) for an object with a `url` is redirected there,
  so every answer carries `Vary: Accept`.
- A shaped `PostInput` may carry **`url`** (an http(s) IRI), the post's
  original human-facing page — e.g. the POSSE permalink a Micropub entry was
  syndicated from — emitted as the object's AS2 `url` so fediverse clients'
  "open original" links back to it.
- A shaped `PostInput` may carry **`visibility`** and **`mentions`** (at most
  32 `{ actor, name }`, each emitted as a `Mention` tag and addressed).
  `visibility` alone decides whether the post names the Public collection and
  `followers`: `public`, `unlisted` (Public in `cc`), `private` (`followers`
  only) or `direct` (the mentioned accounts only). So a post for a few accounts
  can never fall back to the public default. An `audience` with `private` or
  `direct` is refused, because a community announces what it gets.
- **A shaped post goes to everyone it is addressed to**: the followers when it
  names them or the public, and each account in `to`/`cc`. One that does not
  name the Public collection is never served in public, not at its own address
  and not in the outbox collection; it reaches its readers by delivery alone.
- **The Mastodon client API posts and deletes** over the internal
  `__client/publish` and `__client/delete` routes. `client_post` keeps the key
  of each request for a short time, checked together with the insert, so that a
  repeat answers the first post. A delete publishes a `Delete` with a
  `Tombstone` to the addressees of the post, drops the deliveries of the post
  that still wait, and hides the post from every client read.
- **It edits and deletes only what came from an app.** `outbox.app_text` has what
  the owner typed, for each post and edit that `__client/publish` and
  `__client/edit` stored. It is NULL for every other row, such as a post from
  `POST <actor>/publish`, and those posts are refused with `422`. The first start
  after the upgrade marks the older posts once: a `Note` with no `url` and no
  `name` came from an app, because a post from the site gives its page in `url`.
- **An edit** publishes an `Update` with the same object `id` to the addressees of
  the post, checked together with the insert, so that two presses make one edit.
  It has every field that an edit can change, also an empty one, because a server
  (and `GET` on the object) merges an `Update` into the post. It MUST NOT add a
  reader to a post that does not name the Public collection. It replaces an
  `Update` of the post that still waits to be sent.
- **An edit is a row of its own in the outbox, but not a post of its own** in the
  client reads. The row that published the post stands for it, with its id and its
  place, and with the text of the last edit. All the rows are the history
  (`__client/versions`).
- **The Mastodon client API likes and boosts** over the internal
  `__client/interact` route. `client_interaction` keeps one row for each post,
  with the activity that was sent, checked together with the insert, so that two
  presses act once. An undo drops the deliveries that still wait and sends an
  `Undo` with that activity to the same accounts.
  - A `Like` goes to the author alone (and the community of the post). It is
    never in the outbox, so nobody else can read what the owner liked.
  - An `Announce` goes to the author and to whom its visibility names, and is in
    the outbox collection until it is undone. Only a post that names the Public
    collection can be boosted.
  - A bookmark is a row in the same table, and is sent to nobody.
  - `__client/interacted_by` lists who sent a `Like` or an `Announce` of a post,
    from the inbox rows that stand, and the owner. The accounts that the owner
    blocked or muted are not there, as in Mastodon.
  - The remote-interaction page uses the same route with the address and the
    author of a post that the actor need not hold.
- **The Mastodon client API blocks** through the owner follower control below
  (`Block`, `Undo(Block)`), one time for two presses. The `Undo` carries the id
  of the `Block` that was sent (`blocked.block_id`), and a newer one replaces
  what still waits. When the account moved, the follow of its new address ends
  too, with an `Undo(Follow)`, because the `Block` goes only to the old one.
- **It blocks a whole server** over the internal `__client/server_blocks` route:
  see [Blocked servers](#blocked-servers).
- **It removes a follower** with the `Reject` of the owner follower control, one
  time for two presses, and only for an accepted follower.
- **It mutes** over the internal `__client/mute` route. A mute is a `muted` row
  and no activity: it only keeps the account out of the owner's home timeline,
  notifications and threads until it ends.
- **It dismisses notifications** over the internal `__client/dismiss` route. One
  sets `inbox.dismissed_at`; all of them move the `kv` entry
  `notificationsClearedSeq` up to the last `inbox` row, and later rows are above
  it. `notificationRows` leaves both out, so the list, a single entry
  (`__client/notification`), the unread count (`__client/unread`), the groups
  (`__client/notification_groups`) and Web Push
  agree. The rows MUST stay: threads, counts and the backfeed read them.
- **Notifications have an index of their own.** `inbox.notable` is 1 in each row
  that can be one (`notableRows`), and `idx_inbox_notable` has only those, so a
  page or a count does not read the posts in between. A mark says no more than
  that: each read still applies `notificationRows`. A row MUST get its mark when it
  arrives, when the owner's post that it is about arrives later, or when its stored
  `json` changes so that it can be one (the permission of a quote). The first read
  marks the rows from before the column, or from before a new address of the actor.
- **A like or a boost names the post by an address**, and the client reads add
  the post from the copy that the actor holds. They never use a copy inside the
  activity, because that one is the sender's. A post of the owner has the text of
  the last `Update` and the id of its `Create`, as in the push and when the app
  opens it.
- **The `followers` collection has only the followers that the owner accepted**,
  and so has its `totalItems` and each count of followers. An account that waits
  for the approval is in no public answer.
- **A deleted post leaves the outbox collection** and `totalItems`; its `Delete`
  stays. The number of posts (`__stats`, NodeInfo `localPosts`) counts the
  public `Create`s that are not deleted, and no other activity.
- When the owner sets them, the actor document federates the Mastodon 4.6
  **profile-preference flags** `showFeatured` / `showMedia` /
  `showRepliesInMedia` (toot namespace), advertising which profile tabs are
  exposed. Unset flags are omitted.
- When the owner sets `actor.image`, the actor document federates the
  **header (banner) image** as an AS2 `image` of type `Image`, beside the
  avatar's `icon`. It must be an absolute `http(s)` URL without credentials,
  checked in config resolution; omitted entirely when unset.
- When the owner sets `actor.fields`, the actor document federates
  **profile metadata** (Mastodon's profile "fields") as `attachment`
  entries of type `schema:PropertyValue`. A value that is an absolute
  http(s) URL is rendered as a `rel="me"` link, so a peer that finds a
  `rel="me"` link back to the actor's `url` on that page shows it verified.
  The link's text content MUST equal its `href`, because Mastodon skips
  verification otherwise; the parts other than host and path are wrapped in
  `<span class="invisible">`, as Mastodon does. Any other value is escaped
  text. `actor.fields` must be an array of
  entries with a non-empty `name` and `value` (trimmed on emit), and a URL
  value must not carry credentials; config resolution checks all three.
  Every entry is federated, though Mastodon shows only the first four by
  default. Omitted entirely when unset.
- When the owner sets `actor.published`, the actor document federates the
  **join date** as AS2 `published`, in UTC. It must be an ISO 8601 date, or a
  date-time with an offset, checked in config resolution; omitted entirely when
  unset. Mastodon takes it at each read of the actor, and shows the day it first
  saw the account when there is none. Mastodon sends midnight UTC. This package
  sends the time as the owner wrote it, because an app shows the date in its own
  time zone, and midnight UTC is the day before in the Americas.
- **Backfeed seam.** `listInteractions({ config, actor })` returns the
  replies, likes (and emoji reactions) and boosts that currently stand on the
  actor's own public posts, newest first (at most 1000; default 500): inbox
  rows whose object, or whose reply target, is a `Create`d object in the
  outbox. Each carries the actor's object and its `url`, the remote author
  (name, url and icon from the actor cache when fetched), a link to the
  interaction, and, for a reply, its raw HTML (untrusted: the consumer
  sanitizes it). The links of the author and of the interaction are on the
  server of the author: a link to another server is replaced by the `id` of the
  post, or by the address of the author. An account has one like and
  one boost for a post, however many it sends, and an emoji reaction is a like; the
  counts of the client API do the same. Read through an internal-only DO route (`__interactions`)
  with no public equivalent. It is a snapshot: an `Undo` of a `Like`,
  `EmojiReact` or `Announce`, and a `Delete` of a post, remove the stored row
  when they come from the same actor that sent it, so a consumer reconciles
  rather than appends. A reply shows its author's latest `Update`; posts the
  owner has deleted drop out, and so does what an account or a server sent that
  the owner blocks. Also left out are a reply that is not for the
  public (followers-only, direct, or with no addressing), a followers-only
  boost, and relayed rows still `pending` verification (§2.2). For a reply,
  each level of the `Create` and of the latest `Update` that has addressing
  **MUST** name the Public collection, and the edit takes no addressing over
  from the `Create`. The consumer publishes what it gets. Each inbox row's
  interaction target is stored in an indexed `target` column, so the read is an
  index seek per own post, not an inbox scan (the #501 rationale).
- Optionally serve and advertise an instance-level **shared inbox** at
  `${baseUrl}/inbox` (§4.1 / §7.1.3) via `endpoints.sharedInbox`, so large peers
  can batch-deliver. Enabled by default; the single actor is the only recipient,
  so a batched delivery is processed for it.
- When the owner sets `actor.alsoKnownAs`, the actor document federates
  **account-migration aliases** — absolute actor IRIs this actor is also known
  as (#534). This lets the actor be the *target* of a Mastodon **Move**: the
  origin server's move flow (and every follower's server, re-checking as it
  processes the `Move`) resolves the target via WebFinger and requires
  `alsoKnownAs` to contain the origin actor's IRI. Entries are validated as
  absolute `http(s)` IRIs in config resolution, like `actor.url`; omitted
  entirely when unset. The reverse direction — moving *off* this actor
  (`movedTo` plus an owner-published `Move` fanned out to followers) — is out
  of scope.

### Profile changes (#644)

The profile is configuration, so nothing calls the package when it changes.
Peers otherwise keep the old profile until they read the actor again (about a
week for Mastodon).

- The front door reports the current profile to the actor's DO through an
  internal-only route (`__profile`), at most once per isolate and hour, in the
  background. The DO MUST compare it with the last profile it recorded as sent.
- The comparison MUST use the owner's configuration (`actor`, `acctDomain`,
  `sharedInbox`, `publicKeyPem`, and the public half of `integrityKey`), not
  the emitted document or a resolved default. A release that changes only this
  package's output MUST NOT send anything.
- An actor with no recorded profile (new, or upgraded from a version without
  this) records the current one and sends nothing.
- A changed profile is queued (`profile_update`, at most one row) and sent from
  the alarm once it has stayed the same for 5 minutes. A further change
  replaces it and restarts the delay; a change back to the last sent profile
  drops it.
- Isolates of the previous deploy can keep answering, and each reports the
  profile it was deployed with. A report therefore carries the time at which
  its isolate first saw that profile, and the DO MUST ignore a different
  profile that was first seen before the one it holds. The owner's own `Update`
  gets `409` when such an isolate answers it. A gradual deployment that keeps
  starting isolates of both versions stays ambiguous: the profile can be sent
  more than once until one version remains.
- What is sent is one `Update` with the full served actor document as `object`,
  addressed to the Public collection and `followers`, to each distinct inbox of
  the confirmed followers. Its `id` is a fragment of the actor IRI, so it
  carries no FEP-8b32 proof.
- It MUST NOT be written to the outbox: peers show the outbox total as the
  number of posts.
- **The owner can send it by hand**: an `Update` whose `object` is the actor
  IRI (or embeds it), published to `POST <actor>/outbox`, sends the served
  document at once, changed or not, and answers `202`. Whatever the owner's
  body embeds is ignored, so followers never get a profile that the actor IRI
  contradicts. `?skipDelivery=1` records the current profile as sent and sends
  nothing.

### Profile edits by the owner

With `editableProfile` (default `false`), `createActivitypubMastodonApi` lets the
owner change the display name, the bio, the profile fields, the avatar and the
header from a client app (`PATCH /api/v1/accounts/update_credentials` and the
calls under `/api/v1/profile`, `spec/packages/mastodon-api.md`).

- The DO stores the edit (`kv` `profileEdit`: `name`, `note` as Markdown,
  `fields`, and `icon` and `image` as `{url, mediaType}`) behind an
  internal-only route (`__client/profile`). It is part of the actor's own data,
  so it moves with the followers.
- **The edit wins over the config, part by part.** Only a part that differs
  from the config is stored; the others follow later changes of the config. A
  part saved with the config's own text is removed from the edit. A picture
  stays until another one replaces it, or until the owner takes it away: then
  the config's own picture shows again, or none. With the option off, the config
  is served, and the edit is kept but not used.
- The actor document, the client API and the `Update` MUST show the same
  profile. The front door reads the edit from the DO for each request of the
  actor document, and answers `503` when it cannot: the configured profile in
  its place would look like a change back.
- The DO puts the edit over each reported profile, so an edit goes the way of
  any other profile change (above): one `Update` after 5 minutes without a
  further change, and none when it is undone. The DO records whether the option
  was on in the last report it accepted, so an isolate of a previous deploy, with
  the option on or off, MUST NOT undo the edit or bring it back. A save that such
  an isolate makes is refused, and the client API answers `503`.
- With or without the option, the client API gets `manuallyApprovesFollowers`,
  `discoverable` and the profile-preference flags of the actor document
  (`BackendAccount.settings`), so that an app shows what other servers see.
- While no edit is stored, the recorded profile MUST be the same as without the
  option, so that turning it on sends nothing.

### Server-to-server (federation)

- **Sender of an inbox activity.** `actor` is one IRI (or an object with that `id`),
  and it is the account that signed the request; else `403`. Only a
  `FeatureRequest` can be without one. The inbox forwards an activity
  (ActivityPub §7.1.2) only when `actor` is a plain string, `id` has the same
  origin as `actor`, and its names and its `@context` are among the known ones
  (`forwarding.ts`). It stores the others, and does not forward them. Thus it does
  not forward activities with the `@context` documents of Pleroma, Akkoma, Lemmy
  or GoToSocial, or with extension names at the top level (a Misskey reaction).
- **Ids of the sender's own server.** A `Create` or `Update` whose object has an
  `id` on another origin than the actor is refused (`403`). An activity `id` on
  another origin is dropped, and the activity counts without one. So a peer cannot
  take an id that another server will use. The stored `actor` is always the address
  of the signer.
- **Nesting.** A document with more than 100 levels is not stored: `400` for an
  activity, and no profile for an account. SQLite reads no JSON with more than
  1000 levels, and one such row makes each query over its table fail.
- **Limits of the inbox.** An activity can have 256 KB (`413`). Larger ones from
  before this limit stay stored with `removed_at = 1`, and no read shows them. Accounts that the
  owner does not follow can store 10 MB per server and 100 MB together each day;
  over that, the answer is `429` with `Retry-After`, and the activity is not
  recorded, so that the peer can send it again (`inbox-quota.ts`). A forward needs
  something that the owner published and did not delete. It refers to the stored
  activity, goes one time to each inbox, and waits for the owner's own deliveries.
- Inbound `POST /inbox`: verify the HTTP signature, dedup by activity `id`, and
  handle `Follow` / `Undo` / `Create` / `Update` / `Like` / `EmojiReact` /
  `Announce` / `Delete` / `Move`. A `Delete` removes a follower only when its
  `object` is its own (signer-bound) `actor`, so a signed peer cannot unfollow
  someone else by naming that follower. A `Follow` and an `Undo` of a
  `Follow` are not deduped by `id`: Friendica and Pixelfed use the same id for
  each follow of the same person, and Pixelfed also for each `Undo`. Both only
  set a state, so a repeat is safe: a second `Follow` keeps the one follower,
  makes no second notification, and gets its `Accept` again. A **temporary**
  signature-verification failure — the signer's key could not be resolved (e.g.
  their server was briefly unreachable, or an anti-scraper challenge layer the
  signer's host runs blocks an unidentified client — see `userAgent` below) —
  answers **`503` + `Retry-After`** so the peer redelivers, rather than `401`
  which permanently drops the activity (Mastodon 4.6). Cryptographic/format failures stay `401`. A **permanent**
  key miss — the key document answers `410 Gone`, as a deleted Mastodon
  account's does while that account's `Delete` is broadcast — is reported as
  `key_gone` (the resolver returns a `KeyGone`) and answers **`202`**: the
  activity can never be verified, so it is dropped unprocessed and the peer
  stops redelivering it. A `404` is deliberately *not* treated as gone: it can
  be temporary (a replica answering before the actor row exists, a misroute
  during a migration, or a server that answers `404` to a requester it has
  blocked), and dropping a real activity on it would be a silent loss, so it
  stays `key_unresolved` and `503`. One `key_unresolved` case answers
  **`202`** too: a `Delete` whose `object` is its own `actor` (an account
  deleting itself). Its server is often slow to answer for the deleted
  account, so the key fetch times out instead of answering `410`, and a `503`
  would make the peer redeliver it for days. It is dropped unprocessed and
  logged as `key_unresolved` with `activityType: "Delete"` and
  `outcome: "dropped"`. The `202` ends redelivery, so no later request can
  reach the `key_gone` path for that account. When the actor is `https:` on
  the origin of the unresolved `keyId` (the verifier returns it with
  `key_unresolved`), the inbox reports that actor to the DO's `__gone` check
  in the background, as below: the DO queues a check only for an exact
  `followers` row and removes it only on a same-origin `410` it fetches
  itself.
- **A gone follower is removed.** When the `410` came from the key
  document's own origin (no redirect to another origin), the default
  resolver returns `keyGone(iri)` with the `keyId` minus its fragment, and the
  verifier reports it as `goneActor`. The verifier drops an IRI that is not
  `https:` on the `keyId`'s origin, so a custom resolver cannot name another
  origin's actor. The one IRI taken from the activity body is the self-`Delete`
  actor above, and only when it has the signature `keyId`'s origin. The inbox
  answers `202` first and reports the IRI to the actor's DO in the background
  (`ctx.waitUntil`, internal `__gone` route). The DO acts only when the IRI is
  exactly a `followers` row: it queues one `pending_accept` row of kind `gone`
  per actor and returns; otherwise it does nothing. The alarm fetches the
  actor document again (signed, SSRF-safe). Only a `410` whose final URL has
  the actor's origin deletes the `followers` row
  (`activitypub.follower.gone`, `outcome: "removed"`) and deletes the queued
  `delivery` rows to that follower's personal inbox (`purged`). It never
  purges a shared inbox (the instance is still live, and its rows can carry
  activities for other actors there), nor an inbox another `followers` or
  `following` row still names. A `2xx` keeps the
  follower and drops the row (`outcome: "kept"`). Any other result (network
  error, `404`, `5xx`, a `410` from another origin) never removes a follower:
  the row retries with the delivery backoff (`activitypub.delivery.failed`,
  `stage: "gone"`) and is dropped at the attempts ceiling. A follower who
  leaves before the alarm runs cancels the check. The `following` side
  (accounts this actor follows) is not changed. The IRI must match
  `followers.actor` exactly: the reported IRI is WHATWG-canonical
  (`new URL(…).href`), but `followers.actor` is stored as the `Follow` sent it,
  so a follower whose stored IRI is not canonical (an uppercase host, an
  explicit `:443`) is not removed. The `Undo`, `Delete` and `Reject` lookups
  match exactly in the same way.
- The default key resolver accepts a key only from a document with an ActivityPub
  media type (`application/activity+json`, or `application/ld+json` with the
  ActivityStreams profile). The document is the one of the account that owns the
  key, or the account's own document names the same key. The check of a relayed
  object at its origin asks for the same media types.
- The default key resolver logs *why*
  resolution failed (`activitypub.key_resolution.failed`: `reason`, `host`,
  `status` when available) rather than only the generic rejection reason,
  since `key_unresolved` alone doesn't distinguish a network error from a
  challenge/redirect loop (or, on Cloudflare, a same-zone key fetch looped by
  the zone's Flexible SSL/TLS mode — see the package README).
- Inbound **quote posts** are stored like any `Create`. For the client API,
  `__client/*` reads resolve a `Note`'s quoted post (`quotedObjectIri`:
  FEP-044f `quote`, then `quoteUrl`, `quoteUri`, `_misskey_quote`, then a
  FEP-e232 `Link` tag with `rel`
  `https://misskey-hub.net/ns#_misskey_quote`; `http(s)` IRIs only) against
  locally-held posts via `#resolveLocalObject`, exactly like a bare-IRI
  boost, and return it as `quote`. `#resolveLocalObject` (shared by reply,
  boost and quote hydration) trusts only the owner's outbox or an inbox
  `Create`/`Update` whose `actor` has the same origin as the object IRI,
  newest row first. A `Like`/`Announce` embedding someone else's object, or a
  `Create` from another origin claiming its id, is never rendered as that
  post. Its inbox lookup is served by `idx_inbox_object_id`. There is no network
  fetch. [Quotes](#quotes) has the permission to quote.
- Inbound **reactions**. A Pleroma/Akkoma `EmojiReact` is stored and
  forwarded exactly like a `Like`, and counts toward `favourites_count` and
  the `favourite` notification (Misskey already sends its reactions as
  `Like`). An `Undo` whose object is a `Like` or `EmojiReact` (embedded, or
  named by bare IRI) deletes that stored reaction, but only when the stored
  row's `actor` is the `Undo`'s actor, so one peer cannot retract another's
  reaction (the stored `actor` may be an IRI or an embedded `{ id }`). An
  unknown id is a no-op. A bare-IRI `Undo` never touches followers. No
  tombstone is kept: a redelivery of the same `Like` id within the 7-day
  `seen` dedup window is dropped as a duplicate, but a reaction that arrives
  after its own `Undo`, or is redelivered after that window, is stored again.
- Inbound **boosts**. An `Announce` is a `reblog` notification only when its
  object is the owner's own post: an IRI under the actor's, or one that an
  outbox row embeds. A followed account also delivers its boosts of other
  people's posts. Those stay stored, and show on that account's profile when
  the post is held, but they are not notifications.
- Inbound **`Move`** (Mastodon account migration, the follower side). A
  `Move` is acted on only when its `actor` (already bound to the HTTP signer)
  equals its `object`, its `target` is a different, SSRF-safe IRI, and this
  actor has a `following` row for the mover; otherwise it is accepted and
  ignored. Acting on it queues a `pending_accept` row of kind `move` (target
  in `actor`, mover in `event`, the prebuilt `Follow` and `Undo(Follow)` in
  `json`), so the target fetch runs from the alarm, not on the inbound POST.
  The alarm resolves the target's actor document and requires its
  `alsoKnownAs` to contain the mover, as Mastodon does. If it does, this actor
  follows the target (a `pending` `following` row plus a `Follow`, skipped if
  it already follows the target; a `Follow` whose delivery was given up does not
  count), deletes the mover's `following` row, and
  sends the mover an `Undo(Follow)`. If it doesn't, nothing changes
  (`activitypub.move.rejected`). An owner unfollow of the mover before the
  alarm runs cancels the queued move. At most one `move` row is queued per
  mover. The `Move` itself is not stored in the inbox.
- Owner **`Follow` of an account that already moved** (#645). Mastodon refuses
  a follow of a moved account, so the alarm reads `movedTo` from the target's
  actor document before it delivers the owner's `Follow`. When it is set, the
  alarm fetches the new actor too, whose `alsoKnownAs` MUST list the old one, as
  for an inbound `Move`. If it does, this actor follows the new account, deletes
  the old `following` row, and sends the old account an `Undo(Follow)`; the
  original `Follow` is not sent. `movedTo` is followed one time only. While the
  new account cannot be fetched, the `Follow` stays queued with the delivery
  backoff. The new account is not followed when it does not list the old one,
  has moved too, is this actor, is not an SSRF-safe IRI, is blocked by the
  owner, or stays unreachable for all attempts: the `Follow` then goes to the
  old address, and `activitypub.move.rejected` records the `reason`. An owner
  unfollow of the old address before the check completes cancels it.
- **Which address is followed** (`moved_follow`). When a follow goes to a new
  address, after a `Move` or as above, this actor remembers that for the old
  one. The Mastodon client API then shows the old profile as followed, and an
  unfollow there sends the `Undo` to the new address. The row is deleted when
  the owner follows the old address itself, or when the old account's actor
  document no longer has a `movedTo`, so that it can be followed again.
- **A newer `Follow` or `Undo(Follow)` replaces the queued ones** for the same
  account. Each queued row has its own retries, so a `Follow` that failed once
  could otherwise arrive after the owner's `Undo`, and the peer would keep a
  follow that the owner ended.
- **Follow and unfollow act once** when the owner uses the Mastodon client API
  or the remote-interaction page: the Durable Object checks the state together
  with the insert, so two presses at the same time send one activity, and a
  press that changes nothing sends none. The `Undo` carries the id of the
  last `Follow` that was sent (`following.follow_id`), because some servers find
  the follow only by that id.
- Outbound delivery: fan out activities to follower inboxes with retry/backoff
  via **DO alarms** (and a Queue where composed), signing each request. Every
  outbound fetch (key resolution, delivery, discovery) carries a configurable
  `userAgent` (default: a string identifying this package), since some peers'
  anti-scraper challenge layers treat an unidentified client as a bot.
- Outbound delivery signatures **double-knock**: sign with draft-cavage
  (`(request-target) host date digest content-type`) first; if the peer answers
  `400`/`401`/`403`, re-sign the same body with RFC 9421 (`@method @target-uri
  content-digest content-type`, `created`, `rsa-v1_5-sha256`) and send once
  more. No other status triggers a second knock. A host that rejected
  draft-cavage but accepted RFC 9421 is recorded in the actor DO's SQLite
  (`sig_pref`) for 7 days; deliveries to it skip the draft-cavage knock until
  the row expires. Hosts are not recorded for any other outcome. draft-cavage
  MUST go first while released servers read only draft-cavage and answer `2xx`
  whatever the signature check finds, so that no refusal ever asks for the second
  knock. Friendica 2026.05 does: it fetches the post of a delivery that it does
  not trust, so new posts arrive, but it loses edits, likes and `Undo`s. Pixelfed
  0.15.2 checks the signature after its answer, and drops everything.
- **FEP-8b32 object integrity proofs** (outbound). With an `integrityKey`
  (Ed25519 private JWK) configured, the actor document adds the Multikey and
  Data Integrity contexts and a FEP-521a `assertionMethod`
  (`<actor>#ed25519-key`, `type: "Multikey"`, `publicKeyMultibase`). The DO
  adds a top-level `eddsa-jcs-2022` `DataIntegrityProof`
  (`proofPurpose: "assertionMethod"`) to a delivery only when the activity's
  `actor` is this actor, it has no `proof` yet, and its `id` is not a fragment
  IRI (FEP-8b32: such objects SHOULD NOT carry proofs). The Data Integrity
  context is appended to the activity's `@context` before signing. Forwarded
  and relayed activities are delivered unchanged. The proof is applied at send
  time and never stored, so each attempt (including every retry) is signed
  afresh with its own `created`. Removing `integrityKey` from config stops
  signing at the next forwarded request. A key that passes the startup shape
  check but fails to import in the DO is logged once
  (`activitypub.integrity.key_invalid`), and deliveries go out without a proof
  instead of stalling. Inbound proof verification is not yet implemented.
- Outbound delivery has a per-host **circuit breaker** (actor DO SQLite,
  `peer_circuit`). Five consecutive retryable failures to one host (network
  error, `5xx`, `408`, `429`), counted across all of its delivery rows, open
  the circuit for 10 minutes. While open, that host's due rows are deferred to
  the end of the cooldown without spending a retry attempt. When the cooldown
  elapses, the next row is a half-open probe: a failure re-opens the circuit
  with double the previous cooldown (capped at 24 h), and a success closes it.
  Any non-retryable answer (`2xx`, or a `4xx` other than `408`/`429`) also
  closes it, as does a validly-signed inbound activity from the host. Once a
  host has been failing for 7 days, rows that reach it while its circuit is
  open are dropped instead of deferred (one probe per cooldown still goes
  out). Events: `activitypub.delivery.deferred`,
  `activitypub.delivery.circuit_opened`, `activitypub.delivery.circuit_closed`,
  and `activitypub.delivery.failed` with `reason: "circuit_open"` for a drop.
- Outbound `GET`s (key resolution, inbox resolution, actor-profile refresh,
  relayed-object verification, the `activitypub_resolve` actor fetch) are
  HTTP-signed as the actor (draft-cavage, `(request-target) host date`)
  whenever a private key is configured: peers in Mastodon's authorized-fetch
  mode answer an unsigned actor fetch with `401`, which would leave every
  activity they send `key_unresolved`. `@dwk/safe-fetch` drops the signature
  on a cross-origin redirect, since it is bound to the original target.
- Auto-`Accept`-on-`Follow`/`Join` inbox resolution is queued, not inline
  (#220): the DO is single-threaded, so resolving a remote actor's inbox
  (an outbound fetch, up to `OUTBOUND_TIMEOUT_MS`) while handling the inbound
  POST would hold the object's input gate for every other request to that
  actor. A `pending_accept` row records the actor + built `Accept` and the DO
  returns immediately; the alarm resolves the inbox and hands the `Accept` to
  the ordinary delivery queue, with the same backoff/max-attempts policy.

### Events & RSVPs (calendar/events epic #167 / #171)

The Fediverse layer of the calendar/events epic — the ActivityPub mirror of an
Indie RSVP, kept semantically aligned with the `@dwk/webmention`/`@dwk/micropub`
RSVP so an `h-event`, a `VEVENT`, and an AS2 `Event` are three serializations of
one record.

- **Emit `Event` objects.** `calendarEventToActivityStreams` (the
  `CalendarEvent → AS2 Event` adapter) serializes the canonical
  [`@dwk/calendar`](calendar.md) event to an ActivityStreams 2.0 `Event` (`name`,
  `content`, `startTime`/`endTime`, `location` as `Place`, `url`, `tag`), which
  the owner publishes through the existing `POST <actor>/outbox` seam — wrapped in
  a `Create` and fanned out like any other object. The adapter lives **here** in
  the endpoint, not in the cross-standard `@dwk/calendar` lib (the hard
  cross-standard-lib rule); the lib carries no Fediverse imports.
- **Inbound `Join` / `Leave`.** A `Join` targeting an event this actor owns
  records the participant; a `Leave` withdraws the RSVP. Participation is
  authoritative DO state (the `attendees` table), **never KV**. Only RSVPs to an
  event we own (a local resource) are recorded, so the actor cannot be used to
  amplify arbitrary RSVPs, and — because the front door enforces `actor ===
  signer` — a participant can only act on their own RSVP.
- **Optional `Accept`/`Reject` of joins.** Unless the owner sets
  `manuallyApprovesJoins`, a `Join` is auto-`Accept`ed (recorded `accepted`, a
  signed `Accept` delivered to the participant's inbox), mirroring the
  auto-`Accept`-on-`Follow` path. With `manuallyApprovesJoins`, the participant
  is recorded `pending` and no `Accept` is sent; emitting the eventual
  `Accept`/`Reject` is a C2S concern (out of scope for v1, as with manual
  follower approval).

### Owner follower control (#447)

An actor's owner MUST be able to remove and block a follower; without it the
only remedy against an abusive follower is rotating the actor identity, which
breaks federation with every legitimate follower. The operation rides the
existing owner publish seam (`POST <actor>/outbox`, same bearer token) rather
than a new endpoint, because what the owner is asking for *is* an AS2 activity.

- **Follower-control activities** are `Reject` (of a `Follow`), `Block`, and
  `Undo(Block)`. Each names **one** actor and is routed to that actor's inbox
  alone through the targeted queue an owner `Follow` already uses — never the
  follower fan-out, which is what an owner-published `Reject`/`Block` would
  otherwise have got.
- **They are private.** A follower-control activity is **never** written to the
  outbox: the outbox is served publicly, so an outbox row would publish the
  owner's moderation decisions. The response is `202` (no addressable resource
  was created) carrying the normalized activity: its `id` is a fragment of the
  actor IRI rather than an outbox IRI that would dereference to `404`, and its
  addressing is rewritten to the single recipient, so a `cc` copied from an
  ordinary post cannot claim an audience that was never delivered to.
- **`Reject`** drops the `followers` row and delivers a canonical
  `Reject(Follow)` — `object.actor` the follower, `object.object` this actor,
  and `object.id` the original `Follow`'s IRI when one was recorded (the
  `followers.follow_id` column, populated by the inbound `Follow`). The owner
  may name the target as the embedded `Follow`, as the follower's actor IRI, or
  as the recorded `Follow`'s IRI; all three normalize to the same delivered
  body.
- **`Block`** additionally records the actor in the durable blocklist and
  severs the relationship in both directions (both the `followers` and the
  `following` row), since the receiving server does the same. Every subsequent
  inbound activity from a blocked actor is refused with `403` — not just a
  re-`Follow`, since a block that still accepted their replies, likes, and
  mentions would only be half a block — and the refusal precedes dedup, so a
  blocked actor never consumes a `seen` row.
- **`Undo(Block)`** deletes the blocklist row and tells the peer. The follow
  relationship is not restored; re-following is the unblocked actor's own
  decision to make again.
- **`?skipDelivery=1`** keeps its literal meaning on these activities: the local
  state change still applies, only the federated notification is suppressed — a
  silent removal.
- **Owner Accept / Group moderation (#473).** `Accept` (confirm a pending
  follower) and `Remove` (ban a member / un-announce a post, `Group` actors
  only) published to `POST <actor>/outbox` are routed the same way as
  `Reject`/`Block`: `Accept` delivers privately to the one follower it names
  and marks the `followers` row confirmed; `Remove` reuses exactly the same
  moderator-`Remove` effects as the inbound path (`#onModerationRemove`) but
  is authorized by the bearer `publishToken` alone — the owner is implicitly
  the top moderator of their own actor, independent of the configured
  `moderators` allowlist.
- **`GET <actor>/blocked`** returns the blocklist (`{ items, total }`, flat JSON
  rather than an AS2 collection, unpaged) behind the same bearer token. It is
  never public: a block that can be created but never reviewed could not be
  undone.
- **`GET <actor>/follow_requests`** (#487) returns pending followers awaiting
  the owner's `Accept` — `{ items, total }`, flat JSON, unpaged, behind the
  same bearer token as `/blocked`, oldest first. Items are
  `{ actor, addedAt }` with `addedAt` an ISO 8601 string, matching
  `/blocked`'s `{ actor, blockedAt }` shape — not the raw storage row's
  snake_case epoch ms, which stays an internal-only detail of the
  internal-marker-gated `__client/follow_requests` route `@dwk/mastodon-api`'s
  `GET /api/v1/follow_requests` already uses (#473). This is a bearer-gated
  equivalent of that route: an owner-facing client (e.g. a moderation UI) can
  list the approval queue
  without standing up a separate OAuth flow just to see who is pending.
- **`GET <actor>/following/pending`** (#646) returns the owner's own follows
  that are not accepted: `{ items, total }`, flat JSON, unpaged, newest first,
  behind the same bearer token and with the same `404` rules as `/blocked`.
  Items are `{ actor, state, addedAt, lastTriedAt, lastStatus, retrying,
  rejectedAt }`, dates as ISO 8601 strings or `null`. The public `/following`
  and the internal `__following` route still list accepted follows only.
  - `state` is `pending` (delivered with a `2xx`, no answer yet), `undelivered`,
    `rejected`, or `unknown`. `retrying` is `true` only while a `Follow`
    to that actor is still queued and none was delivered. It is read from the
    queues, so it is also correct for two queued `Follow`s to one actor and for
    one queued before the upgrade.
  - `lastTriedAt`/`lastStatus` describe the last try. `lastStatus` is the
    peer inbox's HTTP status, or `null` when it gave no answer or when the
    actor document could not be read. A delivery that the circuit breaker puts
    off or drops is not a try.
  - A `Follow` that was delivered once stays `pending` when the owner sends it
    again and that one fails, since the peer still has the first.
  - An inbound `Reject` of a `Follow`, also of one accepted before, moves the
    `following` row to the `rejected_follow` table, where the alarm removes it
    after 30 days. A new `Follow`, an `Undo(Follow)` or a `Block` removes it at
    once. A `Reject` from an actor this one does not follow is ignored, so a
    peer cannot add rows.
  - `unknown` is a row from before the result was stored: it has an inbox and
    nothing is queued for it, so the `Follow` may have been delivered. With no
    inbox, or while it is still queued, it reads `undelivered`.
  - The Mastodon client API's `requested` flag is `true` for an unaccepted
    follow, except one whose delivery was given up: that one waits for nobody.
- **Owner report review (#489).** Inbound `Flag` activities (a peer's report
  against an actor or content) are stored via the same `#storeInbox` path as
  `Like`/`Dislike`/`Announce` — but never forwarded (§7.1.2 forwarding is
  skipped for `Flag`; a report must never fan out to followers, even when
  addressed to them). **`GET <actor>/reports`** returns open (unresolved)
  reports behind the same bearer token as `/blocked`/`/follow_requests` —
  unlike those two, it is page/pageSize-paginated like `#listInbox`, since
  reports arrive from arbitrary peers rather than being owner-curated. Each
  item is the raw AS2 `Flag` activity (reporter, reported target, and the
  free-text `content` reason). The owner resolves/dismisses a report the
  same way as `Accept`/`Remove` — `POST <actor>/outbox` with
  `{ "type": "Ignore", "object": "<flag-activity-id>" }` — which is never
  written to the outbox or delivered to anyone; it only clears the report
  from `/reports`. An unknown or already-resolved id is a silent no-op,
  matching `Accept`'s convention for a similar race.
- **Resolved-report retention (#502).** `Ignore`(Flag) only tombstones a
  report (`resolved_at`), so a resolved report still occupies DO SQLite
  storage — otherwise a hostile peer directly controls how much storage its
  reports cost even after every one is dismissed. `reportRetentionDays`
  (`ActivityPubConfig`, default 30) bounds how long a resolved report is
  kept before its `inbox` row is hard-deleted. Resolving a report schedules
  its eventual delete (`report_prune`, keyed by the report's own id so a
  replayed `Ignore` cannot reset an already-scheduled prune); the delete
  itself runs off the alarm like every other queue table (delivery retries,
  pending accepts, relay verification, actor-profile hydration), never
  inline on `Ignore`.

### Blind-addressed restricted delivery (`bto`/`bcc`, #496)

The owner publish seams — raw AS2 `POST <actor>/outbox` and the shaped
`PostInput` on `POST <actor>/publish` (`bto`: an array of actor IRIs; the
Public collection is not a valid blind recipient) — accept blind addressing.
The concrete consumer is Anglesite's contacts-only posting tier
([Anglesite#1565](https://github.com/Anglesite/Anglesite/issues/1565)).

- **Blind recipients are delivered to individually.** Each `bto`/`bcc` actor
  IRI gets a targeted delivery through the pending-resolution queue, aimed at
  the recipient's **own** `inbox` — never `endpoints.sharedInbox`, and never a
  cached shared-preferred inbox: the delivered payload carries no blind
  addressing, so only the inbox itself still identifies the recipient.
- **`bto`/`bcc` are stripped from every delivered and every publicly-served
  copy** (AP §6.1), on the activity and its embedded object alike. The stored
  outbox row keeps the original addressing (the owner's own record).
- **Blind-only means restricted.** An activity whose *visible* addressing
  (`to`/`cc`/`audience`) names neither the Public collection nor this actor's
  `followers` collection is restricted: no follower fan-out, no community
  `audience` delivery (the Group would `Announce` it to its membership), and
  the row never surfaces in the public outbox collection — items,
  `totalItems`, or the NodeInfo `localPosts` count. A shaped `PostInput`
  carrying `bto` therefore derives **empty** default addressing instead of
  the public default, and a bare object wrapped by the outbox keeps its blind
  fields hoisted onto the `Create` rather than gaining the public defaults.
- **A post for named readers is restricted too.** A `Create`, `Update`, `Delete`
  or `Announce`, raw or shaped, whose `to`/`cc` name someone but not the Public
  collection is never served in public. It goes to the followers only when it
  names them, and to each account it names; its community `audience` gets
  nothing, because that would announce it to all its members.
  - A bare object keeps its own addressing on the `Create`. One with no
    addressing at all stays public, as before.
  - An `Update` or `Delete` that names nobody takes the addressing of the
    restricted `Create` that it is about.
  - A public post stays public: an `Update` of it that names fewer readers is
    `400`, because the old text would stay readable, and its `Delete` is public
    whoever it names.
  - `as:Public` and `Public` (AP §5.6) count as the Public collection, and so
    does that collection in `audience`. An entry of `to`/`cc`/`bto`/`bcc` that
    has no id is `400`.
  - Rows that an older version stored as public are marked once, on the first
    start.
- **Public-plus-blind is allowed.** Explicit public addressing alongside
  `bto` keeps the ordinary fan-out and public listing; the blind recipients
  are simply additional targeted deliveries, invisible in every served copy.
- **Honest framing (carried into consuming products' UX/docs):** blind
  delivery is best-effort, honor-system distribution. AS2 addressing is a
  delivery hint, not access control — once a copy lands on a remote server,
  its handling is that server's policy. An enforced read gate is the
  consumer's job (in Anglesite, the Worker-gated canonical copy).

### Group actors (communities, FEP-1b12 producer side, #376)

`actor.type` (default `"Person"`) may be set to `"Group"` to host a FEP-1b12
community — the concrete use case is Anglesite V-5 communities. See
[fediverse-interop.md](../fediverse-interop.md) Capability 4 for the full
design; summary:

- **Members are followers.** A `Follow`, or a `Join`/`Leave` that targets the
  Group actor itself (as opposed to one of its owned events — the existing
  calendar-RSVP path, #171), is recorded exactly like `Follow`/`Undo(Follow)`,
  including the `manuallyApprovesFollowers` approval gate.
- **Member posts are boosted.** A `Create` from a current member is wrapped in
  a Group-authored `Announce` and fanned out to the membership. A non-member's
  post is stored but never announced.
- **Moderation** is gated by a `moderators` actor-IRI allowlist and expressed
  as AS2 `Remove`, disambiguated by `target`: banning a member (drops them and
  rejects their future activities) or un-announcing a post (tombstones it and
  broadcasts `Undo(Announce)`).

### NodeInfo

- The `/.well-known/nodeinfo` discovery document advertises both the
  `schema/2.0` and `schema/2.1` documents (many consumers still request 2.0),
  each largely-static and **static enough for Anglesite to serve**. Only the
  live `usage` counts are dynamic — decide per deployment whether those counts
  justify a Worker route or are omitted.

### Client-to-server (optional)

- C2S authoring is **out of scope for v1**; [`@dwk/micropub`](micropub.md)
  already covers authoring, and a publish → `Create` fan-out is the integration
  seam.
- **Backfill / quiet-insert (#451).** `POST <actor>/outbox` and
  `POST <actor>/publish` accept `?skipDelivery=1`, gated by the same
  bearer-token publish check as an ordinary owner publish. When set, the
  activity is written to the outbox and the response returns immediately —
  follower fan-out, `Follow`/`Undo` relationship routing, community
  (`audience`) delivery, and arming the delivery alarm are all skipped. Any
  other value (including an empty `?skipDelivery=`) is rejected with `400`
  rather than silently falling through to a live, notification-fanning
  publish. This is the seam a trusted owner script uses to sync
  pre-existing content into its own outbox without notification-blasting
  current followers.
- **Backdated `published`.** Both endpoints accept a caller-supplied
  `published` (a `Date.parse`-interpretable string, renormalized to
  canonical `xsd:dateTime` via `.toISOString()`) instead of always stamping
  the activity with `now`; an unparseable value is rejected with `400`. The
  outbox `OrderedCollection` orders by `published_at` (backed by
  `idx_outbox_published_at`) rather than insertion order, so a backfilled
  post sorts into its historical position among already-synced content.

### Remote interactions (`createRemoteInteraction`)

When a visitor to another fediverse site presses Follow, Reply, Boost or
Favourite and names this site as their home server, the browser is sent here with the web address of the account
or post. `createRemoteInteraction({ config, actor, authenticateOwner,
signingKey })` is that page. The composer mounts it; its usual path is
`/authorize_interaction`, because
[Mastodon uses that path](https://github.com/mastodon/mastodon/blob/main/app/javascript/entrypoints/remote_interaction_helper.ts)
when the home server's WebFinger answer has no template.
`remoteInteractionLinks(url)` gives the templates for that answer: OStatus
`subscribe`, and the `Follow` and `Object` intents of
[FEP-3b86](https://w3id.org/fep/3b86).

- **Input.** `uri` (or `acct`): an `https:` web address, an object id, or a
  handle. Mastodon does not say which button the visitor pressed, so the page
  for a post offers every action.
- **Owner only.** `authenticateOwner(request)` MUST answer `true` before
  anything is fetched, shown or changed, on `GET` and on `POST`. Any `Response`
  it returns is sent as it is. The package ships no sign-in.
- **A `GET` MUST NOT change anything.** It shows the account or the post. Each
  action needs the form, whose token is an HMAC over this actor, the target and
  an expiry (15 minutes, or 1 hour for a post, whose form holds a text). For a
  post, the target is all that the page read about it, so the submit asks the
  other server nothing. A form that `Sec-Fetch-Site` or `Origin` shows to come
  from another site is refused. The page cannot be framed.
- **Fetches** go through `@dwk/safe-fetch`, `https:` only, signed as this actor.
  Only an AS2 media type is read, and an object counts only when the document
  at its own id has that id and came from that id's origin, also after
  redirects.
- **Moved accounts.** When the account names a new address that lists it in
  `alsoKnownAs`, the page shows and follows the new one, as the delivery path
  does (#645).
- **Posts.** A `Note`, `Article`, `Page`, `Question`, `Event`, `Image`, `Audio`
  or `Video` whose `attributedTo` names an account on its own origin. The page
  shows the author and the start of the text, or only the content warning when
  it has one.
  - **Like and boost** act and are delivered as from the Mastodon client API,
    with an undo. The actor need not hold the post. A boost of a post that is
    not held is delivered, but does not show on the owner's profile in an app.
  - **Reply:** plain text, 500 characters at most, published as from the Mastodon
    client API. The owner chooses who can see it, but it MUST NOT be for more
    people than the post: for a post that is not public or unlisted, only the
    people it mentions. A reply that is not sent comes back with its text. A
    content warning of the post goes to the reply too. The
    same text from one form is published once.
  - The owner's own post, which another site shows too, gets the same page. It is
    read from the Durable Object, because a Worker cannot fetch its own hostname.
    A reply to a followers-only post can go to the followers.
  - There is no form for a post by an account that the owner blocks, alone or with
    its server, and a submit checks the block again. A poll cannot be voted in.
- **State.** The page shows no form for an account that is followed, requested
  or blocked, or whose server or old address is blocked. The Durable Object makes the same
  check together with the insert, so two submits at the same time send one
  `Follow`.
- **Waiting for the answer.** While a follow is requested, a script on the page
  asks for its state (`?check=<account id>`, owner only like the rest) and shows
  the answer when it comes. The state is read from this site, never from the
  other server. The time between two questions grows, and a hidden page does not
  ask. This is the only page here with a script; its CSP allows that one script
  by nonce. Without scripts, the page says to reload it.
- The FEP's `Like`, `Announce` and `Create` intents are not advertised, because
  the page is the same for all of them.

There is no route claim for it in `catalog.json`: it needs an owner sign-in from
the composer, so a composer that only reads the catalog cannot mount it.

## Bindings (declared `Env` fragment)

- **Durable Object namespace** for the per-actor class (exported by this package).
- **R2 bucket** for media bodies.
- **D1 database `AUTH_DB`**, only with `webPush` or with
  `createActivitypubMastodonApi`: the push subscriptions and the access tokens of
  [`@dwk/mastodon-api`](mastodon-api.md). The Worker that has the Durable Object
  needs the binding, because the object sends the pushes and the
  [live updates](#live-updates). Each handler fails loudly without it.
- A **queue** (optional) for outbound delivery fan-out.

## Config

- `baseUrl` / domain (the actor identity root).
- Signing key material (secret binding) shared with the actor's published key.
- Delivery retry / backoff policy.
- `manuallyApprovesJoins` — hold inbound event RSVPs (`Join`) `pending` instead
  of auto-`Accept`ing them. Defaults to `false`.
- `actor.type` — `"Person"` (default) or `"Group"` (#376); see "Group actors"
  above.
- `moderators` — actor IRIs authorized to moderate a `Group` actor via
  `Remove`. Defaults to empty; ignored for a `Person` actor.
- `webPush` — the VAPID key (secret binding) and contact address for
  [Web Push](#web-push). Absent by default: nothing is sent.
- `userAgent` — `User-Agent` sent on every outbound fediverse request.
  Defaults to a string identifying this package; override to identify a
  specific deployment, the usual courtesy for peers that allowlist federation
  traffic by UA.

## Conformance

- ActivityPub test suites and real-world federation against Mastodon. JSON-LD via
  [`@dwk/rdf`](rdf.md) — confirm the AS2 context is covered by its v1 JSON-LD
  subset ([open-questions.md](../open-questions.md) §4). See
  [conformance-and-testing.md](../conformance-and-testing.md).

## Followers of other accounts

An app of the owner can open the followers of an account on another server, or
the accounts it follows ([`@dwk/mastodon-api`](./mastodon-api.md#followers-and-following)).
The list is read from the `followers` or `following` collection in the actor
document, as that server gives it to anyone
([ActivityPub § 5.3](https://www.w3.org/TR/activitypub/#followers)).

- **Who can start it:** only the owner's token. An account id is only an encoded
  address, so anyone else could make this site send requests to any server.
- **Where it runs:** in the front door, like the lookup of a search, so a slow
  server does not hold the Durable Object. Each request goes through `safeFetch`,
  `https:` only.
- **What counts:** a page counts only from the origin of the account. A member
  must be a public `https:` address of at most 512 characters. The list is what
  that server says, not proof that anyone follows anyone, and MUST NOT be used for
  a decision.
- **Limits for one request of the app:** 20 accounts, 5 documents of the list, 8
  seconds for the list and 5 seconds for the profiles. Of one list, 1000 accounts
  at most are read.
- **Profiles:** the actor document of each account on the page that is not in
  `actor_cache` is read from its own server and kept there, without its counts.
  Such a row has `listed_at`. It goes after a day, like the list, unless the owner
  opens the account, it is active here, or there is a follow, a block or a mute.
  A search does not find it by itself.
  One that does not answer is shown by its address, and is tried again only when
  the list is read again.
- **Kept:** `remote_list` has what was read of each list. It stands for 10
  minutes; then opening the list reads it from its start. A row goes after one
  day. The cursor is the position in the list.

The owner's own lists (`__client/follows`) come from the `followers` and
`following` rows that are accepted, and need no request. A profile that is
missing there is queued for the alarm.

**Private notes** are rows in `account_note`, read with the relationship. They
are never part of an activity or a document.

**Reports by the owner** (`__client/report`) are rows in `client_report`. Each says
if it was forwarded. A forwarded one is a `Flag` in the form that
[Mastodon sends](https://github.com/mastodon/mastodon/blob/v4.3.0/app/serializers/activitypub/flag_serializer.rb):
the comment in `content`, the account and then the posts in `object`, and no `to`. It
MUST go to the account's own `inbox` alone, and MUST NOT be in the outbox. When the
account moved, it goes to the old address, whose server has the posts. No route
reads the rows, and the alarm MUST delete each one after `reportRetentionDays`
(30 by default). For the
reports that others send, see [Owner report review](#owner-follower-control-447).

## Client search

The search behind [`@dwk/mastodon-api`](./mastodon-api.md#search) has two parts.

- **`__client/search`** (internal, SQL only, no fetch). Accounts come from
  `following`, `followers` and `actor_cache`, ranked: named exactly, whole
  username or name, start, any part; then followed first. Matching ignores case
  and accents. Posts come from the newest 10,000 rows of the inbox and of the
  outbox (of the author, with `account_id`), and at most the newest 500 that can
  match are tested. The text a reader sees decides, not the markup; a word that
  markup cuts in two is found only when it is also whole somewhere in the stored
  post, as in the `href` of a shortened link. Only the last version of a post
  shows, by the author that owns its id, and not one that the owner deleted. An
  account's or a post's `url` counts as its address only on the origin of its
  id, because the sender can write any. It returns followers-only and direct posts, so it is for the owner
  alone.
- **The lookup** runs in the front door, so a slow server does not hold the
  Durable Object. It uses the resolver of [Remote
  interactions](#remote-interactions-createremoteinteraction): `safeFetch`, `https:` only, and a
  document counts only from the origin that owns its id. The document found goes
  to `actor_cache` (`POST __client/actor`, internal), so the account opens with
  its profile, and the alarm then reads its counts.

A lookup happens only for a full handle or an `https:` address, and only when
accounts are wanted. Ice Cubes searches `type=statuses` by itself for each link
to a post that it shows, and the author of a post must not make this site send
requests in that way.

## Mastodon-compatible client API

A Mastodon client API — so the owner can log in with an
off-the-shelf fediverse app (Ice Cubes, Tusky) and use their own
account — is designed in
[mastodon-client-api.md](../mastodon-client-api.md) (#327). It lives in a
separate package (`@dwk/mastodon-api`); this package's additive part is a
`createActivitypubMastodonApi` adapter export plus internal-header-gated
`__client/*` DO read routes and extended `__stats` counts, mirroring how
`createSolidPodWebdav` composes `@dwk/webdav`. Federation behavior is
unchanged.

`__client/weekly_posts` counts the posts that `__stats` counts (each `Create` that
anyone may read and that is not deleted), for each week from a given time until now.
Its answer is public, so a followers-only or direct post MUST NOT change it.

For the profiles that API shows, the actor's alarm also reads the `totalItems`
of a remote actor's `followers`, `following` and `outbox` collections (same
origin as the actor only, never their pages), at most every 6 hours per actor
and for 5 actors per alarm run.

## Grouped notifications

`__client/notification_groups` (internal, `notification-groups.ts`) gives the
notifications of the client API in groups. What the app gets is in
[its spec](mastodon-api.md#grouped-notifications).

- A group has one type (`favourite`, `reblog` or `follow`), one post of the owner
  for the first two, and one period of 12 hours. The periods start at 0:00 and
  12:00 UTC. Mastodon also ends a group after 12 hours, but it starts one with the
  first notification, and keeps the start.
- **Nothing is stored for a group.** The key has all that is necessary to find the
  rows: `favourite-{status id}-{period}`, `follow-{period}`. So a row is in the same
  group each time, also a row that is older than this feature. `__client/notifications`,
  `__client/notification` and the live updates give each notification this key too.
- A group MUST count only what the list of notifications shows, with the same SQL.
  A dismissed activity, or one from a muted account, is in none.
- A like or a boost of a post that the app cannot open, for example a deleted one,
  has no group.
- One page reads 10,000 notifications at most. The cursor is the last row that was
  read, so the next page goes on from there.

## Notification policy

Which notifications the owner's Mastodon apps show (`notification-policy.ts`). What the
app gets is in [its spec](mastodon-api.md#notification-policy).

- The policy is one `kv` entry, `notificationPolicy`. Without it, or when each part of
  it is `accept`, nothing is examined.
- **It is decided once, in `#storeInbox`**, for a row that is a notification. The
  activity MUST be stored in each case: threads, counts and the backfeed read it.
  `inbox.filtered` is `NULL` for one that shows, and 1 for one that waits in the request
  of its account. A dropped one has 1 too, and `dismissed_at`, as when the owner
  dismisses it.
- A direct post with `filtered` is not in the [conversations](#conversations), as in
  Mastodon, until the owner accepts its account.
- The age of an account is `published` in its actor document. For a server that sends
  none, it is the time of the first contact.
- **An account that is not known yet:** when only its age can decide, `filtered` is 2.
  Such a row shows nowhere, and its push waits. The alarm reads the profile about a
  second later and decides. After three failed tries the time of the first contact
  counts, so the account is new.
- **A direct post** names neither the Public collection nor an address that ends in
  `/followers`. It is an answer when a post above it in the thread is a direct post of
  the owner to that account. Only 40 posts are examined.
- `__client/notification_requests` groups the rows with `filtered = 1` by actor.
  `notification_request` keeps the id of the request of each account, until the owner
  answers it, so the id stays when the first notification is undone. Blocked accounts,
  and muted ones, have no request.
- `notification_permission` has the accounts that the owner accepted. The policy does
  not apply to them.

## Web Push

With `webPush` in the config, a new notification reaches the owner's Mastodon apps
while they are closed. [`@dwk/mastodon-api`](mastodon-api.md#web-push-opt-in-configwebpush)
has the subscriptions, the message and the encryption. This package decides what is
sent, and when.

- An inbox row is queued (`push_queue`) when it is stored, and only when the list
  of notifications would show it: the same SQL decides both. It leaves out a like
  or a boost of someone else's post, and what the owner did, which a group can
  send back, also as an `Announce` of the whole activity (FEP-1b12). Nothing is sent while a peer's request waits.
- The alarm sends, after it read the profile of an actor that is new here, so that
  the message can name the account. Each subscription has its own row and its own
  retries, with the backoff and the attempts ceiling of deliveries. A notification
  older than 48 hours is dropped.
- A row that is being sent is held for 60 seconds, so that a second pass does not
  send it again. A push service that took a message while the object stopped can
  still get it twice.
- The alarm reads the row again before each try. It MUST NOT send for an activity
  that was undone or removed, for a notification that the owner dismissed, for a
  follow that ended, for a request that the
  owner answered, or for an account that the owner blocked, or muted with its
  notifications.
- A relayed activity MUST wait until its origin confirmed it, unless
  `verifyRelayedObjects` is `off`: a push cannot be taken back.
- The key is persisted in the Durable Object, like `integrityKey`, because an alarm
  can start with no request. It is deleted, and the queue emptied, when the config
  has no `webPush` any more.

## Live updates

The actor's Durable Object holds the WebSockets of the owner's Mastodon apps and
sends them what is new. [`@dwk/mastodon-api`](mastodon-api.md#live-updates) has the
protocol, the streams and the scopes. This package decides what is new.

- The object MUST use the
  [WebSocket Hibernation API](https://developers.cloudflare.com/durable-objects/best-practices/websockets/),
  so that an open app does not keep it in memory. All that it knows about a
  connection is in the attachment of the socket.
- An event goes out only for what the lists show: a post when the home timeline has
  it, and a notification when the list of notifications has it. The same SQL
  decides both. So a blocked or muted account and a muted thread send nothing. One that
  the [notification policy](#notification-policy) filters sends nothing, and one that
  waits for the age of its account goes out when that is known.
- What the owner writes, edits or deletes sends an event too, for the other apps. A
  post that is stored with `skipDelivery` sends none, because it is old.
- An `Update` from a peer sends `status.update` with the id of the post. One that a
  group relayed and that its origin did not confirm yet sends nothing: the lists do
  not use its text either.
- New results of a [poll](#polls) send `status.update` too: those of someone else when
  they arrive or when the owner votes, and those of the owner when the other servers
  get them.
- `delete` goes out when an author deletes a post, a moderator removes one from a
  group of the owner, or the origin of a relayed post does not have it.
- When the author is new here, the event waits for the first try to read their
  profile, about one second. An app keeps the name that the event has.
- Without the binding `AUTH_DB` in the Worker of the object, a connection MUST NOT
  open: no event could go out, and an app with an open connection may stop asking.
- Nothing waits for an event: not the answer to the peer, nor a delivery. One that
  fails is logged (`activitypub.stream.failed`) and lost.
- The address and the account of the client API are in its own config, so each new
  connection stores them in the object.

## Pinned posts

The owner pins a post from a Mastodon app
([`@dwk/mastodon-api`](mastodon-api.md#likes-boosts-pins-and-muted-threads)). A pin
is a row of `client_interaction` with the kind `Pin`.

- The actor document names the collection `<actor>/collections/featured` in
  [`featured`](https://docs.joinmastodon.org/spec/activitypub/#featured-collection).
  It is an `OrderedCollection` with the addresses of the pinned posts, the latest
  pin first, on one page. It has no copy of a post, because a peer reads each post
  from its own address.
- It MUST have only posts that anyone can read now. A post that is deleted, or no
  longer public, is left out. Each read checks this, not only the pin. The list
  of pinned posts in the app has the same posts.
- A pin sends an `Add` to the followers, with the collection as `target`, and an
  unpin a `Remove`. Neither is in the outbox. A newer one replaces what still
  waits, and nothing is sent when nothing changes.
- A server that read the actor document from an older version does not know the
  collection and ignores the `Add`. So the first pin also sends the profile, once,
  as the owner's `Update` does (see [Profile changes](#profile-changes-644)). The
  new `featured` property alone sends nothing, because it is output of this
  package and not configuration.

## Muted threads

`muted_thread` has one row for each thread that the owner muted, with the address of
the first post that this actor knows of the thread. That post need not be held.
Known to nobody else.

- `#storeInbox` sets `dismissed_at` on what arrives for a post in a muted thread. So
  the list, the unread count and Web Push leave it out, now and after the mute ends.
- A post is in the thread when the posts above it lead to that first post, at most
  100 up, through the posts that are held. A reply to a post that is not held can
  thus still notify. An activity can name the owner's `Create` in place of the post.

## Polls

A poll is a [`Question`](https://docs.joinmastodon.org/spec/activitypub/#Question)
([`@dwk/mastodon-api`](mastodon-api.md#polls) reads and shows it;
[FEP-9967](https://codeberg.org/fediverse/fep/src/branch/main/fep/9967/fep-9967.md) describes the
same practice). The numbers of votes are in the stored post (`client-polls.ts`), and
nowhere else. So the timeline, a boost, the public address of the post and the outbox
collection all have the same numbers.

- **`poll_vote`** has a row for each vote: the poll, the voter and the name of the
  option. For a poll of someone else, only the owner's votes are there.
- **New results of someone else's poll** arrive as an `Update` of the `Question`, up
  to one every few minutes. When the text and the options are the same, they go into
  the stored versions of the post, and make no row of their own: each row would show as
  a new post. Only the author of the held post can change them. An `Update` of a poll
  that is not held is ignored. When the options changed, the owner's vote is
  forgotten, as in Mastodon. The first start after the upgrade does the same once
  with the `Update`s that an older version stored.
- **A vote of the owner** (`__client/vote`) is one `Create` for each option, with a
  `Note` that has a `name` and no `content`. It MUST go to the author alone, and MUST
  NOT be in the outbox. The vote is checked together with its insert, so that two
  presses vote once. The stored results include it at once.
- **A vote for one of the owner's polls** is a `Create` of a `Note` with the `name` of
  an option, the poll in `inReplyTo`, and no `content`. It MUST NOT be stored in the
  inbox, forwarded or announced: it is no reply and no notification. It counts one time
  for each voter, or in `anyOf` for each voter and option, before the end, and only
  from someone who can read the post. Any other vote is ignored with a `202`, also
  one for a post that the owner deleted: it can arrive after the `Delete`.
- **The readers get the results** from the alarm: 3 minutes after a vote, as in
  Mastodon, and at the end, then with `closed`. `poll_update` has the time of the
  next ones. The `Update` goes to everyone who got the post, and to each voter. It is
  not in the outbox, because peers show its total as the number of posts. It has no
  `updated` of its own, because Mastodon would show the post as edited. A newer one
  replaces what still waits.
- With `hideTotals`, each `totalItems` is `null` until the end, as in Mastodon, and
  there are no results before it. `votersCount` is not hidden.
- At the end, the votes are deleted: who voted for what is of no use any more. They
  are also deleted with the post.
- An edit or a delete of the post also goes to the voters.
- `POST <actor>/publish` has no polls. A `Question` that the owner publishes with
  `POST <actor>/outbox` counts votes in the same way.

## Quotes

A quote needs the permission of the author of the quoted post. The rules are those of
[FEP-044f](https://codeberg.org/fediverse/fep/src/branch/main/fep/044f/fep-044f.md), as
[Mastodon](https://docs.joinmastodon.org/spec/activitypub/#quote-posts) uses them.
[`@dwk/mastodon-api`](mastodon-api.md#quotes) shows the result to apps.

The table `quote` (`client-quotes.ts`) has one row for each held post that quotes
another one: the two posts, the author of each, the `state`, the `QuoteRequest`, the
address of the permission, and the time of the next check. A row belongs to a post and
the actor that named it. So an account that asks for the post of someone else on its
server does not stand in the way of the author. The states have Mastodon's
names. Only this table decides whether a quote shows. The first start after the upgrade
makes the rows of the posts that are stored already.

**Someone quotes a post of the owner.**

- Their server sends a `QuoteRequest`: `object` is the post of the owner, and
  `instrument` is the post that quotes it. The ids of the request and of the
  `instrument` MUST have the origin of the actor. A request for a post that is not
  public or unlisted, or that is gone, is ignored.
- The answer comes from the `interactionPolicy.canQuote.automaticApproval` of the
  stored post: the public collection permits everyone, and the followers collection
  permits the followers that the owner accepted. The answer is an `Accept` with the
  address of the permission in `result`, or a `Reject`. Nothing waits for the owner.
- A post without a policy permits nobody. That is each post from the site, until the
  owner gives it a policy in an app. A new public or unlisted post from an app has a
  policy for everyone, as in Mastodon, when the app names no other.
- `GET <actor>/quote_authorizations/<id>` gives the `QuoteAuthorization` to anyone, as
  long as the quote is permitted and the quoted post is public. Else it is `404`.
- The same request again gets the same answer. A quote that the owner took back is
  always refused: the table `quote_revoked` keeps the two addresses, also when the post
  quotes something else for a while, or is deleted and sent again.
- A quote with a `quote` field in a post of someone else is `pending` when the table has
  no row for it, or a row about another quote.
- When the owner takes the permission back (`__client/quote_revoke`), the address
  above answers `404`, and so does each other permission for the same two posts. A
  `Delete` of the `QuoteAuthorization` goes to the public, to
  the followers and to the author of the quote. Mastodon then hides the quoted post.
  The `Delete` is not in the outbox.
- Servers without FEP-044f (Misskey, Pleroma) ask nobody. Their quotes have no `quote`
  field, and count as permitted. The owner cannot take such a quote back, because these
  servers do not know the permission: `422`.

**The owner quotes a post** (`quote` in `__client/publish`).

- The post has `quote`, and for other servers `quoteUri` and `_misskey_quote`. Its
  `content` starts with a paragraph `RE: <address>` of the class `quote-inline`, for
  readers that know no quotes; an edit keeps it. The paragraph is left out when the text
  links to the same address.
- A quote of the owner's own post needs no permission. For any other, the author gets a
  `QuoteRequest` with the post in it, and the state is `pending`.
- An `Accept` counts only from the author of the quoted post, for a request that was
  sent, and with a `result` on the author's origin. That address then goes into the
  stored post as `quoteAuthorization`, and everyone who has the post gets an `Update`.
  This `Update` is not in the outbox and has no new `updated`: the text is the same.
- A `Reject`, or a `Delete` of the permission from the author, ends the permission. The
  `quoteAuthorization` goes away again, also with an `Update`.
- An `Accept` or `Reject` of a `QuoteRequest` never changes a follow.

**Someone quotes a post of someone else.** Anyone can write a `quoteAuthorization` into
a post, so the state is `pending` until the alarm read that address. It MUST have the
origin of the quoted post, also after a redirect, and answer with a
`QuoteAuthorization` for these two posts. The content type MUST be
`application/activity+json`, or `application/ld+json` with the ActivityStreams profile,
so that a file that someone uploaded is no permission. `404` or `410` from that origin makes the quote `revoked`. After any other fault, the check comes again
with the delay of a delivery. An author can always quote their own post.

**An `Update` that changes only the permission or the policy** goes into the stored
versions of the post, as [new results of a poll](#polls) do. Mastodon sends one after each
`Accept`, and a row of its own would show as a new post. A version that would then be
larger than an activity in the inbox can be stays as it is.

**A quote of the owner's post is a notification** (`quote`) when the quote is permitted.
A reply or a mention stays a `mention`. In the home timeline, such a post shows only when
the owner follows its author: a permission must not put strangers there.

`__client/quote_policy` changes the policy in each stored version of a post, and sends an
`Update` like the one above. It works for a post from the site too, because the content
stays as it is. An `Update` that the site sends without a policy keeps the one that is
there. `__client/quotes` lists the held posts whose quote is permitted, the latest first.

## Public and hashtag timelines

The public and hashtag timelines of the Mastodon client API, and the hashtags that
the owner follows. All of it is SQL in the DO, with no fetch.

- **`post_tag`** has a row for each hashtag of a stored `Create` or `Update`:
  `source` (0 `inbox`, 1 `outbox`), the `seq` there, the `tag` and the time. It is
  written with the post, and deleted with an `inbox` row. The first start after the
  upgrade fills it once from the stored posts. The hashtags of an edit by the owner
  replace those of the post, under the `seq` of the row that published it.
- `tag` is the `hashtagKey` of the name: no `#`, lower case, and `Malmø` is `malmo`.
  These are the rules of Mastodon's `HashtagNormalizer`. At most 100 hashtags of one post are kept.
- **The index does not say who may see a post.** It has private posts too.
  `__client/timeline?public=1` MUST pass each row through `#publicPost`. That
  refuses a post that does not name the Public collection in `to`, a post whose
  activity and object do not agree that it is public, a version that an edit
  replaced, a deleted post of the owner, and a copy that claims an id of another
  origin. A relayed post, or a relayed edit, waits until its origin confirmed it, and
  the confirmed version shows until then. When `verifyRelayedObjects` is `off`,
  nothing confirms it, so it shows at once. An edit by the owner
  that leaves out the readers has those of the version before it.
- `link` selects by an address in the `href` of a link in `content`, or of an attached
  `Link`. There is no index of the links: SQL looks for the host in the stored JSON, and
  `hasLink` compares the addresses. One page examines a limited number of posts, so
  an old post of a host with very many links can be missing.
- `tag`, `all` and `none` select by hashtag. `source=1` gives only the owner's posts,
  and `source=0` only those of others. Blocked and muted accounts are left out.
- **`followed_tag`** has the hashtags that the owner follows. `__client/hashtag`
  reads or changes one, with its use in the last 7 days, and
  `__client/followed_tags` lists them. Nothing is sent to anyone, and the home
  timeline does not change.

## Featured accounts and hashtags

The accounts and hashtags that the owner shows on the profile in the Mastodon client
API (`client-featured.ts`). All of it is SQL in the DO, with no fetch, and nothing is
sent to anyone: the actor document does not have them, and neither has the outbox.

- **`client_featured_account`** has the actor IRIs, and `__client/featured_accounts`
  reads and changes them. A trigger on `following` deletes the row with the follow, as
  for the lists below. A moved account does not keep its place, because the new address
  is its own choice and the list is public. An old address stands for the one that is
  followed now. A row shows only while the follow is accepted.
- The list is public, so a read MUST NOT queue a request for a profile. The profile is
  queued when the owner features the account.
- **`client_featured_tag`** has the `hashtagKey` and the name as the owner gave it.
  `__client/featured_tags` reads and changes them. The count of each one passes the
  owner's rows of `post_tag` through `#publicPost`, so it has only what anyone can read.
  Any app can ask for it, so the object keeps the counts in memory until the outbox has
  a new row. With `suggested=1` it has hashtags to feature, by the same rule.
- `__client/timeline` with `tagged` selects by hashtag in SQL, for the owner's own posts
  (`source=1`) or those of one `author`. A row without a hashtag, as a boost, is not in
  it, and neither is a version that an edit replaced. It says nothing about who may see the
  post: these pages are for the owner alone.

## Blocked servers

The owner can block a server from a Mastodon app (`server-blocks.ts`). The rows are
in `blocked_server`, one for each name.

- **The name is the whole host of the actor IRI**, without a port. A block of
  `b.example` is not one of `a.b.example`, as in Mastodon. The Mastodon client API
  shows the same host in the handle of an account, so an app names the right server.
- **The inbox refuses every activity** from an actor on a blocked server with `403`,
  as for a blocked actor. Mastodon itself takes the activity and hides it.
- **The follows end in both directions, once.** As in Mastodon, each follower and
  each account that asked to follow gets a `Reject`, and each account that the owner
  follows an `Undo(Follow)`. No `Block` is sent, and none of these is in the outbox,
  so nothing tells anyone that the server is blocked. They do not come back when
  the block ends.
- **One test in two forms:** `#isBlocked` for one actor, and `onBlockedServer` in
  SQL, which `notHidden` includes. Each read that leaves out blocked accounts MUST
  use one of these, and not the `blocked` table alone. So the home timeline, lists,
  conversations, public timelines, notifications, push messages and threads leave the
  server out.
- What another server passes on stays hidden too: a boost on someone's profile, the
  quoted post in a quote, and a post that a group relayed, also on the profile of the
  group. A search by words does not find the posts. All of this is the same for a
  block of one account. The address of a post still does, and the profile of an
  account still shows its posts.
- **No new follow:** the DO refuses the owner's `Follow`, and a `Move` to a blocked
  account or server is not followed (`target_blocked`).
- The rows in `inbox` stay, and show again when the block ends.
- SQL cannot write a name in its `xn--` form. When an address was stored with other
  letters than ASCII in its host, the lists do not hide that row. Servers send the
  `xn--` form, and new activities from the server are refused in each form.
- The actor's own server is refused with `422`.

## Lists of accounts

The owner's lists in the Mastodon client API (`client-lists.ts`). All of it is SQL
in the DO, with no fetch, and nothing is sent to anyone.

- **`client_list`** has the lists, and **`client_list_member`** the actor IRIs in
  them. `__client/lists` reads and changes the first, and `__client/list_members`
  the second. A write needs the publish marker, like the other client writes.
- **A trigger on `following` deletes the member** with the follow, because a follow
  ends in many places. When a followed account moves, the lists get the new address
  before the old follow goes. An old address stands for the one that is followed
  now, and through `moved_follow` the older posts still belong to the member.
- **`client_list_left`** has each account whose follow ended while it was in an
  exclusive list, with the last `inbox.seq` of that time. The same trigger writes it.
  The home timeline has the stored posts of accounts that are not followed any more,
  and it leaves out the ones up to there. A new follow deletes the row.
- `__client/timeline?list=<id>` selects in SQL: the rows by a member, and the rows
  that a member relayed. A row by a member that another group relayed MUST wait
  until its origin confirmed it, as on the profile of the account. A row that a
  member relayed shows at once, as in the home timeline.
- The home timeline has a row only when the owner followed its author, or the group
  that relayed it, when it came (`inbox.followed`), or follows one of them now. Any
  server can send a public post to the inbox. A row from before the column shows as
  before. The live stream has the same rule. Lists, profiles, notifications,
  threads and the public timelines do not change.
- The home timeline leaves out each row that a member of an exclusive list shows:
  its own, or what it relayed as a group. The profile of the account, the
  notifications and the public timelines do not change.

## Collections of accounts

A collection is a public list of accounts that its curator recommends. Mastodon 4.6
added it. These are not the private [lists](#lists-of-accounts). The owner uses them
[from an app](mastodon-api.md#collections).

### How collections go to other servers

The protocol is [FEP-7aa9](https://codeberg.org/fediverse/fep/src/branch/main/fep/7aa9/fep-7aa9.md).
This section says what Mastodon sends and accepts, from
[its code](https://github.com/mastodon/mastodon/tree/aa681189f3ef03f319cdb8674c3bdb623f6da4f1/app/lib/activitypub/activity)
of December 2026 and
[its documentation](https://docs.joinmastodon.org/methods/collections/). The text of
the FEP itself was not read for it.

**An account is in a collection only after it agreed.** Its own server says so, at an
address of its own.

| Object | What it is |
| --- | --- |
| `featuredCollections` in the actor document | The address of a `Collection` with the collections of the account. |
| `interactionPolicy.canFeature` in the actor document | Who can put the account in a collection: `automaticApproval` and `manualApproval`, each with the public collection, `followers`, `following`, or the account alone, which means nobody. |
| `FeaturedCollection` | One collection: `name`, `summary` (or `summaryMap`, with the language), `topic` (one `Hashtag`), `sensitive`, `discoverable`, and `orderedItems` with the accounts that agreed. |
| `FeaturedItem` | One account in it: `featuredObject`, and `featureAuthorization`, the address where the account says that it agreed. |
| `FeatureAuthorization` | That document, on the server of the account: `interactingObject` is the collection and `interactionTarget` the account. |

The messages:

1. The curator sends a `FeatureRequest` to the account: `object` is the account and
   `instrument` the collection. Mastodon sends it without an `actor`, so the
   account that signed it is the curator.
2. The server of the account reads the collection, and answers with an `Accept`,
   where `result` is the address of the `FeatureAuthorization`, or with a `Reject`.
3. The curator then sends an `Add` of the `FeaturedItem`, with the collection as
   `target`, to the followers and to the accounts in the collection. A server that
   gets it reads the `FeatureAuthorization` before it shows the account.

A new collection is an `Add` with the list as `target`, new settings are an
`Update`, and a `Remove` takes away an item or a collection. An account that does not
want to be in the collection any more sends a `Delete` of its `FeatureAuthorization`
to the curator.

### The collections of the owner

`client-collections.ts` has the tables, `featured-collections.ts` the documents, and
`collection-exchange.ts` the messages.

- **Addresses.** `<actor>/featured_collections` is the list, on one page and with the
  whole documents. `<actor>/featured_collections/<id>` is a collection, with
  `/items/<id>` for an item. Anyone can read them. As in Mastodon, the list also has
  the collections that are not `discoverable`: it says so in each document.
- **Who still has to agree is a secret.** An account whose answer is `pending` MUST
  NOT be in a document, or in a message to someone else.
- An `Accept` or a `Reject` counts only from the account that was asked, and for a
  request of the owner. `result` MUST be on the server of that account. It is not
  the answer to a follow, although an `Accept` of a follow does not have to name the
  follow.
- An account that said no, or that left, cannot be asked again for the same
  collection. An account that the owner took out can.
- **Messages** go to the followers and to the accounts in the collection. None is in
  the outbox. As with the first pin, the first collection also sends the profile
  once, because a server that read it from an older version does not know the list.
- The owner can be in an own collection, and agrees at once.

### The owner in the collections of others

- **Who can do it** follows the settings of the profile, as in Mastodon, and the
  actor document says it: everyone; only followers, when the owner approves them; or
  nobody, when `discoverable` is `false`. There is no setting of its own.
- `featured_in` has one row for each collection: at most 1000, at most 200 from one
  server, and at most 20 from one account, so that nobody can lock the others out. A
  collection that the owner left counts too. A request that the policy permits waits there until the alarm read the collection. It MUST be by the
  account that asked, on its server. Then the `Accept` goes out. When the server does
  not answer, the alarm tries again as for a delivery.
- `<actor>/feature_authorizations/<token>` is the `FeatureAuthorization`, for as long
  as the owner agrees. The token MUST be random: with a number that counts up, anyone
  could list the collections that have the owner.
- An `Add`, `Update` or `Remove` by the curator only makes the alarm read the
  collection again, after 30 seconds, because a curator can send many together. None
  of it is stored as a post. When the owner is not in the document any more, the
  agreement ends. It ends at once when the curator removes the collection or the item
  of the owner.
- **The owner can leave.** The curator gets the `Delete`, and a later request for the
  same collection gets a `Reject`.
- A block of an account or of a server ends it both ways: the account leaves the
  owner's collections, and the owner leaves its collections. Their rows in
  `featured_in` are deleted, so that they take no room. After the end of the block, the
  account can ask again, also for a collection that the owner left before.

### Collections on other servers

The front door reads them for the owner's app, never the DO (`remote-collections.ts`),
with the limits of [the lists of followers](#followers-of-other-accounts).

- The list and each collection MUST be on the server of the curator.
- An account shows only when its own server confirms it: one request for each, at
  most 25. The curator's word is not enough. The owner shows only when `featured_in`
  has the collection.
- What was read stays for 10 minutes, and serves up to one day more when the server
  does not answer.
- The list of an account's collections has the number of accounts that its server
  gives, and no accounts: these are checked when the owner opens the collection.

## Conversations

The owner's direct messages in the Mastodon client API (`client-conversations.ts`).
All of it is SQL in the DO, with no fetch, and nothing is sent to anyone.

- **`client_direct`** has a row for each stored `Create` of a direct post. It is
  written with the post. A direct post names readers, and neither the Public
  collection nor a followers collection, in the activity and in the object, `bto`,
  `bcc` and `audience` included. One in
  the `inbox` MUST also name the owner, or answer a post of the owner. What a group
  relayed is never direct.
- **`client_conversation`** has a row for each thread and set of participants. The
  thread is the address of the first post in it that is known, found through the
  held posts above (at most 40). When a post arrives after its replies, their
  conversations join its thread.
- **Triggers delete the row of a post** with its `inbox` row, or when a `Delete` by
  the owner goes into the `outbox`. A conversation goes with its last post.
- To remove a conversation deletes its row, and `client_direct.conversation` becomes
  `NULL`. The row of the post stays, so that the next reply finds the thread.
- `__client/conversations` lists them, marks one as read (`POST`) or removes it
  (`DELETE`), and `__client/direct` lists the posts. A write needs the publish
  marker, like the other client writes. The order and the cursors are status ids.
- The first request after the upgrade fills both tables once from the stored posts.
  All of those count as read, because nothing says which ones the owner read.

## Scheduled posts

A post from a Mastodon app that goes out later
([`@dwk/mastodon-api`](mastodon-api.md#scheduled-posts)) is a row of
`scheduled_post` until then (`client-scheduled.ts`). It is in no other table, so no
collection, count, search or timeline can show it.

- `__client/scheduled` lists, makes, moves and drops them. A write needs the publish
  marker, like the other client writes.
- The row has the whole body of `__client/publish`. The adapter makes it when the
  post is scheduled: it looks up the handles and the post that a reply answers. Thus
  the alarm needs no other server to publish.
- The table is one of the queues that arm the alarm. When the time comes, one
  transaction deletes the row, inserts the `Create` in the outbox and queues its
  deliveries. So a second alarm finds nothing to do, and a run that dies halfway
  publishes nothing. The id of the activity is chosen when the post is scheduled,
  and the outbox has each id one time.
- `published` is the time when the post went out, not the time that the owner chose.
  An alarm can be some seconds late.
- A post that cannot be stored waits 5 minutes and is tried again. It does not hold
  up the others. The log event is `activitypub.scheduled_post.failed`.
- The addresses of the actor are kept in `kv` (`iris`), because an alarm can start
  with no request and thus no config.

## Multi-platform interop (design)

v1 interop targets Mastodon. The approved design for interoperating with
**Pixelfed**, **Lemmy**, and other fediverse platforms from the same single
actor — a typed object model (`Note`/`Article`/`Page` + attachments),
FEP-1b12 group *participation* (follow `Group`s, `audience` targeting,
`Announce` unwrapping, `Dislike`) and now *hosting* (see "Group actors"
above, #376), and client publish shaping — lives in
[fediverse-interop.md](../fediverse-interop.md). It is additive; nothing in it
changes the Mastodon-facing behavior specified above.

## Open questions

- Authoring relationship with `@dwk/micropub` (publish → `Create`) — the
  publish-shaping phase of [fediverse-interop.md](../fediverse-interop.md)
  resolves the *shape* of the seam (micropub holds the adapter, outbox `POST`
  is the seam); the exact `PostInput` envelope on that `POST` is still open
  there.
- Actor identity overlap with the eventual Solid-OIDC OP rooted at the same
  domain (see [open-questions.md](../open-questions.md) §1).

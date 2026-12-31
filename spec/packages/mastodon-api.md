# `@dwk/mastodon-api`

| | |
|---|---|
| **Type** | endpoint (client API) |
| **Ships a DO?** | no (reads `@dwk/activitypub`'s DO through the `MastodonBackend` seam) |
| **Used by** | `@dwk/activitypub` (the `createActivitypubMastodonApi` adapter) |
| **Standard** | [Mastodon client API](https://docs.joinmastodon.org/client/intro/) (de-facto) |
| **Status** | phases 1–3 implemented (phase 3 manual client QA pending, [#350](https://github.com/davidwkeith/workers/issues/350)) |

A Mastodon-compatible client API subset so a site owner can **log in with an
off-the-shelf fediverse client** (Ice Cubes, Tusky, Elk) and use their own
account: read-only by default, with opt-ins for writes, profile edits and Web
Push. The authoritative design, including all resolved
open questions, is [`spec/mastodon-client-api.md`](../mastodon-client-api.md)
([#327](https://github.com/davidwkeith/workers/issues/327)); this per-package
spec records the implemented surface. The goal is
[full support](../mastodon-client-api.md#full-support), which also says which
calls stay out and when the reported version goes up.

## Composition

- `createMastodonApi(config)` — composition-contract handler
  `(request, env, ctx) => Promise<Response>` over the `Env` fragment
  `{ AUTH_DB: D1Database }` (the shared auth-database binding name;
  `mastodon_`-prefixed tables). Fails loudly when the binding is missing.
- Optional binding `MEDIA: R2Bucket` (`MastodonMediaEnv`), for
  [pictures](#pictures). It has the name that `@dwk/micropub` uses, so that a
  site has one bucket for its media.
- Config is factory-injected: `baseUrl`, `instance` metadata, the owner
  `account`, the `approveAuthorization` hook, optional `softwareVersion`,
  code lifetime, page-size bounds, and the optional `backend`.
- **`MastodonBackend` seam** (defined here, implemented by
  `@dwk/activitypub` in phase 2): `account()` (profile + live counts),
  `timeline(query)`, `notifications(query)`, `entry(id)` — plain-data,
  promise-returning, no Durable Object knowledge in this package.
- The whole surface is CORS-open (`*`, with preflight) for web clients. A script
  can read `Link` (the address of the next page) and send `Idempotency-Key`,
  which Phanpy sends with a new post.

## Endpoint roster (phase 1)

| Endpoint | Auth | Backing |
| --- | --- | --- |
| `POST /api/v1/apps` | none (open registration) | D1 `mastodon_apps` |
| `GET /api/v1/apps/verify_credentials` | any live token | D1 |
| `GET /oauth/authorize` | approval hook | D1 `mastodon_codes` |
| `POST /oauth/token` | client secret (post or Basic) | D1 `mastodon_tokens` |
| `POST /oauth/revoke` | client secret | `@dwk/oauth` RFC 7009 handler |
| `GET /api/v1/instance`, `GET /api/v2/instance` | none | config |
| `GET /api/v1/instance/rules`, `/privacy_policy`, `/extended_description` | none | config (see [Server information](#server-information)) |
| `GET /api/v1/instance/activity` | none | `MastodonBackend.weeklyPosts()`; `404` without it |
| `GET /api/v1/directory` | none | the owner |
| `GET`, `POST /oauth/userinfo` | account token | the owner |
| `GET /api/v1/accounts/verify_credentials` | account token | config + backend counts (zeros without a backend) |
| `GET`/`POST /api/v1/markers` | account token | D1 `mastodon_markers` |
| stub roster (below) | per-route | static bodies |

**Stubs** (`200`, empty-but-valid, data-driven roster):
`/api/v1/custom_emojis` (public),
`/api/v1/announcements`, `/api/v1/follow_requests`,
`/api/v1/preferences` (defaults
object), `/api/v1/trends/{tags,statuses,links}` (public, as in Mastodon), and
`/api/v1/suggestions` and `/api/v2/suggestions`, and (public)
`/api/v1/instance/{peers,domain_blocks,translation_languages}` (see
[Server information](#server-information)). The trends and suggestions are what the
Trending and Explore views ask for: Ice Cubes shows an error in place of the
Trending timeline on a `404`, and loads nothing in Explore when one of its four
requests fails. Trends rank what many accounts on one server share, so for a
single owner the empty answer is the true one, not a missing feature. Everything
else under `/api/` answers `404` with Mastodon's error shape
`{"error": "Record not found"}`.

## Auth model

- **Registration** (`POST /api/v1/apps`): Mastodon's pre-RFC-7591 wire shape
  (JSON or form; `redirect_uris` as array or newline-separated string) mapped
  onto `@dwk/oauth`'s `validateClientMetadata`. Custom-scheme redirect URIs
  (RFC 8252) and `urn:ietf:wg:oauth:2.0:oob` are accepted; no `https:`-only
  policy. A scheme that a browser runs or reads itself (`javascript:`, `data:`,
  `file:` and the like) is `422`. Client secrets are stored SHA-256-hashed (the `ClientRecord.
  clientSecret` field holds the hash); the plaintext appears exactly once, in
  the registration response. Registrations that the owner did not authorize are
  swept after 30 days, opportunistically on the registration write path, and only
  the newest 200 are kept. A token that an app got with `client_credentials` does
  not count as authorized, and an app keeps its 5 newest ones. The routes that
  need no token (`/api/v1/apps`, `/oauth/token`, `/oauth/revoke`) accept a body of
  8 KB (`413`).
- **Authorize** (`GET /oauth/authorize`): exact-match redirect URI against
  the registration. Each fault of the request is a `400`, never a redirect:
  registration is open to all, so before the owner decides, the registered
  address can be any site (RFC 9700 §4.11.2). Owner authentication + consent is the config-injected
  `approveAuthorization` hook (the IndieAuth pattern — return a `Response`
  to render, or `{approved: true}` to mint). Codes are 10-minute, single-use
  (conditional `UPDATE … RETURNING`), bound to client + redirect URI + scope
  + optional PKCE S256 challenge (`plain` is rejected). `oob` renders the
  code in the page `<title>` and body.
- **Token** (`POST /oauth/token`): `authorization_code` (client secret via
  form post or HTTP Basic; PKCE verified when a challenge was recorded) and
  `client_credentials` (account-less token — only
  `apps/verify_credentials` and public endpoints accept it; account
  endpoints answer `422`). Response:
  `{access_token, token_type: "Bearer", scope, created_at}`.
- **Tokens** are opaque 256-bit random strings stored as SHA-256 hashes with
  `scope`, `client_id`, `account_id`, `created_at`, `revoked` — the repo's
  documented, mitigated **exception to DPoP-everywhere**
  ([non-functional-requirements.md](../non-functional-requirements.md)):
  isolated audience (no other package accepts them), hashed at rest, RFC 7009
  revocable. Scopes are recorded as requested and **echoed as granted, never
  narrowed**; enforcement of a scope is at the endpoint, not by narrowing the
  grant (see [Scopes](#scopes)). The exception's blast radius is **read-only by
  default** — see the Write surface below for how it widens when a deployment
  opts in.
- **The owner can end the access of an app** without its token:
  `createAppAccess(env, { streams })` has `list()`, the approved apps with their
  name, website, scopes and last approval, and `revoke(clientId)`, which revokes
  all the tokens and codes of the app, deletes its push subscriptions, and closes
  its live connections. A deployment MUST show it only on a page of the owner,
  and escape the name and the website, which are text from the app (the website is
  an `http:` or `https:` URL, or `null`). The package has no route for it.

## Reported version

Apps read `version` and `api_versions.mastodon` in the instance documents, and then
send other requests. The package reports `4.3.0`, and `2` in `api_versions`, as
[Mastodon 4.3.0](https://github.com/mastodon/mastodon/blob/v4.3.0/lib/mastodon/version.rb)
does. The two MUST change together. This is what the apps do with them, from their
source:

| App | Reads | From 4.3.0 on |
| --- | --- | --- |
| [Ice Cubes](https://github.com/Dimillian/IceCubesApp/blob/98098b9c4b5928f89f338203193c2bf40ab7f38c/Packages/Env/Sources/Env/CurrentInstance.swift) | `version` ≥ 4.3 | The list of notifications is the grouped one, also with live updates. The menu has the notification filter. A trending link opens the posts that have it, but there are no trending links here. |
| Ice Cubes | [`api_versions` < 10](https://github.com/Dimillian/IceCubesApp/blob/98098b9c4b5928f89f338203193c2bf40ab7f38c/Packages/Account/Sources/Account/Detail/AccountDetailView.swift#L349-L353) | A profile no longer asks for collections, which gave a `404`. |
| [Phanpy](https://github.com/cheeaun/phanpy/blob/288e044e10dfb555f9ae457cd11e5915fea1a1c2/src/pages/notifications.jsx#L81-L86) | `api_versions` ≥ 2 | The list of notifications is the grouped one. |
| [Phanpy](https://github.com/cheeaun/phanpy/blob/288e044e10dfb555f9ae457cd11e5915fea1a1c2/src/data/features.json) | `version` ≥ 4.3 | It has the notification filter and its requests, and gets the posts above the replies in one call. |
| [Mastodon for iOS](https://github.com/mastodon/mastodon-ios/blob/6891b7dfeced1dfca5161ed918dd48210a059dc4/MastodonSDK/Sources/MastodonCore/MastodonAuthentication.swift#L93-L95) | `api_versions` ≥ 2 | The list of notifications is the grouped one. |
| [Mastodon for Android](https://github.com/mastodon/mastodon-android/blob/4f503d66bb5a67cd34895325ca41b5e5c6eb03dd/mastodon/src/main/java/org/joinmastodon/android/api/CacheController.java#L219) | `api_versions` ≥ 2 | The list of notifications is the grouped one, and the number on the tab is `GET /api/v2/notifications/unread_count`. |
| [Tusky](https://github.com/tuskyapp/Tusky/blob/43ae0bb4556392393a3d759ce42a93f3a003e83a/app/src/main/java/com/keylesspalace/tusky/components/filters/EditFilterActivity.kt#L133) | `api_versions` ≥ 5 | Nothing changes. (Source of May 2025; the later one is not on GitHub.) |
| [Elk](https://github.com/elk-zone/elk/tree/8b6ffc779891afa4282fd50545e90719a5e575b7) | nothing | Nothing changes. |

- **Phanpy uses `version` only for a server that it takes for Mastodon.** It reads the
  software name in [NodeInfo](https://github.com/cheeaun/phanpy/blob/288e044e10dfb555f9ae457cd11e5915fea1a1c2/src/utils/supports.js#L48-L52).
  `@dwk/activitypub` sends NodeInfo with no CORS header, so the browser refuses it, and
  Phanpy falls back to `mastodon`. A site that adds the header to `/nodeinfo/*` turns
  off the second row of Phanpy.
- **Do not go higher without a look at this table.** From 4.4, Phanpy asks for the
  annual reports, which this package
  [leaves out](../mastodon-client-api.md#calls-that-are-left-out). From `3` in
  `api_versions` on, Mastodon for Android sends a PKCE challenge, which works here.
- **Most apps do not offer [quotes](#quotes) yet.**
  [Ice Cubes](https://github.com/Dimillian/IceCubesApp/blob/98098b9c4b5928f89f338203193c2bf40ab7f38c/Packages/Env/Sources/Env/CurrentInstance.swift#L55-L61),
  Phanpy and Mastodon for iOS show those functions only from `7` in `api_versions`
  (Mastodon 4.5).
  [Elk](https://github.com/elk-zone/elk/blob/8b6ffc779891afa4282fd50545e90719a5e575b7/app/composables/masto/status.ts#L79-L84)
  looks only at `quote_approval` in the post.

## Scopes

Each route MUST check the scope that
[Mastodon's documentation](https://docs.joinmastodon.org/api/oauth-scopes/) gives
for it, so an app reads only what the owner approved. The token needs the scope
in the table, or the broad `read` (`write` for a write). The scopes of the write
routes are in the next section.

| Route (`GET` when no method is given) | Scope |
| --- | --- |
| `accounts/verify_credentials`, `profile` | `read:accounts` or `profile` |
| `/oauth/userinfo` | `profile` (`read` does not cover it, as in Mastodon) |
| `accounts/:id`, `accounts/:id/followers`, `accounts/:id/following`, `accounts/search`, `accounts/lookup`, `endorsements`, `featured_tags`, `featured_tags/suggestions`, `preferences`, `suggestions` (v1 and v2) | `read:accounts` |
| `timelines/home`, `timelines/public`, `timelines/tag/:hashtag`, `timelines/direct`, `timelines/link`, `statuses` (several by id), `statuses/:id`, `statuses/:id/context`, `statuses/:id/source`, `statuses/:id/history`, `statuses/:id/favourited_by`, `statuses/:id/reblogged_by`, `statuses/:id/quotes`, `polls/:id`, `accounts/:id/statuses`, `scheduled_statuses`, `scheduled_statuses/:id`, `conversations`, `markers` | `read:statuses` |
| `POST markers` | `write:statuses` |
| `notifications` (v1 and v2), `notifications/:id`, `notifications/:group_key` (v2), `notifications/unread_count` (v1 and v2) | `read:notifications` |
| `notifications/:group_key/accounts` (v2) | `read:notifications` or `write:notifications`: [Mastodon's documentation](https://docs.joinmastodon.org/methods/grouped_notifications/#get-group-accounts) has the second one, and [its code](https://github.com/mastodon/mastodon/blob/v4.3.0/app/controllers/api/v2/notifications/accounts_controller.rb) the first |
| `search` (v2) | `read:search` |
| `notifications/policy` (v2), `notifications/requests`, `notifications/requests/:id`, `notifications/requests/merged` | `read:notifications` |
| `accounts/relationships`, `accounts/familiar_followers`, `follow_requests`, `followed_tags` | `read:follows` or `follow` |
| `blocks`, `domain_blocks` | `read:blocks` or `follow` |
| `mutes` | `read:mutes` or `follow` |
| `favourites` | `read:favourites` |
| `bookmarks` | `read:bookmarks` |
| `filters` (v1 and v2), and each filter, keyword and post in it | `read:filters` |
| `lists`, `lists/:id`, `lists/:id/accounts`, `accounts/:id/lists`, `timelines/list/:id` | `read:lists` |
| `accounts/:id/in_collections` | `read:collections` |
| `accounts/:id/collections`, `collections/:id` | no token, or a token with `read:collections` |
| `push/subscription` (all methods) | `push` |
| `streaming` | any valid token of the owner; [each stream](#live-updates) has its scope |
| `apps/verify_credentials`, `accounts/:id/featured_tags`, `announcements` | any valid token |
| `accounts` (several by id), `accounts/:id/endorsements` | no token, or a token with `read:accounts` |
| `instance` (v1 and v2) and all calls below it, `directory`, `custom_emojis`, `trends/*`, `tags/:name`, `streaming/health` | no token |

- Without the scope the answer is `403` with Mastodon's text:
  `{"error": "This action is outside the authorized scopes"}`.
- The read routes, `POST markers`, the three that dismiss notifications and the two
  that change a conversation check in
  Mastodon's order: `401` without a valid token, then `403`, then `422` for an
  app-level token on a route that needs the owner. The other write routes check the owner (`422`) before the
  scope (`403`).
- `follow` is Mastodon's older scope for relationships. It covers the `follows`,
  `blocks` and `mutes` scopes, read and write.
- A new read route MUST get its row here and in `authorize.test.ts`.

## Server information

What an app can ask about the site itself
([instance](https://docs.joinmastodon.org/methods/instance/),
[directory](https://docs.joinmastodon.org/methods/directory/),
[userinfo](https://docs.joinmastodon.org/methods/oauth/#userinfo)). All but
`/oauth/userinfo` are public, so an answer MUST NOT show whom the owner knows.

- **`instance/rules`** gives `instance.rules` of the config as `Rule` entities, in
  that order, and both instance documents have the same list. The `id` is the place
  in the list, from `"1"`. Without rules it is `[]`. `translations` is always `{}`.
  Phanpy and Elk offer the rules when the owner reports a post.
- **`instance/privacy_policy`** and **`instance/extended_description`** give the
  `content` (HTML, as the config has it) and the `updatedAt` of the config. A wrong
  date MUST fail at startup. Without a privacy policy the answer is `404`: Mastodon
  gives a standard text there, which says how Mastodon works and is not true here.
  Without an extended description, `content` is empty and `updated_at` is `null`, as
  in Mastodon.
- **`instance/activity`** has 12 weeks, this one first. A week starts on Monday at
  00:00 UTC. `statuses` is the number of public and unlisted posts that were not
  deleted. Boosts do not count here; in Mastodon they do. The site does not record
  when the owner uses it, so `logins` is `"1"` from the week of `account.createdAt`,
  and `registrations` is `"1"` in that week.
- **`instance/peers`** and **`instance/domain_blocks`** are always `[]`. The
  servers that this one knows are those of the accounts that the owner follows and
  is followed by, and the servers that the owner blocks are private. Ice Cubes reads
  `peers` to decide if a link to a post on another server opens in the app. With the
  empty list such a link opens in the browser, as it did without the call.
- **`instance/translation_languages`** is `{}`: nothing is translated here.
- **`directory`** has the owner, and nobody with an `offset`. Mastodon also lists
  accounts of other servers, with and without `local`. `limit`, `order` and `local`
  change nothing for one account.
- **`/oauth/userinfo`** gives the OpenID Connect claims `iss` (the root address),
  `sub` (the actor), `name`, `preferred_username`, `profile` and `picture`, which is
  absent without an avatar. It MUST have the owner's token with `profile`. This is
  not a full OpenID Connect provider: there is no `id_token`. A composer MUST send
  this path to the handler, because it is not below `/api/`.

## Write surface (opt-in; `config.allowWrites`)

Off-the-shelf Mastodon clients cannot do DPoP, so any write route they can use
inherently extends the plain-bearer exception above from read-only to writes.
That extension is therefore **opt-in and owner-scoped**, not on by default:

- **Default is read-only.** With `allowWrites` absent/`false`, every write
  route answers `404` (as if it does not exist), so the token exception stays
  strictly read-only exactly as originally documented. `enforcement is that no
  write endpoint exists` still holds for the default configuration.
- **When enabled**, the exception widens to **owner-scoped write**: a write
  route requires a bearer that (a) is bound to the single owner account
  (`account_id` non-null — an app-level `client_credentials` token is `422`,
  as on the read account endpoints) and (b) carries the `write` scope (a broad
  `write` grant, or the granular `write:statuses`; `read` alone is `403`
  `insufficient_scope`). Every other mitigation is unchanged — tokens stay
  opaque, hashed at rest, isolated to this package's routes, and RFC 7009
  revocable. The accepted blast radius: a leaked write token can author as the
  owner until revoked, matching how any Mastodon instance treats an access
  token.
- **`POST /api/v1/statuses`** (create). The backend renders the plain-text
  `status` to the HTML of an AS2 `Note` (paragraphs, line breaks, web
  addresses, mentions, hashtags), and publishes it through the actor DO's
  outbox. The answer is the owner's `Status`.
  - `visibility` is `public` (also when it is absent), `unlisted`, `private` or
    `direct`. The post MUST NOT reach more people than the app asked for, so any
    other value is `422`, and the answer gives the visibility that the stored
    addressing has.
  - `in_reply_to_id` names the post that the reply answers. Its author gets the
    reply, also without a mention, when the reply is `public` or `unlisted`. A
    post that is not held is `404`.
  - `@user@host` in the text is resolved to an account, which is addressed,
    tagged and delivered to. In a `private` or `direct` post, a handle that
    cannot be found is `422`: the owner would think that this account got the
    post. A `direct` post that names nobody is `422` too.
  - `media_ids` names at most 4 uploaded [pictures](#pictures), which show in
    that order.
  - `poll` adds a [poll](#polls).
  - `scheduled_at` keeps the post for later: see [Scheduled posts](#scheduled-posts).
  - `quoted_status_id` makes a [quote](#quotes), and `quote_approval_policy` says who
    can quote the new post. `language` is ignored.
  - A blank text without a picture or a quote is `422`, and so is one over 500 characters, counted [as
    Mastodon does](https://docs.joinmastodon.org/user/posting/#text): 23 for a
    web address, and a mention without its server.
  - **Two presses make one post.** The same `Idempotency-Key` within one hour,
    or without one the same post within 10 seconds (Ice Cubes sends no key),
    answers the first post again.
- **`DELETE /api/v1/statuses/:id`** deletes a post of the owner and answers it as
  it was. Each account that got the post gets a `Delete`. Any other id is `404`.
  Its pictures stay for one more day (see [Pictures](#pictures)). A post that did
  not come from an app is `422`, and nothing is sent (see
  [Full support](../mastodon-client-api.md#full-support), point 4).
- **`PUT /api/v1/statuses/:id`** (edit) changes a post that came from an app, and
  answers it with the same `id` and with `edited_at`. The limits of a new post
  apply.
  - As in Mastodon, the request has the whole post: a picture, a content warning or
    `sensitive` that it leaves out goes away. `media_attributes` changes the
    alternative text and the focus of a picture.
  - Each account that got the post gets an `Update`. When nothing changes, nothing
    is sent.
  - **The readers stay the same.** A `visibility` that is not that of the post is
    `422`; Mastodon ignores it. A `public` or `unlisted` post also goes to the
    accounts that the new text names. In a `private` or `direct` post, a handle of
    someone who did not get the post is `422`. An account that the new text does
    not name any more gets the edit too, because it has the post.
  - A post that did not come from an app is `422`, and nothing is sent, not even a
    lookup of a handle. A post that is not the owner's is `404`.
  - `in_reply_to_id` and `language` are ignored. The poll of a post stays as it is
    (see [Polls](#polls)).
- **`GET /api/v1/statuses/:id/source`** answers the text and the content warning as
  the owner typed them, only for a post that the owner can edit. For a post from
  before this was kept, they come from the HTML.
- **`GET /api/v1/statuses/:id/history`** answers each version of a held post, oldest
  first, also of someone else's post. Neither call needs `allowWrites`.
- **`PUT`** and **`DELETE /api/v1/scheduled_statuses/:id`**, with the scope
  `write:statuses` (`MastodonBackend.scheduled?`): see
  [Scheduled posts](#scheduled-posts).
- **`POST /api/v1/statuses/:id/favourite`, `/reblog`, `/bookmark`** and their
  undos (`/unfavourite`, `/unreblog`, `/unbookmark`), with the scope
  `write:favourites`, `write:statuses` or `write:bookmarks`. Backed by `MastodonBackend.setInteraction?`, which MUST send
  nothing when there is nothing to change, also when two presses arrive
  together.
  - Each answers the `Status` in its new state (`favourited`, `reblogged`,
    `bookmarked` and the counts, the owner's own included); `reblog` answers the boost, with the
    status in `reblog`. An id of a boost stands for the boosted status.
  - A status that is not held is `404`, and so is a boost of one that is not
    `public` or `unlisted`: it would show the post to people whom the author did
    not choose.
  - `visibility` on a `reblog` is `public` (also when it is absent), `unlisted`
    or `private`. Any other value is `422`.
  - A bookmark MUST NOT be sent to anyone.
- **`POST /api/v1/statuses/:id/pin`, `/mute`** and their undos (`/unpin`,
  `/unmute`), with the scope `write:accounts` or `write:mutes`: see [Likes, boosts,
  pins and muted threads](#likes-boosts-pins-and-muted-threads).
- **`POST /api/v1/polls/:id/votes`**, with the scope `write:statuses`
  (`MastodonBackend.vote?`): see [Polls](#polls).
- **`POST /api/v1/collections`**, **`PATCH`**, **`PUT`** and **`DELETE
  /api/v1/collections/:id`**, and the calls for its items, with the scope
  `write:collections` (`MastodonBackend.collections?`): see
  [Collections](#collections).
- **`POST /api/v1/tags/:name/follow` and `/unfollow`**, with the scope
  `write:follows` (`MastodonBackend.setHashtagFollowing?`): see
  [Public and hashtag timelines](#public-and-hashtag-timelines).
- **`POST /api/v1/accounts/:id/endorse`** and **`/unendorse`** (also `/pin` and
  `/unpin`), **`POST /api/v1/featured_tags`**, **`DELETE
  /api/v1/featured_tags/:id`**, and **`POST /api/v1/tags/:name/feature`** and
  **`/unfeature`**, with the scope `write:accounts` (`MastodonBackend.featured?`):
  see [Featured accounts and hashtags](#featured-accounts-and-hashtags).
- **`POST /api/v1/lists`**, **`PUT`** and **`DELETE /api/v1/lists/:id`**, and
  **`POST`** and **`DELETE /api/v1/lists/:id/accounts`**, with the scope
  `write:lists` (`MastodonBackend.lists?`): see [Lists](#lists).
- **`POST /api/v1/conversations/:id/read`** and
  **`DELETE /api/v1/conversations/:id`**, with the scope `write:conversations`
  (`MastodonBackend.conversations?`): see [Conversations](#conversations).
- **`POST /api/v1/accounts/:id/block`, `/mute`** and their undos (`/unblock`,
  `/unmute`), with the scope `write:blocks` or `write:mutes`, or Mastodon's
  older `follow`. Each answers the new `Relationship`. The owner's own account
  is `403`, and an id that names no remote account is `404`.
  - A **block** (`MastodonBackend.setBlocking?`) ends the follows in both
    directions and is sent to the server of the account. A server that shows
    blocks can tell the other person; Mastodon hides the owner's profile and
    posts from them.
  - A **mute** (`MastodonBackend.setMuting?`) MUST NOT be sent to anyone.
    `duration` is in seconds (0: without an end), and `notifications` is `true`
    when it is absent.
  - The home timeline, notifications and threads leave out both. The profile of
    the account still shows its posts.
- **`POST`** and **`DELETE /api/v1/domain_blocks`**, with the scope `write:blocks`
  or `follow` (`MastodonBackend.serverBlocks?`): see
  [Blocked servers](#blocked-servers).
- **`POST /api/v1/notifications/:id/dismiss`** and
  **`POST /api/v1/notifications/clear`**, with the scope `write:notifications`
  (`MastodonBackend.dismissNotification?` and `.clearNotifications?`). Both
  answer `{}`.
  - A dismissed notification MUST NOT come back: not in a list, not by its id,
    not in the unread count and not as a push. `clear` dismisses the ones that
    are there at that time, and not later ones.
  - The activity behind it MUST stay stored. The thread, the counts of the post
    and the backfeed still read it. Nothing is sent to anyone.
  - An id that the list does not show is `404`, also a second time.
- **`POST /api/v2/notifications/:group_key/dismiss`**, with the same scope and the
  same rules, for each notification that is in the group at that time
  (`MastodonBackend.dismissNotificationGroup?`). A new one makes the group again,
  without the old ones. A key that names no group is no error, as in Mastodon.
- **`PATCH /api/v2/notifications/policy`** and the four `POST` calls under
  **`/api/v1/notifications/requests`**, with the scope `write:notifications`
  (`MastodonBackend.notificationFilter?`; see
  [Notification policy](#notification-policy)). They check in the same order as the
  calls that dismiss a notification.
- **`POST`, `PUT` and `DELETE` under `/api/v2/filters` and `/api/v1/filters`**, with the scope
  `write:filters`: see [Filters](#filters). They need no backend method.
- **Backend seam:** `MastodonBackend.publishStatus?`, `.editStatus?`,
  `.deleteStatus?`, `.statusSource?` and `.statusHistory?`
  (optional — a backend without one leaves its route `404` even when
  `allowWrites` is set). Each but the last can answer a `BackendRefusal`,
  and has then changed nothing. `@dwk/activitypub`'s adapter implements them over the
  internal `__client/publish`, `/edit`, `/delete`, `/typed` and `/versions` DO
  routes.
- **`follow_requests` (#473):** `GET /api/v1/follow_requests` (read, not
  `allowWrites`-gated — matches the other read routes) lists pending
  followers as synthesized remote `Account`s. `POST
  /api/v1/follow_requests/:id/authorize` and `.../reject` require the same
  `allowWrites` + `write`/`write:follows` scope gate as `POST
  /api/v1/statuses`, and return a `Relationship` entity. Backed by
  `MastodonBackend.followRequests?`/`.respondToFollowRequest?`.
- **`follow`/`unfollow`:** `POST /api/v1/accounts/:id/follow` and
  `.../unfollow` require `allowWrites`, an account token and one of the scopes
  `write`, `write:follows` or `follow` (Mastodon's older scope for
  relationships). Backed by `MastodonBackend.setFollowing?`, which MUST send
  nothing when there is nothing to change, also when two presses arrive
  together.
  - Both answer the new `Relationship`. A follow that waits for an `Accept`
    reads `requested`, but, as in Mastodon, `following` in this one answer when
    the account is known to approve everyone.
  - Following a blocked account, an account on a blocked server or the owner is
    `403`; an id that does not name
    an account that can be followed is `404`.
  - `reblogs`, `notify` and `languages` are ignored: `showing_reblogs` is always
    `true` and `notifying` always `false`.
- **`POST /api/v1/accounts/:id/remove_from_followers`**, with the scope
  `write:follows` or `follow`, makes an account stop following the owner
  (`MastodonBackend.removeFollower?`) and answers the new `Relationship`. Its
  server is told once. An account that is not a follower is no error, as in
  Mastodon, and nothing is sent. A request to follow is not a follower.
- **`POST /api/v1/accounts/:id/note`**, with the scope `write:accounts`, keeps
  the owner's private note about an account (`MastodonBackend.setNote?`), at most
  2000 characters. A blank or absent `comment` deletes it. The note shows as
  `note` in each `Relationship` that the backend reads, and MUST NOT be sent to
  anyone.
- In both, the owner's own account is `403`, and an id that names no remote
  account is `404`.
- **`POST /api/v1/reports`**, with the scope `write:reports`
  (`MastodonBackend.report?`): see [Reports](#reports).

- **`PATCH /api/v1/accounts/update_credentials`** (the owner edits the
  profile): has its own opt-in, not `allowWrites`, so a deployment can allow it
  without posting. The route exists only when the backend has
  `MastodonBackend.updateProfile?`, and `@dwk/activitypub`'s adapter provides
  that only with its `editableProfile` option. It MUST require the owner's
  token (`422` for an app-level one) with `write` or `write:accounts` (`403`).
  - It changes `display_name`, `note` and `fields_attributes`, from JSON or a
    form. An absent parameter changes nothing. `fields_attributes` replaces all
    the fields, so `source.fields` MUST hold the real ones: a client sends back
    what it was given, and an empty list there would delete the owner's
    `rel="me"` links on the first save.
  - `note` is Markdown (see below), and a field value is plain text; a URL
    becomes a `rel="me"` link when it is published.
  - `locked`, `bot`, `discoverable`, `source[…]` and other settings are ignored,
    not refused: clients send the whole screen at once. The answer holds the
    real values.
  - `avatar` and `header` are files, with the same rules as other
    [pictures](#pictures). The backend gets their addresses, and they win over
    the configured ones. A replaced picture stays for one more day. Without the
    `MEDIA` bucket they are refused with `422`, because a client sends one alone
    and would take a `200` as done.
  - Limits: name 100, note 2000, field label and value 255 characters each, 10
    fields. A field needs both parts, and a URL with credentials is refused.
- **`PATCH /api/v1/profile`, `DELETE /api/v1/profile/avatar` and `DELETE
  /api/v1/profile/header`**
  ([Mastodon's documentation](https://docs.joinmastodon.org/methods/profile/))
  change the same stored profile, with the same opt-in, token and scope as
  `update_credentials`. A change through one call MUST show in the others.
  - `PATCH` reads the same parameters with the same rules, and answers with a
    [`Profile`](#entity-fields-emitted-phase-1). It ignores `avatar_description`,
    `header_description`, `attribution_domains`, `show_media` and the other
    settings that an app cannot change here.
  - `DELETE` takes the owner's picture away (`null` in `BackendProfileUpdate`),
    and **the configured picture shows again**, or none. An app cannot take the
    configured one away, because it belongs to the configuration. Without an
    uploaded picture nothing changes, and the answer is also `200`, as in
    Mastodon. It answers with a `CredentialAccount`. The file stays for one more
    day, as a replaced one does.

## Filters

The owner can filter posts by a keyword, or one post by its id
([Mastodon's documentation](https://docs.joinmastodon.org/methods/filters/)). The
server marks a post, and **the app hides it**, as in Mastodon 4: no post is left
out of an answer, and notifications, the unread count and push messages stay the
same.

| Endpoint under `/api/v2/filters` | Answer |
| --- | --- |
| `GET` and `POST` on the list; `GET`, `PUT` and `DELETE /:id` | `Filter` |
| `GET` and `POST /:id/keywords`; `GET`, `PUT` and `DELETE /keywords/:id` | `FilterKeyword` |
| `GET` and `POST /:id/statuses`; `GET` and `DELETE /statuses/:id` | `FilterStatus` |

- A `DELETE` answers `{}`. An id that is not there is `404`.
- **`Status.filtered`** has one `FilterResult` for each filter that matches, in
  every answer that has a post. Its `Filter` has no `keywords` or `statuses`. The
  result does not depend on the view: the app compares it with the `context` of
  the filter (`home`, `notifications`, `public`, `thread` or `account`).
- **Text:** the content warning, the text of the post and the alternative texts
  of its media. `keyword_matches` has the first match only. Upper and lower case
  are the same. A `whole_word` has no letter, digit or `_` beside it, in any
  script; an end that is a sign, as in `#web`, needs nothing.
- **Boosts:** the boost and the post in it have the same result. A quoted post
  has its own, and it does not mark the post that quotes it.
- **`expires_in`** is in seconds. An empty value or `null` is "never"; when it is
  absent, the end stays as it is. An expired filter marks nothing, and stays in
  the list, so that the owner can use it again.
- **`keywords_attributes`** adds a keyword, changes the one with the `id`, or
  removes it with `_destroy`. One request changes all that it names, or nothing.
  `whole_word` is `true` when it is absent: that is what Mastodon does, although
  its documentation gives no default.
- **Actions:** `warn` (also when it is absent) and `hide`. `blur` is `422`:
  Mastodon 4.4 added it, this package reports 4.3.0, and Ice Cubes drops a whole
  page of posts for an action that it does not know.
- **Limits:** a title has 256 characters at most and a keyword 512, as in
  Mastodon. Extra spaces go: a phone adds one after a word that it suggests, and
  the text of a post has none. Only a post that the backend holds can be added to a filter.
  There can be 100 filters, and 500 keywords in all of them together; more is
  `422`. Each page of posts is compared with all of them.
- Parameters come from the query, a form or JSON. Ice Cubes puts a new keyword in
  the query of its `POST`.

**Older apps** use the
[version 1 calls](https://docs.joinmastodon.org/methods/filters/#get-v1): `GET`
and `POST /api/v1/filters`, and `GET`, `PUT` and `DELETE /api/v1/filters/:id`.
They MUST show and change the same stored filters, and have the same scopes and
opt-in. The entity is `V1::Filter`.

- One keyword is one version 1 filter, with the id of the keyword. A filter that
  has only posts does not show.
- `POST` makes a filter with one keyword, and the `phrase` is its title too.
  `irreversible` is the action `hide`. As in Mastodon 4, the server drops nothing
  for it.
- `PUT` on a keyword that has others beside it changes `phrase` and `whole_word`
  only. A change of `context`, `irreversible` or `expires_in` is `422`, because it
  would change the other keywords, which the app does not show there.
- The title changes with the `phrase` only when both are the same and the filter
  has no other keyword. Mastodon always replaces it, and a title that the owner
  gave in a newer app would be lost.
- `DELETE` removes the keyword. With the last one the filter goes too, when it has
  no posts. Mastodon keeps an empty filter then.

A new route that answers with a post MUST give the filters to `statusEntity`
(`statusFilters` in `filters.ts`). Without them, the app shows what the owner
does not want to see.

## Scheduled posts

The owner writes a post in an app and chooses when it goes out
([Mastodon's documentation](https://docs.joinmastodon.org/methods/scheduled_statuses/)).
`MastodonBackend.scheduled?` keeps the post and publishes it. Without it, a new
post with a time is `422`, `GET /api/v1/scheduled_statuses` is `[]`, and the other
three calls are `404`.

| Endpoint | Answer |
| --- | --- |
| `POST /api/v1/statuses` with `scheduled_at` | the `ScheduledStatus`, not a `Status` |
| `GET /api/v1/scheduled_statuses` | the posts that wait, the latest made first, in pages (20, at most 40) with a `Link` |
| `GET /api/v1/scheduled_statuses/:id` | one of them; `404` once it is out |
| `PUT /api/v1/scheduled_statuses/:id` | the same with a new `scheduled_at`. Nothing else can change: an app deletes the post and makes a new one |
| `DELETE /api/v1/scheduled_statuses/:id` | `{}`. The post never goes out |

- **The post goes out one time**, and the same people get it as without
  `scheduled_at`. Before that, nobody else can see it or learn of it. Its id as a
  `Status` is a new one, and `created_at` is the time when it went out.
- **The time** MUST be more than 5 minutes from now, for a new post and for a change;
  otherwise it is `422` with Mastodon's text. Mastodon publishes a new post at once
  when its time is in the past. Here that is `422` too, because a post that goes out
  cannot be taken back. A time without a zone is in UTC, as in Mastodon. A text that
  is not an ISO 8601 date and time is `422`.
- **What is wrong is refused at once:** a post that could not go out now is refused
  when it is scheduled, because later nobody would learn of it. So the handles are
  looked up then, and not when the post goes out. A reply goes out also when the
  post that it answers was deleted in the meantime; Mastodon drops it without a word.
- **Limit:** 300 posts wait at most, as in Mastodon. Mastodon's limit of 25 for one
  day is against spam, and it has no use for one owner.
- **Two presses make one post**, as for a post that goes out now. The time is part of
  the request.
- **Pictures** belong to the post from the start, so nothing deletes them. After a
  `DELETE` they are free for one more day. Tusky changes a scheduled post by a
  `DELETE` and a new post with the same pictures.
- **A [poll](#polls)** opens when the post goes out, so `expires_in` counts from then.
- **`params`** has what the app sent. `visibility` always has a value, because Tusky
  refuses `null`. `in_reply_to_id` is text and not a number: JavaScript would round a
  number of this size. `application_id` is always 0; Mastodon's documentation says to
  ignore it.
- `allowWrites` stops a change, but not a post that waits already. To stop that one,
  the owner cancels it before `allowWrites` goes off.

## Pictures

The owner's app can upload pictures, with an alternative text for each, and put
them in a post. The routes are part of the write surface: without `allowWrites`,
`MastodonBackend.publishStatus?` or the `MEDIA` bucket they answer `404`. They
need the owner's token with `write` or `write:media`.

| Endpoint | Answer |
| --- | --- |
| `POST /api/v2/media`, `POST /api/v1/media` | the `MediaAttachment` with its `url`, always `200`: nothing continues later, so there is no `202` |
| `GET /api/v1/media/:id` | the same, `404` after a post has it |
| `PUT /api/v1/media/:id` | the same with a new `description` or `focus`; `404` after a post has it |
| `DELETE /api/v1/media/:id` | `{}`; `404` after a post has it |
| `GET /api/v1/media/files/<id>.<extension>` | the file, with no token |

- **Types:** JPEG, PNG, GIF and WebP. The type MUST come from the bytes and not
  from the client; anything else is `422`. Video and audio are not accepted. The
  instance documents give the types, so an app converts a HEIC photo itself.
- **Limits:** 10 MiB and 33 177 600 pixels, 1500 characters of `description`.
  Above a limit is `422`, never a shorter text. A body MUST NOT be read past the
  limit, also when it does not say how long it is. An upload is in memory while
  its structure is read, which is why the limit is lower than Mastodon's 16 MB.
- **Private data:** `images.ts` keeps only the parts of a file that are necessary
  to show it. EXIF (with the position of the camera), XMP, IPTC, comments, small
  copies, and all that comes after the end of the picture MUST go before the file
  is stored. The direction of a JPEG and the color profile stay. The pixels are
  not changed, so what the picture shows stays too.
- **Alternative text and focus:** `description` is published as the AS2 `name` of
  the attachment, and `focus` as `toot:focalPoint`. `thumbnail` is ignored, as it
  is for pictures in Mastodon. There is no `blurhash`, because that needs the
  pixels.
- **Who can see a file:** anyone who has its address, as in Mastodon, also for a
  `private` or `direct` post: other servers ask for it without saying for whom.
  The address has 122 random bits and is only in the post, and nothing lists the
  files. A file is served with the type that was found in it, `nosniff` and a
  `Content-Security-Policy` that permits nothing.
- **A picture has one use.** A post takes its pictures in one step before it goes
  out. One that is missing, or that another post has, is `422`, and then the post
  takes none of them. The same request again gets them again (see "Two presses
  make one post").
- **Files that nothing uses:** a picture without a post is gone after one day:
  its address answers `404` from then on, and the next upload or delete removes
  the file. The pictures of a deleted post get one more day, because "delete and
  redraft" in an app uses them again; `delete_media=true` on the delete removes
  them at once. A picture that an edit takes away also gets one more day. After
  that, the history of the post does not show it.
- **Known gap:** only a delete through this API lets go of the pictures. After a
  `Delete` that is sent straight to the actor's outbox, the files stay.

The pictures use the R2 keys `mastodon/<id>.<extension>` and the D1 table
`mastodon_media`. `@dwk/micropub` serves no key with a `/`, so the row in that
table is the only way to a file.

## Web Push (opt-in; `config.webPush`)

An app that is closed learns of a notification through
[Web Push](https://docs.joinmastodon.org/methods/push/). `webPush` has the VAPID
key (a private P-256 JWK, from a secret binding) and a `contact` address
([RFC 8292](https://www.rfc-editor.org/rfc/rfc8292)). A wrong key or contact MUST
fail at startup. Without `webPush`, the four routes answer `404` and no answer
has a VAPID key.

### Subscriptions

- `POST`, `GET`, `PUT` and `DELETE /api/v1/push/subscription` need the owner's
  token with the scope `push`. They are not behind `allowWrites`: they change
  nothing that others can see.
- A token has one subscription. A second `POST` replaces it, and it also replaces
  the subscription of another token with the same endpoint, because an app that
  signs in again keeps its address.
- Parameters come from the query, a form or JSON. Ice Cubes puts them in the
  query of its `POST`.
- The endpoint MUST be a public `https:` address without credentials, and at most
  2048 characters. The `p256dh` key MUST be a point on the curve and `auth` 16
  bytes. Anything else is `422`.
- `data[alerts][…]` and `policy` (`all`, `followed`, `follower` or `none`) work as
  in Mastodon. An alert that the app does not name is off. The answer names every
  alert type, because Ice Cubes refuses an answer without one of its own.
- When a token is revoked, its subscription MUST be deleted in the same step. A
  subscription that was made with an earlier VAPID key does not count: `GET`
  answers `404`, and the app subscribes again.

### Messages

- The types that are sent are `mention`, `quote`, `favourite`, `reblog` and `follow`:
  what the notification routes have. An account that waits for the owner's approval is
  sent as `follow_request` and not as `follow`; the list still has it as `follow`.
  The other alerts are stored, and nothing is sent for them.
- The whole message MUST be encrypted for the app, because the push service
  belongs to someone else. The service can see the size, the time, and the site's
  address and `contact`.
- The encoding is `aesgcm` ([the draft before the
  standard](https://datatracker.ietf.org/doc/html/draft-ietf-webpush-encryption-04)),
  unless the app sends `subscription[standard]=true`; then it is `aes128gcm`
  ([RFC 8291](https://www.rfc-editor.org/rfc/rfc8291)). This is Mastodon's own
  rule, and `aesgcm` is the only one that Ice Cubes reads.
- The fields are Mastodon's: `access_token`, `notification_id`,
  `notification_type`, `title`, `body` and `preferred_locale` (always `en`). A
  content warning stands in place of the post that it hides.
- `notification_id` is a JSON number, as Mastodon sends it, with every digit of
  the snowflake. JavaScript rounds such a number, so a web app MUST NOT rely on
  its last digits.
- After a tap on an alert, an app asks for `GET /api/v1/notifications/:id` with
  the `notification_id`. Ice Cubes opens the `status` in the answer, or the
  account for a follow.
- `icon` is left out, so an alert has no avatar. With an icon, Ice Cubes loads the
  picture from the other server before it shows the alert, and shows nothing
  useful when the answer is not a picture, for example after the account changed
  its avatar.

### Delivery

The backend decides when to send, with `createPushSender`. `@dwk/activitypub`
does it from the alarm of the actor's Durable Object (see
[its spec](activitypub.md#web-push)). Each request goes through `@dwk/safe-fetch`:
`https:` only, no private address, no redirect, 10 seconds at most.

| Answer of the push service | Effect |
| --- | --- |
| `2xx` | sent |
| `4xx`, except the next row | the subscription is deleted, as Mastodon does |
| `413` | this message is dropped, and the subscription stays |
| `408`, `429`, `5xx`, a redirect, or no answer | another try later |

### Access tokens

An app finds the account of a message by the `access_token` in it, so the site
must be able to read the token again. The database MUST NOT hold it as text. It is
sealed with AES-GCM, and the key for that comes from the VAPID private key, which
is not in the database. A copy of the database alone is thus of no use to sign in.

## Live updates

An app opens one WebSocket and gets new posts and notifications on it, as in
[Mastodon's streaming API](https://docs.joinmastodon.org/methods/streaming/#websocket).
This package has the protocol (`streaming.ts`). The backend holds the connections
(`MastodonBackend.streams`), because it knows when something is new. Without
`streams`, both routes answer `404` and the instance documents give no address.

- `GET /api/v1/streaming` with `Upgrade: websocket` opens the connection.
  `?stream=` subscribes at once. Without the upgrade the answer is `400`: the HTTP
  streams are
  [left out](../mastodon-client-api.md#calls-that-are-left-out).
- The token comes in `Authorization`, or as the first `Sec-WebSocket-Protocol`,
  which the answer MUST repeat, because a browser closes the connection otherwise.
  Mastodon also takes `access_token` from the query. This package MUST NOT: an
  address goes into logs.
- `GET /api/v1/streaming/health` answers `OK` as text.

The app sends `{"type": "subscribe", "stream": "user"}`, or `unsubscribe`. Only an
error has an answer, for example `{"error": "Unknown stream type", "status": 400}`.
Other messages are ignored.

| Stream | Scope | Events |
| --- | --- | --- |
| `user` | `read:statuses` | `update`, `status.update` and `delete`; with `read:notifications` also those of the next row |
| `user:notification` | `read:notifications` | `notification`, and `status.update` for a post that is only in a notification |

- An event is `{"stream": ["user"], "event": "update", "payload": "…"}`. The payload
  is the JSON text of the same `Status` or `Notification` that the REST route gives,
  with the owner's [filters](#filters). For `delete` it is the id of the post.
- An edit has the `id` that the post had when it was new.
- The other streams of Mastodon (`public`, `hashtag`, `list`, `direct`) and the
  events `filters_changed`, `conversation` and `notifications_merged` are not there.
- The connection record has the hash of the token and never the token. `POST
  /oauth/revoke` closes the connections of the token (code `1008`). Each event also
  reads the token from the database again, and MUST NOT go to one that is revoked.
- An event can get lost, for example while the app has no network. The lists of the
  REST routes stay the truth, and an app reads them when it connects.

## Bio text (`markdown.ts`)

`source.note` is what a client puts in its edit box, so it MUST be text and not
HTML. It is the owner's Markdown, or `htmlToMarkdown` of a bio that is still
configured as HTML. `markdownToHtml` renders a small subset: paragraphs, a
line break for each newline, `**bold**`, `*italic*`, `[text](url)`, web
addresses, `-` and `1.` lists and backslash escapes. The rest stays as typed.
HTML in the text is escaped, only http(s) addresses without credentials become
links, and the output holds only tags and attributes that `sanitize.ts` allows,
because other servers show it.

## Entity fields emitted (phase 1)

- **`Application`**: `id` (decimal string of `client_id_issued_at`), `name`,
  `website`, `redirect_uri` (newline-joined legacy string), `redirect_uris`,
  `scopes`; plus `client_id`/`client_secret` only in the registration
  response, and `vapid_key` only with `webPush`.
- **`CredentialAccount`**: `id` (constant `"1"` — single owner), `username`,
  `acct` (local), `display_name`, `locked`, `bot:false`, `discoverable`,
  `indexable:false`, `hide_collections:false`, `group:false`, `created_at`,
  `note`, `url`, `uri` (the actor IRI),
  `avatar`/`avatar_static`/`header`/`header_static` (transparent-pixel data
  URI fallback), `followers_count`/`following_count`/`statuses_count`
  (backend counts or zeros), `last_status_at:null`, `emojis:[]`,
  `feature_approval{automatic,manual,current_user}` (see [Collections](#collections)),
  `fields` (`[]` without a backend profile), `source{privacy,sensitive,language,
  note,fields,follow_requests_count,indexable:false}`. A backend `profile` wins over the
  configured `account` for the name, bio and fields, wherever the owner's
  account is shown. `locked` and `discoverable` come from
  `BackendAccount.settings`, which MUST say what the account publishes; without
  it they are `false` and `true`.
- **`Profile`** (`/api/v1/profile`): what an edit screen starts from, with the same
  values as `CredentialAccount`. `note` and `fields` are the text of `source`, and
  not HTML. `avatar`, `avatar_static`, `header` and `header_static` are `null` when
  there is no picture, also no configured one. `locked`, `discoverable`,
  `show_media`, `show_media_replies` and `show_featured` come from
  `BackendAccount.settings`; the last three are `true` without it. Fixed:
  `bot:false`, `hide_collections:false` (the lists of followers and followed
  accounts are public), `indexable:false`, `attribution_domains:[]`,
  `featured_tags:[]`, and an empty `avatar_description` and `header_description`.
- **`Instance` v1**: `uri`, `title`, `short_description`, `description`,
  `email`, `version` (`"4.3.0 (compatible; dwk-workers/<v>)"`,
  see [Reported version](#reported-version)), `urls`
  (`{streaming_api}` with [live updates](#live-updates), else `{}`), `stats`, `thumbnail`, `languages`,
  `registrations:false`, `approval_required:true`, `invites_enabled:false`,
  `configuration` (as in v2, without `translation`), `contact_account:null`,
  `rules` (see [Server information](#server-information)).
- **`Instance` v2**: `domain`, `title`, `version`,
  `api_versions{mastodon:2}` (see [Reported version](#reported-version)),
  `icon:[]` (the config has none), `source_url`,
  `description`, `usage.users.active_month`, `thumbnail.url`
  (transparent-pixel data URI fallback), `languages`,
  `configuration{accounts,statuses,media_attachments,polls,translation}` (and
  `vapid{public_key}` with `webPush`, `urls{streaming}` with
  [live updates](#live-updates)),
  `registrations{enabled:false,approval_required,message}`,
  `contact{email,account}`, `rules`. `media_attachments` has the limits for
  pictures, `0` for each video limit, and no types where nothing can be uploaded.
- **`Marker`**: `last_read_id`, `version` (incremented per save),
  `updated_at` (ISO 8601).

## Storage (D1, shared `AUTH_DB`)

`mastodon_apps` (`ClientRecord` rows: metadata JSON + secret hash),
`mastodon_codes` (single-use via conditional UPDATE, expiry-indexed,
opportunistically pruned), `mastodon_tokens` (hash-keyed),
`mastodon_markers` (≤2 rows), `mastodon_media` (one row for each uploaded
picture, for as long as it is there), `mastodon_push_subscriptions` (at most
one row for each token, with the token [sealed](#access-tokens)), and
`mastodon_filters`, `mastodon_filter_keywords` and `mastodon_filter_statuses`
(see [Filters](#filters)). Strongly
consistent reads on every request —
**never KV**. No `requires` edge onto `indieauth`; the binding name is shared
so composers deduplicate onto one auth database.

## Endpoint roster (phase 2)

Implemented in [#349](https://github.com/davidwkeith/workers/issues/349),
the DO-backed read surface. Every route below requires an account-bound
token (`422` for an app-level `client_credentials` token, same as phase
1's account endpoints; the rows marked "bearer" accept any valid token)
and, absent a configured `backend`, degrades to an
empty-but-valid response (`[]` for the list endpoints, `404` for the
entry endpoints) rather than erroring.

| Endpoint | Auth | Backing |
| --- | --- | --- |
| `GET /api/v1/timelines/home` | account token | `MastodonBackend.timeline()` |
| `GET /api/v1/timelines/link` | account token | `MastodonBackend.publicTimeline()` with a `link`: the posts in the public timelines that have a link to `url`. `404` for a `url` that is no web address |
| `GET /api/v2/notifications/policy` | account token | `MastodonBackend.notificationFilter.policy()`; without it everything is `accept` (see [Notification policy](#notification-policy)) |
| `GET /api/v1/notifications/requests` | account token | `MastodonBackend.notificationFilter.requests()`, the latest first, with `Link` cursors that belong to the list; without it `[]` |
| `GET /api/v1/notifications/requests/:id` | account token | `MastodonBackend.notificationFilter.request()`: one of them, or `404` |
| `GET /api/v1/notifications/requests/merged` | account token | `{ "merged": true }`: the accept call is done when it answers |
| `GET /api/v1/timelines/public`, `GET /api/v1/timelines/tag/:hashtag` | account token | `MastodonBackend.publicTimeline()`; without it `[]` (see [Public and hashtag timelines](#public-and-hashtag-timelines)) |
| `GET /api/v1/tags/:name` | none | `MastodonBackend.hashtag()` for the owner; others get only the name and the address |
| `GET /api/v1/followed_tags` | account token | `MastodonBackend.followedHashtags()`, the latest first, with `Link` cursors that belong to the list; without it `[]` |
| `GET /api/v1/lists`, `GET /api/v1/accounts/:id/lists` | account token | `MastodonBackend.lists.all()`; without it `[]` (see [Lists](#lists)) |
| `GET /api/v1/lists/:id`, `GET /api/v1/lists/:id/accounts`, `GET /api/v1/timelines/list/:id` | account token | `MastodonBackend.lists`: `.get()`, `.members()` and `.timeline()`; `404` for a list that is not there |
| `GET /api/v1/accounts/:id/collections` | none | `MastodonBackend.collections`: `.own()`, or `.of()` for another account with the owner's token; without it none (see [Collections](#collections)) |
| `GET /api/v1/accounts/:id/in_collections` | account token | `MastodonBackend.collections.withOwner()`; `403` for another account |
| `GET /api/v1/collections/:id` | none | `MastodonBackend.collections.get()`: the collection and its accounts, or `404` |
| `GET /api/v1/conversations`, `GET /api/v1/timelines/direct` | account token | `MastodonBackend.conversations`: `.all()` and `.posts()`; without it `[]` (see [Conversations](#conversations)) |
| `GET /api/v1/notifications` | account token | `MastodonBackend.notifications()` |
| `GET /api/v2/notifications` | account token | `MastodonBackend.notificationGroups()`, as `GroupedNotificationsResults`; without it, `.notifications()`, each in a group of its own (see [Grouped notifications](#grouped-notifications)) |
| `GET /api/v2/notifications/:group_key` | account token | `MastodonBackend.notificationGroup()`: one group, in the shape of the list, or `404` |
| `GET /api/v2/notifications/:group_key/accounts` | account token | `MastodonBackend.notificationGroupAccounts()`: everyone who caused the group, the latest first, with `Link` cursors that belong to the list; `404` for a key that names none |
| `GET /api/v2/notifications/unread_count` | account token | `MastodonBackend.unreadNotificationGroups()`, like the v1 one, but for groups; `404` without a backend member |
| `GET /api/v1/notifications/:id` | account token | `MastodonBackend.notification(id)`: one entry of the list, or `404`; `404` without a backend member |
| `GET /api/v1/notifications/unread_count` | account token | `MastodonBackend.unreadNotifications()` from the saved `notifications` marker; `404` without a backend member (see below) |
| `GET /api/v1/statuses/:id` | account token | `MastodonBackend.entry(id)` |
| `GET /api/v1/statuses` | account token | `MastodonBackend.entry(id)` for each `id[]` (at most 20, else `422`); a status that is not held is left out |
| `GET /api/v1/statuses/:id/favourited_by`, `/reblogged_by` | account token | `MastodonBackend.interactedBy()`; `404` for a status that is not held (see [Likes, boosts, pins and muted threads](#likes-boosts-pins-and-muted-threads)) |
| `GET /api/v1/polls/:id` | account token | the poll of `MastodonBackend.entry(id)`; `404` for a status that is not held or has no poll (see [Polls](#polls)) |
| `GET /api/v1/statuses/:id/context` | account token | `MastodonBackend.context(id)`: the held posts above (at most 40) and below (at most 60) in the thread; what is not held is left out |
| `GET /api/v1/profile` | account token | `MastodonBackend.account()`, as a `Profile`; also where the owner cannot edit the profile |
| `GET /api/v1/accounts/:id` | bearer | owner (config) or reversibly-decoded remote id + `MastodonBackend.actorProfile()` (cached profile and counts) |
| `GET /api/v1/accounts/:id/statuses` | account token | owner id → `MastodonBackend.ownStatuses()` (own outbox posts); remote ids → `MastodonBackend.accountStatuses()` (only the posts already held; nothing is fetched); undecodable ids → `404` |
| `GET /api/v1/favourites`, `GET /api/v1/bookmarks` | account token | `MastodonBackend.interactedWith()`: the held posts that the owner liked or bookmarked, the latest first. The `Link` cursors belong to the list, not to the statuses; without a backend member it answers `[]` |
| `GET /api/v1/blocks`, `GET /api/v1/mutes` | account token | `MastodonBackend.hiddenAccounts()`: the accounts that the owner blocked or muted, the latest first, paged like the row above; a mute has `mute_expires_at` |
| `GET /api/v1/domain_blocks` | account token | `MastodonBackend.serverBlocks.list()`: the names of the blocked servers, the latest first; without it `[]` (see [Blocked servers](#blocked-servers)) |
| `GET /api/v1/accounts/:id/followers`, `/following` | bearer | `MastodonBackend.accountFollows()` for the owner's token; `[]` for an app-level one (see [Followers and following](#followers-and-following)) |
| `GET /api/v1/accounts/:id/featured_tags` | bearer | `MastodonBackend.featured.hashtags()` for the owner id; `[]` for a remote account (see [Featured accounts and hashtags](#featured-accounts-and-hashtags)) |
| `GET /api/v1/accounts/:id/endorsements` | none | `MastodonBackend.featured.accounts()` for the owner id; `[]` for a remote account |
| `GET /api/v1/endorsements` | account token | `MastodonBackend.featured.accounts()`, the latest first, with `Link` cursors that belong to the list; `limit=0` gives all of them |
| `GET /api/v1/featured_tags`, `GET /api/v1/featured_tags/suggestions` | account token | `MastodonBackend.featured`: `.hashtags()` and `.suggestedHashtags()`; without it `[]` |
| `GET /api/v1/accounts` | none | the accounts with the given `id[]` (at most 40, else `422`), like `accounts/:id`; without the owner's token, only the owner's account |
| `GET /api/v1/accounts/lookup` | account token | the owner, or the known account with the whole handle `acct` (`MastodonBackend.search()`); else `404`. No other server is asked, as in Mastodon |
| `GET /api/v1/accounts/familiar_followers` | account token | an empty list for each `id[]`: this deployment does not know which followed accounts follow another one |
| `GET /api/v2/search` | account token | `MastodonBackend.search()`; `404` without it (see [Search](#search)) |
| `GET /api/v1/accounts/search` | account token | `MastodonBackend.search()`, accounts alone; `404` without it |
| `GET /api/v1/accounts/relationships` | account token | `MastodonBackend.relationships()` for each decodable `id[]` (at most 80), and a row of `false` for the owner's own id, as in Mastodon; an **exact** route so the id is never misread by the dynamic `accounts/:id` pattern |

The `accounts/:id*` additions come from the 2026-07-23 Ice Cubes client-QA
run (`conformance/mastodon-client-qa.md`): the profile view hard-errors on
a `404` from `accounts/:id/statuses`, and `accounts/relationships` was
being swallowed by the dynamic route. They require a valid bearer but accept
an app-level token, except for what only the owner may see: `relationships`
and `accounts/:id/statuses` (the owner's own posts and a remote account's held
posts can both be followers-only or direct) answer `422` to it.

`accounts/relationships` was `[]` until the 2026-12-23 Ice Cubes run on a
live site: Ice Cubes shows an endless spinner in place of the follow button
when the account it asked for is not in the answer.

`accounts/:id/statuses` applies `tagged` (only posts with that hashtag, and no
boosts, as in Mastodon; an app sends it for a tap on a featured hashtag),
`exclude_replies` (a reply to the author's own
post stays, as in Mastodon, when its parent is held or under the actor's IRI), `exclude_reblogs` and `only_media` before paging.
`pinned=true` gives [the owner's pinned posts](#likes-boosts-pins-and-muted-threads),
all on the first page and without the other filters, and `[]` for a remote account. A remote
account's page leaves out a boost whose post is not held, and a group-relayed
post until its origin confirmed it. On the group's own page, such a post is a
boost by the group.

`GET /api/v1/notifications/unread_count` answers `{ "count": n }`: the entries of
the list that are newer than the `notifications` marker, or all of them when no app
saved one. It applies the same three filters as the list. `limit` is where it
stops: 100 by default and 1000 at most, as in Mastodon, which added the route in
4.3.

Both notification lists apply `types[]`, `exclude_types[]` and `account_id`, and
read on through at most five backend pages to fill a filtered one. The types also
go to the backend, so that a mention is found behind any number of newer likes.
The Mentions list of Ice Cubes is the v1 route with an `exclude_types[]` for each
other type.

List endpoints (all `timelines/*`, `notifications`,
`accounts/:id/statuses`) accept `limit`, `max_id`, `since_id`, `min_id`
(opaque decimal snowflake strings) and
answer an RFC 8288 `Link: rel="next"/"prev"` header built from the
returned page's first/last ids, Mastodon's own pagination convention.

### Grouped notifications

[`GET /api/v2/notifications`](https://docs.joinmastodon.org/methods/grouped_notifications/)
gives the likes of one post as one group, the boosts of one post as one, and the
new followers as one. A mention stands alone, with the key `ungrouped-{id}`.

- **`notifications_count` is the whole group**, on whatever page the app reads. It
  is smaller only when the app itself asks for one account (`account_id`).
- **A group is in the list once**, where its newest notification is. Mastodon can
  show the older part of a group again on a later page. Ice Cubes does not remove
  such a copy, so this list has none. After a refresh with `since_id`, a group that
  got a new notification is there again, in full, and the app replaces the old one.
- `page_min_id` is the oldest notification of the group that is not older than the
  page, as in Mastodon. `sample_account_ids` has the latest 8 accounts at most.
- `grouped_types[]` limits which types have groups. `types[]`, `exclude_types[]`,
  `account_id` and the cursors work as in the v1 list. `limit` is 40 by default and
  80 at most, and it counts groups.
- `expand_accounts=partial_avatars` changes nothing: all accounts are complete.
- `most_recent_notification_id` is a JSON number, as Mastodon sends it (its
  documentation says string), with every digit of the snowflake. Ice Cubes decodes
  nothing else.
- `unread_count` counts the groups that have a notification after the
  `notifications` marker.
- **Each notification has the key of its group (`group_key`)**, in the v1 list, by
  itself and as a live update. Ice Cubes puts a live one in the group of its list
  that has the same key. The key comes from `BackendEntry.groupKey`; without it, it is
  `ungrouped-{id}`, as in Mastodon.
- **A rounded `since_id` or read position covers the id that it comes from.** An app
  in JavaScript cannot hold `most_recent_notification_id` exactly. Phanpy saves the
  rounded number as the read position and sends it as `since_id`. When it is less than
  the real id, the notification that the owner just read would be unread again. So a
  bound with the digits of a rounded number means the largest id that rounds to it.
  The ids that this can add are all in one millisecond.
- From version 4.3.0 on, apps use these routes in place of the v1 list (see
  [Reported version](#reported-version)). The Metrics view of Ice Cubes uses them with
  each version.

[`@dwk/activitypub`](activitypub.md#grouped-notifications) decides what is in one
group.

### Notification policy

The owner decides in an app which notifications the list shows
([Mastodon's documentation](https://docs.joinmastodon.org/methods/notifications/#get-policy)).
The backend decides about each one when it arrives, so a change is for the next ones.

| Field | Is about |
| --- | --- |
| `for_not_following` | accounts that the owner does not follow |
| `for_not_followers` | accounts that do not follow the owner, or for less than 3 days |
| `for_new_accounts` | accounts that are less than 30 days old, when the owner does not follow them |
| `for_private_mentions` | direct mentions by accounts that the owner does not follow, but not an answer to a direct post of the owner |
| `for_limited_accounts` | accounts that a moderator limited. This site has none: the value is kept, and changes nothing |

- **Each is `accept` until the owner changes it**, so an upgrade changes nothing.
  `filter` puts the notification in the request of its account, and `drop` shows it
  nowhere. When more than one field fits, `drop` wins. The reply, like or boost
  itself stays: it is in its thread and in the counts.
- `PATCH` changes the fields that the app sends. Another value than the three is
  `422`, and nothing changes. An unknown field is ignored. **`PUT` does the same**,
  because Ice Cubes sends it, with the whole entity.
- `summary` counts the requests and their notifications, up to 100 for each request
  and 100 requests, as Mastodon does.
- **There is a request for each account with a filtered notification of any type.**
  Mastodon makes one only for a mention. A filtered like or follow would then be
  gone for the owner, with no word about it. `last_status` is the last mention, and
  `null` when there is none.
- Accept shows the notifications of the account, and also each later one, whatever
  the policy says. Dismiss takes them away for good; a later one makes a new request.
- `POST /api/v1/notifications/requests/accept` and `/dismiss` take `id[]`, 100 at
  most, from the body or from the query, where Ice Cubes puts it. An id that names no
  request is no error there, and `404` with the id in the path.
- **The list leaves filtered notifications out**, and so do the unread count and the
  push alerts. `include_filtered=true` shows them. So does `account_id`, because apps
  read the notifications of a request that way. `GET /api/v1/notifications/:id` finds
  them too. The calls for one group do not.

[`@dwk/activitypub`](activitypub.md#notification-policy) keeps the policy.

### Public and hashtag timelines

`GET /api/v1/timelines/public` and `GET /api/v1/timelines/tag/:hashtag` show the
public posts that the actor holds: the owner's own, and those that other servers
sent to it.

- **They are not complete.** A one-person server gets the posts of the accounts
  that the owner follows, and replies and mentions. It does not get all posts of
  the network, and nothing is fetched for these routes. The page of a hashtag on a
  large server has more posts.
- **Only public posts.** An unlisted, followers-only or direct post MUST NOT show,
  not even to the owner. Boosts do not show. The public timeline also leaves out
  replies to other accounts, as Mastodon does; the timeline of a hashtag has them.
- **Only for the owner** (`422` for an app-level token). Mastodon can open them to
  everyone. Here they show which accounts the owner reads, and each post says if
  the owner liked or bookmarked it.
- `local`, `remote`, `only_media`, `limit`, `max_id`, `since_id` and `min_id`
  apply. `local=true` gives only the owner's posts. A hashtag also takes `any[]`,
  `all[]` and `none[]`, four names each at most.
- **`GET /api/v1/tags/:name`** is public, as in Mastodon, also with a `/` at the
  end, which Ice Cubes sends. `following` and `history` are only for the owner's
  token with `read:follows`; others get no `following` and an empty `history`.
  `history` counts the posts in the timeline of the hashtag for each of the last 7
  days (UTC). `id` is the name in lower case, because there is no number for it.
  `url` is `<baseUrl>/tags/<name>`, and this site has no page there.
- **To follow a hashtag brings no more posts.** The app shows it as followed, and
  in its list. It is sent to nobody. A relay or a search on other servers would be
  necessary for more posts.
- A name with a space or a `#` in it is `404`.
- **`GET /api/v1/timelines/link?url=`** has the same posts and the same rules, only
  those with a link to that address, in the text or attached as a `Link`. Mastodon
  answers it only for a link in its trends. Here there are no trends, so each address
  works, and one that no post has gives `[]`. `#` and what comes after it do not count.

### Featured accounts and hashtags

The owner can show [accounts](https://docs.joinmastodon.org/methods/endorsements/) and
[hashtags](https://docs.joinmastodon.org/methods/featured_tags/) on the profile.

- **Both lists are public.** Anyone can read the accounts with
  `GET /api/v1/accounts/:id/endorsements`, and any app the hashtags with
  `GET /api/v1/accounts/:id/featured_tags`. So they MUST have only what the owner
  chose for them, and a request for them MUST NOT make the backend ask another
  server.
- **They show only in an app that is signed in here.** Nothing is sent to other
  servers, so a visitor on another server does not see them. Mastodon sends its
  featured hashtags with
  [`featuredTags`](https://docs.joinmastodon.org/spec/activitypub/#featuredTags).
- **Accounts.** Only an account that the owner follows can be featured, else `422`
  with Mastodon's text; a follow that waits for its `Accept` is not enough. An
  account MUST leave the list when the follow ends. When it moves, its new address
  does not take its place, as in Mastodon: the account alone chooses where it moves,
  and the owner did not choose to show that one. `endorsed` in each `Relationship`
  says if an account is featured.
- `/pin` and `/unpin` under `accounts/:id` are the names from before Mastodon 4.4 for
  `/endorse` and `/unendorse`, and do the same.
- **Hashtags.** At most 10, as in Mastodon and in
  `configuration.accounts.max_featured_tags` (0 when the owner cannot feature any);
  one more is `422`. `POST /api/v1/featured_tags` takes the `name`, with or without
  `#`; a name that is no hashtag is `422`. All spellings of a hashtag are one, and
  one that is featured already is answered as it is. The name stays as the owner gave
  it first. `featuring` in a `Tag` is only for the owner's token, like `following`.
- `statuses_count` and `last_status_at` count the **public** posts of the owner that
  have the hashtag now. Mastodon also counts unlisted ones. At most the last 500 posts
  with the hashtag are read, so the count stops there. The most used hashtag is first.
- `GET /api/v1/featured_tags/suggestions` has at most 10 hashtags that are in more than
  one public post of the last year, without those that are featured.
- For another account both lists are `[]`: only its own server knows them.

### Lists

The owner can put followed accounts in [lists](https://docs.joinmastodon.org/methods/lists/)
and read the posts of each list alone. A list MUST NOT be sent to anyone.

- **Members.** Only an account that the owner follows, or asked to follow, can be
  in a list; the owner cannot. A request adds all of its accounts or none: `404`
  when one is not followed, and `422` when one is in the list already, as in
  Mastodon. A member MUST leave all lists when the follow ends: an unfollow, a
  block or a rejection. When a followed account moves, its new address takes its
  place, and its older posts stay in the list.
- **`GET /api/v1/timelines/list/:id`** has the held posts of the members, with the
  same cursors as the home timeline. Blocked and muted accounts are left out, and
  so are direct posts, as in Mastodon. A member's reply to the owner shows here
  too, and not only in the notifications. The owner's own posts and boosts do not
  show. The home timeline has no boosts either.
- A member that is a group has the posts that it relayed, as boosts by the group.
  A post of another member that came through a group shows as the member's own
  post, after its origin confirmed it.
- **`replies_policy`** selects the replies of the members: to other members
  (`list`, the default), to all followed accounts (`followed`), or `none`. A reply
  to the owner or to the author's own post always shows. The author of the parent
  is known when the parent is held, or when its address is under the actor's IRI,
  as on Mastodon. When the author is not known, the reply does not show, as in
  Mastodon.
- **`exclusive`** takes the posts of the members out of the home timeline. When the
  owner stops following a member, the posts that the list hid MUST NOT appear there.
  They can appear after a new follow.
- At most 50 lists, and 256 characters in a title. A blank title or a
  `replies_policy` that is not known is `422`. In a `PUT`, an absent parameter
  changes nothing.
- The parameters of the writes can be in a form, in JSON or in the query: Ice Cubes
  puts them in the query, with `account_ids[]` for each account.
- `lists/:id/accounts` has 40 accounts by default and 80 at most. `limit=0` gives
  all of them with no `Link`, which Ice Cubes and Tusky ask for.

### Collections

[Collections](https://docs.joinmastodon.org/methods/collections/) are public lists of
accounts that their curator recommends (Mastodon 4.6). Each account must agree first
([how](activitypub.md#collections-of-accounts)).

- **Apps do not show them yet.** They look for `api_versions.mastodon` 10 or higher.
  This package reports a lower version until it has all that the higher one says.
- **A guest** is a request without a token, or with an app-level one. A guest gets the
  owner's collections without the accounts that did not agree yet, and in the list
  only those that are `discoverable`. A guest MUST NOT make this deployment send a
  request, so the collections of another account are an empty list, or `404`.
- **The owner** also gets what is `pending`, the collections of other accounts from
  their servers, and with `in_collections` those that have the owner.
- **Ids.** A collection of the owner has decimal digits, and another one `c_` with its
  address in base64url. The id of an item is the id of its account, which can be in a
  collection only once.
- **Pages** have an `offset`, as in Mastodon, with 40 collections by default and 80 at
  most. `Link` has the next and the previous page.
- **Settings.** `name` is necessary and has at most 40 characters, `description` 100.
  `tag_name` is one hashtag. `language`, `sensitive` and `discoverable` can be absent;
  the last one is then `true`. An absent parameter of a `PATCH` changes nothing. Wrong
  settings are `422`, with an object in `error`, as in Mastodon. `PUT` does the same
  as `PATCH`, because Mastodon's own web app sends it.
- **Limits.** At most 10 collections, with 25 accounts each.
- **To add an account** asks it, and it is `pending` until it answers. One whose policy
  does not permit it is `403`. With `account_ids[]` in a new collection, all of them
  are asked, or nothing is made.
- **`DELETE .../items/:item_id`** takes an account out. **`POST .../revoke`** takes the
  owner out, also of a collection of someone else; for another account it is `403`.
- `description` is never `null`, because Ice Cubes cannot read a collection without
  it. The text of another server is sanitized like a post.
- `feature_approval` in each `Account` says who can put it in a collection. Phanpy
  offers only accounts with `current_user` `automatic` or `manual`.
- **Not there:** the limits in `Instance.configuration` and in the role, the
  notifications `added_to_collection` and `collection_update`, collections in a post
  or in a search, and `collection_ids` in a report.

### Conversations

The owner's direct messages, as
[conversations](https://docs.joinmastodon.org/methods/conversations/). Nothing here
is sent to anyone, and nobody but the owner can read it: an app-level token gets
`422`, because an app gets that with no owner approval.

- **Only direct posts.** A direct post names its readers, and neither the public nor
  a list of followers. It is from the owner, or it names the owner, like the mention
  in the notifications.
- **One conversation** is the direct posts of one thread with the same readers, as
  in Mastodon. A reply with one reader more or less is in another one. `accounts`
  has the author and the readers without the owner, and at most 20 of them.
  Mastodon has only the accounts that the text mentions.
- **`unread`** becomes `true` with each post from another account, and `false` when
  an app marks the conversation as read or the owner writes in it after the last post. A post by a muted
  account or in a muted thread does not change it.
- **To remove a conversation deletes no posts.** They stay in their thread and in
  `timelines/direct`. The next post in the thread makes a new conversation, with a
  new id and without the older posts.
- `last_status` is the latest post that is not deleted, with the text of its last
  edit. An edit does not move the conversation. One without posts is gone.
- The one with the latest post is first, with 20 in a page and 40 at most. The
  `Link` cursors are the ids of the last posts, as in Mastodon, and not those of the
  conversations.
- A blocked account, or one on a blocked server, hides each conversation that it is
  in, until the owner ends the block; Mastodon deletes them. The posts of a muted account do not show, and
  neither does a conversation with muted accounts alone.
- **`GET /api/v1/timelines/direct`** has the same posts one by one. Mastodon removed
  this call in 3.0.0.

### Blocked servers

[`/api/v1/domain_blocks`](https://docs.joinmastodon.org/methods/domain_blocks/)
hides everything from one server (`MastodonBackend.serverBlocks?`;
[how](activitypub.md#blocked-servers)).

- `GET` gives the names as texts, 100 by default and 200 at most. The `Link` cursors
  belong to the list. `POST` and `DELETE` take `domain` from a form, JSON or the
  query, and answer `{}`, also when there is nothing to change.
- `domain` is the name after the last `@` in a handle. It is read as in Mastodon:
  without case, in the `xn--` form, and without a `/` at the end. A blank one, or
  one that is not a name (an address, a handle, a port), is `422`. Only the server
  with that whole name is blocked.
- A block ends the follows in both directions, and a follow after it is `403`. The
  documentation of Mastodon says that the owner's follows stay, but
  [Mastodon ends them](https://github.com/mastodon/mastodon/blob/v4.2.0/app/services/after_block_domain_from_account_service.rb).
- `domain_blocking` is `true` in the `Relationship` of each account of the server.
  `blocking` is only for a block of the account itself. The two are apart: the end of
  one leaves the other.
- The owner's own server is `422`. In Mastodon that block has no effect.
- Notifications from the server are hidden and not deleted, so they show again after
  the block. Mastodon deletes them.

### Followers and following

`accounts/:id/followers` and `/following` give the lists of the owner, and those
of an account on another server when that server gives them to anyone.
Mastodon itself shows only the part of such a list that it knows. A single-owner
server knows almost nothing of it, so the backend asks the other server
([how](activitypub.md#followers-of-other-accounts)).

- The lists are for the owner's token alone. Any app gets an app-level token with
  no approval. It MUST NOT learn whom the owner knows, or make this deployment
  send requests, so it gets `[]`.
- An account that hides its list, or whose server does not answer, gives `[]` and
  no error. The profile can still show a count, because servers give the count
  of a hidden list.
- An account whose profile is not known shows with the name from its address and
  no picture. It opens like any other, and its counts are read then; until then
  they are `0`.
- `limit` is 40 by default and 80 at most. A page can have fewer accounts and
  still a `next` link. The cursors are decimal digits, because Ice Cubes reads
  nothing else in `max_id`.

`GET /api/v1/accounts` is public in Mastodon. Without a token, or with an
app-level one, this one gives the owner's account alone: the cached profile of
another account would show that the owner has a tie to it. For the same reason,
`accounts/:id` gives an app-level token a remote account without its profile.

### Likes, boosts, pins and muted threads

- **Who liked and boosted** (`favourited_by`, `reblogged_by`). The lists have the
  accounts whose activity the backend holds, and the owner. For a post of the
  owner that is everyone whose server told this one. For a post of someone else it
  is only a part, as on a small Mastodon server: nothing is fetched. An account is
  in a list once, also when it sent more than one reaction, so a list can be
  shorter than the count. `limit` is 40 by default and 80 at most, and the cursors
  belong to the list.
- They are for the owner alone, as the status itself is. Mastodon shows them to
  everyone for a public post.
- **Pins** (`MastodonBackend.setPinned?`, `.pinnedStatuses?`). The owner can pin 5
  of their own posts, as in Mastodon (`max_pinned_statuses`). Everyone can see a pin,
  because other servers show it on the profile
  ([how](activitypub.md#pinned-posts)). So a post that is not `public` or
  `unlisted` MUST be refused with `422`, and so are a boost, a post of someone else
  and a sixth one. Mastodon also permits a followers-only post. A second press
  is no error. `pinned` is in a `Status` only when the owner can pin it.
- The pinned posts of a remote account are not known, so that list is empty.
- **A muted thread** (`MastodonBackend.setThreadMuted?`) gives no notifications and
  no push: not for a reply, a mention, a like or a boost of a post in it. As in
  Mastodon, what came before the mute stays in the list, and what came during it
  does not come back afterwards. The posts still show in the timeline and in the
  thread. `muted` is `true` in each `Status` of the thread. It MUST NOT be sent to
  anyone. A thread is known as far as its posts are held
  ([details](activitypub.md#muted-threads)).

### Polls

A post has a poll when its AS2 object is a
[`Question`](https://docs.joinmastodon.org/spec/activitypub/#Question) with options
in `oneOf` or `anyOf`. Without options, it is a post and `poll` is `null`.

- **`Status.poll`** and `GET /api/v1/polls/:id` give the
  [`Poll`](https://docs.joinmastodon.org/entities/Poll/). A post has at most one
  poll, so the `id` of the poll is that of the post. `expires_at` comes from
  `closed`, or else from `endTime`, and `voters_count` from `votersCount`; each one
  is `null` when the author's server does not give it. `votes_count` of an option is
  `null` while the author hides the results. `voted` is `true` for the owner's own
  poll, as in Mastodon, so that no app offers to vote in it.
- **`POST /api/v1/polls/:id/votes`** takes `choices[]`, the positions of the options
  from 0, from the body or the query: Ice Cubes sends them in the query. It answers
  the poll with the vote in it.
  - It is `422`, with the reason in Mastodon's words, for a poll that ended, an
    option that is not there, the owner's own poll and a second vote. In a poll with
    `multiple`, a later vote for one more option is permitted, and for the same
    option it is refused.
  - Only the author of the poll can learn of the vote
    ([how](activitypub.md#polls)).
- **`POST /api/v1/statuses`** takes `poll`, from JSON or a form: `options`,
  `expires_in` (seconds), `multiple` and `hide_totals`. The limits are Mastodon's, and
  `Instance` tells them to apps: 2 to 4 different options of at most 50 characters
  each, and an end after 5 minutes to 1 month. The post needs a text, and cannot also
  have a picture. A request that does not follow this is `422`. An empty `poll` is no
  poll.
- **An edit does not change the poll.** Mastodon deletes the poll when the edit leaves
  it out, and Ice Cubes always leaves it out, so here no `poll` means that it stays. A
  `poll` with the same options is accepted, and its `expires_in` is ignored: an app
  sends the time that is left, or its default. Different options are `422`, and so
  are a poll for a post without one, and a picture.
- `statuses/:id/history` gives the options of each version. A
  [filter](#filters) also finds a word in an option.
- The results are those that the author's server sent last. Mastodon asks that server
  again when a user opens a poll. This package does not.
- There is no notification of the type `poll` when a poll ends.

### Quotes

A quote shows the post of someone else in a post, when its author permits that
([how](activitypub.md#quotes);
[Mastodon's documentation](https://docs.joinmastodon.org/entities/Quote/)).

| Endpoint | Scope | Answer |
| --- | --- | --- |
| `GET /api/v1/statuses/:id/quotes` | `read:statuses` | the held posts that quote this one, with permission, the latest first, in pages (20, at most 40) with a `Link` |
| `PUT /api/v1/statuses/:id/interaction_policy` | `write:statuses` | the owner's `Status` with the new `quote_approval_policy` |
| `POST /api/v1/statuses/:id/quotes/:quoting_status_id/revoke` | `write:statuses` | the other `Status`. It does not show the owner's post any more |

- **`quote_approval_policy`** is `public`, `followers` or `nobody`, in the last call but
  one, in a new post and in an edit. Any other value is `422`. Without a value it is
  `public`, as in Mastodon, and an edit keeps the policy. A `private` or `direct` post
  is always `nobody`. The policy of a post that came from the site can change too. A
  new policy does not end the quotes that are there.
- **`quoted_status_id`** can come with a text, with pictures, with a poll, or alone. The
  post keeps its visibility, with one exception from Mastodon: a quote of the owner's own
  `private` post is `private` too. It is refused with Mastodon's words:
  - `404` for a post that is not held, and for one that the owner cannot quote: its
    author does not permit it, or it is `private` or `direct`.
  - `422` for a `direct` post that does not mention the quoted author.
- An edit cannot change what a post quotes: another `quoted_status_id` is `422`. Without
  one, the quote stays.
- **Take back a quote:** `404` when the post does not quote the owner's post now, and
  `422` when the other server does not know permissions, or when the quote is the owner's
  own. Nothing can bring the quote back.
- **`Status.quote`** has a [`state`](https://docs.joinmastodon.org/entities/Quote/#state).
  Only with `accepted` does `quoted_status` have the post; in Mastodon it is also there
  for an account that the user blocked or muted. The states here are `accepted`,
  `pending`, `rejected`, `revoked`, `deleted`, `blocked_account`, `blocked_domain` and
  `muted_account`.
- **`Status.quote_approval`** says who can quote the post, and in `current_user` whether
  the owner can: `automatic`, `manual`, `denied`, or `unknown` when the author's server
  names no policy. With `unknown` the author may never answer, and the quote stays
  `pending`. **`quotes_count`** counts the held quotes.
- A `ScheduledStatus` has both fields in `params`.
- A backend without `setQuotePolicy`, `quotes` or `revokeQuote` answers `404` for that
  call.

### Reports

`POST /api/v1/reports` [reports](https://docs.joinmastodon.org/methods/reports/) an
account, and posts of it, and answers a `Report`. This server has no moderators, so
only the moderators of the other server can act on a report.

- With `forward`, the report MUST go to the server of the account, and to no other.
  Without it, the backend keeps the report, and nothing MUST be sent. `forward` is
  `false` when it is absent, as in Mastodon. No call reads a report again, so the
  backend SHOULD delete it after some time.
- **It is not anonymous.** Mastodon signs a forwarded report with an account of the
  server, and apps such as Tusky and Elk call the copy "anonymized". A one-person
  server has only the owner's account, so the other moderators see who reports.
- They get the comment and the addresses of the account and the posts. As in
  Mastodon, they do not get the `category`.
- Each of `status_ids` MUST be a held post of the account, or a post that the
  account relayed as a group; else the answer is `404` and nothing is kept or sent.
  At most 40 posts, and 1000 characters in the comment.
- `rule_ids` are ids of the [rules of this site](#server-information). As in Mastodon,
  they make the `category` `violation`, and that category without a rule, or with one
  that is not there, is `422`. The other moderators do not get the rules, so the owner
  says in the comment what is wrong. `forward_to_domains`, which only Mastodon's
  own web page sends, is ignored.
- The parameters can be in a form, in JSON or in the query: Ice Cubes puts them in
  the query. It sends no `forward`, so its reports are only kept.
- The owner's own account is `403`, and an id that names no remote account is `404`.

### Search

`GET /api/v2/search` answers `{accounts, statuses, hashtags}` from what this
deployment knows. It is not a search of the network: a single-owner server has
no index of it.

- **Accounts:** the owner (first in the list), and what the backend finds among
  the followed accounts, the followers and the cached profiles.
- **One lookup:** with `resolve=true`, on the first page and without
  `following`, a full handle (`@name@host`) or an `https:` address that names no
  known account is looked up on its own server.
- **Statuses:** the held posts, newest first, that contain every word, or the
  one at an address. A post that is not held is not fetched.
- **Hashtags:** always `[]`: search does not look for them. A `#tag` query finds
  the held posts that contain it.
- `type`, `limit` (20, at most 40), `offset` (only with `type`), `following` and
  `account_id` apply. `min_id`, `max_id` and `exclude_unreviewed` do not.

Both search routes MUST refuse an app-level token (`422`), which any app gets
with no owner approval. A held post can be followers-only or direct, and a
lookup sends a request to a server that the query names. Mastodon's own
`/api/v2/search` is partly public; this one is not.

Without `MastodonBackend.search` the routes answer `404`, not an empty result,
which would say that nothing was found.

## The `MastodonBackend` seam, in practice

`@dwk/activitypub`'s `createActivitypubMastodonApi`
(`packages/activitypub/src/mastodon-api.ts`) is the only implementation:
it builds a synthetic internal `Request` to the owning actor's Durable
Object (`__stats`, `__client/timeline` — with `source=1` for the optional
`ownStatuses()` method, which skips the inbox scan and pages only owner
outbox posts — `__client/notifications`,
`__client/entry`, `__client/streams`, which answers `101` with the WebSocket —
carrying `INTERNAL_HEADERS.config` +
`INTERNAL_HEADERS.internal`) rather than holding an in-DO closure —
the `mcp-tools.ts`/`syndication.ts` internal-fetch pattern, not
`createSolidPodWebdav`'s. `@dwk/mastodon-api` itself never computes a
DO row's `received_at`/`seq`; it only ever handles the opaque decimal
snowflake strings the seam's `maxId`/`sinceId`/`minId`/`id` params
already specify.

## Snowflake ID scheme

Mastodon-shaped, decimal-string ids for phase-2 inbox-derived entries:
`(receivedAtMs << 16) | (source << 15) | (seq & 0x7FFF)`. `source` is
reserved and always `0` in v1 (inbox rows only); phase 3 reserves `1` for
outbox-derived rows without changing already-minted ids.

This encoding is **lossy on `seq`**: only its low 15 bits survive, so a
naive decode-and-compare against the DO's `inbox.seq` column silently
targets the wrong row once a table exceeds 32768 entries. The resolution
(`@dwk/activitypub`'s adapter, not this package) is to bound and locate
rows by `received_at` — preserved exactly by the encoding, only ever
shifted, never masked — with the decoded `seq` low bits used solely as a
same-millisecond tiebreak, never as a bare recovered bound. See
`docs/superpowers/specs/2026-07-21-mastodon-phase2-implementation-notes.md`
for the full cursor contract (`max_received_at`/`since_received_at`/
`min_received_at` + `tie_seq` on the internal DO routes).

## Entity fields emitted (phase 2)

- **`Status`** (from a `Create`/`Announce` inbox row): `id` (snowflake),
  `created_at` (AS2 `published`, in UTC with milliseconds; the received time
  when it is missing or invalid), `in_reply_to_id: null`, `in_reply_to_account_id: null`
  (reply-threading to a local snowflake is a known v1 gap — see below),
  `sensitive`, `spoiler_text`, `visibility`
  (from `to`/`cc`: the public collection in `to` is `public`, in `cc` is
  `unlisted`; else a followers collection is `private`, and anything else is
  `direct`), `language: null`,
  `uri` (the embedded object's `id`, then the activity's `id`, which a
  bare-IRI boost needs, then the entry id) and `url` (the same in serialized form,
  or `null` when that is not an http(s) URL),
  `replies_count`/`reblogs_count`/`favourites_count: 0`, `content`
  (sanitized HTML — see below), `reblog` (non-null only for a
  `relayed_by` row — FEP-1b12 group-relay provenance, wrapped as a boost
  attributed to the relaying group's account), `account` (best-effort
  remote `Account`, see below), `media_attachments` (only attachments with
  an absolute http(s) `url`; never an empty one; the `type` of an AS2
  `Document` comes from its `mediaType`; `meta` has the size and the focus that
  the attachment gives; an uploaded picture has its real `id`), `mentions` (from the
  `Mention` tags), `tags` (from the `Hashtag` tags: `name` without `#`, and
  `url`, which is the `href` when it is an http(s) URL. A tag without an `href`,
  as in the owner's own posts, gets `<baseUrl>/tags/<name>`, because apps need
  an address; this site has no page there. A tag with a different shape is left
  out. An app that opens a hashtag asks for its
  [timeline](#public-and-hashtag-timelines)), `emojis: []`, `card: null`,
  `poll` (see [Polls](#polls)),
  `edited_at` (AS2 `updated`, when it is later than `published`),
  `filtered` (see [Filters](#filters)), and `quote` (Mastodon 4.5's `Quote`; see
  below).
- **`quote`**: `null` unless the post quotes another post (`BackendEntry.quote`,
  hydrated like a bare-IRI boost). The quoted post is recognized from FEP-044f
  `quote`, Pleroma/Akkoma `quoteUrl`, Fedibird `quoteUri`, Misskey
  `_misskey_quote`, or a FEP-e232 object link with the Misskey quote `rel`. It renders as `{ state, quoted_status }` (see
  [Quotes](#quotes)), where the nested `Status` carries `quote: null` (no nesting beyond
  one level). A permitted quote of a post that is not held stays `null`; the quoting
  post's own fallback link (usually `RE: <url>` in `content`) still shows.
- **`Notification`**: each has the `group_key` of its
  [group](#grouped-notifications). `Like` → `favourite` (as is a Pleroma/Akkoma
  `EmojiReact`: Mastodon has no reaction notification type, so the emoji is
  not shown), `Announce` of the owner's own post → `reblog` (the backend leaves
  out a followed account's boost of someone else's post). Both have the owner's
  post as `status`, from the copy that the backend holds
  (`BackendEntry.boost`); it is `null` when that is gone. A
  `Create` whose `inReplyTo` targets this instance, or that has a `Mention` tag
  for the owner → `mention` (with the full mapped `Status` attached). Any other
  `Create` with a permitted quote of the owner's post → `quote`, also with its `Status`.
  An edit gives no notification. `@dwk/activitypub` also keeps a tagged post that is not
  a reply in the home timeline, when the owner follows its author; `Follow` (or its FEP-1b12 `Group`
  membership synonym `Join`) → `follow` — `@dwk/activitypub`'s `#onFollow`
  stores the activity in `inbox` for each *new* follower, so a re-Follow
  from an existing follower is not a fresh notification; any other row maps
  to `null` and is omitted from the page.
- **Remote `Account`** (embedded in `Status.account` /
  `Notification.account`): synthesized purely from the actor IRI, no
  backend call and no outbound fetch (`spec/mastodon-client-api.md`:
  "no enumeration"). `id` is `r_<base64url(actorIri)>` — reversible, so
  `GET /api/v1/accounts/:id` can resolve it back to the IRI and re-derive
  the same best-effort entity. `username`/`acct` come from the IRI's last path
  segment and host; `discoverable: false`, `indexable: false`, `hide_collections: null`. The cached actor document
  (`BackendActorProfile`, phase 3's hydration cache) then gives the display
  name, avatar, header, bio, `created_at` (AS2 `published`), `locked`, `bot`,
  `group` and `fields` (`PropertyValue` attachments, sanitized,
  `verified_at: null`), and the counts are the `totalItems` of the actor's
  `followers`, `following` and `outbox` collections. A count that is not known
  yet is `0`. `feature_approval` is empty, with `current_user` `missing`, when the
  document says nothing about it. Without a `published`, `created_at` is when the backend first saw
  the account (`firstSeenAt`), as in Mastodon: `@dwk/activitypub` gives the
  earliest follow, received activity or read of the actor document. For an
  account that the backend never saw, it is the current time.

## Read-time HTML sanitization

Inbound status `content` is attacker-controlled remote-server AS2 JSON, so
`sanitize.ts`'s `sanitizeStatusHtml` runs a small allowlist sanitizer
(`p`, `br`, `a`, `span`, `b`, `strong`, `i`, `em`, `ul`, `ol`, `li`; a
short per-tag attribute allowlist; `href`/`src` reject non-http(s)
schemes) before any content reaches a client. It is **fail-safe by
construction**: every `<` the scanner finds is either fully consumed as
part of a tag matching the recognized grammar, or HTML-escaped — there is
no third path where an unrecognized or malformed tag-shaped span is
passed through as live markup. Unusual markup degrading to escaped plain
text is correct behavior, not a bug.

## Known gaps (phase 2)

- **Bare-IRI `Announce` / `in_reply_to_id` resolution is local-only.** Both
  reply-threading and bare-IRI boost hydration are resolved at read time
  against posts the actor DO already holds (its owner outbox, then its
  inbox) via `#resolveLocalObject` — pure SQL, never an outbound fetch. A
  reply to a locally-held post carries that post's snowflake
  (`in_reply_to_id`) and its author (`in_reply_to_account_id`); a bare-IRI
  boost of a locally-held post renders its reblog with the real content and
  author. A target the DO does **not** hold still degrades to `null`
  (reply), a content-less reblog (boost), or `quote: null` (quote) —
  dereferencing and caching a remote boosted/replied-to/quoted object is the
  remaining increment, the same network-fetch shape as actor-profile
  hydration.

## Phase 3 (implemented; manual QA pending)

Tracked in [#350](https://github.com/davidwkeith/workers/issues/350),
implements actor-profile hydration (real display name/avatar/bio for remote
accounts, refreshed by the actor DO's alarm and never in a client request),
merges the owner's own `outbox` posts into the home timeline (additive, via
the snowflake's reserved source bit), and derives reply/favourite/reblog
counters from stored inbox activity. The Pixelfed and Tusky runs remain the
acceptance gate in `conformance/mastodon-client-qa.md`; record/fix client
quirks there before marking the conformance suite passing.

Reply-threading and bare-IRI boost hydration are implemented for
locally-held targets (see Known gaps above); only the remote-dereference
case remains. Follow notifications are implemented — `@dwk/activitypub`
stores each new follower's `Follow`/`Join` in the inbox and the
notifications read maps it to `type: "follow"`.

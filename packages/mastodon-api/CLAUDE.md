# @dwk/mastodon-api

Mastodon-compatible client API subset (read-only browsing by default, with an
opt-in owner-scoped write surface) for real clients.

## What this is

Endpoint package implementing enough of the Mastodon client API for
off-the-shelf fediverse apps (Pixelfed's app, Tusky, Elk) to log in and browse
this deployment's single owner account: app registration, the Mastodon app
OAuth flow, instance documents, `verify_credentials`, markers, and a
data-driven stub roster. Phase 2 (#349) adds timelines/notifications through
the `MastodonBackend` seam, implemented by `@dwk/activitypub`'s
`createActivitypubMastodonApi` adapter. With `config.allowWrites` enabled, the
owner can also post, reply and delete, like, boost and bookmark, follow and
unfollow accounts, and manage pending follow requests (authorize/reject) — see
"Key constraints" below.

## Spec

`spec/packages/mastodon-api.md` — authoritative requirements. Design doc:
`spec/mastodon-client-api.md` (#327).

## Schema check

A new route needs a sample in `scripts/mastodon-schema/samples.mjs`, and its line
removed from `conformance/mastodon-client-api/calls.json`; else CI fails. Run
`pnpm build && pnpm mastodon-schema:check`. See
`conformance/mastodon-client-api/README.md`.

## Key constraints

- **Read-only by default; opt-in owner-scoped write surface.** With
  `config.allowWrites` absent/`false`, every write route answers `404` and
  the bearer-token exception stays strictly read-only. When enabled, a
  `write`-scoped, owner-bound bearer may post, now or later, reply, edit and
  delete (`POST /api/v1/statuses`, `PUT`/`DELETE /api/v1/statuses/:id`; never a
  post that came from the site), like,
  boost and bookmark (`POST /api/v1/statuses/:id/favourite`/`reblog`/`bookmark`
  and their undos), pin a post and mute a thread
  (`POST /api/v1/statuses/:id/pin`/`mute` and their undos), block and mute
  (`POST /api/v1/accounts/:id/block`/`mute` and their undos), block a server
  (`POST`/`DELETE /api/v1/domain_blocks`), change the
  notification policy and answer its requests
  (`PATCH /api/v2/notifications/policy`,
  `POST /api/v1/notifications/requests/:id/accept`/`dismiss`),
  dismiss notifications (`POST /api/v1/notifications/:id/dismiss`
  and `/clear`, `POST /api/v2/notifications/:group_key/dismiss`),
  follow and unfollow (`POST /api/v1/accounts/:id/follow`/`unfollow`), show accounts
  and hashtags on the profile (`featured.ts`), and
  manage pending follow requests
  (`POST /api/v1/follow_requests/:id/authorize`/`reject`). See
  `spec/packages/mastodon-api.md` § Write surface.
- **Only the owner's token may ask another server.** Any app gets an app-level
  token with no approval. The search and `follows.ts` (the lists of followers)
  can make the backend send requests, so they check for the owner first.
- **Profile edits have their own opt-in.** `PATCH
/api/v1/accounts/update_credentials` exists only when the backend has
  `updateProfile`, not with `allowWrites`. `source` must hold the owner's real
  text (Markdown bio, plain fields): a client sends all of it back on a save, so
  an empty `source.fields` deletes the `rel="me"` links. The calls under
  `/api/v1/profile` go through the same `changeProfile` (`accounts-update.ts`):
  never give one of them a store of its own.
- **Pictures are optional and cleaned.** The media routes exist only with
  `allowWrites` and the `MEDIA` bucket (shared with `@dwk/micropub`). `images.ts`
  keeps a list of permitted file parts: add a part there only when a viewer needs
  it, never to be complete. The D1 row in `mastodon_media` decides whether a file
  exists; claim it before a post or profile uses it.
- **Opaque hashed bearer tokens.** 256-bit random, SHA-256-hashed at rest in
  D1, plain `Bearer` — the repo's documented exception to DPoP-everywhere.
  These tokens are accepted only by this package's routes; every DPoP-bound
  surface rejects them structurally.
- **Scopes echoed, never narrowed.** Real clients treat a narrowed grant as an
  error. Each route checks its scope instead: a read route starts with
  `refuseUnlessOwner` or `refuseUnlessToken` (`authorize.ts`), with the scope from
  Mastodon's documentation, and needs a row in `authorize.test.ts` and in the
  spec's Scopes table. Without `allowWrites`, the write routes don't exist (404).
- **Web Push (`webPush`).** `push.ts` has the routes, `web-push.ts` the
  encryption, `push-send.ts` the message and its delivery; the backend decides
  when. Put nothing readable in a request to a push service. The access token goes
  to D1 only through `sealToken`. A field added to the message can break Ice
  Cubes, which decodes all or nothing: see `pushMessage` before you change it.
  Tests use the fake push service in `test/push-app.ts` at the root, never a real
  one, and make a new key for each run: no key goes into the repository.
- **Live updates (`streaming.ts`).** This package never holds a socket: the backend
  does, through `streams`. A connection record holds the hash of the token, never the
  token. `sendStreamEvent` must read each token again before it sends. Do not take a
  token from the query: an address goes into logs.
- **Scheduled posts (`scheduled-statuses.ts`).** A new one comes from
  `handleCreateStatus`, so that all checks of a post apply. A field that a post gets
  must also come back in `params`, or it is lost when the owner changes the post in
  an app. Do not check the 5 minutes here: a repeat of a request can be late, and
  only the backend knows that it is one.
- **Lists (`lists.ts`).** Read each parameter of a write from the body and from the
  query: Ice Cubes sends no body. The backend decides who can be in a list.
- **Collections (`collections.ts`) are public, and a guest starts no request.** Only
  `reader()` decides who is the owner there. Give `own()` and `get()` what it says, and
  call `of()` for the owner alone. Never confuse them with `lists.ts`, which is private.
- **Featured accounts and hashtags (`featured.ts`) are public.** Never answer there with
  something that the owner did not choose to show, and never let a read of them make the
  backend ask another server.
- **Reports (`reports.ts`).** Send nothing when `forward` is absent, also if an app
  has no switch for it: a report names the owner to the other server.
- **Conversations (`conversations.ts`) are private.** Each route starts with
  `refuseUnlessOwner`: an app-level token must never get a direct post.
- **Public and hashtag timelines are for the owner alone**, unlike Mastodon's:
  they show whom the owner reads. The backend decides what is public; never add a
  post there that it did not give. `GET /api/v1/tags/:name` is public, so it must
  say nothing about the owner without their token.
- **Polls (`poll.ts`, `polls.ts`).** `readPoll` is the one reader of an AS2 `Question`;
  `@dwk/activitypub` uses it too. Every field can be a stranger's. An edit keeps the
  poll when the request has none, because Ice Cubes never sends it: do not follow
  Mastodon there, or an edit of the text deletes the votes.
- **Quotes (`quotes.ts`).** Only `accepted` has the quoted post in the answer: in any
  other state its author did not permit it, or the owner hides them. The link in a
  `quote-inline` paragraph keeps its class only when the status has a `quote`, because
  apps hide that paragraph.
- **Filters only mark a post.** `filter-match.ts` fills `Status.filtered`, and the
  app hides the post. Each route that answers with a post gives
  `await statusFilters(ctx)` to `statusEntity`; a route that forgets it shows what
  the owner does not want to see. Never add an action that apps for the reported
  version do not know: Ice Cubes drops the whole page.
- **D1 for auth state** (`AUTH_DB`, shared binding name, `mastodon_`-prefixed
  tables) — never KV. Codes are single-use via conditional UPDATE.
- **No login UI.** Owner authentication/consent is the config-injected
  `approveAuthorization` hook (the IndieAuth pattern).
- **Server information is public.** `instance.ts`, `stubs.ts` and the directory
  answer everyone. Never fill `instance/peers` or `instance/domain_blocks`, and
  never count a post in `instance/activity` that is not public: they would show whom
  the owner knows or avoids.
- **Mastodon error shape** (`{"error": "..."}`) everywhere under `/api/`.

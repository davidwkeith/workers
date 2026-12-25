# Mastodon-compatible client API (`@dwk/mastodon-api`)

**Status: v1 is implemented**
([#327](https://github.com/davidwkeith/workers/issues/327), phases 1–3), **and
the package grows to [full support](#full-support)** (decided on 2026-12-24,
[#676](https://github.com/davidwkeith/workers/issues/676)). This document has the
design and the decisions;
[`spec/packages/mastodon-api.md`](packages/mastodon-api.md) has the behavior of
the package as it is now. This document extends
[`spec/packages/activitypub.md`](packages/activitypub.md) and
coexists with [`spec/fediverse-interop.md`](fediverse-interop.md); both stay
authoritative for everything they already cover.

## Motivation

Surfaced during the Pixelfed manual conformance run
([`conformance/pixelfed-qa.md`](../conformance/pixelfed-qa.md), step 4): after
a real Pixelfed account liked and replied to a post, there was **no way to
confirm those activities landed** — the S2S `/inbox` route is write-only by
design, and the only read path is `@dwk/mcp`'s agent-facing
`activitypub_list_inbox` (not mounted on the conformance target). More
broadly: a site owner today cannot **log in with the Pixelfed, Tusky, or any
Mastodon-API-compatible client app and see their own feed and notifications**
— the ordinary experience of running a fediverse account.

The goal of v1 was deliberately small: **read-only browsing through
off-the-shelf clients**. App login, notifications, home timeline. The goal now is
[full support](#full-support): the owner does with an app what a Mastodon user
does with it, as far as that has a use on a one-person server. The default stays
read-only, and a deployment opts in to writes, profile edits and Web Push (see
[packages/mastodon-api.md](packages/mastodon-api.md)).

### Relationship to the fediverse-interop non-goal

`spec/fediverse-interop.md` lists *platform client APIs* as a non-goal, and
that remains true **for `@dwk/activitypub`**: the federation package never
grows Mastodon REST vocabulary, and federation behavior is unchanged by this
design. What changes is the composition: a *separate, optional* package
serves the client API by reading the same per-actor Durable Object through
the internal seam `@dwk/activitypub` already exposes to its MCP tools. The
non-goal was about keeping platform API maintenance out of the federation
core — confinement — not about forbidding the capability from the composed
Worker.

## Full support

The owner decided these four points on 2026-12-24. Each later change to
`@dwk/mastodon-api` follows them.

1. **What "full" means.** The
   [published schema](https://github.com/abraham/mastodon-openapi) has 210 calls.
   Each one MUST work, give a true fixed answer, or be in the
   [list of calls that are left out](#calls-that-are-left-out) with the reason. A
   fixed answer is true when a one-person server has nothing else to say, as for
   trends.
   [`calls.json`](../conformance/mastodon-client-api/calls.json) has the state of
   each call that does not work, and CI compares it with the package.
2. **Live updates and push are goals.** Web Push is there
   ([#685](https://github.com/davidwkeith/workers/issues/685)). Live updates come
   through the WebSocket address
   ([#686](https://github.com/davidwkeith/workers/issues/686), see
   [the package spec](packages/mastodon-api.md#live-updates)).
3. **Reported version.** The package reports `4.3.0`
   ([#698](https://github.com/davidwkeith/workers/issues/698)). It was `4.2.0` until
   the notification calls were complete
   ([#696](https://github.com/davidwkeith/workers/issues/696) and
   [#697](https://github.com/davidwkeith/workers/issues/697)). Apps read the version
   and then send more requests, so a version that is too high causes new errors.
   Before it goes up again, read
   [what the apps do with it](packages/mastodon-api.md#reported-version).
4. **Where a post from an app lives.** It exists only in the ActivityPub outbox,
   not in the content of the site. An app MUST NOT change or delete a post that
   came from the site: the site has the original, and the two copies would become
   different. The outbox records which posts came from an app
   ([Mastodon client API: writes](./packages/activitypub.md)).

### Calls that are left out

These 28 calls answer `404` from this package. The apps that we examined are Ice
Cubes, Tusky, Phanpy and Elk.

| Calls | Number | Reason |
| --- | --- | --- |
| [Live updates by HTTP stream](https://docs.joinmastodon.org/methods/streaming/): `GET /api/v1/streaming/*`, but not `/health` | 9 | The apps that we examined use the WebSocket address. An open HTTP stream also keeps the Durable Object in memory. |
| [Annual reports](https://docs.joinmastodon.org/methods/annual_reports/): `/api/v1/annual_reports*` | 5 | A yearly summary of activity has little use on a one-person server. |
| [Announcements](https://docs.joinmastodon.org/methods/announcements/): dismiss, and add or remove a reaction | 3 | The server has no announcements. |
| [Terms of service](https://docs.joinmastodon.org/methods/instance/): `GET /api/v1/instance/terms_of_service`, also with a date | 2 | Mastodon also answers `404` when a server has no terms. |
| Sign-up: `POST /api/v1/accounts` and `POST /api/v1/emails/confirmations` | 2 | A one-person server has no sign-up. |
| `GET /health` and `GET /api/oembed` | 2 | No app that we examined uses them. |
| `GET /.well-known/oauth-authorization-server` | 1 | `@dwk/indieauth` owns this address. |
| `POST /api/v1/statuses/:id/translate` | 1 | It needs an external service. It can come later as an option. |
| `GET /api/v1/accounts/:id/identity_proofs` | 1 | Since 3.5, Mastodon always gives an empty list. |
| `GET /api/v1_alpha/async_refreshes/:id` | 1 | It reports on jobs that this server does not have. |
| `DELETE /api/v1/suggestions/:account_id` | 1 | The list of suggestions is always empty. |

The [admin calls](https://docs.joinmastodon.org/methods/admin/) are not in the
schema. They stay out too, because they manage many accounts.

## Decision 1 — packaging: a new endpoint package plus an adapter in `@dwk/activitypub`

Issue #327's first open question (inside `@dwk/activitypub` vs a separate
package) is resolved by the two precedents this repo already has:

- `@dwk/webdav` ships the pure WebDAV protocol core over an injected
  `WebdavBackend` seam; `@dwk/solid-pod` — the DO owner — exports
  `createSolidPodWebdav`, the composed adapter.
- `@dwk/mcp` ships the protocol core and `ToolDefinition` types;
  `@dwk/activitypub` — the DO owner — exports `createActivitypubMcpTools`.

The same shape applies here:

- **`@dwk/mastodon-api`** (new endpoint package, named for the de-facto
  standard it implements — the
  [Mastodon client API](https://docs.joinmastodon.org/client/intro/)):
  - the Mastodon **entity model and serializers** (`Account`, `Status`,
    `Notification`, `Instance`, `MediaAttachment`, …) as pure functions from
    plain-data inputs;
  - the **route/verb router** `createMastodonApi(config)` for `/api/v1/*`,
    `/api/v2/instance`, and `/oauth/*`, driven over an injected
    **`MastodonBackend`** seam (profile + counts, timeline page,
    notifications page) — no Durable Object knowledge;
  - the **app OAuth flow** (`/api/v1/apps`, authorize, token, revoke) over
    `@dwk/oauth` primitives, with its own D1-backed app/token/code store
    (Cloudflare specifics are allowed in endpoint packages);
  - the AS2 → Mastodon-entity **mapping** (plain JSON in, entities out) and
    the read-time HTML sanitizer.
- **`@dwk/activitypub`** gains one export, `createActivitypubMastodonApi`
  (mirroring `createSolidPodWebdav`): it instantiates `createMastodonApi`
  with an in-package backend adapter that reaches the `ActivityPubObject` DO
  through the existing internal seam (`forwardedConfig` + the
  internal-header-gated `__`-routes — the exact mechanism
  `createActivitypubMcpTools` and `createCommunitySyndicationTargets` use).
  Dependency direction is `@dwk/activitypub → @dwk/mastodon-api`
  (`workspace:*`), same as `@dwk/solid-pod → @dwk/webdav`. Tree-shaking keeps
  the client API out of composed Workers that don't mount it.

Why not a `client-api.ts` module inside `@dwk/activitypub`:

- **Confinement.** Mastodon REST response shapes, snowflake IDs, and OAuth
  app plumbing have nothing to do with federation; keeping them out of the
  federation package is the composition contract's spirit applied here.
- **Bindings.** The client API needs a D1 database for apps/tokens/codes.
  Folding it in would put that binding (and the `@dwk/oauth` dependency) on
  every `@dwk/activitypub` deployment's `Env` fragment, mounted or not.
- **Composability.** A separate catalog worker means the owner toggles
  "Fediverse client login" independently of "be a fediverse actor", and the
  package versions/conformance-gates independently.

Why not fully standalone (no `@dwk/activitypub` involvement): the data lives
in the actor DO, and only `@dwk/activitypub` may know its internal routes and
header contract. The backend seam keeps that knowledge where it belongs while
the protocol core stays testable without it.

### The `MastodonBackend` seam

Plain-data, promise-returning, defined in `@dwk/mastodon-api`:

```ts
interface MastodonBackend {
  /** Actor profile + live counts (followers/following/statuses). */
  account(): Promise<BackendAccount>;
  /** Newest-first page of timeline entries (Create/Announce rows). */
  timeline(query: BackendPageQuery): Promise<BackendPage<BackendEntry>>;
  /** Newest-first page of notification entries (Follow/Like/Announce/mention rows). */
  notifications(query: BackendPageQuery): Promise<BackendPage<BackendEntry>>;
  /** Single stored entry by snowflake id (statuses/:id, notification targets). */
  entry(id: string): Promise<BackendEntry | null>;
}

interface BackendPageQuery {
  readonly limit: number; // clamped by the backend
  readonly maxId?: string; // exclusive upper bound (snowflake)
  readonly sinceId?: string; // exclusive lower bound
  readonly minId?: string; // exclusive lower bound, oldest-first window
}

interface BackendEntry {
  readonly id: string; // snowflake, see Decision 3
  readonly activity: Record<string, unknown>; // stored AS2 JSON, verbatim
  readonly receivedAt: number; // epoch ms
  readonly objectType: string | null; // classification column
  readonly relayedBy: string | null; // FEP-1b12 provenance column
}
```

The entries carry the stored AS2 JSON verbatim; all Mastodon-shaping happens
in the pure mapping layer so it unit-tests under Node against fixture JSON
captured from real Mastodon/Pixelfed/Lemmy traffic.

### New internal DO routes (additive, in `@dwk/activitypub`)

The existing `__inbox` route is page/offset-paginated and unfiltered — fine
for the MCP tool, wrong for client pagination. The backend adapter needs, all
internal-header-gated like the existing `__stats`/`__inbox`/`__following`:

- `GET <actor>/__client/timeline` and `GET <actor>/__client/notifications` —
  `seq`-keyed cursor pagination (`max_seq`/`since_seq`/`min_seq` + `limit`)
  over the `inbox` table, filtered in SQL by the existing `object_type`
  column plus a read-time JSON classification for the notification split
  (see Decision 3). Rows with `verify_state = 'failed'` never appear
  (they are deleted anyway per fediverse-interop §2.2).
- `__stats` extended additively with `followers`/`following`/`statuses`
  counts (it already computes users/localPosts from the same tables;
  `#count` exists for all three collections).

No schema change is required for v1. A `notification_type` column (populated
by `classifyActivity` alongside `object_type`) is a natural optimization if
read-time JSON filtering shows up in practice; it is additive and deferred.

## Decision 2 — auth: Mastodon-shaped OAuth over `@dwk/oauth`, opaque bearer tokens

Issue #327's second open question (reuse `@dwk/indieauth`/`@dwk/oauth` vs a
thin adapter) resolves to: **`@dwk/mastodon-api` becomes the first real
consumer of `@dwk/oauth`**, and does *not* reuse `@dwk/indieauth`'s handler
or token format. Rationale:

- `@dwk/indieauth`'s grant is profile-URL identity with PKCE required, public
  clients only (`token_endpoint_auth_methods_supported: ["none"]`), and its
  tokens are DPoP-bound JWTs whose downstream verifiers (`micropub`, the pod)
  hard-require `cnf.jkt` and a DPoP proof. Off-the-shelf Mastodon apps send
  `client_secret` in the token request and a plain `Authorization: Bearer`
  header — they cannot satisfy any of that, and bending IndieAuth's contract
  to admit unbound tokens would weaken every existing consumer.
- `@dwk/oauth` already ships exactly the pieces the Mastodon flow needs as
  plain-data building blocks: `validateClientMetadata`/`ClientRecord`
  issuance (RFC 7591), `createRevocationHandler` (RFC 7009), the shared
  OAuth error registry, and the metadata builder. It deliberately does *not*
  ship an authorize/token grant handler — the grant is this package's to
  own.

### Endpoints

- **`POST /api/v1/apps`** — Mastodon's pre-RFC-7591 dynamic registration.
  A thin wire adapter (form-encoded or JSON `client_name` / `redirect_uris` /
  `scopes` / `website` in; Mastodon `Application` entity with `client_id` +
  `client_secret` out) around `@dwk/oauth`'s metadata validation and
  credential minting. Registration is unauthenticated and rate-limit-free in
  Mastodon; records are inert until the owner approves an authorization, so
  the only cost of an unwanted registration is a D1 row (bounded by a limit for
  the body, a limit for the number of rows, and a sweep of never-authorized apps).
  `GET /api/v1/apps/verify_credentials` validates a client-credentials token
  (see below).
- **`GET /oauth/authorize`** — validates `client_id`, exact-match
  `redirect_uri`, `response_type=code`, requested scopes; then delegates
  owner authentication + consent to a **config-injected approval hook**,
  the same pattern as `@dwk/indieauth`'s `approveAuthorization` (the
  conformance target's `approval.ts` sign-in page is the worked example).
  The package ships no login UI and stores no owner password. On approval it
  mints a single-use, 10-minute authorization code bound to
  client + redirect URI + scope (+ PKCE S256 challenge when the client sent
  one — supported, not required, matching Mastodon ≥4.3), and redirects with
  `code` + `state`. `urn:ietf:wg:oauth:2.0:oob` renders the code instead.
  Native-app custom-scheme redirect URIs are allowed per RFC 8252 (Tusky,
  the Pixelfed app, and most mobile clients use them); the registration
  `redirectUriPolicy` must not force `https:`.
- **`POST /oauth/token`** — `authorization_code` grant: authenticate the
  client (`client_id` + `client_secret`, form body per Mastodon practice),
  redeem the code single-use (conditional-UPDATE, the IndieAuth store
  pattern), verify PKCE when a challenge was recorded, mint the access
  token. Response `{access_token, token_type: "Bearer", scope, created_at}`.
  The `client_credentials` grant ships in v1 (some clients, including the
  official Mastodon app, fetch an app-level token before login, and a
  missing grant fails them before the owner can even authorize): one extra
  `grant_type` branch over the same client-auth and token-minting paths,
  minting a token bound to no account — only
  `/api/v1/apps/verify_credentials` and public instance endpoints accept
  it.
- **`POST /oauth/revoke`** — `@dwk/oauth`'s `createRevocationHandler` with
  client authentication; always `200` per RFC 7009 and Mastodon behavior.

### Token model — and the DPoP exception

Access tokens are **opaque 256-bit random strings**, stored as SHA-256
hashes in D1 with `scope`, `client_id`, `created_at`, `revoked`. Every
`/api/v1/*` request hashes the presented bearer and looks it up — a
strongly-consistent read per the consistency rules (D1 with session
consistency; never KV). No JWT: Mastodon tokens are long-lived with no
refresh flow, so revocation-by-lookup *is* the lifecycle, and an opaque
token avoids stretching `@dwk/indieauth`'s `cnf.jkt`-required claim shape.

This is a deliberate, scoped exception to the repo's "DPoP everywhere
tokens are used" rule ([non-functional-requirements.md](non-functional-requirements.md)),
because the entire point is compatibility with clients that only speak
plain bearer. Mitigations, all load-bearing:

- **Read-only by default.** Without `allowWrites` there is no write endpoint
  behind a token, so a stolen one cannot post, follow, or delete. A deployment
  that sets `allowWrites` accepts that risk for the tokens that the owner
  approved with a `write` or `follow` scope; an app-level token never writes
  (see [packages/mastodon-api.md](packages/mastodon-api.md)).
- **Separate audience.** These tokens live in their own store and are
  accepted *only* by `createMastodonApi`'s routes. `micropub`, the pod, MCP,
  and every DPoP-bound surface reject them structurally (different store,
  different format) — a Mastodon token can never escalate onto a
  DPoP-protected surface, and vice versa.
- **Full lifecycle.** RFC 7009 revocation, plus the owner-side list/revoke
  management the approval hook naturally anchors (same spirit as the
  WebDAV app-password endpoint).

### Scopes

Mastodon scope strings (`read`, `write`, `follow`, `push`, and the granular
`read:*` forms) are recorded as requested and **echoed as granted** — real
clients register with `read write follow push` by default and several treat
a narrower grant as an error, so silently narrowing breaks login. Enforcement
happens at the endpoint layer instead: each endpoint checks its scope, so a
`push`-only token cannot read a timeline; the scope for each call is in
[packages/mastodon-api.md](packages/mastodon-api.md#scopes). By default the write
endpoints do not exist, so a `write`-scoped token cannot post, follow or delete
(they answer `404` with a Mastodon-style error body). Where the deployment opts
in, a token that the owner approved with the scope can. The
approval hook shows the requested scopes to the owner at consent time.

### Storage

Four tables in D1 — `mastodon_apps`, `mastodon_codes`, `mastodon_tokens`,
and `mastodon_markers` (saved read positions per timeline — per-account
state, and this deployment has one account, so two rows; kept in D1 rather
than the DO because it is client-session state, not federation state) —
behind a store interface defined in `@dwk/mastodon-api` (adding the
`getClient(clientId)` read that `@dwk/oauth`'s `saveClient`-only seam
deliberately leaves to consumers). The catalog entry declares the binding as
**`AUTH_DB`**, the same shared-binding name `indieauth`/`micropub`/`microsub`
use (shared bindings share names; the composer deduplicates) — one auth
database per site, table-namespaced per package, with **no** `requires`
edge onto `indieauth`.

## Decision 3 — entity fidelity: what real clients need to not error

Issue #327's third open question. The roster below is grounded in the
implement-the-client-API precedents (GoToSocial, Friendica, the
Enable-Mastodon-Apps WordPress plugin) rather than the API reference alone;
the binding acceptance test is real clients (see Conformance).

### Endpoint roster

**Functional (v1):**

| Endpoint | Backing |
| --- | --- |
| `GET /api/v1/instance`, `GET /api/v2/instance` | config + extended `__stats` counts |
| `GET /api/v1/instance/rules`, `/privacy_policy`, `/extended_description` | config |
| `GET /api/v1/instance/activity` | `__client/weekly_posts` |
| `GET /api/v1/directory`, `GET /oauth/userinfo` | the owner's account |
| `POST /api/v1/apps`, `GET /api/v1/apps/verify_credentials` | D1 app store |
| `GET /oauth/authorize`, `POST /oauth/token`, `POST /oauth/revoke` | D1 codes/tokens + approval hook |
| `GET /api/v1/accounts/verify_credentials` | `ActorProfile` config + `__stats` counts |
| `GET /api/v2/search`, `GET /api/v1/accounts/search` | `__client/search` (known accounts, held posts), and one guarded lookup of a handle or address in the front door. Added for the 2026-12-24 client-QA run — Ice Cubes waits without end on a `404`. |
| `GET /api/v1/accounts/:id` | own actor from config; remote actors from the cached actor document and collection counts (`__client/actor`), else synthesized from the IRI |
| `GET /api/v1/accounts/relationships` | `__client/relationships` (the `following`, `followers` and `blocked` rows). A stub until the 2026-12-23 client-QA run — Ice Cubes never ends its spinner on an empty answer. |
| `GET /api/v1/accounts/:id/collections`, `/in_collections`, `GET /api/v1/collections/:id` | `__client/collections` (the owner's own, and those that have the owner); for a remote account, its own server, read in the front door for the owner's token only. See [Collections](packages/mastodon-api.md#collections). |
| `GET /api/v1/accounts/:id/followers`, `/following` | `__client/follows` (the owner's own lists); for a remote account, the public collection on its own server, read in the front door for the owner's token only. Stubs until the 2026-12-24 client-QA run: the app showed 24 followers and an empty list. |
| `GET /api/v1/timelines/home` | `__client/timeline` |
| `GET /api/v1/timelines/public`, `GET /api/v1/timelines/tag/:hashtag`, `GET /api/v1/timelines/link` | `__client/timeline?public=1` via the `publicTimeline` seam: the public posts that the DO holds, and not all of the network |
| `/api/v1/endorsements`, `/api/v1/accounts/:id/endorsements` (also `/endorse`, `/unendorse`, `/pin`, `/unpin`) | `__client/featured_accounts` |
| `/api/v1/featured_tags` (also `/:id`, `/suggestions`), `GET /api/v1/accounts/:id/featured_tags`, `POST /api/v1/tags/:name/feature` and `/unfeature` | `__client/featured_tags`. `accounts/:id/featured_tags` was a stub. |
| `/api/v1/lists`, `/api/v1/lists/:id`, `/api/v1/lists/:id/accounts`, `GET /api/v1/accounts/:id/lists`, `GET /api/v1/timelines/list/:id` | `__client/lists`, `__client/list_members`, and `__client/timeline?list=<id>`. `GET /api/v1/lists` was a stub. |
| `/api/v1/conversations`, `/api/v1/conversations/:id`, `GET /api/v1/timelines/direct` | `__client/conversations`, `__client/direct`. `GET /api/v1/conversations` was a stub. |
| `/api/v1/domain_blocks` | `__client/server_blocks` |
| `GET /api/v1/tags/:name` (also `/follow`, `/unfollow`), `GET /api/v1/followed_tags` | `__client/hashtag`, `__client/followed_tags` |
| `GET /api/v1/polls/:id`, `POST /api/v1/polls/:id/votes` | `entry(id)`, and `__client/vote` |
| `GET /api/v1/statuses/:id/quotes`, `POST /api/v1/statuses/:id/quotes/:id/revoke`, `PUT /api/v1/statuses/:id/interaction_policy` | `__client/quotes`, `__client/quote_revoke`, `__client/quote_policy` |
| `POST /api/v1/reports` | `__client/report` |
| `/api/v1/profile`, `DELETE /api/v1/profile/avatar`, `DELETE /api/v1/profile/header` | `__stats` and `__client/profile`, as for `verify_credentials` and `update_credentials` |
| `GET`/`POST /api/v1/markers` | D1 `mastodon_markers` (two rows: `home` + `notifications` read positions) |
| `GET /api/v1/notifications` | `__client/notifications` |
| `GET`/`PATCH /api/v2/notifications/policy` | `__client/notification_policy` |
| `GET /api/v1/notifications/requests` (also `/:id`, `/merged`, and `POST` to accept or dismiss) | `__client/notification_requests` |
| `GET /api/v2/notifications` (also `/:group_key`, `/:group_key/accounts`, `/unread_count`) | `__client/notification_groups`. The list was added for the 2026-12-24 client-QA run, each notification as a group of one — the Metrics view of Ice Cubes reads only this one, and shows zeros without it. Now the likes and boosts of one post, and the new followers, are in groups. |
| `GET /api/v1/streaming` (WebSocket) | the `streams` seam: the actor's Durable Object holds the connection (`__client/streams`) |
| `GET /api/v1/streaming/health` | static answer |
| `GET /api/v1/statuses/:id` | `entry(id)` |
| `GET /api/v1/statuses/:id/context` | `__client/context` (held posts only). Added for the 2026-12-23 client-QA run — Ice Cubes closes a post again when this answers `404`. |
| `GET /api/v1/accounts/:id/statuses` | `__client/timeline?source=1` via the `ownStatuses` seam (owner id → own outbox posts); `__client/timeline?author=<iri>` via `accountStatuses` (remote id → the posts already held; no remote history is fetched). Added for the 2026-07-23 client-QA run — Ice Cubes' profile view hard-errors on a `404` here. An app-level token gets `422`: both kinds of post can be followers-only or direct, and an app gets that token with no owner approval. |

Both instance documents ship v1 (clients still call v1 first; the WordPress
precedent found v1 alone sufficient, but v2 is cheap from the same data).
The `version` field reports a compatibility string in the GoToSocial style —
`"4.3.0 (compatible; dwk-workers/<version>)"` — because clients parse it for
feature detection (see [Full support](#full-support) for when it goes up). With a backend
that has live updates, both give the WebSocket address. Without one they MUST NOT,
so that apps ask again at intervals.

**Valid-but-empty stubs (v1).** Clients call these at startup and several
hard-error on `404`/`500`, so each returns `200` with an empty-but-valid
body:
`/api/v1/custom_emojis`, `/api/v1/announcements`, `/api/v1/follow_requests`,
`/api/v1/preferences` (defaults object), and — added by the 2026-12-24 run — `/api/v1/trends/{tags,statuses,links}`,
`/api/v1/suggestions` and `/api/v2/suggestions` (the Trending and Explore views). The
stub roster is data-driven
in the router so conformance
runs can grow it without new code paths. Everything else under `/api/`
returns Mastodon's error shape (`404` + `{"error": "..."}`).

### IDs and pagination

Mastodon IDs must be strings that sort chronologically, and enough clients
parse them as 64-bit integers that they must be numeric. Entries use
**Mastodon's own snowflake scheme**:
`(received_at_ms << 16) | (source << 15) | (seq & 0x7FFF)` rendered as a
decimal string — chronologically ordered, unique per actor, and derivable
from existing columns with no schema change. `source` is a reserved bit
distinguishing the row's table (`0` = inbox, `1` = outbox): v1 only ever
mints inbox IDs, but reserving the bit now means the phase-3 merge of the
owner's own posts into the home timeline is purely additive — IDs are
persisted in client caches and in `mastodon_markers`, so their meaning must
never change after first ship. The remaining 15 bits of `seq` break
same-millisecond ties. The DO route translates snowflakes back to
`seq` bounds for its SQL cursor. List endpoints honor `limit` (clamped),
`max_id`, `since_id`, `min_id` and return RFC 8288 `Link: rel="next"/"prev"`
headers, which is how every client pages.

### Entity mapping (AS2 → Mastodon)

Pure functions in `@dwk/mastodon-api`, fixture-tested:

- **Timeline** (`Status`): `Create` rows whose `object_type` is a post shape
  (`Note`/`Article`/`Page`/`Video`/`Question`) plus `Announce` rows. Object `content`
  passes through a small allowlist HTML sanitizer at read time (the stored
  JSON is attacker-supplied; budget-friendly — no heavy sanitizer deps).
  `attachment` → `media_attachments` (type, `url`, `description` ← `name`,
  `blurhash`), without the attachments that have no absolute http(s) `url`:
  Mastodon federates a link preview as a `Link` attachment with only an
  `href`, and one empty `url` makes a strict client reject the whole page.
  A `Document` (all Mastodon media) takes its `type` from `mediaType`.
  `published` → `created_at`, in UTC with milliseconds;
  `summary` → `spoiler_text` with `sensitive`; `inReplyTo` →
  `in_reply_to_id` when it resolves to a local snowflake, else null.
  Counters (`replies_count`, `reblogs_count`, `favourites_count`) are
  computed cheaply where possible and `0` otherwise — clients render zeros
  fine. `uri`/`url` carry the object's real IRI, so "open in browser" works.
- **FEP-1b12 provenance** maps onto vocabulary clients already have:
  a row with `relayed_by` set serializes as a **reblog** — outer `Status`
  attributed to the relaying group's account, `reblog` carrying the inner
  post. That renders as "boosted by <community>" in every client and
  satisfies the MCP-spec rule that read surfaces MUST expose the
  relayed-vs-directly-signed distinction.
- **Notifications** (`Notification`): `Follow` → `follow`; `Like` →
  `favourite`; `Announce` of a local object → `reblog`; `Create` whose
  object `inReplyTo` points into the actor's namespace or has a `Mention`
  `tag` for the actor → `mention` (with the post as `status`). As in
  Mastodon, an address in `to`/`cc` alone is not a mention. Rows that fit no type are omitted from this endpoint (they
  remain visible to the MCP tool).
- **Accounts**: the owner's `Account`/`CredentialAccount` comes from
  `ActorProfile` config + `__stats` counts (`source` filled with defaults).
  Remote accounts are **synthesized best-effort from the stored activity
  JSON** (actor IRI → `username`/`acct`/`url`; embedded actor documents used
  when present; `avatar`/`header` fall back to a bundled static default —
  the fields are required and some clients crash on their absence). Every
  required field of `Account`, `Status`, and `Notification` is emitted; the
  per-field tables live in the package spec at implementation time.

Remote media and avatar URLs are passed through, not proxied — the client
fetches the origin server directly (a privacy delta vs Mastodon's media
proxy; documented, acceptable for a single-owner deployment).

**Actor-profile hydration (phase 3).** Synthesized accounts render with
guessed handles and default avatars. A small `actor_cache` table in the DO,
filled by the same queued, alarm-driven fetch machinery the follow-accept
path already uses (never inline in a request), upgrades display names and
avatars once per actor. Additive, and deliberately not a v1 blocker.

## Composition, catalog, and route claims

New catalog worker entry (id `mastodon-api`, forever-stable; group
`social`; `requires: ["activitypub"]`), with resources `ACTOR` (the shared
DO binding — same name the `activitypub` entry declares; composers
deduplicate) and `AUTH_DB` (shared D1). Route claims:

- `/api/v1/` and `/api/v2/` — `prefix` claims (the Mastodon API root is a
  delegated subtree, the same justification as `/users/` and `/xrpc/`), with
  `specificationURL: https://docs.joinmastodon.org/api/`.
- `/oauth/userinfo` (`GET`, `POST`) — `exact`.
- `/oauth/authorize` (`GET`), `/oauth/token` (`POST`), `/oauth/revoke`
  (`POST`) — `exact`, `authorityBinding: true`. **No overlap** with
  `indieauth`'s claims (`/authorize`, `/token`, `/revocation` — different
  paths), so both identity surfaces mount on one origin; the catalog gate's
  overlap rule verifies this mechanically. Mastodon clients hardcode the
  `/oauth/*` paths relative to the instance base URL, so these claims are
  effectively fixed despite being remountable in principle.

The handler mounted by composers is `@dwk/activitypub`'s
`createActivitypubMastodonApi` (as the catalog's webdav entries reference
`createSolidPodWebdav`, the composed adapter, not the bare core). The
conformance target adds one mount matching `/api/` and the four `/oauth/*`
paths — which also finally gives `conformance.dwk.io` the inbox read path
`pixelfed-qa.md` step 4 lacked.

Config (factory-injected per the composition contract): instance metadata
(`title`, `description`, contact email, languages, thumbnail, rules, privacy
policy, extended description), the approval
hook, token lifetime overrides, page-size ceiling, and the shared
`ResolvedConfig`/`ACTOR` wiring supplied by the adapter.

## Runtime budget

Reads are `pageSize`-bounded DO SQLite queries plus per-row `JSON.parse` of
activities already capped at ingest — no R2 bodies, no full-table scans, no
buffering. The pure mapping layer adds no dependencies beyond what the repo
ships; the sanitizer is a small allowlist walker, not a parser dependency.
Auth adds one D1 point-read per request. Nothing approaches the 128 MB /
script-size ceilings.

## Security considerations

- **Attacker-supplied content**: everything served from the inbox originated
  from remote servers. HTML is sanitized at read time; entity fields are
  emitted from typed extraction, never spread from stored JSON.
- **Bearer-token exception**: see Decision 2 — read-only by default,
  isolated audience, hashed at rest, revocable; never accepted by any
  DPoP-bound surface. With an opt-in, a stolen token can also do what its scopes
  permit there, until it is revoked.
- **OAuth hygiene**: exact-match redirect URIs; single-use codes
  (conditional-UPDATE redemption); PKCE verified when offered; `state`
  round-tripped untouched; client secrets hashed at rest; the approval hook
  is the only place owner credentials exist.
- **No enumeration**: `/api/v1/accounts/:id` serves only the owner and
  actors already present in stored activities — it is not a general remote
  lookup and makes no outbound fetches in the request path (the phase-3
  hydration is queued and SSRF-guarded via `@dwk/safe-fetch` like every
  other outbound fetch). A read queues that hydration only for an actor with
  an existing tie (followed, follower or cached), so an account id cannot make
  the server fetch any URL. Only the owner's token reaches further: a search with
  `resolve`, and the lists of followers and followed accounts, ask another
  server in the request.

## Non-goals

- **Writes by default.** v1 had no write at all. The write routes that came
  later are opt-in (`allowWrites`), need a token that the owner approved with
  the scope, and are listed in
  [packages/mastodon-api.md](packages/mastodon-api.md). Where they are off,
  publishing stays with micropub/MCP/`/publish`.
- **Multi-account** — one actor per deployment, as everywhere in this repo. The
  [admin calls](https://docs.joinmastodon.org/methods/admin/) stay out for the
  same reason.
- **The calls in [Calls that are left out](#calls-that-are-left-out).**
- **Trends that rank.** They compare what many accounts on one server share, so
  the empty list is the true answer here.
- **Search of the network, or of hashtags** — search covers only what the site
  knows, and one account by its full handle or address.

## Conformance

The suite is "real clients log in and render", not a rocks-style harness:

- New manual runbook `conformance/mastodon-client-qa.md` (companion to
  `pixelfed-qa.md`): against the deployed conformance target, for each
  client in the matrix — **Tusky** (generic Mastodon client), with web
  clients (Elk/Phanpy/Pinafore) as a stretch row — record: app registration
  succeeds; OAuth round-trip completes; `verify_credentials` renders the
  owner profile; home timeline renders (media, CW, alt text); notifications
  render the pixelfed-qa step-4 like + reply. **Pixelfed's own app** (the
  platform this gap was discovered against) was the original first matrix
  row but is descoped as of the 2026-07-23 run: its login preflight fetches
  the Pixelfed-proprietary `/api/nodeinfo/2.0.json` path and hard-requires
  `software.name === "pixelfed"` (≥ 0.12.3), so it refuses any non-Pixelfed
  server by design before ever touching the Mastodon-API surface — see the
  runbook's Scope section for the full finding.
- `conformance/status.json` gains a `mastodon-client-api` suite for
  `@dwk/mastodon-api` with per-client manual targets (`pixelfed-app`,
  recorded `not-applicable` per the descope above, and `tusky`), `pending`
  until a hosted run passes — release-gated like every other suite.
- Colocated tests: entity mapping against captured AS2 fixtures (Node);
  OAuth flow + store + router under workerd (Miniflare D1), matching the
  webdav test split.

## Phasing

1. **Auth + identity**: `@dwk/oauth` client-read seam addition; new package
   scaffold; apps/authorize/token/revoke; `instance` (v1+v2);
   `verify_credentials`; stub roster. Acceptance: a real client completes
   login and shows the owner account.
   ([#348](https://github.com/davidwkeith/workers/issues/348))
2. **Read surface**: `__client/*` DO routes + extended `__stats` in
   `@dwk/activitypub`; timelines/home; notifications; statuses/:id;
   accounts/:id; snowflake pagination. Acceptance: the pixelfed-qa step-4
   like + reply are visible in a real client; runbook + status.json land.
   ([#349](https://github.com/davidwkeith/workers/issues/349))
3. **Fidelity**: actor-profile hydration cache; merging the owner's own
   `outbox` posts into the home timeline (additive thanks to the reserved
   snowflake source bit); counters; any quirks the client matrix surfaces
   (each recorded in the runbook, fixed, and fixture-tested).
   ([#350](https://github.com/davidwkeith/workers/issues/350))

Each phase is independently shippable and changeset-recorded; phases 2–3
change `@dwk/activitypub` only additively (internal routes, one export).

## Open questions

- ~~Marker persistence~~ — **resolved (#327 discussion): real storage in
  v1.** Markers need no DO surface after all — per-account state with one
  account is two D1 rows (`mastodon_markers`), one store method and two
  thin handlers, so clients resume at the owner's read position from day
  one (see the endpoint roster and Storage).
- ~~`client_credentials` necessity~~ — **resolved (#327 discussion): in
  for v1.** It reuses the authorization-code grant's client-auth and
  token-minting paths (one extra `grant_type` branch, account-less token
  with public-only reach), and a client that needs it fails *before*
  login — the one place the conformance matrix cannot route around.
- ~~Home-timeline completeness~~ — **resolved (#327 discussion): reserve
  the snowflake source bit now, merge later.** v1 serves the inbox only
  (posts *received* from followed actors — the motivating use case), but
  the ID scheme reserves a source bit from day one so IDs already persisted
  by clients and `mastodon_markers` survive the phase-3 merge of the
  owner's own `outbox` posts unchanged (see IDs and pagination).
- ~~Naming~~ — **resolved (#327 discussion): `@dwk/mastodon-api`**, catalog
  id `mastodon-api`. It is the standard's own name for this surface, and
  the composed Worker aims to be a first-class Mastodon citizen — not a
  hedged "client-api" compatibility shim. The issue's floated
  `@dwk/mastodon-client-api` is retired.

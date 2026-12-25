# `@dwk/activitypub`

> Edge-native ActivityPub actor: inbox/outbox, follower collections, signed
> server-to-server federation. Endpoint package + Durable Object.

Part of the [`@dwk` IndieWeb + Solid cohort](../../README.md). See the
[package specification](../../spec/packages/activitypub.md) for the full
requirements.

A native [ActivityPub](https://www.w3.org/TR/activitypub/) actor rooted at the
user's **own** domain — making the self-owned presence a first-class fediverse
citizen (followers, replies, boosts) rather than a bridged guest. It mirrors the
architecture proven in [`@dwk/solid-pod`](../solid-pod/README.md): a **stateless
front door** (routing + edge HTTP-signature verification) over a **per-actor
Durable Object** that is the consistency authority for activity-`id` dedup, the
follower/following/outbox collections, and the signed outbound delivery queue.
This is the second `@dwk` package to ship a Durable Object.

## What v1 covers

- **Actor document** (`Person`) served as `application/activity+json`, with the
  public key embedded inline so peers can verify this actor's signatures.
- **Collections** — `outbox`, `followers`, `following` as paged
  `OrderedCollection`s; `inbox` is write-only to peers. `featured` has the posts
  that the owner pinned from a Mastodon app.
- **Server-to-server (inbound)** `POST /inbox`: HTTP-signature verification at
  the edge, dedup by activity `id`, and handling of `Follow` / `Undo` /
  `Accept` / `Create` / `Update` / `Like` / `EmojiReact` / `Announce` /
  `Delete` / `Move`. An `EmojiReact` (Pleroma/Akkoma) counts as a favourite,
  and an `Undo` of a `Like` or `EmojiReact` removes it again.
  A `Move` from an account this actor follows switches the follow to the
  new account once that account lists the old one in `alsoKnownAs`. A new
  follow of an account that already moved goes to its new address, after the
  same check.
- **Server-to-server (outbound)**: auto-`Accept` of follows and signed fan-out
  delivery to follower inboxes, with retry/backoff driven by **DO alarms**.
- **NodeInfo** — the `/.well-known/nodeinfo` discovery document and a
  mostly-static `nodeinfo/2.1` document (live `usage` counts pulled from the DO).
- **Owner publish endpoint** (`POST <actor>/outbox`, bearer-token gated) — the
  publish → `Create` fan-out seam for [`@dwk/micropub`](../micropub/README.md).
  Full client-to-server authoring is **out of scope for v1**. `?skipDelivery=1`
  on `POST <actor>/outbox` or `POST <actor>/publish` inserts the activity into
  the outbox without follower fan-out, and a caller-supplied `published`
  (ISO-8601) is preserved instead of stamped to `now` — the backfill seam for
  syncing pre-existing content (#451).
- **Blind-addressed restricted delivery** (`bto`/`bcc`, #496) — both publish
  seams accept blind recipients, each delivered to their own inbox with the
  blind addressing stripped (AP §6.1). An activity addressed *only* blindly is
  restricted: no follower fan-out and no public outbox listing. Best-effort,
  honor-system distribution — AS2 addressing is a delivery hint, not access
  control; enforce reads elsewhere if you need actual privacy.
- **Collections of accounts** (FEP-7aa9, as Mastodon 4.6 sends them): the owner makes
  them from a Mastodon app, and each account must agree first. In the other direction,
  the actor document says who can put the owner in a collection: everyone; only
  followers with `manuallyApprovesFollowers`; or nobody with `discoverable: false`. The
  owner can leave each collection.
- **Polls** (`Question`): votes for the owner's polls are counted, other servers get
  the results, and the owner can post a poll and vote from a Mastodon app through
  [`@dwk/mastodon-api`](../mastodon-api/README.md).
- **Quotes** ([FEP-044f](https://codeberg.org/fediverse/fep/src/branch/main/fep/044f/fep-044f.md)):
  another server asks before it shows a post of the owner in a quote, and the policy of
  that post answers. `GET <actor>/quote_authorizations/<id>` has each permission. The
  owner can quote, set the policy and take a quote back from a Mastodon app.

## Usage

```ts
import { createActivityPub, ActivityPubObject } from "@dwk/activitypub";

const activitypub = createActivityPub({
  baseUrl: "https://example.com",
  actor: { username: "alice", name: "Alice", summary: "Hello, fediverse." },
  publicKeyPem: env.AP_PUBLIC_KEY, // published in the actor document
  privateKeyPem: env.AP_PRIVATE_KEY, // signs outbound deliveries (secret binding)
  integrityKey: JSON.parse(env.AP_INTEGRITY_KEY), // optional: Ed25519 JWK for FEP-8b32 proofs (secret binding)
  publishToken: env.AP_PUBLISH_TOKEN, // optional: enables POST <actor>/outbox
  software: { name: "anglesite", version: "1.2.3" }, // NodeInfo
});

// In your Worker's fetch handler:
//   GET  /users/alice                      → actor document
//   GET  /users/alice/{outbox,followers,following}[?page=N]
//   GET  /users/alice/following/pending    → owner only (publish token)
//   POST /users/alice/inbox                → signed S2S delivery
//   GET  /.well-known/nodeinfo, /nodeinfo/2.1
return activitypub(request, env, ctx);

// Bind the Durable Object the package ships:
export { ActivityPubObject };
```

```jsonc
// wrangler.jsonc — the binding the package declares
{
  "durable_objects": {
    "bindings": [{ "name": "ACTOR", "class_name": "ActivityPubObject" }],
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["ActivityPubObject"] }],
}
```

The actor IRI and every collection IRI are derived from `baseUrl` + `username`
(`https://example.com/users/alice`, `…/inbox`, `…#main-key`). Mount the package
under a path prefix by including it in `baseUrl` (e.g.
`https://example.com/ap`) — the handler routes purely on the request URL.

## Bindings (declared `Env` fragment)

- `ACTOR` — the Durable Object namespace for the per-actor class
  (`ActivityPubObject`). The single authoritative store for dedup, collections,
  and the delivery queue. The handler **fails loudly** at startup if it is
  missing.
- `AUTH_DB`: the D1 database of `@dwk/mastodon-api`, only with `webPush` or with
  `createActivitypubMastodonApi`. The Worker that has the Durable Object needs it.

No KV is used for any authoritative state, per
[`spec/non-functional-requirements.md`](../../spec/non-functional-requirements.md):
follower lists, dedup, and the delivery queue all live in the DO's SQLite.

## Follows that are not accepted

`GET <actor>/following` lists only the follows that the other server accepted.
To see the rest, read `GET <actor>/following/pending` with the publish token:

```json
{
  "items": [
    {
      "actor": "https://remote.example/users/bob",
      "state": "undelivered",
      "addedAt": "2026-12-22T18:04:11.000Z",
      "lastTriedAt": "2026-12-22T19:07:32.000Z",
      "lastStatus": 503,
      "retrying": true,
      "rejectedAt": null
    }
  ],
  "total": 1
}
```

- `pending`: the server took the follow and has not answered. Often a person
  must approve it.
- `undelivered`: the server did not take the follow. `lastStatus` is its HTTP
  status, or `null` when it did not answer or its actor document could not be
  read. When `retrying` is `false`, the package has stopped: follow again to
  try again.
- `rejected`: the server rejected the follow, or ended one that it had accepted.
  The entry is removed after 30 days, or when you follow, unfollow or block the
  account.
- `unknown`: the follow was sent by a version that did not keep the result.
  Follow again to find out.

The list is never public.

## Follow from another site

On another Mastodon site, a visitor can press Follow and enter their own server.
That site then opens `https://<server>/authorize_interaction?uri=<profile>`.
The same happens with Reply, Boost and Favourite on a post.
`createRemoteInteraction` is this page. It shows the account or the post, and
does nothing until the owner presses a button there:

```ts
import {
  createRemoteInteraction,
  remoteInteractionLinks,
  resolveConfig,
} from "@dwk/activitypub";

// Mount at /authorize_interaction.
const interaction = createRemoteInteraction({
  config: resolveConfig(activitypubConfig),
  actor: env.ACTOR,
  signingKey: env.TOKEN_SIGNING_KEY,
  // `true` for the owner; a sign-in page or a redirect to one for all others.
  authenticateOwner: async (request) =>
    (await isOwner(request)) || Response.redirect(signInUrl(request), 302),
});

// Add to the actor's links in @dwk/webfinger, for software that looks there.
remoteInteractionLinks("https://example.com/authorize_interaction");
```

`authenticateOwner` runs on every request, before anything is fetched. The
address in `uri` comes from a stranger, so never answer `true` for a visitor.

After a follow, the page updates itself when the other server answers.

For a post, the page offers reply, like and boost. A reply is never for more
people than the post, and only a public or unlisted post can be boosted.

## Profile changes

When you change the profile and deploy, the actor's followers are told. The
actor's Durable Object keeps the last profile it sent. When the configured one
differs (`actor`, `acctDomain`, `sharedInbox`, `publicKeyPem`, or the public
half of `integrityKey`), it sends one `Update` of the actor to each follower's
inbox (one copy per shared inbox).

- The change is noticed on the first request to the new deploy, and sent after
  it has stayed the same for 5 minutes, so quick changes give one `Update`.
- An `Update` of the profile is never added to the outbox, so the number of
  posts that peers show does not change.
- **The first run sends nothing.** A new site, or one that upgrades from a
  version without this feature, only records its current profile. A release
  that changes only how this package writes the actor document sends nothing
  either.

To send the profile by hand, publish an `Update` of the actor to the outbox. Do
this after a change on another site (a new `rel="me"` link back to you, which
Mastodon checks only when it processes the actor), or once after the upgrade if
followers' servers still show an old profile:

```sh
curl -X POST https://example.com/users/alice/outbox \
  -H "Authorization: Bearer $AP_PUBLISH_TOKEN" \
  -H "Content-Type: application/activity+json" \
  -d '{"type":"Update","object":"https://example.com/users/alice"}'
```

It answers `202` with the activity and sends the document that the actor IRI
serves, whatever `object` embeds. With `?skipDelivery=1` it sends nothing and
only records the current profile as sent, which also drops a waiting change. A
`409` means that a copy of the site from before your last deploy answered: try
again.

### Edit the profile from an app

Set `editableProfile: true` and mount `createActivitypubMastodonApi`. You can
then change the display name, the bio and the profile fields on the edit screen
of a Mastodon app, such as Ice Cubes. The bio is
[Markdown](https://commonmark.org/help/): bold, italic, links and lists. With a
`MEDIA` R2 bucket, you can also change the avatar and the header.

- A saved change is in the actor's Durable Object and **wins over `actor`** in
  the config. What you did not change still follows the config. To follow it
  again for one part, save the text that the config has. For a picture, remove it in
  the app: the one in the config shows again.
- Followers are told as for any other profile change, 5 minutes after the last
  save.
- Set `editableProfile: false` to go back to the configured profile.
- Any app that you approved with the `write` scope can do this, also one that
  you approved before you set the option.

## Live updates in Mastodon apps

With `createActivitypubMastodonApi`, an open app such as Ice Cubes or Phanpy shows new
posts and notifications at once. There is nothing to configure. The app keeps one
WebSocket open to the Durable Object of the actor, which can leave memory while nothing
happens
([WebSocket hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)).
If the Durable Object is in another Worker than the client API, bind `AUTH_DB` there
too. Without it, no live connection opens: the address answers `500`, and the log
names the binding. The app still shows new posts after a refresh.

## Push notifications to Mastodon apps

With `webPush`, a mention, a like, a boost or a new follower reaches a Mastodon
app that is closed, such as Ice Cubes. Mount `createActivitypubMastodonApi`, then:

1. Make a key. Run this one time; a new key ends all subscriptions.

   ```bash
   node -e "crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign']).then(async k=>console.log(JSON.stringify(await crypto.subtle.exportKey('jwk',k.privateKey))))" > web-push.jwk
   wrangler secret put WEB_PUSH_KEY < web-push.jwk
   rm web-push.jwk
   ```

2. Add it to the config of this package. The API of the apps gets it from here.

   ```ts
   webPush: {
     privateKey: JSON.parse(env.WEB_PUSH_KEY),
     // Each push service can read this address.
     contact: "https://example.com/",
   },
   ```

3. Bind the D1 database `AUTH_DB` of `@dwk/mastodon-api` in the Worker that has
   the Durable Object. The handler throws an error if it is missing.
4. Deploy, then turn on push notifications in the app. If the app does not offer
   them, sign out and sign in again: some apps read the key only then.

The app chooses the push service, which belongs to someone else. The message is
encrypted for the app, so the service cannot read it. It can see the time, the
size, the address of your site and the `contact`.

A tap on an alert opens the post, or the account for a new follower. An alert has
no avatar: when an avatar's address no longer gives a picture, Ice Cubes shows
nothing useful in place of the whole alert.
Without `webPush`, nothing is sent, and an app that asks gets `404`.

## Object integrity proofs (FEP-8b32)

Set `integrityKey` to an Ed25519 private JWK (for example the output of
`crypto.subtle.exportKey("jwk", privateKey)` for a `{ name: "Ed25519" }` key
pair) and the actor:

- publishes the public half as a [FEP-521a](https://codeberg.org/fediverse/fep/src/branch/main/fep/521a/fep-521a.md)
  `assertionMethod` `Multikey` at `<actor>#ed25519-key`, and
- delivers every activity it authors with a top-level
  [FEP-8b32](https://codeberg.org/fediverse/fep/src/branch/main/fep/8b32/fep-8b32.md)
  `DataIntegrityProof` (`eddsa-jcs-2022`), so peers can authenticate it
  without relying on the HTTP signature, for example after it has been
  forwarded.

Store the JWK as a **secret binding** (`wrangler secret put AP_INTEGRITY_KEY`),
never a plain `vars` entry: it is a private signing key, handled exactly like
`privateKeyPem`. It is persisted in the actor's Durable Object so alarm-driven
deliveries can sign.

Activities this actor forwards on someone else's behalf are never signed. The
proof pipeline is [`@dwk/vc/data-integrity`](../vc/README.md)'s. Verifying
proofs on inbound activities is not implemented yet; inbound authentication is
still the HTTP signature.

## Unreachable peers

Each actor's Durable Object keeps a per-host delivery circuit breaker. After 5
consecutive retryable failures to a host, its queued deliveries are deferred
(not attempted, and not charged a retry) for a cooldown that starts at 10
minutes and doubles on each failed probe, up to 24 hours. A successful
delivery, or any signed activity received from that host, closes the circuit.
A host that has been failing for 7 days has its deliveries dropped while the
circuit is open, the same window Mastodon uses before it marks a domain
unavailable. This keeps one dead peer from spending every alarm wake on
10-second timeouts.

## HTTP signatures

Inbound `POST /inbox` deliveries are verified against either the de-facto
fediverse `draft-cavage-http-signatures` profile (RSA-SHA256 over a covered
header set, body integrity via `Digest`) or
[RFC 9421](https://www.rfc-editor.org/rfc/rfc9421) HTTP Message Signatures
(via [`@dwk/http-signatures`](../http-signatures/README.md)). The
implementation is RSA-only with an explicit algorithm allow-list (no `none`, no
symmetric algorithms), mirroring the [`@dwk/dpop`](../dpop/README.md) hardening
posture.

Outbound deliveries **double-knock**: each is signed with draft-cavage first,
and if the peer answers `400`/`401`/`403` the same body is re-signed with
RFC 9421 and sent once more. A host that only accepts RFC 9421 is remembered in
the actor's Durable Object for 7 days, so later deliveries skip the first knock.
draft-cavage goes first because some peers answer `2xx` whatever the signature
check finds. Friendica (2026.05) and Pixelfed (0.15.2) do, and cannot read
RFC 9421: they then drop the activity, and never ask for the other signature.
Outbound `GET`s (authorized-fetch key resolution) stay draft-cavage.

Every outbound request (key resolution, delivery, discovery) sends a
descriptive `User-Agent` (`userAgent` in `ActivityPubConfig`, defaulting to
`DEFAULT_USER_AGENT`; override it to identify a specific deployment), since
some peers — and the anti-scraper challenge layers (e.g.
[Anubis](https://github.com/TecharoHQ/anubis/issues/31)) a growing number of
hosts run in front of federated software — treat an unidentified client as a
bot. If signature verification against a specific peer consistently fails
with `key_unresolved` despite the target being reachable from elsewhere (e.g.
`curl`), the default key resolver's log line says why: it records the actual
failure (`activitypub.key_resolution.failed`: `reason`, `host`, and `status`
when available) rather than only the generic `key_unresolved`
signature-rejection reason. Causes seen in practice:

- A challenge page served to the actor-document fetch by a bot-protection
  layer in front of the peer. The `User-Agent` is the fix.
- A `401` from a peer in Mastodon's authorized-fetch ("secure") mode, which
  refuses unsigned actor fetches. Outbound `GET`s are signed as the actor
  (`(request-target) host date`) when `privateKeyPem` is configured, so set it.
- On Cloudflare, a peer whose hostname is in the Worker's **own zone** (a
  Mastodon instance on a subdomain of the site, say). A same-zone subrequest
  goes through Cloudflare's proxy with the zone's SSL/TLS encryption mode, even
  for a DNS-only record, so under **Flexible** the origin's HTTP→HTTPS redirect
  loops back to the same URL (`too_many_redirects`). The fix is **Full
  (strict)** on the zone; no `User-Agent` changes it
  ([dwk.io#62](https://github.com/davidwkeith/dwk.io/pull/62)).

A key document that answers `410 Gone` is different: the signer's account was
deleted (Mastodon answers `410` for it, then broadcasts the account's `Delete`
to every inbox it knows). The default key resolver returns `KEY_GONE` and logs
`activitypub.key_resolution.failed` with `reason: "gone"` at `debug`; the
signature is rejected as `key_gone`, and the inbox answers **`202`**, not
`503`, so the peer stops redelivering an activity that can never verify. The
activity is dropped unprocessed. A `404` stays `key_unresolved` and `503`,
because it can be temporary. A custom `KeyResolver` can return `KEY_GONE` too.

One `key_unresolved` case also answers `202`: a `Delete` whose `object` is its
own `actor`, an account deleting itself. The deleted account's server is often
slow to answer for it, so the key fetch times out, and a `503` would make the
peer redeliver it for days. It is dropped unprocessed and logged at `info` as
`key_unresolved` with `activityType: "Delete"` and `outcome: "dropped"`. The
`202` ends redelivery, so when that actor is on the unresolved `keyId`'s
origin it is reported to the same background follower check as a `key_gone`
actor: a follower is removed only when its own document answers `410`.

When the `410` came from the key document's own origin, the resolver returns
`keyGone(iri)`, which names that document (the `keyId` without its fragment).
If that IRI is a follower of this actor, the inbox tells the Durable Object in
the background (`ctx.waitUntil`). The DO's alarm fetches the actor document
again and removes the follower only if its origin still answers `410`, so
later deliveries stop going to the deleted account's inbox. It logs
`activitypub.follower.gone` with `outcome: "removed"` or `"kept"`. A custom
`KeyResolver` can return `keyGone(iri)`; the verifier ignores an IRI that does
not have the `keyId`'s `https:` origin.

## Delivery safety

Outbound deliveries target attacker-influenced URLs (a follower's advertised
inbox), so every target passes a syntactic SSRF guard before any request leaves:
HTTPS only, and private / loopback / link-local / cloud-metadata hosts are
refused. (DNS rebinding is out of scope — the Workers runtime does not expose
name resolution to user code; same limitation as
[`@dwk/webmention`](../webmention/README.md)'s safe-fetch.) A `4xx` from a peer
is a permanent failure (dropped); `5xx`, `408`, `429`, and network errors are
retried with exponential backoff up to `deliveryMaxAttempts`.

## Design

The front door is **stateless** and serves the static actor + NodeInfo documents
directly; everything that touches authoritative state is routed to the per-actor
Durable Object. Per the composition contract, the actor profile, key material,
and delivery policy are all passed into `createActivityPub` — nothing is read
from the global environment — so an actor can be instantiated multiple times and
tested in isolation.

ActivityStreams 2.0 documents are emitted in the **compact** JSON-LD form the
fediverse interoperates over (Mastodon et al.), with the AS2 + security
`@context`. Full RDF content-negotiation via [`@dwk/rdf`](../rdf/README.md) is a
future enhancement (its v1 JSON-LD subset and the AS2 context are tracked in
[`spec/open-questions.md`](../../spec/open-questions.md) §4).

## Observability

Federation events flow through the injected `@dwk/log` `Logger`/`Metrics` seams
(default no-op): `activitypub.signature.{accepted,rejected}`,
`activitypub.inbox.{accepted,duplicate}`,
`activitypub.delivery.{succeeded,failed,blocked}`,
`activitypub.push.{sent,failed,subscription_removed}`,
`activitypub.stream.failed`,
`activitypub.profile.update`, `activitypub.remote_interaction`, and
`activitypub.publish.rejected`. Per the redaction policy, only reason codes,
activity types, and sanitized hosts are recorded — never key material, tokens,
or bodies.

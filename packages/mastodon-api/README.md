# @dwk/mastodon-api

A Mastodon-compatible client API subset for Cloudflare Workers: log in with an
off-the-shelf fediverse client (Pixelfed's app, Tusky, Elk) and browse this
deployment's account. It is **read-only** by default. Two opt-ins let the owner
write: [`allowWrites`](#writes-opt-in), and a backend with `updateProfile` (the
profile: see `editableProfile` in `@dwk/activitypub`).

## What phase 1 ships

- `POST /api/v1/apps` + `GET /api/v1/apps/verify_credentials` — Mastodon's
  pre-RFC-7591 dynamic app registration, layered on `@dwk/oauth`'s metadata
  validation.
- `GET /oauth/authorize`, `POST /oauth/token` (`authorization_code` +
  `client_credentials`), `POST /oauth/revoke` — the Mastodon app OAuth flow.
  Owner authentication/consent is a config-injected approval hook; the package
  ships no login UI and stores no password.
- `GET /api/v1/instance`, `GET /api/v2/instance` — instance metadata with a
  GoToSocial-style compatibility `version` string.
- `GET /api/v1/instance/rules`, `/privacy_policy`, `/extended_description` and
  `/activity`, and `GET /api/v1/directory` — [what your site says about
  itself](#server-information).
- `GET /oauth/userinfo` — your name and picture, for an app that only signs you in.
- `GET /api/v1/accounts/verify_credentials` — the owner account (live counts
  arrive with the phase-2 backend; zeros until then).
- `GET`/`POST /api/v1/markers` — saved read positions, persisted in D1.
- A data-driven roster of valid-but-empty stubs (`custom_emojis`,
  `announcements`, …) that real clients call at startup.

The read surface (timelines, notifications, statuses) arrives in phase 2 via
the `MastodonBackend` seam, implemented by `@dwk/activitypub`'s
`createActivitypubMastodonApi` adapter.

## Usage

```ts
import { createMastodonApi } from "@dwk/mastodon-api";

const handler = createMastodonApi({
  baseUrl: "https://example.com",
  instance: { title: "My site", contactEmail: "me@example.com" },
  account: { username: "me", displayName: "Me" },
  approveAuthorization: async (request, httpRequest) => {
    // Authenticate the owner and obtain consent (render a page by returning
    // a Response), then:
    return { approved: true };
  },
});

export default {
  fetch: (request: Request, env: { AUTH_DB: D1Database }, ctx: ExecutionContext) =>
    handler(request, env, ctx),
};
```

Bindings: one D1 database, `AUTH_DB` (the shared auth-database binding name;
tables are `mastodon_`-prefixed and coexist with other packages'). For pictures,
also one R2 bucket, `MEDIA`. It is optional, and can be the one that
`@dwk/micropub` has: the keys here start with `mastodon/`. `MastodonApiEnv` is
the type of the first binding, and `MastodonMediaEnv` of the second.

## Server information

Three optional texts in the `instance` config go to the apps:

```ts
instance: {
  title: "My site",
  rules: [{ text: "Be kind", hint: "To everyone." }],
  privacyPolicy: { content: "<p>…</p>", updatedAt: "2026-12-24" },
  extendedDescription: { content: "<p>…</p>", updatedAt: "2026-12-24" },
}
```

`content` is HTML. Without a privacy policy, its call answers `404`. Phanpy and Elk
offer the rules when you report an account.

Everyone can ask for these, for the number of public posts in each of the last 12
weeks, and for the directory, which has only you. The lists of servers that yours
knows or blocks are always empty, so that nobody can see whom you know.

`/oauth/userinfo` is not below `/api/`: send that path to the handler too.

## Token model

Access tokens are opaque 256-bit random strings stored as SHA-256 hashes in
D1 — plain `Bearer`, because compatibility with real Mastodon clients is the
point. This is the repo's documented, mitigated exception to the
DPoP-everywhere rule: the surface is read-only unless the deployment opts in to
the owner's writes, the tokens are accepted by no other package, and RFC 7009
revocation is the lifecycle. See
`spec/mastodon-client-api.md`.

To see the apps that you approved, and to end the access of one (for example after
the loss of a phone), call this from a page that only you can open:

```ts
import { createAppAccess } from "@dwk/mastodon-api";

const access = createAppAccess(env, { streams: backend.streams });
const apps = await access.list(); // clientId, name, website, scopes, approvedAt
await access.revoke(clientId); // on every device
```

The name and the website are text from the app: escape them. The website is an
`http:` or `https:` URL, or `null`.

An app reads only what you approved: each route checks
[Mastodon's scope](https://docs.joinmastodon.org/api/oauth-scopes/) for it, and
answers `403` without it. For example, an app with only `push` cannot read your
home timeline.

The public and hashtag timelines show only the public posts that your server
holds: your own, and those that other servers sent to it. They are not all posts of
the network, and only your own token can read them.

Who liked or boosted a post is known only from what other servers sent to yours. For
your own posts that is everyone whose server told yours. For a post of someone else
it is a part.

## Writes (opt-in)

With `allowWrites: true` in the config, an app that the owner approved with the
`write` scope can also:

- post, and reply to a post: `POST /api/v1/statuses`
- quote a post (`quoted_status_id`). The quote shows when its author permits it, and an
  app shows it as pending until then
- say who can quote a post, now or in a new post: everyone, your followers or nobody
  (`PUT /api/v1/statuses/:id/interaction_policy`). A new public post permits everyone,
  as in Mastodon. A post from your site permits nobody until you change that
- see who quoted your post (`GET /api/v1/statuses/:id/quotes`), and take a quote back:
  `POST /api/v1/statuses/:id/quotes/:quoting_status_id/revoke`. Servers that know no
  permission, such as Misskey, can still show such a quote, and you cannot take it back
- post a poll, with 2 to 4 options and an end after 5 minutes to 1 month, and vote in
  the polls of others: `POST /api/v1/polls/:id/votes`. Only the author of a poll gets
  your vote. The results of your poll go to other servers 3 minutes after a vote, and
  at its end
- add up to 4 pictures with alternative text: `POST /api/v2/media`, when there is
  a `MEDIA` bucket. JPEG, PNG, GIF and WebP, at most 10 MB each. The camera's
  position and other data about the owner are taken out before a file is stored.
  Anyone who has the address of a picture can see it, also when the post is
  private, as in Mastodon
- write a post now that goes out later: `scheduled_at` in `POST /api/v1/statuses`,
  at least 5 minutes ahead. `GET /api/v1/scheduled_statuses` lists the posts that
  wait, `PUT /api/v1/scheduled_statuses/:id` changes the time and `DELETE` cancels
  the post. Nobody else can see the post before its time
- edit a post that came from an app: `PUT /api/v1/statuses/:id`. It cannot change
  who sees the post, its poll, or what it quotes
- delete a post that came from an app: `DELETE /api/v1/statuses/:id`. An app can
  neither edit nor delete a post that came from your site
- like, boost and bookmark: `POST /api/v1/statuses/:id/favourite`, `/reblog` and
  `/bookmark`, and `/unfavourite`, `/unreblog` and `/unbookmark` to take them
  back
- pin up to 5 public or unlisted posts to the profile, where other servers show
  them too: `POST /api/v1/statuses/:id/pin` and `/unpin`
- mute a thread, so that it gives no more notifications:
  `POST /api/v1/statuses/:id/mute` and `/unmute`
- block and mute: `POST /api/v1/accounts/:id/block` and `/mute`, and `/unblock`
  and `/unmute`
- block a whole server: `POST /api/v1/domain_blocks`, and `DELETE` to end it. Your
  server then takes nothing more from it, and apps hide what is there. It ends the
  follows in both directions, and they do not come back. The other server is not
  told that you block it
- follow and unfollow: `POST /api/v1/accounts/:id/follow` and `/unfollow`
- follow a hashtag: `POST /api/v1/tags/:name/follow` and `/unfollow`. The app shows
  it as followed, but it brings no more posts
- show accounts that the owner follows on the profile:
  `POST /api/v1/accounts/:id/endorse` and `/unendorse`, or `/pin` and `/unpin` for
  older apps. Anyone who asks your server can read this list. An account goes from it
  when the owner stops following it
- show up to 10 hashtags on the profile: `POST /api/v1/tags/:name/feature` and
  `/unfeature`, or `/api/v1/featured_tags`. Each one has the number of your public posts
  with it. Neither list is sent to other servers, so only apps that are signed in to
  your site show them
- make lists of accounts that the owner follows: `POST /api/v1/lists`, and
  `POST /api/v1/lists/:id/accounts` to add accounts. A list has a timeline of its
  own, and with `exclusive` its accounts are not in the home timeline. Nobody else
  knows about it
- make collections, which are public lists of accounts that you recommend:
  `POST /api/v1/collections`, and `POST /api/v1/collections/:id/items` to add an
  account. The account shows only after its own server agreed. With
  `POST /api/v1/collections/:id/items/1/revoke` you leave a collection of someone
  else. Apps show collections only for a newer Mastodon version than this package
  reports now
- mark a direct conversation as read, or take it out of the list:
  `POST /api/v1/conversations/:id/read` and `DELETE /api/v1/conversations/:id`. The
  posts stay
- remove a follower: `POST /api/v1/accounts/:id/remove_from_followers`
- keep a private note about an account: `POST /api/v1/accounts/:id/note`
- choose which notifications to filter, and accept or dismiss the accounts that
  wait: `PATCH /api/v2/notifications/policy`, and `POST
  /api/v1/notifications/requests/:id/accept` and `/dismiss`
- report an account to its server: `POST /api/v1/reports`. When the app forwards the
  report, it goes to that server alone. The app can call the copy anonymous, but the
  moderators there see that it comes from you. A report that is not forwarded
  only goes into your storage. You cannot read it there, and `@dwk/activitypub`
  deletes each report after `reportRetentionDays` (30 days)
- answer follow requests: `POST /api/v1/follow_requests/:id/authorize` and
  `/reject`
- filter posts by a keyword, or one by one: the calls under
  [`/api/v2/filters`](https://docs.joinmastodon.org/methods/filters/). Your server
  marks a post that matches, and the app hides it. Nothing is sent to anyone.
  Older apps can use `/api/v1/filters` for the same filters
- dismiss notifications: `POST /api/v1/notifications/:id/dismiss`,
  `POST /api/v1/notifications/clear`, and `POST
  /api/v2/notifications/:group_key/dismiss` for a group. The replies, likes and
  boosts stay on the posts

Without it, each of these answers `404`. A stolen token can then do these things
too, until you revoke it.

## Profile edits (opt-in)

With a backend that has `updateProfile`, an app with the `write` scope can change
your profile. For `@dwk/activitypub`, that is
[`editableProfile`](../activitypub/README.md#edit-the-profile-from-an-app), and
`allowWrites` is not necessary.

- `PATCH /api/v1/accounts/update_credentials`, or the newer
  [`PATCH /api/v1/profile`](https://docs.joinmastodon.org/methods/profile/):
  the display name, the bio, the profile fields, the avatar and the header. Both
  change the same profile
- `DELETE /api/v1/profile/avatar` and `DELETE /api/v1/profile/header`: take away the
  picture that you uploaded. The one in your configuration then shows again. To have
  no picture at all, take it out of the configuration too

An app cannot change the other settings, such as follower approval, or the
alternative text of the two pictures. It gets no error for them, and the answer shows
the values that apply. `GET /api/v1/profile` gives the current values, also without
the opt-in.

## Push notifications (opt-in)

With `webPush` in the config, an app can subscribe to
[Web Push](https://docs.joinmastodon.org/methods/push/) with the `push` scope, for
mentions, likes, boosts and new followers. The backend must send the messages:
[`@dwk/activitypub`](../activitypub/README.md#push-notifications-to-mastodon-apps)
does, and its README tells how to make the key. Set `webPush` there and not here.

A different backend can send with `createPushSender`. Messages are encrypted for
the app, and an app that you sign out gets no more of them.

## Live updates

An open app shows new posts and notifications at once, without a refresh. It uses
the [WebSocket address](https://docs.joinmastodon.org/methods/streaming/#websocket)
`/api/v1/streaming`, which both instance documents give. The streams are `user` and
`user:notification`.

The backend must hold the connections. `@dwk/activitypub` does, with no
configuration, in the Durable Object of the actor. A different backend needs the
`streams` member of `MastodonBackend`, and sends with `sendStreamEvent`.

If your Worker puts headers on each response, give a `101` response back as it is, or
copy it with `new Response(null, response)`. A copy without the `webSocket` closes
the connection.

## Spec

`spec/packages/mastodon-api.md` — authoritative requirements. Design:
`spec/mastodon-client-api.md` (issue #327).

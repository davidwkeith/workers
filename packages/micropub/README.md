# `@dwk/micropub`

> Micropub create/update/delete endpoint with R2 media endpoint. Consumes IndieAuth tokens.

Part of the [`@dwk` IndieWeb + Solid cohort](../../README.md). See the
[package specification](../../spec/packages/micropub.md) for the full requirements.

A [Micropub](https://micropub.spec.indieweb.org/) server that runs as a
Cloudflare Worker. It accepts both JSON and form-encoded requests, authorizes
every request with a DPoP-bound IndieAuth access token (issued by
[`@dwk/indieauth`](../indieauth)), stores published posts as microformats2 source
in D1, and backs its media endpoint with R2.

## Usage

```ts
import { createMicropub, createMicropubContactStore } from "@dwk/micropub";

const micropub = createMicropub({
  baseUrl: "https://example.com",
  // the site owner's IndieAuth profile URL; tokens minted for any other `me`
  // are rejected even if they carry the right scope
  me: "https://example.com/",
  // optional: defaults are `${origin}/micropub` and `${origin}/media`
  micropubEndpoint: "https://example.com/micropub",
  mediaEndpoint: "https://example.com/media",
  syndicateTo: [{ uid: "https://news.example/@me", name: "Example News" }],
  // Proposed extensions stay opt-in. These are metadata for the site's
  // serving/access-control layer; Micropub itself does not enforce them.
  extensions: { proposed: true },
  audiences: [{ uid: "family", name: "Family" }],
  contacts: createMicropubContactStore,
});

export default {
  fetch(request, env, ctx) {
    return micropub(request, env, ctx);
  },
};
```

### Bindings (declared `Env` fragment)

The handler fails loudly at startup if any of these are missing:

- `MEDIA` — R2 bucket backing the media endpoint.
- `MICROPUB_DB` — D1 database holding published post records.
- `AUTH_DB` — the `@dwk/indieauth` issued-token store, consulted for revocation.
- `TOKEN_SIGNING_KEY` — the secret the IndieAuth token endpoint signs tokens with.

### What it implements

- **Create** (`h-entry` etc.) from JSON, form-encoded, and `multipart/form-data`
  bodies — the latter folds uploaded files (e.g. `photo`) into the post.
- **Update** (JSON `replace`/`add`/`delete`), **delete**, and **undelete**
  (soft, reversible).
- **Media endpoint**: streams uploads to R2 and serves them back. The type comes
  from the file's first bytes; a file that is not the picture, video or sound
  that the client says is refused with `400`.
- **Queries**: `q=config`, `q=source` (with a `properties[]` filter), and
  `q=syndicate-to`.
- **Opt-in Contacts** (`q=contact`): a private h-card address book with
  filtered, paginated listing and create/update/delete lifecycle actions.
- **Opt-in proposed metadata**: named private-post `audience` values and
  `location-visibility` (`public`, `private`, or textual-only `text`). They
  are persisted and returned by `q=source`; the site or WAC layer enforces
  access control and redaction.
- **Opt-in source-list filters**: proposed deployments can filter a `q=source`
  list by creation bounds, type, status, visibility, or exact mf2 properties;
  filtered lists use deterministic keyset cursors.
- **Opt-in Location/Venue** (`q=geo`): a read-only proximity search over an
  injected venue store, independent from post storage. See below.
- **Opt-in media-endpoint extensions**: with `extensions.proposed` on, the
  media endpoint gains a `q=source` listing (newest-first, `media` scope
  required) and by-URL lookup, a `{ "url": ... }` JSON body on upload, and
  recoverable `action=delete`/`action=undelete` (requiring both the action
  scope and `media`). Deleted blobs move to an R2 `.trash/` prefix retained
  for `mediaTrashRetentionDays` (default 30); configure an R2 lifecycle rule
  on that prefix to purge the bytes.

### Location/Venue (`q=geo`) extension

The `q=geo` extension is implemented for the proposed Location/Venue feature.
It remains disabled by default (`extensions.proposed: false`); clients must
enable the `proposed` group and configure a `venues` store to use it.

A `GET ?q=geo&uri=geo:lat,lon;u=radius` or `GET ?q=geo&lat=...&lon=...&u=...` query
returns a `geo` suggestion and nearby venues ordered by distance. **`geo` is not
a real reverse-geocoding lookup** — this first implementation echoes the query
coordinates back as `geo.label`; wiring in an actual place-name service is
future work. Each venue has `name`, `latitude`, `longitude`, and a canonical
`url` (populated by whatever writes venue rows — venue create/update/delete is
out of scope for this read-only query). Clients reference a venue via the
post's `location` property (either plain text or an `h-card` with `url`). The
store is independent of post storage — querying `q=geo` never reads post data.

```ts
import { createMicropub, createMicropubVenueStore } from "@dwk/micropub";

const micropub = createMicropub({
  baseUrl: "https://example.com",
  me: "https://example.com/",
  extensions: { proposed: true },
  venues: createMicropubVenueStore(env),
});
```

See the [package specification](../../spec/packages/micropub.md#locationvenue-qgeo-extension).

### Fediverse syndication

With `fediverse` set, `mp-syndicate-to` publishes the entry through
[`@dwk/activitypub`](../activitypub)'s owner `POST <actor>/publish`. The copy
links back to the entry (`url`), the entry records the copy as a `syndication`
URL, and deleting the entry retracts it with a `Delete` to the actor's outbox.
Only the server records such a URL: one that a client sends is left out.
Only a published post that is `public` or `unlisted` gets a copy. An update to a
draft, `private` or `contacts` retracts the copies too.

```ts
createMicropub({
  baseUrl: "https://example.com",
  me: "https://example.com/",
  fediverse: {
    publishUrl: "https://example.com/users/alice/publish",
    publishToken: env.ACTIVITYPUB_PUBLISH_TOKEN,
    // Optional: derived from publishUrl when it ends in `/publish`.
    // actorUrl: "https://example.com/users/alice",
    // outboxUrl: "https://example.com/users/alice/outbox",
  },
});
```

When the outbox does not take a retraction, the endpoint keeps it in `MICROPUB_DB`
and tries again with a later authorized request, more and more time apart and at
most a day. So that a copy does not wait for the next time that you post, also call
`createMicropubScheduled` with the same config from a
[Cron Trigger](https://developers.cloudflare.com/workers/configuration/cron-triggers/):

```ts
export default {
  fetch: createMicropub(config),
  scheduled: createMicropubScheduled(config),
};
```

See [`spec/fediverse-interop.md`](../../spec/fediverse-interop.md) (Capability 3).

Every request is authorized by an IndieAuth access token whose scope gates the
action (`create`, `update`, `delete`, `media`), with the DPoP proof-of-possession
binding completed via [`@dwk/dpop`](../dpop) and revocation checked against the
strongly-consistent token store. To let clients that predate DPoP post, set
`acceptBearerTokens: true` here and `bearerTokens` on `@dwk/indieauth` (both
off by default; see the [spec](../../spec/packages/micropub.md#auth--security)).

## License

[ISC](../../LICENSE)

# `@dwk/standard-site`

| | |
|---|---|
| **Type** | endpoint (+ lib) |
| **Ships a DO?** | no |
| **Standard** | [Standard.site](https://standard.site/docs/introduction/) records ([publication](https://standard.site/docs/lexicons/publication/), [document](https://standard.site/docs/lexicons/document/)) · [OAuth for AT Protocol](https://atproto.com/specs/oauth) (client side) · [permissions](https://atproto.com/specs/permission) |
| **Status** | beta |

Standard.site is a set of AT Protocol record types for articles on the web. A site
that has them gets a
[better link card in Bluesky](https://atproto.com/blog/standard-site-bluesky-timeline):
the name of the publication, the author and the reading time. Other readers can
find and follow the site from the same records.

This package writes the records to the account of the site's **owner**, keeps them
equal to the public articles, and serves what verifies them.

## Relationship to other packages

- **[`@dwk/atproto-oauth`](atproto-oauth.md)** signs *visitors* in and keeps no
  access to their accounts. This package needs access to *one* account, the
  owner's, for as long as the owner wants. It is a separate OAuth client with its
  own id, key, scope and tokens. It uses only the protocol steps of
  `@dwk/atproto-oauth/client`.
- **[`@dwk/atproto-pds`](atproto-pds.md)** is not needed. The records go to the
  account that the owner has, wherever it is.
- **[Anglesite](https://github.com/Anglesite/Anglesite)** writes the same records
  itself when it publishes a site, from the site's files. A site needs **one**
  writer. Use this package when Anglesite does not publish the site, or when a
  Worker has the articles and they must not wait for the next publish. To change from
  this package to another writer, disconnect and leave the records: a writer with the
  same key rule and the same publication key takes them over, if the articles also
  keep their addresses (a trailing slash counts) and their dates to the millisecond.
  If they do not, delete the records on the owner's page before the change, because
  the other writer does not know them.
- **[`@dwk/micropub`](micropub.md)** or a static site generator has the articles.
  This package does not know where they come from.

## Functional requirements

### Records

- One `site.standard.publication` for the site, and one `site.standard.document`
  for each article. The fields and the limits are the ones of the lexicons. Texts
  over a limit are cut between two characters.
- `textContent`, from which Bluesky computes the reading time, MUST NOT be cut. A
  text over 100,000 bytes is left out.
- **The address of a record is computed, not given.** The record key is a
  [TID](https://atproto.com/specs/tid): its time is the article's publication date,
  and its clock id comes from a hash of the publication's key and the article's
  path. So a page can name its
  record with no list from an earlier run, and a second run cannot make a second
  record. A new path or a new publication date makes a new record; the old one is
  deleted.
- **The key rule** (`stableRkey(date, seed)`) MUST NOT change, and every tool that
  writes the records of one site MUST use the same one. Otherwise an article gets a
  record from each tool. For a document, `date` is `publishedAt` and `seed` is the
  record key of the publication, a line feed (`U+000A`), and `path`:

  1. `hash` = 32-bit [FNV-1a](https://datatracker.ietf.org/doc/draft-eastlake-fnv/)
     of the UTF-8 bytes of `seed`.
  2. `micros` = milliseconds of `date` since 1970 (0 if earlier) × 1000, plus
     `(hash >>> 10) mod 1000`.
  3. The key is the [TID](https://atproto.com/specs/tid) with the timestamp `micros`
     and the clock id `hash & 0x3ff`.

  The path is part of the seed because two articles can have the same date. The
  publication's key is part of it because one account can have two sites, and an
  article of each can have the same date and path: without it, one record would
  replace the other. `path` is percent-encoded, as in the article's address.
- **The publication's key is thus part of every document key.** A tool that takes
  over the records of a site MUST use the same publication key. With another one,
  every article gets a second record.
- Test values, for each tool that writes these records (`records.test.ts` has the
  same ones):

  | `publishedAt` | Publication key | `path` | Document key |
  | --- | --- | --- | --- |
  | `2026-12-26T10:00:00.000Z` | `3lwafzkjqm25s` | `/posts/hello` | `3n5ku2ismhbom` |
  | `2026-12-26T10:00:00.000Z` | `2xewzdeb5bjyt` | `/posts/hello` | `3n5ku2isma6c3` |
  | `2026-12-26T10:00:00.000Z` | `3lwafzkjqm25s` | `/posts/hello/` | `3n5ku2isme2wb` |
  | `2022-07-08T10:00:00.250Z` | `3lwafzkjqm25s` | `/blog/caf%C3%A9/` | `3j5d33ysb2ysi` |
  | `1969-07-20T20:17:40.000Z` | `3lwafzkjqm25s` | `/` | `222222222rewq` |
  | `2026-01-01T00:00:00Z` | `3lwafzkjqm25s` | `/notes/hello/` | `3mbd3542knjsl` |

  `stableRkey` alone: `2026-12-26T10:00:00.000Z` and the seed `/posts/hello` give
  `3n5ku2ismwgze`.
- `@dwk/standard-site/records` has this part. It is pure and has no dependency, so
  that a static site generator can use it.

### Verification

- `GET /.well-known/site.standard.publication` answers with the `at://` address of
  the publication. If the publication is not at the root of its host, its path
  [comes after that](https://standard.site/docs/verification/).
- `standardSiteLinks` gives the `<link>` elements: `site.standard.document` and
  `site.standard.publication` for an article, and the second one for the home page.
  They MUST be in the HTML that the server sends, because
  [Bluesky's crawler runs no scripts](https://github.com/bluesky-social/atproto/discussions/4978).

### Synchronization

- `syncStandardSite(config, env, documents)` does one run. The composer calls it on
  a schedule with **all** public articles.
- The composer MUST pass no article that is a draft, private, for contacts only or
  unlisted. The package has no field for this, because the only safe rule is that
  such an article never arrives here.
- The composer MUST throw, and not pass an empty list, when it cannot read the
  articles. An empty list deletes the records.
- A run deletes first, then writes the publication, then the articles. It does at
  most `maxWritesPerRun` changes (default 10), because the cron jobs of a Worker
  share one limit of subrequests. The next run goes on.
- A run without a difference makes no request to the account.
- A run deletes only records that this package wrote for this publication.
- An article that is not valid, or that the server refuses, does not hold back the
  others: a later run tries it again, after everything else and the oldest attempt
  first. The same is true when the server fails for one record.
- An article that is in the list but not valid keeps the record that it has, and the
  owner's page names the problem. This does not work for a date or a path that is
  not valid: the address of the record comes from these two, so the old record
  belongs to no article and is deleted.
- A write or a deletion is confirmed only when the server answers. If the answer
  gets lost, a later run does it again, also when the article went back to its old
  content.
- A run decides what to do after it has the lease, and starts no change shortly
  before the lease ends.

### Connecting the account

- The owner's page has the actions *connect*, *disconnect* (the records stay) and
  *delete all records, then disconnect*. `authenticateOwner` guards it. The package
  has no sign-in for the owner of its own.
- The account is fixed in the configuration. The callback MUST refuse any other
  account, and give its access back.
- Connecting writes nothing. The next runs write **all** records again, because the
  account can have changed while nothing was connected.
- Access that the site forgets MUST also end at the server: the old one when the
  owner connects again, and tokens that arrive after the owner disconnects. If the
  server does not confirm a disconnect, the page tells the owner.

## Decisions

- **The least access.** The scope is `atproto`, `repo:site.standard.publication`
  and `repo:site.standard.document`, and `blob:image/*` only if there is an icon.
  The site cannot post, read messages or change the profile. An app password can do
  much more, and `include:site.standard.authFull` adds two record types that are
  for readers.
- **Confidential client.** The profile ends the sessions of a public client after
  [two weeks](https://atproto.com/specs/oauth). A client key takes that limit away.
  The package makes the key on first use, so the owner has no new secret to set.
- **Tokens and keys are sealed** with AES-GCM, with a key from `TOKEN_SIGNING_KEY`
  (HKDF, own label). A copy of the database gives no access to the account. After
  a change of that secret, the owner connects again.
- **One user of the connection at a time.** A refresh token works once. A run holds
  a lease in D1, stores new tokens before it uses them, and every write to the
  connection names the lease.
- **Reconciliation, not hooks.** An edit, a deletion, an article that became private
  and a failed run are the same case: the list and the records differ.
- **The callback has no owner sign-in.** A sign-in such as Cloudflare Access guards
  only its own address. Instead, the same browser must have started, `state` works
  once, and the account must be the site's.

## Bindings (declared `Env` fragment)

- **D1** `AUTH_DB`: tables `standard_site_clients`, `standard_site_pending`,
  `standard_site_connections` and `standard_site_records`, made on first use. The
  database can be the one of `@dwk/indieauth`.
- **Secret** `TOKEN_SIGNING_KEY`: can be the one of `@dwk/indieauth`.

## Config

- `publication` (required): `did`, `rkey`, `url`, `name`, and optionally
  `description` and `showInDiscover`. `rkey` is a constant that the site chooses
  once (`stableRkey` makes one).
- `authenticateOwner` (required).
- `icon`: `key`, `mimeType` and `load`.
- `ownerUrl`: the address of the owner's page, when the owner's sign-in guards
  another address than `basePath`.
- `basePath` (default `/standard-site`), `clientName`, `maxWritesPerRun`,
  `plcDirectoryUrl`, `dohUrl`, `fetch`, `now`, `logger`, `metrics`.

## Catalog

The entry in `catalog.json` has the routes and no trigger. A trigger names a factory
that the composer can call with a configuration only, and a run also needs the list
of articles. The composer schedules `syncStandardSite` itself.

## Conformance / testing

- There is no published test suite. The unit tests run against an in-process
  authorization server and repository, which check client assertions, DPoP proofs
  with `ath` and nonces, one-time refresh tokens and scopes.
- `standard-site-live` in `conformance/status.json` is a manual run with a real
  account ([`conformance/standard-site-qa.md`](../../conformance/standard-site-qa.md)).
  It is `pending`, and it blocks a stable release.
- The conformance target does not mount this package: its records would be public
  records in a real account.

## Not covered

- Cover images, `content`, `contributors` and `bskyPostRef` of a document, and the
  theme of a publication.
- Posts on Bluesky about new articles.
- Records that were made by another tool, or by this one before its D1 tables were
  lost. A record with the same address is replaced; others stay.
- Copies. Records are public, and other servers keep them. A deletion tells those
  servers to delete the record, and nobody can make sure that they do.

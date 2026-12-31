# @dwk/store

## 1.1.0

### Minor Changes

- 14d707d: Add `Store.copy(from, to)` and `Store.transaction(fn)`. `copy` copies the record
  of a resource: the copy of a blob points at the same R2 object, so no byte is read
  or written. `transaction` commits the synchronous writes in `fn` together, or none
  of them. Stored data and the other methods do not change.

## 1.0.2

### Patch Changes

- fd421f9: Keep a file that is in use again, and answer success for a write that is stored.

  - `@dwk/store` uploads a streamed body again when no resource points at the object that is already in R2. Before, the object kept its old upload date, and the clean-up job could delete it when a large file was deleted and stored again more than an hour later.
  - `@dwk/store` writes the time of the upload in the metadata of each object (`stored-at`). The clean-up job uses it to keep an object that is in use again, also when a message to `GC_DB` was lost.
  - `@dwk/store` makes the `orphan_blobs` table when the first replaced or deleted file comes before the first run of the clean-up job.
  - `@dwk/solid-pod` and `@dwk/remotestorage` answer success when a write is stored but `GC_DB` does not take its old file. An alarm sends it again after 5 minutes. The new events `solid.gc.forward_failed` and `remotestorage.gc.forward_failed` tell you about it.

## 1.0.2-beta.0

### Patch Changes

- fd421f9: Keep a file that is in use again, and answer success for a write that is stored.

  - `@dwk/store` uploads a streamed body again when no resource points at the object that is already in R2. Before, the object kept its old upload date, and the clean-up job could delete it when a large file was deleted and stored again more than an hour later.
  - `@dwk/store` writes the time of the upload in the metadata of each object (`stored-at`). The clean-up job uses it to keep an object that is in use again, also when a message to `GC_DB` was lost.
  - `@dwk/store` makes the `orphan_blobs` table when the first replaced or deleted file comes before the first run of the clean-up job.
  - `@dwk/solid-pod` and `@dwk/remotestorage` answer success when a write is stored but `GC_DB` does not take its old file. An alarm sends it again after 5 minutes. The new events `solid.gc.forward_failed` and `remotestorage.gc.forward_failed` tell you about it.

## 1.0.1

### Patch Changes

- 8a73a05: Folder operations over WebDAV touch only the folder that was named.

  - `list(prefix)` and the dead properties match a path exactly. Letter case counts, and a long path is no longer an error.
  - A `COPY` or `MOVE` onto a folder that contains the source gives `409` and changes nothing.

## 1.0.0

### Minor Changes

- 65cab2c: Initial monorepo scaffold: ESM-only TypeScript packages, vitest test harness
  (Node for the pure libs, workerd via @cloudflare/vitest-pool-workers for the
  runtime-bound packages), changesets release management, and CI.
- 0c21c6b: Add `@dwk/remotestorage` — an Unhosted-style remoteStorage
  (draft-dejong-remotestorage) personal data vault that rides on the **same**
  `@dwk/store` backing store the Solid Pod uses (issue #105).

  - **`createRemoteStorage(config)`** returns the standard
    `(request, env, ctx) => Promise<Response>` front door, mountable under any path
    prefix; **`RemoteStorageObject`** is the per-account Durable Object (the
    consistency authority, reusing `@dwk/store`'s blob tier); and
    **`createRemoteStorageGc(config)`** is the shared R2 GC cron handler.
  - **Documents:** `GET`/`HEAD`/`PUT`/`DELETE` with strong `ETag`s, `If-Match` /
    `If-None-Match: *` conditional writes checked TOCTOU-free inside the store
    transaction (`412`), oversized bodies streamed straight to R2, and `409`
    document↔folder name-collision detection.
  - **Folders:** `GET <path>/` returns the `application/ld+json` folder
    description (immediate children + per-subfolder aggregate ETags) with a folder
    `ETag` derived from a SHA-256 over **every** descendant, so it changes whenever
    anything in the subtree does. Folders are virtual; an empty folder still
    answers `200`.
  - **Auth:** plain OAuth 2.0 bearer tokens (built-in JWKS verifier or an
    injectable hook for opaque/introspected tokens) with per-module `:r`/`:rw`
    **scopes** and a public `/public/` document tree (folder listings never
    public). Permissive CORS on every response, preflight answered at the edge.
  - **Discovery:** `remoteStorageLink()` builds the WebFinger link advertising a
    user's storage root and OAuth endpoint for `@dwk/webfinger`.

  `@dwk/store` gains a single **generic** `Store.list(prefix)` projection — every
  resource pointer whose key starts with `prefix`, with `LIKE` metacharacters
  escaped — used here to derive folder listings/ETags. It ascribes no meaning to
  `/` or "folders", so it does not taint the store with remoteStorage assumptions
  (`@dwk/solid-pod` could use it for LDP container enumeration too).

- ee7531f: Implement `@dwk/store`: a single storage interface over the DO-SQLite quad store
  and R2 blob bodies, run inside the `@dwk/solid-pod` Durable Object.
  Transactional quad reads/writes and N3-Patch `deletes`+`inserts` apply in one
  `transactionSync`, with TOCTOU-free `If-Match` check-and-write. Blob bodies are
  content-addressed and copy-on-write (write the new R2 object, then atomically
  flip the DO pointer), streamed on read and never buffered. Size-threshold
  routing keeps small RDF in SQLite and offloads bodies over the ~2 MB DO-cell
  ceiling to R2. Deletes drop the pointer first and record orphaned keys to a
  transactional outbox in the same SQLite transaction; `forwardOrphans` drains it
  into a shared D1 tracking store and `collectGarbage` reclaims R2 objects after a
  safety window using only D1 and R2 — never sweeping or waking a per-pod Durable
  Object.
- 9c3f652: Close two TOCTOU windows where a containment/conflict invariant was checked
  outside the write transaction (#303). Because the Durable Object interleaves at
  `await` points (streaming bodies), a concurrent write between the read and the
  write could corrupt the invariant.

  - `@dwk/store` gains a `preserveWhere` write option: quads matching the predicate
    (e.g. a container's server-managed `ldp:contains`) are re-read **inside** the
    write transaction and merged into the new quad set, so a replacing write can't
    clobber a membership triple a concurrent child write committed since the caller
    built its quad list.
  - `@dwk/solid-pod` uses it for RDF `PUT` to an existing container instead of
    reading `ldp:contains` outside the `putResource` transaction, so a concurrent
    child `POST` no longer has its membership triple silently dropped by a stale
    snapshot.
  - `@dwk/remotestorage` re-runs its document↔folder collision check inside the
    write transaction via the store `guard` (a `409` now rolls the write back
    atomically), so two racing PUTs to related paths can't both commit into the
    document-shadows-folder collision draft §6 forbids. The pre-write check is
    kept as a cheap early reject.

- f64ab9b: Track per-resource **byte size** and **last-modified time** in `@dwk/store` and
  surface them on `ResourceMeta` (`size`, `modifiedAt`), so consumers get real
  file metadata without an extra read (#169).

  - `@dwk/store`: a `size` column is added to the `resources` table (with an
    idempotent migration for pods predating it) and recorded on every write — the
    blob write path measures the R2 object's byte size, and inline RDF records its
    source byte length via a new optional `WriteOptions.size`. `mtime` reuses the
    existing `updated_at`. `head()` and `list()` now return both. Size is `0` for
    resources with no canonical byte body (e.g. containers).
  - `@dwk/solid-pod`: the WebDAV adapter drops its `getlastmodified` stand-in and
    its extra `readBlob`-for-size, reporting the store's real `size`/`modifiedAt`
    in PROPFIND/HEAD/GET. A stable, accurate `getlastmodified` no longer makes OS
    clients see a perpetually-changing file, and a `Depth: 1` listing is a pure
    SQLite scan with no per-child R2 round-trip.

### Patch Changes

- 25d9cec: Coordinated beta iteration: roll all published packages to the next prerelease
  (`0.1.0-beta.1`). No public API changes.
- 4cd36af: Add a `bugs` field to every publishable package manifest, so the npm package
  page links to the repository issue tracker instead of omitting the "report
  issues" link entirely. Metadata only — no runtime or API change.
- ac90fce: Tidy package metadata for cross-package consistency.

  - **`@dwk/microsub`:** exclude `src/test-harness.ts` from the published `files`
    array so the Miniflare test harness no longer ships in the tarball, matching
    every other Durable-Object/`workerd` package.
  - **`keywords`:** backfill an npm `keywords` array on the packages that lacked
    one, so all published packages carry discovery keywords in the same style.
  - **`index.ts` doc comments:** normalize the spec pointer to the
    `@see spec/packages/<name>.md` tag (instead of prose or a missing pointer) on
    the libs whose headers had drifted, per the repo convention.

- b1e4180: Close three DPoP `jti` replay-enforcement gaps in `@dwk/solid-pod` writes
  (issue #34):

  - **Replay TTL now covers the full proof-acceptance window.** `@dwk/dpop`
    accepts a proof whose `iat` lands anywhere in `±DEFAULT_MAX_AGE_SECONDS`, so a
    single proof stays valid across a `2 × DEFAULT_MAX_AGE_SECONDS` span. The
    replay row's TTL is anchored to that window (`2 × DEFAULT_MAX_AGE_SECONDS`)
    instead of a bare 5 minutes, so a row can no longer be pruned while its proof
    is still cryptographically acceptable.
  - **A `jti` is consumed atomically with the write.** Replay consumption moved
    from before the write into the store's write `transactionSync`, after the
    `If-Match` / `solid:where` preconditions pass. A `412` (stale ETag) or `409`
    (patch no-match) now rolls the replay row back with the write, leaving the
    proof reusable for a legitimate retry instead of burning it. `@dwk/store`
    gains a transactional `guard` hook on `WriteOptions` (generalizing the
    existing delete guard), run inside the write transaction after the
    precondition check, so `writeQuads` / `patchQuads` / `putBlob` can commit the
    replay row atomically with the write.
  - **Anonymous writes are gated by config.** A tokenless (proof-less) write
    carries no `jti` and therefore no replay / anti-abuse protection. Such a write
    is now refused `401` by default even where a public-write ACL
    (`acl:agentClass foaf:Agent`) would permit it; set the new
    `allowAnonymousWrites: true` to opt into public write as an explicit,
    documented tradeoff.

- ce0a851: Fix a TOCTOU in `@dwk/solid-pod` write/delete preconditions (#29). Create-only
  (`If-None-Match: *`) and `If-Match` were evaluated against `store.head()`
  outside the write transaction, with an `await request.arrayBuffer()` between the
  check and the transactional write — so two concurrent `PUT If-None-Match: *`
  could both pass and both write, breaking the create-only guarantee.

  `@dwk/store` now takes `ifNoneMatch` in `WriteOptions` and enforces both
  preconditions inside the same `transactionSync` as the pointer write, and
  `delete` accepts an optional in-transaction `guard`. `@dwk/solid-pod` threads
  the request preconditions into the store write and re-checks LDP container
  emptiness inside the delete transaction, closing the check-and-write gap.

- f3332f2: Fix content-addressed blob keys causing cross-resource ETag collisions and
  shared `Content-Type` overwrites (#40). Blob keys stay content-addressed
  (`sha256-…`) so identical bytes still dedupe to one R2 object, but two side
  effects are removed:

  - **ETag collisions:** `putBlob` derived the ETag from the content hash, so two
    distinct resources holding identical bytes returned the same ETag — an
    `If-Match` against resource A's ETag would also be satisfied by an unrelated
    resource B. Blob ETags are now fresh per-write opaque validators
    (`randomEtag()`), matching how RDF writes already behave, while the content
    hash remains the R2 key for dedup.
  - **Shared-key `Content-Type` overwrite:** each write re-`put` the shared
    content-addressed object with its own `httpMetadata.contentType`, so a
    direct/public bucket read of one resource could return another writer's
    content type. The per-object `httpMetadata` claim is dropped; the
    authoritative content type lives on the per-resource pointer and reads go
    through the Worker.

- 4ab1926: Harden the blob GC resurrection guard against the timestamp race that could
  delete a live, resurrected object (#33). Because blob keys are content-addressed,
  a deleted key can be legitimately resurrected by a later `putBlob` of identical
  content, and the old guard decided liveness purely by comparing R2's
  second-resolution `uploaded` against the DO's `enqueued_at` — racy across the
  `head`→`delete` window and across clock skew / sub-second deletes-then-recreates.

  - `collectGarbage` is now **version-conditional**: it captures the object's R2
    `version` at `head` time and re-checks it immediately before deleting, so a
    resurrection landing in that window aborts the delete (R2 bindings have no
    atomic conditional delete; this head→delete recheck is the tightest guard
    available). The timestamp heuristic now requires `uploaded` to exceed
    `enqueued_at` by a configurable `clockSkewMs` margin (default 5s).
  - `putBlob`'s resurrection guard now also cancels an **already-forwarded** GC
    row, not just the local outbox row: forwarded outbox rows are retained for a
    retention window and a resurrection records an "un-orphan" tombstone that
    `forwardOrphans` propagates to the shared store (cancels before inserts).
  - The shared `orphan_blobs` D1 table dedups on a UNIQUE `blob_key`, keeping the
    **max** `enqueued_at`, so at-least-once forwarding and re-orphaning never
    shorten a key's safety window.

- dd82841: Fix `putBlob` leaking an unreclaimable R2 orphan on a precondition failure
  (#32). The content-addressed `put` happened unconditionally before the
  transaction that evaluates `If-Match` / `If-None-Match`, so a failed
  precondition left a freshly-written object that was never recorded to the
  orphan outbox — and the full-sweep-free GC (which only reclaims keys reported
  via the outbox) could never discover it.

  `putBlob` now pre-checks the precondition against the current pointer before
  writing to R2, so a deterministic failure rejects without landing an object.
  The in-transaction check remains the TOCTOU-free authority; if the transaction
  rolls back after the object has landed — a concurrent write moving the pointer,
  or any other failure — the just-written key is recorded to the outbox (when no
  live resource references it) before the original error is re-thrown, so GC can
  still reclaim it.

- e6fee8e: Streamed blob writes now enroll their transient staging key in the same
  transactional orphan outbox ordinary resource deletes use, from the moment the
  key is created. Previously an isolate evicted mid-write (OOM/wall-clock) could
  leak the staging object in R2 forever, since cleanup only ran in a `finally`
  block; a leaked staging key is now forwarded and reclaimed by the existing cron
  GC after its safety window, same as any other orphan.
- 05ee6b2: Stop buffering the full body on the blob **write** path, honouring the
  "stream R2 bodies through the Worker — never buffer a blob in the DO" mandate
  (#31). Previously three write paths materialised the entire body in memory —
  exactly for the oversized bodies routed to R2 because they exceed the ~2 MB cell
  ceiling (up to the 128 MB limit).

  - `@dwk/store`: `putBlob` now accepts a `ReadableStream`/`Blob` and hashes it
    with a `DigestStream` while streaming it to a staging key, then promotes the
    staged object to its content-addressed key (skipped when an identical body
    already exists, so writes still dedupe) — the DO never holds the whole body.
    In-memory `ArrayBuffer`/`Uint8Array` inputs keep the direct write path.
  - `@dwk/solid-pod`: `#writeBody` routes on the declared `Content-Length` — a
    body known to fit the cell is read into memory (bounded) and, if RDF, parsed
    into quads; anything larger is streamed straight to R2. An undeclared length
    is probed only up to the ceiling; a body that overflows the probe is rejected
    with `411 Length Required` rather than buffered whole. The front door forwards
    `Content-Length` to the DO for this routing.
  - `@dwk/micropub`: the media endpoint and multipart create now reject an upload
    whose `Content-Length` exceeds `maxMediaBytes` (with `413`) _before_
    `formData()` reads the body into memory.

- Updated dependencies [65cab2c]
- Updated dependencies [25d9cec]
- Updated dependencies [4cd36af]
- Updated dependencies [ac90fce]
- Updated dependencies [3a806d9]
- Updated dependencies [3e505be]
- Updated dependencies [9224fd7]
- Updated dependencies [6b731dc]
  - @dwk/rdf@1.0.0

## 1.0.0-beta.2

### Patch Changes

- Updated dependencies [6b731dc]
  - @dwk/rdf@1.0.0-beta.2

## 1.0.0-beta.1

### Major Changes

- Synchronized `v1.0.0-beta.1` release: every package in the workspace is bumped
  to the same version for this coordinated beta milestone. After this release,
  `.changeset/config.json`'s `fixed` group is removed so packages resume
  independent versioning and drift apart again.

### Patch Changes

- Updated dependencies
  - @dwk/rdf@1.0.0-beta.1

## 0.1.0-beta.5

### Patch Changes

- 4cd36af: Add a `bugs` field to every publishable package manifest, so the npm package
  page links to the repository issue tracker instead of omitting the "report
  issues" link entirely. Metadata only — no runtime or API change.
- Updated dependencies [4cd36af]
  - @dwk/rdf@0.1.0-beta.4

## 0.1.0-beta.4

### Minor Changes

- 9c3f652: Close two TOCTOU windows where a containment/conflict invariant was checked
  outside the write transaction (#303). Because the Durable Object interleaves at
  `await` points (streaming bodies), a concurrent write between the read and the
  write could corrupt the invariant.

  - `@dwk/store` gains a `preserveWhere` write option: quads matching the predicate
    (e.g. a container's server-managed `ldp:contains`) are re-read **inside** the
    write transaction and merged into the new quad set, so a replacing write can't
    clobber a membership triple a concurrent child write committed since the caller
    built its quad list.
  - `@dwk/solid-pod` uses it for RDF `PUT` to an existing container instead of
    reading `ldp:contains` outside the `putResource` transaction, so a concurrent
    child `POST` no longer has its membership triple silently dropped by a stale
    snapshot.
  - `@dwk/remotestorage` re-runs its document↔folder collision check inside the
    write transaction via the store `guard` (a `409` now rolls the write back
    atomically), so two racing PUTs to related paths can't both commit into the
    document-shadows-folder collision draft §6 forbids. The pre-write check is
    kept as a cheap early reject.

### Patch Changes

- e6fee8e: Streamed blob writes now enroll their transient staging key in the same
  transactional orphan outbox ordinary resource deletes use, from the moment the
  key is created. Previously an isolate evicted mid-write (OOM/wall-clock) could
  leak the staging object in R2 forever, since cleanup only ran in a `finally`
  block; a leaked staging key is now forwarded and reclaimed by the existing cron
  GC after its safety window, same as any other orphan.
- Updated dependencies [3e505be]
  - @dwk/rdf@0.1.0-beta.3

## 0.1.0-beta.3

### Minor Changes

- f64ab9b: Track per-resource **byte size** and **last-modified time** in `@dwk/store` and
  surface them on `ResourceMeta` (`size`, `modifiedAt`), so consumers get real
  file metadata without an extra read (#169).

  - `@dwk/store`: a `size` column is added to the `resources` table (with an
    idempotent migration for pods predating it) and recorded on every write — the
    blob write path measures the R2 object's byte size, and inline RDF records its
    source byte length via a new optional `WriteOptions.size`. `mtime` reuses the
    existing `updated_at`. `head()` and `list()` now return both. Size is `0` for
    resources with no canonical byte body (e.g. containers).
  - `@dwk/solid-pod`: the WebDAV adapter drops its `getlastmodified` stand-in and
    its extra `readBlob`-for-size, reporting the store's real `size`/`modifiedAt`
    in PROPFIND/HEAD/GET. A stable, accurate `getlastmodified` no longer makes OS
    clients see a perpetually-changing file, and a `Depth: 1` listing is a pure
    SQLite scan with no per-child R2 round-trip.

## 0.1.0-beta.2

### Patch Changes

- Coordinated beta iteration: roll all published packages to the next prerelease
  (`0.1.0-beta.2`). No public API changes.
- Updated dependencies
  - @dwk/rdf@0.1.0-beta.2

## 0.1.0-beta.1

### Patch Changes

- 25d9cec: Coordinated beta iteration: roll all published packages to the next prerelease
  (`0.1.0-beta.1`). No public API changes.
- Updated dependencies [25d9cec]
  - @dwk/rdf@0.1.0-beta.1

## 0.1.0-beta.0

### Minor Changes

- 65cab2c: Initial monorepo scaffold: ESM-only TypeScript packages, vitest test harness
  (Node for the pure libs, workerd via @cloudflare/vitest-pool-workers for the
  runtime-bound packages), changesets release management, and CI.
- 0c21c6b: Add `@dwk/remotestorage` — an Unhosted-style remoteStorage
  (draft-dejong-remotestorage) personal data vault that rides on the **same**
  `@dwk/store` backing store the Solid Pod uses (issue #105).
  - **`createRemoteStorage(config)`** returns the standard
    `(request, env, ctx) => Promise<Response>` front door, mountable under any path
    prefix; **`RemoteStorageObject`** is the per-account Durable Object (the
    consistency authority, reusing `@dwk/store`'s blob tier); and
    **`createRemoteStorageGc(config)`** is the shared R2 GC cron handler.
  - **Documents:** `GET`/`HEAD`/`PUT`/`DELETE` with strong `ETag`s, `If-Match` /
    `If-None-Match: *` conditional writes checked TOCTOU-free inside the store
    transaction (`412`), oversized bodies streamed straight to R2, and `409`
    document↔folder name-collision detection.
  - **Folders:** `GET <path>/` returns the `application/ld+json` folder
    description (immediate children + per-subfolder aggregate ETags) with a folder
    `ETag` derived from a SHA-256 over **every** descendant, so it changes whenever
    anything in the subtree does. Folders are virtual; an empty folder still
    answers `200`.
  - **Auth:** plain OAuth 2.0 bearer tokens (built-in JWKS verifier or an
    injectable hook for opaque/introspected tokens) with per-module `:r`/`:rw`
    **scopes** and a public `/public/` document tree (folder listings never
    public). Permissive CORS on every response, preflight answered at the edge.
  - **Discovery:** `remoteStorageLink()` builds the WebFinger link advertising a
    user's storage root and OAuth endpoint for `@dwk/webfinger`.

  `@dwk/store` gains a single **generic** `Store.list(prefix)` projection — every
  resource pointer whose key starts with `prefix`, with `LIKE` metacharacters
  escaped — used here to derive folder listings/ETags. It ascribes no meaning to
  `/` or "folders", so it does not taint the store with remoteStorage assumptions
  (`@dwk/solid-pod` could use it for LDP container enumeration too).

- ee7531f: Implement `@dwk/store`: a single storage interface over the DO-SQLite quad store
  and R2 blob bodies, run inside the `@dwk/solid-pod` Durable Object.
  Transactional quad reads/writes and N3-Patch `deletes`+`inserts` apply in one
  `transactionSync`, with TOCTOU-free `If-Match` check-and-write. Blob bodies are
  content-addressed and copy-on-write (write the new R2 object, then atomically
  flip the DO pointer), streamed on read and never buffered. Size-threshold
  routing keeps small RDF in SQLite and offloads bodies over the ~2 MB DO-cell
  ceiling to R2. Deletes drop the pointer first and record orphaned keys to a
  transactional outbox in the same SQLite transaction; `forwardOrphans` drains it
  into a shared D1 tracking store and `collectGarbage` reclaims R2 objects after a
  safety window using only D1 and R2 — never sweeping or waking a per-pod Durable
  Object.

### Patch Changes

- ac90fce: Tidy package metadata for cross-package consistency.
  - **`@dwk/microsub`:** exclude `src/test-harness.ts` from the published `files`
    array so the Miniflare test harness no longer ships in the tarball, matching
    every other Durable-Object/`workerd` package.
  - **`keywords`:** backfill an npm `keywords` array on the packages that lacked
    one, so all published packages carry discovery keywords in the same style.
  - **`index.ts` doc comments:** normalize the spec pointer to the
    `@see spec/packages/<name>.md` tag (instead of prose or a missing pointer) on
    the libs whose headers had drifted, per the repo convention.

- b1e4180: Close three DPoP `jti` replay-enforcement gaps in `@dwk/solid-pod` writes
  (issue #34):
  - **Replay TTL now covers the full proof-acceptance window.** `@dwk/dpop`
    accepts a proof whose `iat` lands anywhere in `±DEFAULT_MAX_AGE_SECONDS`, so a
    single proof stays valid across a `2 × DEFAULT_MAX_AGE_SECONDS` span. The
    replay row's TTL is anchored to that window (`2 × DEFAULT_MAX_AGE_SECONDS`)
    instead of a bare 5 minutes, so a row can no longer be pruned while its proof
    is still cryptographically acceptable.
  - **A `jti` is consumed atomically with the write.** Replay consumption moved
    from before the write into the store's write `transactionSync`, after the
    `If-Match` / `solid:where` preconditions pass. A `412` (stale ETag) or `409`
    (patch no-match) now rolls the replay row back with the write, leaving the
    proof reusable for a legitimate retry instead of burning it. `@dwk/store`
    gains a transactional `guard` hook on `WriteOptions` (generalizing the
    existing delete guard), run inside the write transaction after the
    precondition check, so `writeQuads` / `patchQuads` / `putBlob` can commit the
    replay row atomically with the write.
  - **Anonymous writes are gated by config.** A tokenless (proof-less) write
    carries no `jti` and therefore no replay / anti-abuse protection. Such a write
    is now refused `401` by default even where a public-write ACL
    (`acl:agentClass foaf:Agent`) would permit it; set the new
    `allowAnonymousWrites: true` to opt into public write as an explicit,
    documented tradeoff.

- ce0a851: Fix a TOCTOU in `@dwk/solid-pod` write/delete preconditions (#29). Create-only
  (`If-None-Match: *`) and `If-Match` were evaluated against `store.head()`
  outside the write transaction, with an `await request.arrayBuffer()` between the
  check and the transactional write — so two concurrent `PUT If-None-Match: *`
  could both pass and both write, breaking the create-only guarantee.

  `@dwk/store` now takes `ifNoneMatch` in `WriteOptions` and enforces both
  preconditions inside the same `transactionSync` as the pointer write, and
  `delete` accepts an optional in-transaction `guard`. `@dwk/solid-pod` threads
  the request preconditions into the store write and re-checks LDP container
  emptiness inside the delete transaction, closing the check-and-write gap.

- f3332f2: Fix content-addressed blob keys causing cross-resource ETag collisions and
  shared `Content-Type` overwrites (#40). Blob keys stay content-addressed
  (`sha256-…`) so identical bytes still dedupe to one R2 object, but two side
  effects are removed:
  - **ETag collisions:** `putBlob` derived the ETag from the content hash, so two
    distinct resources holding identical bytes returned the same ETag — an
    `If-Match` against resource A's ETag would also be satisfied by an unrelated
    resource B. Blob ETags are now fresh per-write opaque validators
    (`randomEtag()`), matching how RDF writes already behave, while the content
    hash remains the R2 key for dedup.
  - **Shared-key `Content-Type` overwrite:** each write re-`put` the shared
    content-addressed object with its own `httpMetadata.contentType`, so a
    direct/public bucket read of one resource could return another writer's
    content type. The per-object `httpMetadata` claim is dropped; the
    authoritative content type lives on the per-resource pointer and reads go
    through the Worker.

- 4ab1926: Harden the blob GC resurrection guard against the timestamp race that could
  delete a live, resurrected object (#33). Because blob keys are content-addressed,
  a deleted key can be legitimately resurrected by a later `putBlob` of identical
  content, and the old guard decided liveness purely by comparing R2's
  second-resolution `uploaded` against the DO's `enqueued_at` — racy across the
  `head`→`delete` window and across clock skew / sub-second deletes-then-recreates.
  - `collectGarbage` is now **version-conditional**: it captures the object's R2
    `version` at `head` time and re-checks it immediately before deleting, so a
    resurrection landing in that window aborts the delete (R2 bindings have no
    atomic conditional delete; this head→delete recheck is the tightest guard
    available). The timestamp heuristic now requires `uploaded` to exceed
    `enqueued_at` by a configurable `clockSkewMs` margin (default 5s).
  - `putBlob`'s resurrection guard now also cancels an **already-forwarded** GC
    row, not just the local outbox row: forwarded outbox rows are retained for a
    retention window and a resurrection records an "un-orphan" tombstone that
    `forwardOrphans` propagates to the shared store (cancels before inserts).
  - The shared `orphan_blobs` D1 table dedups on a UNIQUE `blob_key`, keeping the
    **max** `enqueued_at`, so at-least-once forwarding and re-orphaning never
    shorten a key's safety window.

- dd82841: Fix `putBlob` leaking an unreclaimable R2 orphan on a precondition failure
  (#32). The content-addressed `put` happened unconditionally before the
  transaction that evaluates `If-Match` / `If-None-Match`, so a failed
  precondition left a freshly-written object that was never recorded to the
  orphan outbox — and the full-sweep-free GC (which only reclaims keys reported
  via the outbox) could never discover it.

  `putBlob` now pre-checks the precondition against the current pointer before
  writing to R2, so a deterministic failure rejects without landing an object.
  The in-transaction check remains the TOCTOU-free authority; if the transaction
  rolls back after the object has landed — a concurrent write moving the pointer,
  or any other failure — the just-written key is recorded to the outbox (when no
  live resource references it) before the original error is re-thrown, so GC can
  still reclaim it.

- 05ee6b2: Stop buffering the full body on the blob **write** path, honouring the
  "stream R2 bodies through the Worker — never buffer a blob in the DO" mandate
  (#31). Previously three write paths materialised the entire body in memory —
  exactly for the oversized bodies routed to R2 because they exceed the ~2 MB cell
  ceiling (up to the 128 MB limit).
  - `@dwk/store`: `putBlob` now accepts a `ReadableStream`/`Blob` and hashes it
    with a `DigestStream` while streaming it to a staging key, then promotes the
    staged object to its content-addressed key (skipped when an identical body
    already exists, so writes still dedupe) — the DO never holds the whole body.
    In-memory `ArrayBuffer`/`Uint8Array` inputs keep the direct write path.
  - `@dwk/solid-pod`: `#writeBody` routes on the declared `Content-Length` — a
    body known to fit the cell is read into memory (bounded) and, if RDF, parsed
    into quads; anything larger is streamed straight to R2. An undeclared length
    is probed only up to the ceiling; a body that overflows the probe is rejected
    with `411 Length Required` rather than buffered whole. The front door forwards
    `Content-Length` to the DO for this routing.
  - `@dwk/micropub`: the media endpoint and multipart create now reject an upload
    whose `Content-Length` exceeds `maxMediaBytes` (with `413`) _before_
    `formData()` reads the body into memory.

- Updated dependencies [65cab2c]
- Updated dependencies [ac90fce]
- Updated dependencies [3a806d9]
- Updated dependencies [9224fd7]
  - @dwk/rdf@0.1.0-beta.0

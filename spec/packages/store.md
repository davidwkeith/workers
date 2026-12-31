# `@dwk/store`

| | |
|---|---|
| **Type** | lib |
| **Ships a DO?** | no (runs *inside* the `solid-pod` DO) |
| **Used by** | [`@dwk/solid-pod`](solid-pod.md) |

Encapsulates the **DO-SQLite quad store** + **R2 copy-on-write blob bodies**
behind a single interface, keeping endpoint packages storage-agnostic and
unit-testable.

## Functional requirements

- Expose **one storage interface** over two backends:
  - the **Durable Object SQLite** quad store (triples), and
  - **R2** for blob bodies.
- **Copy-on-write blob bodies in R2:**
  - write a new **content-addressed** key, then **atomically flip** the DO
    pointer to it;
  - the content hash is the **R2 key** (so identical bytes dedupe to one
    object), but each write's **ETag is a fresh per-resource opaque validator**,
    never the content hash — a content-addressed ETag would collide across
    distinct resources sharing the same bytes, so an `If-Match` on one could be
    satisfied by an unrelated other. For the same reason the shared R2 object
    carries **no per-object `Content-Type`**; the authoritative content type
    lives on the per-resource pointer (reads go through the Worker);
  - on delete, **drop the pointer first** and enqueue the now-orphaned key to a
    shared tracking store (a D1 table or a queue) in the same transaction; a
    cron Worker drains that list and deletes the R2 objects after a safety
    window **≥ max write duration**. The GC Worker MUST NOT scan/wake every
    per-pod DO — orphaned keys are reported by the DO at delete time, not
    discovered by a full sweep.
  - reuse an existing object **only while a resource points at it**. An object
    that no resource points at gets a new upload, with the time of the upload by
    the DO's clock in its metadata (`stored-at`). The GC Worker compares that time
    with the time of the orphan, and keeps an object that is in use again;
  - a write that is committed MUST NOT fail because the tracking store does not
    take the displaced key. The outbox keeps it, and an alarm of the DO sends it
    again.
- Treat any body over the ~2 MB DO-cell ceiling as an **opaque blob** routed to
  R2 rather than the quad store.
- Support transactional writes so `solid-pod` can apply N3 Patch
  `deletes`+`inserts` in **one SQLite transaction**, and so `If-Match`/ETag
  check-and-write is **TOCTOU-free**.
- Copy a resource as a **record, not as bytes** (`copy`): the copy of a blob
  points at the same content-addressed R2 object. `transaction` runs several
  writes as **one SQLite transaction**, so that `solid-pod` can replace a whole
  collection or leave it as it was. A failed write in it rolls all of it back,
  also when the caller caught the error. An async function is refused.
- Track **per-resource byte size and last-modified time** (`ResourceMeta.size` /
  `modifiedAt`, refreshed on every write), so consumers like the WebDAV façade
  can serve real `getcontentlength` / `getlastmodified` PROPFIND properties
  without touching the body.

## Design constraints

- Confines Cloudflare storage specifics here (and in endpoint packages), so the
  pure libs (`@dwk/wac`, `@dwk/rdf`, `@dwk/dpop`) stay runtime-free (see
  [composition-contract.md](../composition-contract.md#confinement-of-cloudflare-specifics)).
- Authoritative state lives **only** in DO SQLite and R2 — never KV (see
  [non-functional-requirements.md](../non-functional-requirements.md#consistency-rules-load-bearing)).
- **Stream R2 bodies** — never buffer a full blob in the DO.

## Testing

- Unit/integration tests under Miniflare/`workerd`: transactional quad
  read/write, copy-on-write pointer flip, delete-then-GC ordering, and the
  size-threshold routing between SQLite and R2.

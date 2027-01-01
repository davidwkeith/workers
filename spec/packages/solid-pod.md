# `@dwk/solid-pod`

| | |
|---|---|
| **Type** | endpoint + Durable Object |
| **Ships a DO?** | **yes** — the per-pod Durable Object class |
| **Standard** | [Solid Protocol](https://solidproject.org/TR/protocol) |

The hard one. An edge-native Solid Pod: a stateless Worker front door over a
per-pod Durable Object that is the consistency, authz, and notification
authority, with R2 for blob bodies. This is the **only** package that ships a
Durable Object.

## Functional requirements

### LDP resource & container model

- Support `GET / HEAD / OPTIONS / PUT / POST / PATCH / DELETE`.
- A `PUT` or `POST` whose body has an RDF `Content-Type` and does not parse MUST get
  `400`, and MUST store nothing.
- A `POST` never writes over a resource: when another request took the name in the
  meantime, it gets `409`. A `Slug` of `.` or `..`, or one that names an auxiliary
  resource, is not used, and the server chooses the name.
- Full LDP resource + container semantics.
- **The storage root container is undeletable** (Solid
  `#server-delete-protect-root-container`): a `DELETE` against it is refused
  `405` ahead of any authorization check, and the advertised `Allow` (on
  `OPTIONS` and successful responses) omits `DELETE` for that one container. The
  storage root is the pod `baseUrl`'s pathname as a container (`/` for an
  origin-root pod).
- **The storage root is always there.** The pod creates it, as an empty container,
  on the first request of any kind. A client finds it at both doors before the
  first write.

### RDF content negotiation

- Content-negotiate **Turtle** and **JSON-LD** at minimum on read (via
  [`@dwk/rdf`](rdf.md)).
- Resources are stored as **triples in the DO quad store** (via
  [`@dwk/store`](store.md)).

### Calendar events as RDF ([#172](https://github.com/davidwkeith/workers/issues/172))

- Events are stored as **ordinary WAC-gated LDP RDF resources** — there is no
  event-specific storage or authorization path. The package adds only a
  vocabulary **adapter** between the canonical [`@dwk/calendar`](calendar.md)
  `CalendarEvent` model and RDF, the Solid sibling of `@dwk/micropub`'s
  `hEventToCalendarEvent` (the cross-standard lib stays free of Solid/RDF
  assumptions, so the adapter lives here).
- **Vocabulary:** [schema.org](https://schema.org/Event) is **canonical**
  (`schema:Event`, `startDate`/`endDate`/`location`/`keywords`/…) — JSON-LD-native
  and what Solid clients expect. The W3C iCal RDF vocabulary is the documented
  alternative; the adapter emits and reads schema.org only, keeping the stored
  graph small and the round-trip unambiguous. On read it accepts both the
  `http://schema.org/` and `https://schema.org/` schemes (folded onto the
  canonical `http://`), since clients use either interchangeably.
- `calendarEventToQuads(event, subjectIri)` / `quadsToCalendarEvent(quads,
  subjectIri)` speak the flat `StoredQuad` shape `@dwk/rdf` and the DO quad store
  use, so a client serializes with `@dwk/rdf` and PUTs Turtle/JSON-LD through the
  existing LDP surface, then reads it back by parsing and reconstructing the
  model. The same record round-trips to an `.ics` `VEVENT`, JSCalendar, an
  `h-event`, and an AS2 `Event`.
- **Round-trip fidelity:** `uid` is emitted as `schema:identifier` (falling back
  to the resource IRI on read); `start`/`end` carry `xsd:date`/`xsd:dateTime`.
  Repeated `keywords`/`location` triples are an unordered set (RDF), so their
  order is not preserved. A `"tentative"` status and a floating `timeZone` have
  no schema.org projection and are not emitted.

### N3 Patch / `application/sparql-update`

- Parse the patch, then:
  1. Evaluate `solid:where` against the current graph. **No exact bind → 409.**
  2. Apply `deletes`, then `inserts`, **in one SQLite transaction.**
- Minimal match semantics only — this is **not** a SPARQL engine.
- A resource that is not stored as RDF, and a patch that adds or removes an
  `ldp:contains` of the container itself, give **`409`**: the server alone manages
  the members of a container. For the same reason, a body that is not RDF gives
  **`415`** on a container, unless it is empty, and one that is too large to parse
  gives **`413`**.
- **Bounded solver (DoS guard).** The conjunctive `where` matcher runs inside
  the single-threaded per-pod DO, so its cost is capped: the pattern may have at
  most a small number of triples, and the total candidate-match work across the
  pattern is capped regardless of resource size. A pattern that exceeds either
  bound (e.g. several all-variable `where` triples that build an `N^k`
  cartesian product) is rejected with **`400`** rather than evaluated. The
  solver only distinguishes "no bind", "exactly one bind", and "more than one
  bind", so it short-circuits once a second solution appears.

### WAC (Web Access Control)

- Walk to the nearest effective `.acl` (honoring `acl:default` on an ancestor).
- Evaluate `acl:Read` / `acl:Write` / `acl:Append` / `acl:Control`, groups,
  `acl:agentClass foaf:Agent`, and `acl:origin`.
- **`Append` authorizes insert-only patches; any delete requires `Write`.**
- Evaluation logic lives in [`@dwk/wac`](wac.md).

### Auth (Resource Server)

- **DPoP-bound bearer tokens**, validated at the Worker edge: issuer JWKS,
  `aud` / `exp` / `webid`, and proof `htu` / `htm` / `cnf.jkt` (see
  [`@dwk/dpop`](dpop.md)).
- **Strict `jti` replay** enforced in the DO for writes. Each seen `jti` is
  stored with an expiry (the proof/token `exp`, or a bounded max validity
  window) and **pruned** — periodically and/or opportunistically during write
  transactions — so the replay table cannot grow unbounded.
- Reads MAY use a short edge-cached replay window — a **documented tradeoff**.

### Concurrency

- All writes funnel through the single-threaded per-pod DO.
- `If-Match` / ETag check and the write happen together with **no TOCTOU**.
- A Solid `PUT`, `POST`, `PATCH` or `DELETE` that a WebDAV lock governs (see
  [`@dwk/webdav`](webdav.md)) is refused with **`423`**, unless the request
  submits the lock token in an `If:` header. The check comes before the body is
  read, and again in the write transaction before the DPoP `jti` is consumed. The
  whole `If:` header is a precondition, as on the WebDAV door: `412` when it is
  false, `400` when it does not parse. A lock on a container, with `Depth: 0`
  too, also governs a write that adds a member to it or removes one, and this
  includes the missing containers that a `PUT` makes. A lock on a member does not
  block a write to its container. An `.acl` is exempt: a lock MUST NOT keep an
  owner from changing who has access.

### Oversized / binary bodies → R2 copy-on-write

- Write a new **content-addressed** R2 key, then **atomically flip** the DO
  pointer.
- `DELETE` removes the `.acl` and `.meta` of the resource with it, so a new
  resource with the same name does not take them over.
- `DELETE` drops the pointer first; the object is **GC'd later** via a cron
  Worker, with a safety window **≥ max write duration**.
- RDF over the ~2 MB DO-cell ceiling is treated as an **opaque body**.

### Notifications

- Solid Notifications via **WebSocket channels**, implemented on the DO's
  **hibernatable WebSockets**.
- Every notification is **WAC-filtered per subscriber**: the connecting agent's
  WebID is attached to the socket at upgrade time, and a change is sent only to
  sockets whose agent is granted `read` on the changed resource. The stream MUST
  NOT let an unauthorized subscriber learn that a private resource changed.
- Consequence: a subscription authenticates from the upgrade request's
  `Authorization` header, which the browser `WebSocket` API cannot set — so
  browser-originated subscriptions are **anonymous** and receive only
  publicly-readable changes. Authenticated browser subscriptions need a channel
  mechanism that carries the token elsewhere (a Solid Notifications subscription
  endpoint minting a bearer-bound channel URL, or a token in
  `Sec-WebSocket-Protocol`); not yet implemented.

## Bindings (declared `Env` fragment)

- **Durable Object namespace** for the per-pod class (exported by this package).
- **R2 bucket** for blob bodies.
- Secrets / config for the token issuer JWKS endpoint.
- A **cron trigger** for R2 garbage collection.

## Config

- `baseUrl` / WebID identity root.
- `mountPath`, for `createSolidPodWebdav` only: where the WebDAV door is, so that it
  shows the files of this pod ([webdav.md §3](webdav.md)).
- Token issuer / JWKS configuration and accepted `aud`.
- DO-cell size threshold that triggers R2 offload.
- Read replay-window duration (the documented tradeoff above).
- GC safety-window duration.

## Conformance

- Solid conformance suites + real Solid clients; interop is the bar. See
  [conformance-and-testing.md](../conformance-and-testing.md).

## Related deferred items

- v1 is **Resource Server only** — no OIDC OP.
- **No sharding** of a single pod across DOs in v1.

See [open-questions.md](../open-questions.md).

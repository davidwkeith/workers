# `@dwk/websub`

| | |
|---|---|
| **Type** | endpoint |
| **Ships a DO?** | no |
| **Standard** | [WebSub](https://www.w3.org/TR/websub/) (ex-PubSubHubbub) |
| **Status** | implemented, unreleased — tracked in [#60](https://github.com/davidwkeith/workers/issues/60) |

A WebSub hub: the publish-side, real-time complement to
[`@dwk/webmention`](webmention.md)'s interaction side. Subscribers receive a
push when the user's feed changes instead of polling.

## Worker vs. Anglesite (the static split)

The **feeds themselves are static** — RSS / Atom / JSON Feed files and
`h-feed` / `h-entry` microformats are SSG build artifacts that **Anglesite
generates**. There is therefore **no `@dwk/feeds` package**; feed generation is
out of scope here. WebSub is the **dynamic layer on top** that a static host
cannot provide:

- `hub.mode=subscribe|unsubscribe` requests with intent-verification callbacks;
- a subscription store with lease expiry;
- signed content distribution on publish;
- a publish-ping entry point invoked when Anglesite rebuilds or
  [`@dwk/micropub`](micropub.md) writes.

## Functional requirements

- Export `createWebSub(config)` returning the standard handler, mountable under
  a path prefix as the hub endpoint.
- **Subscribe / unsubscribe:** accept `hub.callback`, `hub.topic`, `hub.mode`,
  `hub.lease_seconds`, and the optional `hub.secret`; perform the
  verification-of-intent `GET` to the callback with `hub.challenge`.
- **Lease management:** renew and expire leases; prune dead subscribers.
- **Content distribution:** on publish, `POST` the updated topic to each
  verified callback. When the subscriber registered a `hub.secret`, sign the
  body with **HMAC-SHA256** and send it in the `X-Hub-Signature` header
  (`sha256=<hex>`). Fan-out is **two-stage**: a `distribute` job fetches the
  topic snapshot once and enqueues one `deliver` job per active subscriber, so
  each subscriber retries on its own queue checkpoint (a callback that is down
  for a short time gets the update later, for as long as the `max_retries` of the
  queue permit, a large subscriber set no longer exceeds a
  single invocation's subrequest ceiling, and a single failure no longer
  re-delivers to everyone). The snapshot rides inline in each `deliver` message
  when small (base64-encoded, since Queues JSON-serialize the message and would
  otherwise corrupt a raw byte array); a body too large to inline is staged once
  in R2 and referenced by key. Delivery is **at-least-once**: the planner
  enqueues per-subscriber jobs in chunked `sendBatch` calls, and if a later
  chunk fails after earlier chunks flushed, the `distribute` job retries and may
  re-enqueue deliver jobs for subscribers already reached. WebSub §7 requires
  subscribers to tolerate duplicate deliveries, so this is preferred over the
  alternative of silently dropping the unflushed subscribers' update.
  A callback that answers with a redirect did not take the delivery: only the
  callback itself confirmed the subscription.
  A job can wait for hours between two tries, so the `deliver` job reads the
  subscription again before each one. It is dropped when the subscription was
  removed or its lease ended, and it is signed with the secret of the last renewal
  (the job does not carry the secret). A `410` from the callback ends the
  subscription, as WebSub §7 permits, unless it was renewed at the same moment. For
  each other failure the subscription stays until its lease ends, which WebSub §7
  requires.
- **Limits:** the hub is open to all. A topic has at most 1000 subscriptions, and
  100 with a callback on the same origin (compared as a normalized origin, in a
  column of its own); a new one over that gets
  `hub.mode=denied`. The hub keeps a digest of what it distributed last for a
  topic, and a ping sends the same content one time only.
- **Publish ping:** an entry point (called by the build / Micropub write path)
  that marks a topic changed and enqueues distribution.

## Design constraints

- The subscription store **MUST** be strongly consistent — D1 (session
  consistency), **never KV**: a stale or lost subscription is a correctness bug,
  not a safe-to-be-stale cache
  ([non-functional-requirements.md](../non-functional-requirements.md#consistency-rules-load-bearing)).
- Delivery retries and fan-out run via a **queue** / DO alarms with backoff. The
  **feed advertises this hub** via `Link rel="hub"` (and `Link rel="self"` for
  the topic) — those feed `Link` headers/elements are Anglesite's to emit, not
  the hub's.

## Bindings (declared `Env` fragment)

- **D1** for the subscription table.
- A **queue** for distribution fan-out and retries.

## Config

- `baseUrl` / domain.
- Allowed topic URLs (the feeds this hub will serve).
- Lease bounds (min / max / default `lease_seconds`).

## Conformance / testing

- W3C WebSub; interop with existing subscribers (feed readers) and historical
  hubs. See [conformance-and-testing.md](../conformance-and-testing.md).

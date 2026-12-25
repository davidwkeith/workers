# @dwk/conformance-target

The deployed conformance target for the `@dwk/workers` monorepo: every
endpoint package composed into one Worker behind `https://conformance.dwk.io`,
per `spec/composition-contract.md`. The hosted conformance suites
(micropub.rocks, webmention.rocks, the Solid harness, litmus) run against it;
`conformance/status.json` records the results. **Private — never published.**
It doubles as the reference for "how do I compose these packages into one
Worker".

## Mount table

| Path                                                                             | Package                                                        |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `/.well-known/webfinger`                                                         | `@dwk/webfinger`                                               |
| `/.well-known/host-meta[.json]`                                                  | `@dwk/host-meta`                                               |
| `/.well-known/oauth-authorization-server`, `/authorize`, `/token`, `/revocation` | `@dwk/indieauth`                                               |
| `/micropub`, `/media/*`                                                          | `@dwk/micropub`                                                |
| `/microsub`                                                                      | `@dwk/microsub`                                                |
| `/webmention`                                                                    | `@dwk/webmention`                                              |
| `/webmention/send`                                                               | webmention sender trigger (owner-gated, see below)              |
| `/websub`                                                                        | `@dwk/websub`                                                  |
| `/users/conformance/events/rsvp-test`                                            | test event for the hosted `rsvp` case, not a real event        |
| `/users/conformance*`, `/inbox`, `/.well-known/nodeinfo`, `/nodeinfo/*`          | `@dwk/activitypub`                                             |
| `/storage/<account>/*`                                                           | `@dwk/remotestorage`                                           |
| `/storage-tokens`                                                                | tokens for the remoteStorage suite (owner-gated, see below)    |
| `/ldn/inbox/*`                                                                   | `@dwk/ldn` as a public inbox, stored in **its own pod** (see below) |
| `/pod/*`                                                                         | `@dwk/solid-pod` (LDP door)                                    |
| `/dav/*`                                                                         | `@dwk/solid-pod` WebDAV door — **its own pod** (litmus target) |
| `/dav-credentials`                                                               | app-password mint/list/revoke (owner-gated)                    |
| `/auth/login`                                                                    | owner sign-in, behind Cloudflare Access (see "Owner sign-in")  |
| `/webauthn/*`                                                                    | `@dwk/webauthn`                                                |
| `/credentials/*`                                                                 | `@dwk/vc`                                                      |
| `/xrpc/*`, `/.well-known/atproto-did`, `/.well-known/did.json`                   | `@dwk/atproto-pds`                                             |
| `/oauth-client-metadata.json`, `/atproto/*`                                      | `@dwk/atproto-oauth`                                           |
| `/atproto-sign-in`                                                               | sign-in form for a manual run ([`atproto-oauth-qa.md`](../../conformance/atproto-oauth-qa.md)) |
| `/admin/init`                                                                    | one-time D1 schema init (owner-gated)                          |
| `/`, `/profile/card`, `/webmention-qa-source`                                    | test identity (h-card + WebID + webmention.rocks/sender source page) |
| any other `GET`/`HEAD`                                                           | a `@dwk/micropub` post's permalink (`h-entry`; `410` once deleted, else `404`) |

The `/dav` pod is deliberately separate from `/pod`: the per-pod Durable
Object is keyed by the configured `baseUrl`, so mounting both doors on one pod
requires verb-based dispatch — deferred until the Solid conformance phase.

Scripts and the hosted suites authenticate as the owner with an interim
shared-secret bearer (`Authorization: Bearer $CONFORMANCE_ADMIN_TOKEN`) that
resolves to the owner WebID `https://conformance.dwk.io/profile/card#me`. It is
replaced by real Solid-OIDC in the Solid harness phase.

## Owner sign-in

In a browser, the owner signs in with
[Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)
at one path, `/auth/login`. Three pages send the browser there: `/authorize`
(IndieAuth), `/oauth/authorize` (Mastodon apps) and `/authorize_interaction`
(follow, reply, like or boost from another fediverse site). There is no
password.

- **Keep Access on `/auth/login` only.** The hosted suites and other servers
  must reach every other path without a sign-in.
- **The Worker checks each sign-in itself** (`src/access.ts`): the signature,
  issuer, audience and expiry of the
  [`Cf-Access-Jwt-Assertion`](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
  header, and the owner's email address.
- **Three vars in `wrangler.jsonc`:** `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and
  `OWNER_EMAIL`. If one is missing, the login path answers `403` to everybody.

For a deployment of your own, make a self-hosted Access application for
`<your host>/auth/login` with one policy that allows your email address, and put
its Application Audience (AUD) tag in `ACCESS_AUD`. Do this before you deploy.
A new application has a new tag.

`wrangler dev` has no Access in front of it, so the sign-in answers `403` there.
`src/smoke.test.ts` covers it with a stand-in for Access.

## One-time setup

Prereqs: the `dwk.io` zone on the Cloudflare account; `wrangler` authenticated
(`wrangler login` locally, or `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`
in CI; template: `.env.example`). All commands run from `packages/conformance-target/`.

1. Create the R2 buckets and D1 databases:

   ```bash
   wrangler r2 bucket create dwk-conformance-blobs
   wrangler r2 bucket create dwk-conformance-media
   for db in auth micropub microsub websub webmention gc; do
     wrangler d1 create "dwk-conformance-$db"
   done
   ```

   Paste each printed `database_id` into `wrangler.jsonc` (replacing the
   `REPLACE-AFTER-d1-create` placeholders) and commit.

2. Create the queues:

   ```bash
   wrangler queues create conformance-webmention
   wrangler queues create conformance-websub
   wrangler queues create conformance-microsub
   ```

3. Set the secrets. **Do not paste values into the interactive `wrangler
   secret put NAME` prompt** — in most terminals a multi-line paste (the
   PEMs, the JWK) submits after the first line and the rest gets typed at
   your shell as commands. Instead, generate each value into a file (or an
   env var) and redirect it into wrangler's stdin, which it reads
   non-interactively:

   ```bash
   # Simple random secrets: write to a var, pipe with printf (no trailing
   # newline in the secret value).
   openssl rand -base64 32 | tr -d '\n' | wrangler secret put TOKEN_SIGNING_KEY
   # The owner bearer. Keep the value: the CI hosted-suite job mints its own
   # WebDAV app password with it, so mirror it into the CONFORMANCE_ADMIN_TOKEN
   # repo secret (step 4).
   value=$(openssl rand -base64 32 | tr -d '\n'); echo "CONFORMANCE_ADMIN_TOKEN=$value"
   printf '%s' "$value" | wrangler secret put CONFORMANCE_ADMIN_TOKEN
   openssl rand -base64 32 | tr -d '\n' | wrangler secret put ATPROTO_PASSWORD
   openssl rand -base64 32 | tr -d '\n' | wrangler secret put ATPROTO_JWT_SECRET

   # RSA keypair for the ActivityPub actor — written straight to files, then
   # piped in with `<` so the multi-line PEM never touches the prompt:
   openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out ap.pem
   openssl pkey -in ap.pem -pubout -out ap.pub.pem
   wrangler secret put ACTIVITYPUB_PUBLIC_KEY_PEM < ap.pub.pem
   wrangler secret put ACTIVITYPUB_PRIVATE_KEY_PEM < ap.pem
   rm ap.pem ap.pub.pem

   # Optional: enables the owner publish endpoints (POST <actor>/outbox and
   # /publish) that the fedify suite's fanout/announce-unwrap cases drive;
   # mirror the same value into the FEDIFY_PUBLISH_TOKEN repo secret.
   openssl rand -base64 32 | tr -d '\n' | wrangler secret put ACTIVITYPUB_PUBLISH_TOKEN

   # P-256 private JWK for the VC issuer — write to a file first, same reason:
   node -e "crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign']).then(async k=>console.log(JSON.stringify(await crypto.subtle.exportKey('jwk',k.privateKey))))" > vc.jwk
   wrangler secret put VC_SIGNING_KEY < vc.jwk
   rm vc.jwk

   # Optional: Web Push to Mastodon apps. Another P-256 private JWK; do not use
   # the VC key again. Without it, apps cannot subscribe.
   node -e "crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign']).then(async k=>console.log(JSON.stringify(await crypto.subtle.exportKey('jwk',k.privateKey))))" > web-push.jwk
   wrangler secret put WEB_PUSH_KEY < web-push.jwk
   rm web-push.jwk
   ```

   If you already hit the interactive-paste problem and a secret looks
   truncated or your shell ran stray commands, check what actually got set
   and redo it with the `<` form above:

   ```bash
   wrangler secret list
   wrangler secret delete ACTIVITYPUB_PUBLIC_KEY_PEM   # then re-run with < ap.pub.pem
   ```

4. In the GitHub repo, add the `CLOUDFLARE_API_TOKEN` (Workers Scripts:Edit,
   Workers Routes:Edit, D1:Edit, Queues:Edit, R2:Edit) and
   `CLOUDFLARE_ACCOUNT_ID` secrets for the CI deploy job, and
   `CONFORMANCE_ADMIN_TOKEN` (the same value as above) so the hosted litmus
   run mints, uses, and revokes its own app password each time — plus,
   optionally, `FEDIFY_PUBLISH_TOKEN` (the same value as `ACTIVITYPUB_PUBLISH_TOKEN`
   above) so the hosted fedify suite can run its fanout and announce-unwrap
   cases.

5. _(Optional)_ Enable
   [Onion Routing](https://developers.cloudflare.com/network/onion-routing/)
   on the zone so Tor Browser users reach the target over Tor instead of an
   exit node. It is transparent to the Worker (Host/SNI preserved) and needs
   no config change here — dashboard **Network → Onion Routing**, or:

   ```bash
   curl -X PATCH \
     "https://api.cloudflare.com/client/v4/zones/$ZONE_ID/settings/opportunistic_onion" \
     -H "Authorization: Bearer $API_TOKEN" \
     -H "Content-Type: application/json" \
     --data '{"value":"on"}'
   ```

## Deploy

From the repo root (dependencies must be built first — wrangler bundles the
workspace packages from their `dist/`):

```bash
pnpm build
pnpm --filter @dwk/conformance-target deploy
```

Or trigger the `Conformance` workflow's deploy job (`workflow_dispatch`).

### Initialize the D1 schemas

A freshly created D1 database has no tables — the IndieAuth sign-in (and
anything depending on it) 500s until the schemas exist. After every deploy of
a fresh database (first deploy, or after a reset — see below), initialize
them once via the admin-gated route:

```bash
curl -X POST https://conformance.dwk.io/admin/init \
  -H "Authorization: Bearer $CONFORMANCE_ADMIN_TOKEN"
```

This calls each mounted package's public D1-store init API
(`@dwk/indieauth`, `@dwk/micropub`, `@dwk/microsub`) and is idempotent —
safe to rerun. `@dwk/websub` and `@dwk/webmention` create their schema lazily
on first use and have no public init API to call, so the response lists them
as `"unavailable"` rather than reaching into their internals. Run this
**before** any suite run below.

## Running webmention.rocks/sender

`@dwk/webmention` ships a `sendWebmention`/`sendWebmentions` sender library,
but nothing on this deployment called it until `POST /webmention/send` was
added (issue #405) — without a trigger, the sender half of
[webmention.rocks](https://webmention.rocks/) has nothing to drive. See
`conformance/webmention-qa.md` for the full runbook; the trigger itself:

```bash
curl -sS -X POST https://conformance.dwk.io/webmention/send \
  -H "Authorization: Bearer $CONFORMANCE_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"source":"https://conformance.dwk.io/webmention-qa-source","target":"<webmention.rocks target URL>"}'
```

Response is the library's `SendResult` as JSON (`{target, endpoint,
delivered, status}`). Unlike webmention.rocks/receiver, /sender doesn't hand
you a ready-made source page — it numbers 26 **targets**
(`https://webmention.rocks/test/1`..`/test/22`, `/test/23/page`, `/update/1`,
`/update/2`, `/delete/1`), each advertising its endpoint a different way, and
fetches `source` synchronously to confirm it links to `target` before
accepting the mention (`400 no_link_found` otherwise). `test/23` (the
redirect-chain case) is the one exception to the plain `test/N` pattern: its
own page says "send a Webmention to the URL below" = `test/23/page`, the
actual redirect entry point — `test/23` itself is only the human-readable
description and returns `endpoint: null` if targeted directly.
`/webmention-qa-source` (served by `home.ts`) is this deployment's source
page: it links to all 26 targets, so passing it as `source` above satisfies
that check for whichever `target` you're driving through the suite (see
issue #457).

## Running litmus (WebDAV conformance)

1. Mint a read-write app password:

   ```bash
   curl -sS -X POST https://conformance.dwk.io/dav-credentials \
     -H "Authorization: Bearer $CONFORMANCE_ADMIN_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"label":"litmus","scope":{"modes":["read","write"]}}'
   ```

   The response contains `username` and `secret` (shown once).

2. Seed the pod: it is lazily materialized, so an empty pod's root 404s even
   for the owner — PROPFIND on `/dav/` will fail until at least one resource
   exists. Write one before running the suite:

   ```bash
   curl -sS -X PUT https://conformance.dwk.io/dav/seed.txt \
     -u "<username>:<secret>" \
     -H "Content-Type: text/plain" \
     -d seed
   ```

3. Run the suite through the dispatcher (litmus must be installed —
   `apt-get install litmus` / `brew install litmus`):

   ```bash
   node scripts/conformance/run-suite.mjs webdav \
     --target https://conformance.dwk.io/dav/ \
     --username <username> --password <secret>
   ```

4. On green, record the result in `conformance/status.json`
   (`@dwk/webdav` → suites → litmus → `"passing"`, with the run date), and
   revoke the credential:

   ```bash
   curl -sS -X DELETE "https://conformance.dwk.io/dav-credentials?id=<credentialId>" \
     -H "Authorization: Bearer $CONFORMANCE_ADMIN_TOKEN"
   ```

## Running websub.rocks (hub)

The hub tests of [websub.rocks](https://websub.rocks/hub) publish their own
topics and check what this hub sends on. So `/websub` takes the topics
`https://websub.rocks/hub/<number>/pub/<token>` and the home page, and refuses
all others. Give the suite the hub URL `https://conformance.dwk.io/websub`.

For each test, open its page, enter the hub URL and press **Start**. When the
page shows "Subscription Confirmed!", press **Create Post**. The page then
gives its verdict. Tests 103 and 104 have a second part on the same page: press
**Re-Subscribe** (103) or **Unsubscribe** (104), then **Create Post** again. In
103, wait 15 seconds after the page shows "Success": a second notification
changes it to an error. The last part of 104 passes when no notification
arrives.

The site keeps no public report, so write the verdicts here and the date in
`conformance/status.json` (`@dwk/websub` → suites → `websub.rocks/hub`).
Results of the run on 2026-12-25 (UTC):

| Test | Subject                                            | Result |
| ---- | -------------------------------------------------- | ------ |
| 100  | Typical subscriber request                         | pass   |
| 101  | Subscription with a secret (`sha256` signature)    | pass   |
| 102  | Additional parameters in the request               | pass   |
| 103  | Re-subscription before the subscription expires    | pass   |
| 104  | Unsubscription                                     | pass   |
| 105  | Plaintext topic                                    | pass   |
| 106  | JSON topic                                         | pass   |

## Running the remoteStorage API suite

The `Conformance` workflow runs the
[suite](https://github.com/remotestorage/api-test-suite) every week, and when you
start it with `standard=remotestorage`. Clear `deploy` to test what is on the
site now. To run it on your computer, with Docker and a checkout of the suite:

```bash
CONFORMANCE_ADMIN_TOKEN=… node scripts/conformance/run-suite.mjs remotestorage \
  --target https://conformance.dwk.io --suite-dir api-test-suite
```

The script gets three access tokens from `POST /storage-tokens`, which stop
working after one hour, and deletes what an earlier run left.

Three of the 53 tests cannot pass on Cloudflare. The script accepts them only
when they fail in exactly this way, and names them in its output:

- "GET a JSON object", with and without compressed content: the suite wants
  `Cache-Control` to be `no-cache` and nothing more. `@dwk/remotestorage` sends
  `no-cache, no-transform`, because
  [Cloudflare makes an `ETag` weak](https://developers.cloudflare.com/cache/reference/etag-headers/)
  when it compresses the body, and the remoteStorage draft requires strong ones.
- "GET directory listing without a token doesn't expose if folder is empty": the
  suite wants two answers with the same headers. Cloudflare adds a `CF-Ray` and a
  `Report-To` that are never the same. All other headers must be equal.

A test stops at the check that fails, so the script itself does the checks that
come after it: the body of the JSON object, and that the two answers have the
same body.

## Running the LDN receiver tests

The `Conformance` workflow runs the receiver tests of the
[suite](https://github.com/csarven/ldn-tests) every week, and when you start it
with `standard=ldn`. To run them on your computer, with a checkout of the suite:

```bash
node scripts/conformance/run-suite.mjs ldn \
  --target https://conformance.dwk.io/ldn/inbox/ --suite-dir ldn-tests
```

The inbox has no sign-in: everybody can add a
notification and read them all, because the suite cannot send a DPoP proof.
Never put anything private in it.

`@dwk/ldn` checks each notification and says which types the inbox takes, so a
pass is evidence for the `ldn-test-suite` row of `@dwk/ldn`. `@dwk/solid-pod`
stores and serves the notifications.

The inbox takes only RDF, 64 KiB for each notification and 100 notifications in
all. The scheduled handler empties it at 04:00 UTC. The `/pod` inbox is a
different one and stays closed.

## Resetting suite data

Suite runs accumulate state in the DOs / R2 / D1 of this deployment. To reset:
delete and recreate the D1 databases and R2 buckets (step 1 above), then
redeploy — DO storage for `new_sqlite_classes` is dropped with
`wrangler delete` + redeploy. Re-run `POST /admin/init` before the next suite
run. Never point suites at a production identity.

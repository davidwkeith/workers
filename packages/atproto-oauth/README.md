# `@dwk/atproto-oauth`

> Let visitors sign in to a site with their Atmosphere (Bluesky) handle: an AT
> Protocol OAuth client with PAR, PKCE and DPoP.

Part of the [`@dwk` IndieWeb + Solid cohort](../../README.md). See the
[package specification](../../spec/packages/atproto-oauth.md) for the full
requirements.

It proves that a visitor controls an account, and nothing more. The site asks for
no access to the account, stores no token of it, and needs no secret.

## Usage

```ts
import {
  createAtprotoOauth,
  createAtprotoSessionReader,
  isSameOriginRequest,
} from "@dwk/atproto-oauth";

const baseUrl = "https://example.com";
const signIn = createAtprotoOauth({ baseUrl, clientName: "Example" });
const readVisitor = createAtprotoSessionReader({ baseUrl });

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (
      pathname === "/oauth-client-metadata.json" ||
      pathname.startsWith("/atproto/")
    ) {
      return signIn(request, env, ctx);
    }
    if (pathname === "/comments" && request.method === "POST") {
      // Always both: who the visitor is, and that this site's page sent it.
      const visitor = await readVisitor(request, env);
      if (!visitor || !isSameOriginRequest(request, baseUrl)) {
        return new Response("Sign in first", { status: 401 });
      }
      // Use `visitor.did` for permissions. `visitor.handle` is for display.
    }
    return new Response("Not found", { status: 404 });
  },
};
```

The page needs only a form:

```html
<form method="post" action="/atproto/login">
  <label>Your handle <input name="handle" placeholder="alice.bsky.social" /></label>
  <input type="hidden" name="return_to" value="/guestbook" />
  <button>Sign in</button>
</form>
```

After a sign-in the visitor is at `return_to`. After a failure they are there too,
with `atproto_error` in the query: `invalid_handle`, `handle_not_found`,
`server_error`, `access_denied` or `verification_failed`.

## Endpoints

| Endpoint                          | Purpose                                              |
| --------------------------------- | ---------------------------------------------------- |
| `GET /oauth-client-metadata.json` | Client metadata; its URL is the OAuth `client_id`    |
| `POST /atproto/login`             | Start; form fields `handle` and `return_to`          |
| `GET /atproto/callback`           | Return from the visitor's server                     |
| `POST /atproto/logout`            | Sign out; form field `return_to`                     |
| `GET /atproto/session`            | `{"session": {did, handle, expiresAt}}`, or `null`   |

## Configuration

| Field                    | Default                                | Notes                                          |
| ------------------------ | -------------------------------------- | ---------------------------------------------- |
| `baseUrl`                | (required)                             | The site's origin, with no port                |
| `basePath`               | `/atproto`                             | Prefix of the last four endpoints              |
| `clientMetadataPath`     | `/oauth-client-metadata.json`          | A change makes the site a different client      |
| `clientName`             | none                                   | Most servers show only the hostname            |
| `sessionLifetimeSeconds` | 14 days                                |                                                |
| `plcDirectoryUrl`        | `https://plc.directory`                |                                                |
| `dohUrl`                 | `https://cloudflare-dns.com/dns-query` | Resolver for the DNS record of a handle        |
| `logger` / `metrics`     | no-op                                  | `@dwk/log` seams; see `AtprotoOauthLogEvent`   |

**Binding:** a D1 database as `AUTH_DB`. The tables are made on first use, and
`@dwk/indieauth` can share the database.

**Local development:** use `http://127.0.0.1:8787`, not `localhost`, in `baseUrl`
and in the browser. AT Protocol does not allow `localhost` as a return address. A
sign-in then works with real accounts and without a deployed site.

**Before you publish a site:** put a
[rate limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/)
on `/atproto/login`. Each sign-in makes several requests to other servers.

## License

ISC

# `@dwk/standard-site`

> Publish a site's articles as [Standard.site](https://standard.site) records in
> its owner's AT Protocol (Bluesky) account.

Part of the [`@dwk` IndieWeb + Solid cohort](../../README.md). See the
[package specification](../../spec/packages/standard-site.md) for the full
requirements.

Bluesky then shows a link to an article with the name of the publication, the
author and the reading time
([announcement](https://atproto.com/blog/standard-site-bluesky-timeline)).

## Usage

The site needs three things: the handler, a scheduled run, and links in its pages.

```ts
import {
  createStandardSite,
  syncStandardSite,
  type StandardSiteConfig,
} from "@dwk/standard-site";

const config: StandardSiteConfig = {
  publication: {
    did: "did:plc:…", // your account
    rkey: "3lwafzkjqm25s", // choose once: stableRkey(new Date(), "https://example.com")
    url: "https://example.com", // no trailing slash
    name: "Example",
  },
  // Your own sign-in. Return `true`, or the response to send instead.
  authenticateOwner: async (request) =>
    (await isOwner(request)) || new Response("Sign in first", { status: 403 }),
};
const standardSite = createStandardSite(config);

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (
      pathname === "/.well-known/site.standard.publication" ||
      pathname === "/standard-site" ||
      pathname.startsWith("/standard-site/")
    ) {
      return standardSite(request, env, ctx);
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env) {
    // ALL public articles, and nothing that is not public.
    await syncStandardSite(config, env, await publicArticles(env));
  },
};
```

An article is `{ path, title, publishedAt }`, and optionally `updatedAt`,
`description`, `tags` and `textContent`. Dates can be ISO strings, so a static site
can write the list to a JSON file in its build, and the Worker can read that file.

> [!IMPORTANT]
> Records are public. Never pass a draft, a private or an unlisted article. An
> article that is not in the list loses its record, so throw when you cannot read
> the list. Do not pass an empty one.

### Links in the pages

```ts
import { standardSiteLinks } from "@dwk/standard-site/records";

standardSiteLinks(publication); // the home page
standardSiteLinks(publication, { path: "/hello", publishedAt }); // an article
// [{ rel: "site.standard.document", href: "at://…" }, { rel: "site.standard.publication", href: "at://…" }]
```

Put them as `<link>` in the `<head>` of the HTML that the server sends.
`/records` needs no Workers runtime. `path` and `publishedAt` must be the same as in
the list of articles, because the address of the record comes from them and from
`publication.rkey`. `path` is percent-encoded, as in the article's address.

### Connect the account

Open `/standard-site` and press **Connect the account**. Your account's server asks
you to approve. The site can write only its publication and its articles. The next
scheduled run writes the first records. On the same page you can disconnect, or
delete all records of the site.

## Configuration

| Field                         | Default           | Notes                                                       |
| ----------------------------- | ----------------- | ----------------------------------------------------------- |
| `publication`                 | (required)        | `did`, `rkey`, `url`, `name`, `description`, `showInDiscover` |
| `authenticateOwner`           | (required)        | Guards the owner's page                                     |
| `icon`                        | none              | `key`, `mimeType`, `load`; one more permission: image upload |
| `basePath`                    | `/standard-site`  | Client metadata and callback                                |
| `ownerUrl`                    | `basePath`        | When your sign-in guards another address                    |
| `clientName`                  | none              | Most servers show only the hostname                         |
| `maxWritesPerRun`             | 10                |                                                             |
| `plcDirectoryUrl`, `dohUrl`   | public ones       |                                                             |
| `logger` / `metrics`          | no-op             | `@dwk/log` seams; see `StandardSiteLogEvent`                |

**Bindings:** a D1 database as `AUTH_DB`, and the secret `TOKEN_SIGNING_KEY`.
`@dwk/indieauth` can share both. The tables are made on first use, and tokens are
stored encrypted.

## One writer for each site

[Anglesite](https://github.com/Anglesite/Anglesite) writes these records itself when it
publishes a site. Do not use both for one site. If one takes over from the other, it
must use the same `publication.rkey`: that key is part of the key of every article's
record, so another one gives each article a second record. See
[the key rule and its test values](../../spec/packages/standard-site.md#records).
One account can have the records of more than one site.

## Or use the CLI

[Sequoia](https://sequoia.pub) does the same from Markdown files, on your computer
or in a build. It is a good choice when all articles are files. Use this package
when a Worker has the articles, or when a deleted article must lose its record: the
[commands of Sequoia](https://sequoia.pub/cli-reference) name no way to delete one.

## License

ISC

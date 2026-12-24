# Mastodon client API: shapes and unsupported calls

The check in [`scripts/mastodon-schema/`](../../scripts/mastodon-schema/) does two
things with `@dwk/mastodon-api`:

1. It sends requests to the package and compares the shape of each answer with an
   [unofficial OpenAPI schema](https://github.com/abraham/mastodon-openapi) of the
   Mastodon client API. A wrong shape fails.
2. It compares the calls in the schema with [`calls.json`](./calls.json). A call
   that is not supported and not in the list fails. A listed call does not.

```bash
pnpm build
pnpm mastodon-schema:check           # what CI runs
pnpm mastodon-schema:check --report  # all calls and their state, as Markdown
pnpm mastodon-schema:check --write   # update calls.json, then check
```

CI also puts the report in the summary of the `mastodon-schema` job.

## When you add a call

1. Remove its line from `calls.json` (or run `--write` after step 2).
2. Add a sample to `SAMPLES` in
   [`samples.mjs`](../../scripts/mastodon-schema/samples.mjs). If the route uses a
   new `MastodonBackend` method, add that method to `backend` there, with data in
   as many fields as possible: an empty list proves nothing about its items.
3. If the answer is always empty for now, keep the line in `calls.json` with the
   state `stub`.

The check tells you when one of these steps is missing.

## Files

- **`calls.json`**: the calls that are not supported, grouped by the page of the
  [Mastodon API documentation](https://docs.joinmastodon.org/methods/).
  - `planned`: no route answers it. This is the default. `(new in 4.3.0)` marks a
    call that is newer than the Mastodon version that the package reports.
  - `stub`: the answer has the correct shape, but it is always empty or fixed.
  - `left out: <reason>`: the owner decided not to support it.
- **`differences.json`**: the known differences in the answers. A difference that
  is not here fails, and so does one that does not occur any more.
  - `newer`: a field that came after the version that the package reports, with
    the version that added it. When the package reports that version, the check
    fails until the field is there.
  - `faults`: a fault to correct.
  - `accepted`: the package is correct, or differs on purpose.
- **`schema-source.json`**: the address of the schema at a fixed commit, and its
  hash. A change in that project can thus not break CI here.

## The schema

The check downloads the schema and does not keep a copy in this repository. The
generator has the MIT license, but the schema gives `GFDL-1.3` as its license,
because its text comes from Mastodon's documentation.

To use a newer schema, put the new commit in `url`, run the check, and copy the
hash from the error message to `sha256`. Read the changes in the schema first.
Then run `--write`.

The schema has no version for each field. The versions in `differences.json` come
from the [entity pages](https://docs.joinmastodon.org/entities/) of the
documentation.

## What the check does not cover

- The data comes from `samples.mjs`, not from `@dwk/activitypub`.
- Fields that the schema does not know are not reported.
- Request parameters, `Link` headers and scopes are not compared.
- An app can refuse an answer that is correct for the schema. Runs with real apps
  stay necessary: [`mastodon-client-qa.md`](../mastodon-client-qa.md).

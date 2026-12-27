# @dwk/standard-site

## 1.0.0-beta.0

### Major Changes

- a242d9a: New package: publishes a site's articles as [Standard.site](https://standard.site) records in the AT Protocol (Bluesky) account of its owner, so that Bluesky shows a better card for links to them. `createStandardSite` serves the address that verifies the publication, and the page where the owner connects the account with permission for two record types only. `syncStandardSite` makes the records equal to the public articles on each scheduled run, deletions included. `@dwk/standard-site/records` has the records and the `<link>` elements for a static site generator.

### Patch Changes

- Updated dependencies [a242d9a]
  - @dwk/atproto-oauth@1.0.0-beta.1

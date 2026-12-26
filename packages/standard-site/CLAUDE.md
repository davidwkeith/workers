# @dwk/standard-site

Standard.site records of a site's articles in its owner's AT Protocol account —
endpoint, with a pure part (`/records`).

## What this is

A handler (verification address, OAuth client metadata, the owner's page), one run
of a scheduled job, and functions that build records and links. It does not know
where the articles come from.

## Spec

`spec/packages/standard-site.md` — authoritative requirements.

## Key constraints

- **`stableRkey` and `documentRkey` must never change** after the first release.
  Pages and accounts have their results, and Anglesite has the same rule. Tests pin
  the values that are in the spec.
- **`records.ts` stays pure**: no import, no Workers runtime. Build tools use it.
- **Records are public.** The composer filters; there is no visibility field. Don't
  add one that defaults to public.
- **Least scope.** Two record types, and image upload only with an icon.
- **One refresh token, one use.** Only the holder of the lease uses the connection,
  and new tokens are stored before their first use.
- **Deletions first**, and a record is known in D1 before it is written.
- **Seal** every token and private key (`seal.ts`). Never log a path, title, DID,
  `state`, code, token or key.
- `src/test-account.ts` is a strict fake of the account's servers. When a
  specification changes, change it first.

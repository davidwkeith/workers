---
"@dwk/activitypub": minor
"@dwk/mastodon-api": patch
---

Show the right join date of an account in Mastodon apps.

- `@dwk/activitypub`: new option `actor.published`, the date on which the account
  was created (`2026-07-05`, or a date-time with an offset). The actor document
  sends it, so other servers show it as the join date. Set it to the same date as
  `account.createdAt` of `@dwk/mastodon-api`. Followers' servers get one profile
  `Update` when you add it.
- An account whose server sends no date showed "Joined December 31, 1969" (or
  January 1, 1970). It now shows when this site first saw the account, as Mastodon
  does.

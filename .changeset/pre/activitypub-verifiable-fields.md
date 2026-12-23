---
"@dwk/activitypub": patch
---

Fix: Mastodon can verify a profile field's link. Its text content is now the whole URL, the same as its `href`; Mastodon does not try to verify a link when the two differ. The scheme, a bare trailing slash, the query and the fragment are in `<span class="invisible">`, so the text people see does not change.

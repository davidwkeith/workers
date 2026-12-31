---
"@dwk/microsub": patch
---

An entry that you removed no longer comes back as unread at the next poll while the
feed still has it. The same goes for the entries that `maxItemsPerChannel` takes
out: with a feed that is longer than the ceiling, each poll replaced the newest
entries of the channel with the oldest ones.

The store keeps the ids of these entries in one new table, `microsub_removed`, which
it makes on first use. It forgets an id when the feed has not had the entry for 30
days. The other tables do not change, and nothing is necessary at the upgrade.

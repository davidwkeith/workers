---
"@dwk/microsub": patch
---

An entry that you removed no longer comes back as unread at the next poll while the
feed still has it. The same goes for the entries that `maxItemsPerChannel` takes
out: with a feed that is longer than the ceiling, each poll replaced the newest
entries of the channel with the oldest ones. Because of this, a higher
`maxItemsPerChannel` applies only to entries that arrive after the change: the ones
that the old value took out do not come back.

The store keeps the ids of these entries in one new table, `microsub_removed`, which
it makes on first use. It forgets an id when no feed of the channel has had the entry
for 30 days. The other tables do not change, and nothing is necessary at the upgrade.

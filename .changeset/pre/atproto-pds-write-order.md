---
"@dwk/atproto-pds": patch
---

Store a record together with its commit. Before, the package stored a record first
and then made the commit, so an error between the two left a record that no commit
and no firehose event had. Deletes, imports and the first setup had the same fault.
Now it makes the commit first and stores everything in one transaction.

A repository whose first setup stopped on the way is completed at the next request,
with the keys and the DID that it already has. The registration of a `did:plc`
account goes on once a day after 10 failures; before, it ended. An account that is
not registered tries again when its object starts, and at once after a change of
`plcDirectoryUrl`.

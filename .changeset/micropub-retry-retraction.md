---
"@dwk/micropub": minor
---

Try again to retract a fediverse copy. Before, a delete sent the request one time:
when that failed, the public copy stayed, and a second delete did nothing. Now the
endpoint records the copies to retract in `MICROPUB_DB`, in the same write as the
delete or the update, and tries again until the outbox takes the request. A second
delete tries at once. A post that opens again first keeps its copy.

Each authorized Micropub request tries the ones that are due. The new
`createMicropubScheduled` does the same from a Cron Trigger; it is optional. The
store makes one new table, `micropub_retractions`, on first use. Stored posts do not
change.

# Publishing hourly capacity calibration

The domain contract pairs each report with the quota rows and promotion exclusions
that produced it. The Mac still owns the hourly job, its evidence and its private
report. These are requirements for a future PostgreSQL adapter.

## Establish the inputs

Keep one durable current token containing the quota revision, promotion revision
and scheduled cutoff in milliseconds. Advance each value monotonically. Never
recycle a revision after a restore. A new cutoff invalidates the previous hour
even if neither revision changed.

- Every writer of quota facts or their resolved grouping must lock the token row
  and advance the quota revision in the transaction that changes the inputs.
  Include the sampler, late imports, backfills, repairs, reassignments and
  deletions. Two rows may have equal observation times. Neither a maximum time
  nor a row count detects every change.
  - Both the sampler and history import call `appendQuota` in
    `postgres-history-store.ts`. A duplicate can fill a missing plan or move
    the receipt time earlier while the method returns zero inserts. Advance
    the revision on that update too. An exact duplicate changes nothing.
  - `migrateIdentity` in `subscriptions.ts` can update subscription IDs directly.
    Its execute path must acquire the token before its existing table locks,
    in the same order as the other writers. Keep the preview read-only.
    Require the same revision change for direct maintenance writes or deny
    them. Verify these paths with a fixed observation time and row count.
- The Mac must retain the corresponding marks **before** appending a quota sample.
  Refuse the append if retention fails. Serialize private history edits, marks and
  snapshot capture. Fence the prior publication by advancing the promotion
  revision before making any change visible, including corrections and
  withdrawals. A crash between stores must leave the fence closed. Recover by
  verifying the private history against the durable change record before allowing
  another publication. A revision must identify exactly one projection.
- Capture the token before reading the matching private history. Project all
  bindings with `projectPromotions`. Never give an old projection a fresh token.
  Send only the token and the portable projection. Its checksum detects damage.
  Authenticate the publishing role independently.

## Read and commit

Use `publishProjection` to validate the entire candidate before replacing the
projection. Implement `commit` as one short transaction. Lock the current token
row first, then read the stored publication and latest aggregate under the lock.
Invoke the decision and apply only its single requested write. Serialize the first insertion with
that same lock. Return success only after commit. Roll back on any error.
Identical repeats leave the row untouched. A conflicting checksum at the same
promotion revision requires investigation.

For `publishCalibration`, use a read-only repeatable-read transaction. Read the
token and projection and stream the existing inclusive annual quota range in
that snapshot. Keep the cursor open through the callback, including the extra
row that detects overflow. Order batches by observation time, receipt time with nulls last, then a unique
immutable quota row key as the final tie-break. Keep that key inside PostgreSQL.
Preserve the existing subscription grouping, quota
and burst calculations. Close the read transaction before the independent
locked write. Compare all three token fields and the validated checksum again
at that write. A stale computation loses even if it finishes last. For an equal
input token, compare the entire stored report with the candidate. Identical
results require no write. A difference signals a conflict, so keep the original.

Readers must compare the aggregate token and checksum with the current input
and the expected hourly cutoff. Show unavailable for missing, malformed or
outdated evidence. Retain the prior aggregate only as historical. A validated
empty projection is the only evidence of zero exclusions by construction.
A valid nonempty projection can also match zero rows.

## Access and cutover evidence

Allow the Mac publisher to read the token, submit projections and advance only
its promotion revision through a guarded operation. Require the expected prior
revision and increment by one under the token lock.
Give quota writers only their own write path with mandatory revision updates.
Allow the scheduler to advance the cutoff. Give calibration read access to the
snapshot and permission to submit only a conditional aggregate. Keep direct
token and result edits unavailable to those roles. Readers need only the
freshness-checked aggregate. Verify effective rights and denied writes for
each role before enabling any writer.

Compare full reports on fixed inputs and exercise competing transactions,
interrupted writes and delayed imports against the adapter. Before transferring
ownership, disable the old schedule, wait for its last run to exit and fence its
write access. Verify a rejected old-owner write in isolation. Confirm one
scheduled writer, one current aggregate per cutoff and advancing input revisions
across consecutive hours. To return ownership, drain and fence the replacement
before restoring the Mac schedule. Keep the same revisions throughout.

# Publishing hourly capacity calibration

The domain contract pairs each report with the quota rows and promotion exclusions
that produced it. The Mac still owns the hourly job, its evidence and its private
report until the parent cutover task finishes its checked handoff. PostgreSQL
implements the same boundary in `createPostgresCalibration` and migration
`0129_fancy_bedlam`; those database functions model scheduler cutoff advance and
promotion reserve or confirm, not the Mac-only mark retention that must still
precede sampling on the private history owner.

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
  snapshot capture. Before editing, lock the token and atomically reserve the
  next promotion revision with a durable `pending` state. No publisher may
  publish against a pending revision, even if its token matches. Only the
  private history owner may complete the reservation. Require a durable private
  commit record tying that revision to the intended change and a digest of the
  committed history. Verify the record against the actual committed bytes and
  regenerate the projection from them. Under the token lock, compare the same
  pending revision and record `ready`, the revision and the regenerated
  projection checksum together. Keep the private commit record on the Mac.
  A crash or uncertain commit leaves publication closed. Recovery must verify
  the same proof before marking the reservation ready. A restarted publisher
  cannot use the previous private file or its own candidate as that proof.
  After a restore, reconcile both histories under a fresh revision first.
- Capture the token before reading the matching private history. Project all
  bindings with `projectPromotions`. Never give an old projection a fresh token.
  Send only the token and the portable projection. Its checksum detects damage.
  Authenticate the publishing role independently.

## Read and commit

Use `publishProjection` to validate the entire candidate before replacing the
projection. Implement `commit` as one short transaction. Lock the current token
row first, then read the confirmation, stored publication and latest aggregate
under the lock. Require a ready confirmation for the exact promotion revision
and the independently confirmed checksum on every write, including repeats.
Invoke the decision and apply only its single requested write. Serialize the first insertion with
that same lock. Return success only after commit. Roll back on any error.
Identical repeats leave the row untouched. A conflicting checksum at the same
promotion revision requires investigation.

For `publishCalibration`, use a read-only repeatable-read transaction. Read the
token, ready confirmation and matching projection together. Stream the existing inclusive annual quota range in
that snapshot. Keep the cursor open through the callback, including the extra
row that detects overflow. Order batches by observation time, receipt time with nulls last, then a unique
immutable quota row key as the final tie-break. Keep that key inside PostgreSQL.
Preserve the existing subscription grouping, quota
and burst calculations. Close the read transaction before the independent
locked write. Compare all three token fields and the validated checksum again
at that write. A stale computation loses even if it finishes last. For an equal
input token, compare the entire stored report with the candidate. Identical
results require no write. A difference signals a conflict, so keep the original.

Readers must compare the aggregate token and checksum with the current ready input
and the expected hourly cutoff. Show unavailable for missing, malformed or
outdated evidence. Retain the prior aggregate only as historical. A validated
empty projection is the only evidence of zero exclusions by construction.
A valid nonempty projection can also match zero rows.

## Access and cutover evidence

Allow the Mac publisher to read the token and submit projections. Keep the
private owner's reserve and confirm operations separate from both publishers.
Under the token lock, `capacity_reserve_promotion(expected, private_floor)` requires
the current promotion revision to equal `expected`, then advances to
`greatest(promotion_revision, private_floor) + 1` and clears the confirmed
checksum. Confirmation may only complete that reserved revision while
`reserved_at_boot` matches the running postmaster; a physical restart therefore
closes publication until the private owner reserves and confirms again.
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

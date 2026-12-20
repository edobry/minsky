# Ops schedule handoff

Use this procedure only for an inactive, dry-run transfer of the
`package-lifecycle` schedule. Leave `OPS_REQUIRED_STATE_SHA256` **unset**
for native operation and disposable synthetic staging. An empty value
fails startup.

## First transfer

1. Stop all prior writers and prevent them from restarting. Verify the source
   schedule is current, back it up offline and confirm the next due time.
2. Use a fresh private directory on a volume that supports SQLite locking.
   Transfer only `loops.json`, with its original timestamps. Never copy
   `loops.json.handoff`, the SQLite owner file, a lock or a temporary file.
   The JSON object must contain only `package-lifecycle`. Use UTC ISO timestamps.
   The last successful run must be at or after the last start. The last error
   must be null or earlier than that start.
3. Use `ops start --local-daemon --state-file /state/ops/loops.json` with
   `OPS_EXCLUSIVE_STATE=true`. Enable only `PACKAGE_LIFECYCLE_ENABLED=true`,
   set `PACKAGE_LIFECYCLE_EXECUTE=false` and disable the default adoption
   sweeper with `ADOPTION_SWEEPER_ENABLED=false`. Retain the source interval.
4. On **every launch**, the launcher must export `OPS_REQUIRED_STATE_SHA256`
   as the 64 lowercase hexadecimal digits of SHA-256 over the exact file bytes
   it checked, including any trailing newline. Never pin the digest in the
   deployment. The application takes lifetime ownership and verifies those
   bytes before listening or scheduling.

## Restart and recovery

Keep the directory intact. Preserve both the updated schedule and its
app-written `loops.json.handoff` receipt across restarts. Recompute the
launch digest even after a crash. With a matching receipt, the exclusive
owner can retry an interrupted tick and retain the next due time of a
completed attempt. A receipt can contain two digests during atomic file
replacement. The next owner selects the one matching the schedule.

If startup refuses the file or health returns 503 after state loss, keep
the workload stopped. Verify ownership, the directory and the schedule
against the offline backup. Never edit or delete the receipt to force
admission. A new cold transfer requires another fresh directory and
verified settled input. The receipt assumes trusted writers and proves
neither source freshness nor exactly-once effects.

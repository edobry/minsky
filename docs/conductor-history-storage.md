# Conductor history in Postgres

Migration `0122_capacity_history` adds two independent tables. After merge, run
`minsky persistence migrate --dry-run` against the intended Minsky database.
Verify the target and pending list, back up the database, then run
`minsky persistence migrate --execute` and repeat the dry run. Use the build
containing the migration so Drizzle records it in the existing journal.

- `capacity_quota_history` records dated, account-bound Codex session and Claude
  usage readings. Times are Unix milliseconds. Missing receipt, reset, epoch,
  share or utilization stays null. Current sources do not confirm resets, so the writer rejects non-null epochs.
- `capacity_claude_consumption` records Claude cost memo slices. Cost is the
  original USD number, including sub-microdollar differences. The two completeness
  flags refer to cost and tokens separately. No account or quota is inferred.

Migration 0124 links each observation to its subscription. A provider and
native session UUID can belong to only one subscription. The writer verifies
ownership even if a later observation changes the measurement. Native rows
leave legacy account and session references null. Legacy rows retain their
original columns and primary keys and gain a canonical event key, subscription
and any proven session UUID. The unique event key hashes the versioned
measurement tuple with a session UUID or, for sessionless observations,
a provider account UUID. Identical sessionless readings from one account
cannot be distinguished. The key excludes receipt time.

Each append is one transaction, even across batches. Retry a failed call with
the same data. The return value counts inserts. A matching quota measurement
retains the earliest known receipt. Changes in
measurement, reset or share are separate observations. Consumption identity
includes both completeness flags. Neither history table feeds the SQLite
snapshot cache or capacity advice.

## Retention and recovery

History has no automatic expiry. Restrict database and backup access.
Back up all capacity tables together. Replay cannot reconstruct missing
receipt times or assigned subscription IDs. Follow the
[identity cutover](conductor-history.md#native-subscription-identity)
before switching writers or recovering old data.

## Disposable smoke check

With Postgres tools on PATH, run from the repository root as a non-root user.

```sh
scratch=$(mktemp -d /tmp/capacity.XXXXXX)
initdb -D "$scratch/data" -A trust --no-locale -E UTF8
pg_ctl -D "$scratch/data" -o "-k $scratch -h '' -p 5432" -l "$scratch/server.log" start
bun scripts/smoke-capacity-history.ts "$scratch"
pg_ctl -D "$scratch/data" stop
```

The script applies the generated SQL in a temporary schema and checks both
overlap orders, separate series, live advice isolation, partial consumption, rollback and retry.
Remove the disposable directory after shutdown.

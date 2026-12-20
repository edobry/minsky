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

Callers verify attribution and use the private local account key for both
`deriveAccountRef` and `deriveSessionRef`. The writer checks reference format,
not ownership. For Codex, pass the same session reference for live and archived
copies. A missing session reference only matches another missing reference.
A conflicting account for the same session measurement aborts the entire
append, including earlier batches. An already committed reading stays intact.
Quarantine known conflicts before submitting a historical import.
Independent sessionless readings with identical values cannot be distinguished.

Each append is one transaction, even across batches. Retry a failed call with
the same data. The return value counts inserts. A matching quota measurement
retains the earliest known receipt. Changes in
measurement, reset or share are separate observations. Consumption identity
includes both completeness flags. Neither history table feeds the SQLite
snapshot cache or capacity advice.

## Retention and recovery

History has no automatic expiry. Restrict database and backup access. Preserve
the owner-only `~/.local/state/minsky/conductor/account-ref.key` separately.
Replacing the key changes both account and session references. With migration
0123, [enrolling the new alias](conductor-history.md#enrolling-subscriptions-in-local-postgres)
lets calibration group quota readings across keys for a previously enrolled
account. Session references stay separate. Preserve the subscription mapping
in backups because replay alone cannot recover assigned subscription IDs.
To roll back the writer, stop collection and leave the additive tables intact.
Recover from backup and replay available source records with the original key.
Replay cannot reconstruct missing receipt times.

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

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

With Docker running and the `postgres:17` image present, run from the repository root.

```sh
bun scripts/smoke-capacity-history.ts
```

The script takes no argument and needs no PostgreSQL tools on `PATH`. It starts its own server in
a throwaway Docker container (`scripts/lib/throwaway-postgres.ts`), confirms that the connection
reaches that container, and removes the container when it finishes, fails or is interrupted. It
never reads the configured database.

It applies the generated SQL in a temporary schema and checks both overlap orders, separate series,
live advice isolation, partial consumption, rollback and retry. It then rehearses the plan evidence
upgrade described below.

## Observed plan evidence

Codex readings carry the plan the provider reported (`rate_limits.plan_type`) so a plan change
is visible in history instead of silently shifting a forecast.

- **What is stored.** One nullable `plan_type` column on `capacity_quota_history` and on the local
  snapshot cache. Only a closed set survives (`free`, `go`, `plus`, `pro`, `prolite`, `team`,
  `business`, `enterprise`, `edu`); anything else, including a plan name added later, is stored
  as unknown. A database `CHECK` enforces the set. Claude readings never carry a plan.
- **Unknown stays unknown.** Every row written before this column existed reads as unknown. There
  is no backfill, and unknown is never treated as a default or as "the same plan as before".
- **Identity is unchanged.** Plan is not part of an event's identity, so existing event keys,
  subscriptions and session bindings are untouched. Re-importing a measurement that was stored
  without a plan fills the gap; a stored plan is never replaced. A measurement seen with two
  different plans in one batch is stored as unknown.
- **No inferred change time.** A change is reported only as an interval: after the last
  observation of the old plan, no later than the first observation of the new one
  (`planTransitions`). Unknown readings never start, end or bound a change. Evidence is
  per subscription across all its windows; reset boundaries play no part, so a change under an
  unchanged reset is still a change.
- **Forecasts and calibration.** Calibration, burst evaluation and the conditional replay place
  each reading on its subscription's plan timeline (all windows pooled, on the clock the replay
  orders by), so a slope is never fitted and a prediction never scored across a plan change, even
  when the reset time is unchanged. Readings before the first plan observation, and readings
  between two different plans, are replayed apart and never labelled with either plan. Groups for
  a known plan carry `planType`. See `conductor-calibration.md`.
- **Same measurement, later copy.** The local cache and Postgres both let a re-read of an
  identical measurement fill a missing plan; a known plan is never replaced and no other field
  changes. The history preview merges duplicate events the same way.
- **Local assessment.** `capacity assess` adds `plan: { observed, observedAt }` when a plan was
  observed and omits the key otherwise. It is an observation, not an entitlement, and is not an
  input to the forecast.

### Limits

The plan comes from the vendor's own rate-limit payload as recorded locally. It says what the
client last reported, not what is billed, and nothing here estimates demand or capacity per plan.
A plan change between two sparse observations is only bounded by those observations.

### Deployment order

Apply the database migration before updating the sampler or the calibration scripts. A sampler
built before the column existed keeps working against the migrated database (it never names the
column). A newer sampler or script run against an unmigrated database fails to persist or read,
and the sampler reports `persistence-failed` rather than writing partial rows. The migration
replaces the `capacity_resolved_quota_history` view in place, so its privileges are kept.

`scripts/smoke-capacity-history.ts` rehearses the upgrade on a disposable Postgres (legacy row,
granted view, migration, enrichment, a sampled Codex event, calibration and replay readers). An existing local
snapshot cache gains the column in place the first time the new code opens it.

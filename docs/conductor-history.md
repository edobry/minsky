# Previewing and importing local capacity history

`scripts/preview-capacity-history.ts` reports what a historical capacity import
_would_ take from local files. By default the script only prints a preview. Historical
rows never reach current account advice or the SQLite snapshot cache.

## Usage

```bash
bun scripts/preview-capacity-history.ts \
  [--codex-active <dir|file>]... \
  [--codex-archived <dir|file>]... \
  [--claude-cost <file>]
```

The script reads history only from the paths you pass. Typical inputs include

| Flag               | Typical path                                                              |
| ------------------ | ------------------------------------------------------------------------- |
| `--codex-active`   | `~/.codex/sessions`                                                       |
| `--codex-archived` | `~/.codex/archived_sessions`                                              |
| `--claude-cost`    | `~/Library/Caches/CodexBar/cost-usage/claude-history-v6.report-memo.json` |

Directories are walked for `*.jsonl` in sorted order; symlinks are not followed.
The Claude file must be a regular file.

## Importing into local Postgres

Review the dry run first. Repeat the same command with `--import-local` to
write to the configured Minsky Postgres database. For example, to include
both active and archived copies in the same conflict check, run

```bash
bun scripts/preview-capacity-history.ts --import-local \
  --codex-active "$HOME/.codex/sessions" \
  --codex-archived "$HOME/.codex/archived_sessions" \
  --claude-cost "$HOME/Library/Caches/CodexBar/cost-usage/claude-history-v6.report-memo.json"
```

Omit any inputs you do not have. Use a trusted working directory because
Minsky loads project and user configuration. The target needs migration
`0124_capacity_native_identity` and an explicit Postgres connection string with a
database name and no query parameters or fragment. Accepted hosts are
`127.0.0.1` and `localhost` (pinned to IPv4 loopback).
For disposable integration runs use an isolated home and configuration
pointing to a migrated scratch database. The programmatic
`withLocalHistoryStore(run, connectionString)` accepts a loopback test target.

Use UUIDs from account-scoped session metadata. Malformed account or session
IDs cannot become stored observations. Imports never invent a receipt time
or treat a scheduled reset as confirmed. Incomplete consumption slices retain
their completeness flags.

The import checks both inputs before writing. Oversized lines and excluded
events cause `partial-preview`. Rejected Claude reports also prevent writes.
Other exclusions match the preview. Fractional reset milliseconds count as
malformed readings because the store requires exact integer milliseconds. On success, `writes.quota` counts
window observations and `writes.consumption` counts slices. Each shows
`accepted`, `inserted` and `duplicates` (accepted minus inserted). One
Codex event can contain several windows. Source copies already excluded by
the preview do not count toward writes.

The importer checks every session owner before inserting any quota facts.
All quota batches share one transaction with up to 1,000 rows per statement.
A conflicting owner in the last batch rolls back every new binding and observation.
Claude consumption follows separately, committing each batch independently.
For `import-failed`, check configuration, migration, ownership and connectivity.
Rerun the same inputs to resume safely.

## Native subscription identity

For a fresh installation apply migrations through 0127. Each quota write verifies
the provider account UUID and resolves or creates its default subscription.
Minsky assigns the subscription ID independently. The provider and session UUID
identify a session with a single subscription owner. The sampler, imports, SQLite
cache and calibration require no identity key or enrollment step. The private
cache partitions by provider and native account UUID. Existing cache entries
under old identifiers age out independently. Treat this cache, the database
and backups as private. Keep SQL parameter logging off.

### One-time cutover from 0122 or 0123

1. Rehearse first on a restored local copy in an isolated home. Use an explicit
   loopback connection. Stop both tray jobs and any manual imports or legacy
   LaunchAgents before making the final backup. Keep them stopped through
   verification. Do not run old binaries against a migrated store.
2. Save a restricted custom-format database dump and check its contents with
   `pg_restore --list`. Preserve the owner-only `account-ref.key` separately.
   Record counts and sorted digests of the old columns, consumption, accounts,
   subscriptions, aliases and resolved bindings. Run `bun run db:migrate`,
   verify the destination and migrations, then `bun run db:migrate:apply`.
3. The cutover requires existing provider accounts and exact aliases. For
   unenrolled historical accounts only, run
   `bun --no-env-file scripts/reconcile-capacity-subscriptions.ts --dry-run`
   and then `--apply` with trusted signed-in clients. Pass `codex` or `claude`
   after the mode to target one provider. Codex requires its original
   `CODEX_THREAD_ID`. If you cannot prove an identity, stop and recover
   trusted evidence before proceeding.
4. Use the original account key and trusted local active and archived logs.
   Specify the available paths explicitly. The migrator reads the first line
   of each file, bounded to the same 4 Mi characters as import. It verifies keyed account and session
   references against the evidence. A leading UTF-8 BOM is ignored as in import.
   PostgreSQL stores lowercase UUIDs. If an alias used different casing, the
   original spelling must be proven by a matching account-scoped Codex header
   or the local signed-in Claude account and matching cache. Only an exact
   alias match for the registered UUID is accepted. Missing or conflicting proof aborts
   the transaction. It never infers a session from timing or silently merges
   colliding events.

```sh
migrate_identity() {
  bun --no-env-file scripts/migrate-capacity-identity.ts "$1" \
    --codex-active "$HOME/.codex/sessions" \
    --codex-archived "$HOME/.codex/archived_sessions"
}
migrate_identity --dry-run
migrate_identity --apply
migrate_identity --apply
```

Migration 0124 blocks legacy inserts immediately. Its `NOT VALID` check allows
existing observations to remain untouched until the one-time command has
verified them all. The apply transaction validates the constraint after
backfilling. A failed apply leaves all original facts intact and the new
writer blocked until every legacy observation is bound.

Dry-run checks a consistent read-only snapshot. Both modes reject an existing
session bound to a different subscription and any canonical event key already
claimed by a different observation. Apply repeats these checks while holding
the migration locks. The last run must report zero changes. Confirm zero missing bindings and
check the original column digests and all subscription bindings against
the pre-migration backup.

```sql
SELECT provider, count(*) AS observations,
  count(*) FILTER (WHERE subscription_id IS NULL OR event_key IS NULL
    OR (session_ref IS NOT NULL AND native_session_id IS NULL)) AS missing
FROM capacity_quota_history GROUP BY provider;
```

Replay the frozen inputs on the rehearsal copy with the key set aside.
Identical measurements must insert zero duplicates. A replay can include
previously unseen events when the original sources have grown. Compare
calibration at a fixed cutoff, back up the migrated state, then restart
only the updated jobs. Archive the key with the old recovery material.
The old aliases remain evidence for verifying the migration only.

On failure leave writers off, restore the backup to a separate database,
and reconcile any later observations before changing targets. Old binaries
cannot deduplicate new measurements. Restoring just the old binaries is
unsafe after cutover.

Run `bash scripts/smoke-capacity-subscriptions.sh` on macOS with Bun, Docker and
the `psql` client for a disposable rehearsal.

## Limits

| Bound                              | Value                          | When exceeded                                          |
| ---------------------------------- | ------------------------------ | ------------------------------------------------------ |
| Codex files, both origins together | 100,000                        | exit 2, `too-many-files`                               |
| Entries examined, both origins     | 1,000,000                      | exit 2, `too-many-entries`                             |
| One Codex log line                 | 4 Mi characters                | line counted as `oversized`, not parsed                |
| Distinct Codex events              | 2,000,000                      | earliest kept, the rest counted in `excludedOverLimit` |
| Claude file                        | 64 MiB, enforced while reading | exit 2, `claude-file-too-large`                        |

Directories are listed one entry at a time. Every root and every entry examined
counts toward the entries limit, whether it matches, is skipped, is a
directory, or is revisited because two roots overlap. Each `*.jsonl` file also
counts toward the file limit before it is kept. Listing stops at the first entry
over either limit. Only one directory is open at a time: each is read to its
end before the next is opened.

The kept events are the earliest by event time, with a fixed tie-break, so the
same inputs give the same report whatever the file order. Exact copies of a
session event are kept or dropped together. Ownership is checked across every verified file,
even for events outside the retained set. `excludedOverLimit` counts
the omitted occurrences. Any nonzero count blocks import.

## Exit status

- Exit 0 prints JSON with `mode: "dry-run"` or `mode: "import-local"`.
- Exit 2 indicates a usage, limit, read or import error. The output is a fixed
  reason code and never a path.

## Reading the report

**`codex` is quota coverage.** It covers the percent-used readings Codex
logged, per account and window. Each log must open with an account-scoped
`session_meta`. A missing header or repeated metadata changing account or
session quarantines the whole file. Accounts
appear only as `account-1`, `account-2`, and so on; raw account ids, session
ids, paths and transcript text are never printed.

- `duplicates`: repeat occurrences of an accepted reading from the same session
  and account, for example an archived copy of an active log.
- `conflictingAccountEvents`: distinct owner and event pairs for a session with multiple
  account owners. Import excludes the entire session before writing the first
  batch, even when timestamps and observations never overlap. Equal readings from independent sessions
  are kept as separate observations. A log with no session id cannot be matched
  as a copy, so it never counts as a conflict.
- `distinctAccounts`: accounts of verified files, including any whose events
  were all excluded.
- `unknownLimitIds`: events whose `limit_id` is not `codex`. The value itself is
  never echoed.
- `receivedAt` is always `unavailable`: history records when a reading was
  observed, not when it was received.

**`claudeConsumption` is cost and token consumption, not quota.** It has no
percent, limit, reset or account. Read it with these caveats:

- `costUSD` sums each slice's cost rounded to whole microdollars.
- `totalsComplete: false` means at least one slice was incomplete or malformed,
  a total could not be held exactly (that total is then `null`), or a slice's
  cost had precision below a microdollar that the rounding dropped.
- Duplicate slices are matched on their source values, so costs that differ
  below a microdollar stay distinct.
- `gaps` counts spans of more than 24 hours with no slice. A gap is missing
  data, not zero use.
- Any format other than format 1, header version 1, report semantics 14 is
  rejected as `unsupported-format`.

## Tray-managed sampling and calibration on macOS

Opt in once per machine. The tray starts Ops from the trusted checkout and
Ops uses its own Bun to run the current scripts. Nothing else needs installing.
Apply migrations through 0127 and keep only **one** scheduler active. Workers use the
default client homes and skip checkout dotenv files.

Migration `0127_breezy_baron_zemo` must be applied to the sampler's database **before**
the scheduler runs a checkout that records Claude plans. It widens the
`capacity_quota_plan_type` constraint to accept `max`, `ultra` and `other`. Without it, a
reading that carries one of those is rejected and the Claude batch reports
`persistence-failed` until the migration is applied. See
[conductor-demand.md](conductor-demand.md) for where the plan comes from.

By default the sampler and calibrator use user-level Minsky configuration
for loopback Postgres. They ignore unrelated shell URL overrides. When the
tray selects the restricted database route, these scheduled jobs use
the Ops URL and TLS directory instead. The connection must use
`minsky_native_ops` on `127.0.0.1`, port 10000–65535, database `minsky`
and `sslmode=verify-full`. The provider refresh job gets neither setting.
This selection does not change standalone commands.

An invalid pair, a restricted login missing its TLS directory or a failed
certificate check fails the affected tick. Repair the tray configuration
before retrying. To return to user configuration, remove both settings
together when reverting the tray route.

Before enabling this route, have the database operator verify session
ownership under concurrent writes. The sampler needs `FOR KEY SHARE` on
`capacity_sessions`. The rehearsed policy pairs column-level
`UPDATE(provider)` with a trigger that denies runtime identity changes.
Verify both locking and mutation refusal after restore. Never enable the
grant by itself or grant table-wide UPDATE.

### Moving from LaunchAgents

For each installed label below, save its plist **outside** LaunchAgents, unload
the job and verify removal. Keep the corresponding bundles unchanged for
rollback. The example assumes both jobs were installed and loaded. If a job
was registered directly from its bundle, leave its plist there and only unload it.
If a step fails, stop and check which jobs are still registered before proceeding.

```sh
domain="gui/$(id -u)"
agents="$HOME/Library/LaunchAgents"
state="$HOME/.local/state/minsky/conductor"
backup=$(mktemp -d "$state/agents.XXXXXXXX") &&
echo "$backup" &&
for label in local.minsky.capacity local.minsky.capacity-calibration
do
  mv "$agents/$label.plist" "$backup/" && launchctl bootout "$domain/$label" || break
done
launchctl print "$domain/local.minsky.capacity"
launchctl print "$domain/local.minsky.capacity-calibration"
```

Both queries must report service not found. Confirm both plists are absent
from LaunchAgents and wait for any sample.js and calibrate.js processes
(including evaluation children) to exit. A fresh installation can start here.
From the checkout the tray runs, create the private opt-in.

```sh
bash scripts/prepare-capacity-sampler.sh --ops
```

This probes the same trusted Claude executable as the legacy setup below
and atomically writes only the choice and version pin or refusal reason to
`$state/ops.json` (0600 in the existing 0700 directory). It starts nothing.
Claude Code 2.1.353 and every later release of major version 2 are accepted
(see [Which Claude Code the check runs](#which-claude-code-the-check-runs)). If
`claude --version` reports anything else, run it as
`CLAUDE_BIN=/absolute/path/to/an/accepted/claude bash ...`. When the setting
already names a working client and this run finds none it can use, nothing is
written and the command exits 1; `REPLACE_WORKING_CLIENT=1` replaces the
setting with a Codex-only result on purpose. To move a working setting to
another client, use `--rebind` as described below, not this command.
Restart the **Ops daemon** from the tray. Only the default local daemon
(port 48767 and machine state file) reads this marker at startup. Missing,
unsafe or invalid markers leave all of them absent. Hosted Ops ignores them.

```sh
curl -fsS http://127.0.0.1:48767/health |
  jq '{host,commit,pid,loops:[.loops[] | select(.name | startswith("capacity-"))]}'
stat -f '%Sm %Lp' "$state/calibration.json"
```

Check the expected commit and new PID. Look for scheduled `capacity-sampler`
(60000 ms), `capacity-calibration` (3600000 ms) and `capacity-notices` (60000 ms),
which [messages the account owner](conductor-notices.md). Previously recorded
attempts survive restarts. Check `dueAt`, advancing `lastRunAt` and any
`lastErrorAt`. A completed tick can still refuse a source. Inspect [sampling
health](#inspect-sampling-health) and the [calibration report](conductor-calibration.md).
A Claude executable that changes at the same path needs no step while the
[usage check](#optional-adaptive-claude-refresh) is enabled: the check reads the
new version and records it (see
[Which Claude Code the check runs](#which-claude-code-the-check-runs)). Without
that check the sampler reports `client-changed` until the opt-in is repeated.
While the check is halted, record the change with `--rebind --execute` and the
same path instead, which keeps the setting and the ledger together. Neither
needs an Ops restart. A client at another path needs `--rebind --execute` and an
Ops restart. Ordinary checkout updates require no bundle refresh.

Ops checks whether the sampler is due every five seconds to avoid skipping
a minute after a delayed timer. Each minute advances one bounded page.
An unfinished scan holds its
directory cursor in an idle child until the next Ops tick. It exits after
the final page, on disconnect or after two minutes idle. A lost cursor starts
again from today, so repeated interruptions can delay older sessions.
Ops limits each sampler page to 25 seconds and launches the calibration
evaluator directly with a two-minute deadline. Each writer holds its own
private SQLite lock. A competing writer fails that tick and
Ops retries at the next scheduled time. Leave the lock files in place.

### Optional adaptive Claude refresh

The minute sampler is passive. Claude Code can leave its usage cache stale
even after completing a turn. On a Mac whose owner has authorized **signed-in
usage requests**, opt in separately from the sampler. Verify the trusted
Claude Code executable (an accepted version), the account currently signed in
and the existing sampler pin in `ops.json` first. From the trusted checkout run

```sh
bun --no-env-file scripts/refresh-claude-usage.ts --enable
bun --no-env-file scripts/refresh-claude-usage.ts --status
```

Restart local Ops from the tray. Check for `capacity-claude-refresh` in
`/health` alongside the original two jobs. A minute tick is an eligibility
check. The client runs at most once per ten minutes when a Claude project
transcript changed after the last attempt or cache fetch, including a final
check if work then stops. It also runs once per ten minutes, with or without
such a change, while the local usage cache shows the shared week or Fable at
95% or more, so that a used reset or the renewal is read within ten minutes;
`capacity assess` names that next check. Otherwise the interval is an hour to
pick up web or remote use. Each awake tick can run once. Missed ticks never accumulate.
Ten-minute spacing limits background checks to 144 per day in steady state,
under the 150-attempt rolling cap. Activity detection uses only file metadata
under `~/.claude/projects` (one project level, at most 8,192 directory entries,
no linked logs). Sessions without saved transcripts can therefore get only
hourly background coverage below 95%; use an explicit request, described below,
when a decision needs a newer reading.

Earlier releases spaced active checks five minutes apart. Replaying 137 ledger
attempts at ten-minute spacing retained 86 and freed up to 51 opportunities.
That change left the ledger format as it was. The optional field `timeouts`
came later, and a helper from before it refuses a ledger that has the field: see
[below](#diagnosing-an-unexpected-command-result).

The first enrollment counts the latest recent cache fetch toward the 150
attempts per rolling day. A dedicated SQLite writer lock serializes ticks
and operator changes. Keep the private 0600 `claude-refresh.json` in
`~/.local/state/minsky/conductor` intact across restarts. It records the
enrolled account UUID, client pin, attempt timestamps, diagnostic state and,
while such a row is open, the number of silent timeouts in a row.
Every attempted check consumes a slot even if authentication or refresh
fails. Neither disable nor rearm resets the rolling budget. Run

```sh
bun --no-env-file scripts/refresh-claude-usage.ts --disable
```

to stop further checks. If a tick holds the lock, wait for it to finish
and retry. Restart Ops to remove the idle job. Leave the ledger in place.

Both client processes wait for the helper to durably record their PID before
they can start. A check that is cut off (its helper killed, the Mac without
power, Ops forced to stop) leaves that reservation and the halt `incomplete`.
So does a check whose last look at the account before the usage command takes
longer than three seconds; the usage command then never starts.
The next scheduled tick or request goes on by itself: the check counts as a
failed one, so the next waits for the backoff of 10, 20, 40 and then 60 minutes,
and the daily cap applies. The same holds for a version read that was cut off:
it takes a slot of the daily cap as well, and the changed program is read again
after the backoff. No number of such checks in a row stops the checker.

The helper first makes sure that the recorded client is gone. It knows the
client by its PID and the time its process started:

- A process that started more than ten seconds after the reservation, or that
  belongs to another user, only reuses the PID. It is left alone.
- The client itself is waited for until 58 seconds after the reservation, the
  longest a whole check may take. Until then new attempts, disable and rearm
  refuse. After that it is ended.
- If the start time cannot be read, or lies before the reservation, everything
  refuses as long as that process runs. Never signal a process based on a
  recorded PID alone or delete the ledger to clear it.

The running helper limits authentication to five seconds and waits up to
twenty-seven for usage output. A client that has produced output gets ten more
seconds to exit, because a result counts only after exit 0; one that has
produced nothing by its usage wait is killed at once. The helper rechecks the
signed-in account and cache after authentication.

The tick's budget is 59 seconds from the moment Ops claims it (Ops may claim the
next one-minute tick a second early), with one second kept back for Ops to record
the outcome. When the helper starts, Ops gives the usage wait whatever is left
after its own setup, every other inner deadline and a five-second margin: 27
seconds with no setup, less when building its container took longer. The Ops
watchdog is always the helper's inner deadlines plus that margin, so a kill at an
inner deadline is reported by the helper itself. If setup left under fifteen
seconds for usage, the tick starts nothing, makes no client call and is recorded
as failed; the next minute tries again. A tick normally finishes before the next
due check. The exception is an outcome write that has to wait for a lock left by
a process that died holding it: that next check is then skipped, never run
alongside.
A fresh intervening fetch suppresses the request.

The helper verifies that the file at the enrolled path is the recorded one (a
file that changed gets only its version read in that pass, see
[Which Claude Code the check runs](#which-claude-code-the-check-runs)), checks
Claude Code's local auth status
and runs the built-in `/usage` command in print mode with zero model turns,
a deliberately unavailable model, hooks disabled, no tools, no external MCP
configuration and no session persistence. The empty working directory and
minimal environment retain the macOS login. The helper resolves the effective
login once per eligible tick via the bounded `/usr/bin/id -un` command and sets
`USER` for both subprocesses. If the lookup fails, neither runs. No raw command output is logged.
The command must identify itself as a successful local usage command with
zero model activity. A fresh, advanced `fetchedAtMs` under the same account
confirms refresh. Only the existing sampler writes observations on its own
schedule. A refresh does not extend a measurement's freshness. Missing
windows and sampling gaps remain unknown.

Use `--status` to check `checks`, `gate`, `outcome`, `halted` and `attempts24h`.
`checks` is `enabled` or `stopped`. While halted, the last outcome belongs to an
earlier check, so it appears only as `priorOutcome`, never as `outcome`.
A successful local command with no fresh evidence backs off exponentially
to hourly. A lost login, unsafe or mismatched identity, a client the check may
not follow (another path, a missing or unsafe file, a version outside the
accepted range, or three version reads in a row that settle nothing),
backwards clock or unexpected command result stops automatic requests. A check
that was cut off does not (see above). A client that changed at the same path to
an accepted version does not stop them either. One result is not unexpected at first: a usage command
killed at its deadline without any output is a failed check with that backoff,
and only the third in a row stops them
([below](#diagnosing-an-unexpected-command-result)). A sign-in check that gives no
answer within its five seconds is a failed check too, however many follow each
other: no usage command starts after it. Only an answer that shows no login, or
one that cannot be read, stops the checks as `auth`. While enabled and halted, every scheduled Ops tick fails
without launching anything, so `/health` shows a fresh `lastErrorAt` for
`capacity-claude-refresh` instead of a quiet success. A disabled ledger does not fail.
Verify the signed-in account and client and resolve the cause before explicitly running

```sh
bun --no-env-file scripts/refresh-claude-usage.ts --rearm
```

#### Diagnosing an unexpected command result

One usage command that is killed at its deadline without any output does not halt the checker. It
counts as a failed check: the ledger's `failures` goes up by one, the next check waits for the usual
backoff of 10, 20, 40 and then 60 minutes, and the ledger gets a field `timeouts` with the number of
such timeouts in a row. The third in a row halts with `unexpected-command`. A timeout after any
output, a nonzero exit, output that is too long or not JSON, and an unexpected answer halt at once. The first attested answer
removes the field.

A build from before this rule refuses a ledger that has the `timeouts` field. Before going back to
such a build, see that no row is open:

```sh
jq 'has("timeouts")' "$HOME/.local/state/minsky/conductor/claude-refresh.json"
```

It prints `false` after the next attested check, at most an hour later. If it stays `true`, stop
Ops, remove the field and start Ops again; the older build then counts that check as an ordinary
failure:

```sh
f="$HOME/.local/state/minsky/conductor/claude-refresh.json"
jq 'del(.timeouts)' "$f" > "$f.new" && chmod 600 "$f.new" && mv "$f.new" "$f"
```

A check that halts with `unexpected-command` records why in the private 0600
`claude-refresh-diagnostic.json` beside the ledger, using fixed categories only:
`termination` (`exit-0`, `exit-nonzero`, `signal`, `timeout` with no output,
`exit-delay` with output but no exit within the grace, `output-limit`, `not-run`), `output` (`local`, `activity`, `error-result`, `schema`, `not-json`,
`empty`, `none`), `fields` (names of attestation fields that failed, never their
values) and `cache` (`advanced`, `unchanged` or `unverified` after one local
reread). No command output, provider text, account or path is kept. `--status`
shows the entry for the ledger's latest attempt as `lastFailure`, or as
`lastDiagnosis` with `verified: true` when it is a passing diagnosis. A diagnosis's
result replaces its own reservation row, and `diagnoses24h` counts distinct
diagnoses, including logs written before that change. Halts recorded
before this log existed have no entry, and their cause cannot be recovered.

An advanced cache is not an attestation: it cannot show that no model turn ran.
So `--rearm` after `unexpected-command` refuses with `requires-diagnosis` until
the latest attempt is a diagnosis whose client exited 0 with a local, zero-turn
result, by the same account as the ledger, with the cache reread. `--status`
reports this as `rearm`. The ledger itself carries the requirement: a diagnosis
never changes the ledger's halt from `unexpected-command`, even when it fails a
pin, account or sign-in check, is interrupted or killed, or runs under a
different account, and only a successful `--rearm` clears it. The diagnostic log
holds a verified result and a `pending` marker but is never the only record, so
deleting or losing it cannot lift the requirement; it only means one more
diagnosis is needed. A ledger halted with another code while the log holds
`pending` (left by an earlier revision of this change) is still gated, and its
next diagnosis restores `unexpected-command` in the ledger. Other halts with no
pending requirement keep the procedure above.

If the diagnostic log is unreadable (corrupt, wrong mode or owner, hard-linked
or oversized), rearm refuses and `--diagnose` refuses with `diagnostics`. Do
not delete it or move it aside on its own: on a legacy ledger halted with
another code, that file may be the only record of the requirement, and without
it `--rearm` would no longer ask for a diagnosis. The log is also the only count
of recent diagnoses, so a fresh log must not let a ninth diagnosis run inside
the rolling day. Repair it only after a full quiet day, and then replace it with
a valid log that carries `pending`.

First stop every check and wait. A halted ledger is already stopped; otherwise
disable it. From the trusted checkout:

```sh
bun --no-env-file scripts/refresh-claude-usage.ts --disable   # skip if already halted
bun --no-env-file scripts/refresh-claude-usage.ts --status    # repeat until quiet, below
```

Continue only when `--status` shows `checks: "stopped"` and `attempts24h: 0`.
Every sign-in check, usage command and diagnosis is recorded as a ledger attempt
before it starts, so that means none of them, diagnoses included, ran in the
last 24 hours. A version read of a changed program is not an attempt and runs
none of these. Then, still from the trusted
checkout, run the repair in a subshell so your shell stays where it was:

```sh
(
  set -eu
  bun --no-env-file scripts/refresh-claude-usage.ts --status |
    jq -e '.checks == "stopped" and .attempts24h == 0' > /dev/null
  dir="$HOME/.local/state/minsky/conductor"
  log="$dir/claude-refresh-diagnostic.json"
  [ -d "$dir" ]
  [ ! -L "$dir" ]
  [ ! -L "$log" ]
  [ -f "$log" ]
  umask 077
  new=""
  trap 'rm -f "$new"' EXIT
  backup=$(mktemp "$dir/claude-refresh-diagnostic.unreadable.XXXXXX")
  new=$(mktemp "$dir/claude-refresh-diagnostic.new.XXXXXX")
  cat < "$log" > "$backup"
  printf '{"records":[],"pending":%s}\n' "$(date +%s000)" > "$new"
  mv -f "$new" "$log"
)
```

The subshell stops before writing if the quiet check fails, the state directory
is missing or a symlink, or the log is a symlink or not a regular file.
`mktemp` creates both the backup and the new log as fresh private files in the
same directory, so no existing file or link is written through. The backup is a
copy of the old log's contents; the old file is not changed, and an extra hard
link to it keeps its contents. The new log replaces the old name only by a
single rename after it is fully written, and a failed run removes its unrenamed
temporary file. It never touches the ledger `claude-refresh.json`: its attempts
still enforce the shared 150-per-day cap and the 15-minute spacing. The helper
never reads the backup. After a quiet day, an empty record list undercounts
nothing, because every earlier diagnosis is outside the eight-per-day window.

For a halted ledger, then run `--diagnose` from the trusted checkout. A verified
diagnosis and an explicit `--rearm` are needed whatever the halt code, and that
diagnosis also moves a legacy halt back to `unexpected-command`. If you disabled
a ledger that was not halted, there is nothing to diagnose: `--enable` resumes
it. The new `pending` is
stricter, never looser: while the ledger is not halted it has no effect until
the next halt, and a successful `--enable` or `--rearm` clears it.
Enable and rearm both keep the ledger's owner and client: if the signed-in
account or the Ops pin differs from the ledger, they print `binding-mismatch`,
exit 1 and change nothing. They never follow a changed program either: if the
file changed while the checks were halted, record it with `--rebind` first
(see [Which Claude Code the check runs](#which-claude-code-the-check-runs)).

```sh
bun --no-env-file scripts/refresh-claude-usage.ts --diagnose
```

A diagnosis takes no arguments and runs only while halted with a pending
requirement. It also runs while disabled, so `--disable` before diagnosing
does not strand the ledger: the diagnosis leaves it disabled and halted, and
`--rearm` is the explicit step that re-enables it (`--enable` still refuses a
halted ledger). It uses the same writer lock, enrolled pin, binary check,
account and cache checks, login lookup, durable reservation, sign-in preflight
and zero-turn usage arguments as a check, and counts toward the shared
150-per-day cap. It also needs 15 minutes since the latest attempt of any kind
and allows at most eight diagnoses per rolling day. It prints one JSON line with
the categories and `verified`, exits 1 unless verified, and leaves the check
halted either way. A failed identity, pin or sign-in check stops the diagnosis
with `result: "halted"` and that check's code as `reason`, but the ledger stays
`unexpected-command`. After the client exits the account is read again; if it
differs from the ledger's owner, the diagnosis is not verified, its cache is
`unverified`, and it stops with `reason: "account-changed"`. Only an explicit
`--rearm` resumes checks.

#### Which Claude Code the check runs

The check runs the Claude Code program at one path, the one in `ops.json`. On
a Mac with the self-updating install that path is `~/.local/bin/claude`, the
program a terminal runs. The principal decided on 2026-12-23 that the check
follows this program when it updates itself, instead of stopping at every
update.

**Accepted versions: 2.1.353 or later, below 3.0.0.** 2.1.353 is the lowest
version whose usage cache was checked against the reader. The cache names no
client version and holds the provider's answer, so no list of single versions
is kept: the reader's strict form check refuses any reading it does not
recognize, whole, under every version. A new major version is not accepted
until a person has looked, because the client's own command line may change
with it.

What happens when the program changes:

- **The file behind the path differs** (the link points elsewhere, or the file
  was replaced). The next scheduled or requested check starts only
  `claude --version`, with the same protections as every other launch, and
  waits at most five seconds for the answer. For an
  accepted version it records the new file and version in `ops.json` and in the
  ledger, and the check after it runs as usual. `--status` shows the version,
  the version before it and the time of the change under `client`. The
  sampler never starts the program; it uses the version recorded for the file
  that is there, and reports `client-changed` in between.
- **The version is outside the range**, or carries a suffix such as `-beta`.
  The checks stop with `unsupported-version`. `--status` shows the version as
  the program printed it and what to do under `unsupported`, and the sampler
  reports `unsupported-version`. The age of the last reading keeps showing
  wherever readings are shown.
- **The version read settles nothing.** The program gave no answer in time or
  ended abnormally (the first start of a new file can be slow), or the install
  changed the file once more while its version was read. That pass ends without
  a stop and records neither file nor version, and the next pass reads again.
  `--status` counts such passes as `unsettledReads` under `client`. The third
  one in a row stops the checks with `client-changed`, because one update does
  not explain more. A read that settles ends the row, and so does the earlier
  file coming back.
- **The program updates itself during the sign-in check.** No usage command
  starts with the new file. That check ends, and the next one reads the version.

A version read is not a usage request. It is not counted as an attempt, so it
does not show in `attempts24h` and does not use the daily cap. The exception is
a read that was cut off, which counts as a failed check. After a failed check of
any kind, a version read waits for the same backoff as the next check.

What does not change: the path is never followed, so a setting or a ledger that
names another path stops the checks with `client-changed`. A file that is
missing, is not a regular file, or that group or others can write stops them
too, whatever its version, at once. So does a program that ends normally
without printing a version, or that prints more than the output limit. Every
launch keeps the protections described above,
and while the checks are halted nothing is started, not even `--version`.

To move the check to another program, or to record a changed program while the
checks are halted, use the one command for it:

```sh
bun --no-env-file scripts/refresh-claude-usage.ts --rebind "$HOME/.local/bin/claude"
bun --no-env-file scripts/refresh-claude-usage.ts --rebind "$HOME/.local/bin/claude" --execute
```

Without `--execute` it is a preview: it reads the program's version and prints
what would change, and writes nothing. With `--execute` it writes `ops.json`
and then the ledger, and puts `ops.json` back if the ledger cannot be written.
The ledger keeps its account, its
attempt count and any halt, so a halted ledger still needs `--rearm`
afterwards. A version outside the range, a missing or unsafe file and a path
that is not absolute are refused with nothing written. The output names
versions, never paths.

Both forms start the program once, for `claude --version` only. That launch
holds the same lock and has the same protections as every other one. It makes
no reservation in the ledger, which is how a preview writes nothing, and it is
not counted as an attempt.

If the command itself is killed between its two writes, `ops.json` is ahead of
the ledger. Run the same `--rebind --execute` again: it writes both. Until
then, checks for another path stop with `client-changed`, which `--rearm` lifts
afterwards. An enabled check for the same path reads the version again by
itself.

Ops reads `ops.json` once, when it starts. After `--rebind --execute` to
another path, **restart the Ops daemon**. Until then each scheduled check
starts nothing and fails, so the stopped checks show; nothing is halted.

The way back is the same command with the earlier path, for example
`--rebind /opt/homebrew/bin/claude --execute`, followed by an Ops restart. The
time of a change is kept in `claude-client.json` beside the ledger, not in the
ledger, so after the way back `ops.json` and the ledger have the form they had
before.

Following needs the check enabled and not halted. With the check disabled or
halted, a changed program shows as `client-changed` in the sampler until
`--rebind --execute` with the same path records it.

#### Requesting a fresh reading

When a decision needs a current Claude reading, ask for one from the trusted
checkout:

```sh
bun --no-env-file scripts/refresh-claude-usage.ts --request
```

The request takes no arguments, identity, binary or path. It reads the enrolled
account and client pin from the same ledger and Ops enrollment as scheduled ticks and
passes every check they do: enabled, not halted, account, pin, zero-turn
attestation, the writer lock, a durable reservation before launch, failure
backoff and the shared 150-per-day cap. It does not require `CAPACITY_OPS`.
Opening the private Conductor page or returning to it can request this same
check for an older reading. Every visit has to pass the usual owner checks.
The server supplies the command and all its arguments. Ordinary page polls,
capacity assessments, MCP and Codex never request a new usage check.

The page can show the last reading while a request is running. The time
shown for a waiting check is the earliest it could run. The next page read
uses the actual observation time, even when a check fails or finds no newer
data. Concurrent visits share the request and the scheduled collector still
enforces the same limits.

Four commands can start the client. The scheduled tick, this command,
`--diagnose` above and `--rebind` all hold the same lock.
The first three share the reservation, attempt
history and cap for every sign-in check and usage command. The one launch
outside that history is a version read, which starts only `claude --version`:
a tick or request makes one when the program at the path changed, with a
reservation in the ledger, and `--rebind` makes one without (see
[Which Claude Code the check runs](#which-claude-code-the-check-runs)).

A request is eligible five minutes after the later of the last attempt and the
newest cache fetch, whether or not transcripts changed. It does not loosen
background spacing, and a failure backoff (10, 20, 40, then 60 minutes) still
applies. Output is one JSON line with a fixed `result`:

- `refreshed` or `unchanged`: a check ran, and `outcome` repeats the result.
  `unchanged` counts as a failure for backoff. `earliestAt` is when another
  request could run.
- `current` with `reason` `fresh-evidence`: the cache fetch is younger than the
  90-second assessment horizon, including when another client refreshed it
  while the request prepared. Nothing launched by this request.
- `waiting` with `reason` `interval`, `backoff` or `cap`: `earliestAt` is the
  latest of the interval, backoff and cap bounds. It is not a promised run
  time. `interval` means the last attempt or fetch is under five minutes old
  but the cache is past the 90-second horizon, so assessment still reads it as
  stale. A request that waits never reports a recent attempt as current evidence.
- `waiting` with `reason` `client-updated`: the program at the path changed.
  This request read only its version, or found the change during its sign-in
  check, and ran no usage command. `earliestAt` is the same latest bound, and
  never earlier than now: after a sign-in check it is five minutes later,
  because that check counts as an attempt.
- `in-flight`: another check holds the lock or a recorded client is still
  running. Nothing launched; re-read instead of retrying.
- `disabled`, `not-enrolled` or `halted` (with the ledger's fixed halt code,
  exit status 1). A request never rearms.

A request refused before the sign-in check does not write the ledger, so repeated
or concurrent requests coalesce onto one attempt. The one exception is a request
that finds a changed program: it reads the version and writes the ledger,
`ops.json` and `claude-client.json` without reaching the sign-in check and
without counting an attempt. The answer describes only this request: it never
carries the ledger's `gate`, and carries `outcome` only when this request ran
a check. Once the sign-in check starts,
the attempt counts toward the cap even if the check then finds newer evidence. Output never includes provider text, account, path
or client output. After any result, read updated placement with

```sh
minsky observability capacity assess anthropic
```

(MCP: `capacity_assess`). The strict 90-second evidence freshness is unchanged:
a refreshed cache is a fresher input, not an extended measurement.

To measure use, read `--status`: `attempts24h` counts every attempt from the
three commands that make one (the scheduled tick, `--request` and `--diagnose`),
including failures, because they share one attempt history in the ledger. A
version read is not an attempt and is not in that count. `gate`,
`outcome` and `checkedAt` show the last decision. The ledger is the only record
of attempts; the private diagnostic log described above holds only the fixed
failure and diagnosis categories, never another copy of the attempts.

A client at another path is never taken up by itself: it needs an accepted
version, `--rebind --execute` and a daemon restart. A program that changed at
the same path to an accepted version needs none of these. Replacing the sampler
pin alone cannot authorize a client at another path: the ledger still names the
earlier one, and the checks stop with `client-changed`. The refresh helper never
enables itself on hosted Ops.
For disposable verification with a fake executable and isolated home run
`bash scripts/smoke-claude-refresh.sh`. `bash scripts/smoke-capacity-ops-setting.sh`
checks the same way that the `--ops` opt-in records an accepted version and
keeps a working client.

### Disable or roll back

If you enabled adaptive refresh, disable it first as described above.

Move `$state/ops.json` aside, restart Ops, verify the loops disappeared
and wait for any remaining sampler or calibration children to exit. This
leaves history, identity and reports intact. To roll back, restore each saved
plist for a migration-compatible bundle from `$backup` to its original path, run
`launchctl bootstrap "$domain" "$agents/$label.plist"` for each installed
label (or use its original bundle path) and check each with `launchctl print`.
If enrollment or a restart fails, verify Ops is inactive for both jobs before
restoring either one.

## Independent LaunchAgent sampling on macOS

Use this legacy path only with tray-managed Conductor disabled.
This optional LaunchAgent takes a sample at login and about every minute while
logged in. Each tick reads local files only and writes dated quota observations
to the configured loopback Postgres database. There are no model requests,
client hooks, quota refreshes or log files. It requires migrations through 0127 and user-level Minsky
configuration available outside a checkout. The job uses default client homes
unless the launchd environment specifies otherwise. Shell-only settings and
project dotenv files are unavailable. Keep credentials out of the plist.

From the repository root, run the following once. The preparation step uses
`$HOME/.bun/bin/bun` and the `claude` found first on `PATH`, and prints the
Claude path and version it used. Set `BUN_BIN` and `CLAUDE_BIN` to trusted
absolute paths if needed. Claude is optional. A missing, failed,
timed-out or unsupported version probe produces a Codex-only job. Set `INTERVAL_SECONDS`
to change the 60-second interval (minimum 30). A longer interval can miss
readings. Disable any previous installation first.

**Claude Code 2.1.353 or later, below 3.0.0, is accepted.** If `claude --version`
reports anything else, set `CLAUDE_BIN` to the absolute path of an accepted
executable every time you run the preparation, including the `--ops` opt-in and
the upgrade below. The `--ops` opt-in keeps a setting that names a working
client when a later run finds none it can use: it writes nothing and exits 1.

```bash
bash scripts/prepare-capacity-sampler.sh &&
  mkdir -p "$HOME/Library/LaunchAgents" &&
  install -m 600 "$HOME/.local/lib/minsky/conductor/local.minsky.capacity.plist" \
    "$HOME/Library/LaunchAgents/local.minsky.capacity.plist" &&
  launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.minsky.capacity.plist"
```

The installed Bun bundle runs independently of the checkout. A single launchd
label prevents overlapping scheduled ticks. Preparation checks Claude's
`--version` once with a five-second timeout. This independent job has no usage
check beside it that could read a new version, so replacing the Claude
executable disables Claude readings until you disable and reinstall with an
accepted version. Codex sampling continues.

Check the run count and state. Idle jobs normally show as stopped.
During a large scan one run can span several sampling intervals.
Exit 0 includes idle ticks, unknown sources and unsupported Claude versions.
Exit 1 indicates a database or overall deadline failure. Failures are
silent and the next tick retries from the current files.

```bash
launchctl print "gui/$(id -u)/local.minsky.capacity" | grep -E 'state =|runs =|last exit code ='
```

### Inspect sampling health

Each tick records its start time and one outcome per provider in an owner-only
SQLite file. It keeps up to seven days as of the latest tick, capped at 20,160
ticks. It stores no account or session identifiers, payloads, paths or errors.
Read it locally without starting a sample or opening Postgres.

```bash
health="$HOME/.local/state/minsky/conductor/sampler-health.sqlite"
sqlite3 -readonly -header -column "$health" <<'SQL'
SELECT provider, ticks, datetime(last_tick/1000,'unixepoch') AS last_tick_utc,
       datetime(last_success/1000,'unixepoch') AS last_success_utc, latest
FROM coverage ORDER BY provider;
SELECT * FROM reasons ORDER BY provider, ticks DESC;
SELECT datetime(at_ms/1000,'unixepoch') AS tick_utc,
       (at_ms - lag(at_ms) OVER (ORDER BY rowid))/1000 AS seconds_since_previous,
       claude, codex FROM ticks ORDER BY rowid DESC LIMIT 20;
SQL
```

Only recorded ticks count. Last tick and last success follow insertion order,
so a clock correction can make a previous success look later than the last tick.
Gaps have no known cause. A missing or old file
can also mean the job predates diagnostics or cannot write private state.
Health failures leave history collection running. Check launchd above.

- `accepted` means at least one new row. `unchanged` means Postgres accepted
  existing evidence, possibly adding a first receipt to an imported row.
  Both count as success. A blank last success means none in the retained ticks.
- `stale` means the measurement was over 120 seconds old. `no-reading` means
  no cached usage, and `config-missing` means the file was absent. For Claude,
  use the signed-in client normally and check again after it updates its cache.
  Only the client controls when fresh evidence appears.
- `identity-missing`, `identity-invalid` and `identity-conflict` indicate an
  absent, invalid or mismatched account. Check the active sign-in. `undated`,
  `observed-after-receipt`, `malformed` and `unknown-schema` reject unsafe
  evidence. No receipt or reset is inferred.
- `client-changed` means the Claude executable differs from the recorded one.
  Under Ops with the usage check enabled it clears by itself, usually within a
  minute or two, once the check has read the new version. Otherwise record the
  program with `--rebind` (Ops) or prepare the job again (independent job).
  `unsupported-version` under Ops means the program updated itself to a version
  outside the accepted range: see
  [Which Claude Code the check runs](#which-claude-code-the-check-runs).
  `client-missing`, `probe-failed`, `probe-timeout` and `unsupported-version`
  can also describe the installation-time check. Verify the executable and its
  version first.
- `unavailable`, `too-large` and `timeout` indicate a failed read, size cap
  or deadline. The overall watchdog records timeout for unfinished work.
  `persistence-failed` has two causes. Either the history write could not be
  confirmed, so the readings may or may not have been stored (check local
  Postgres and that migrations through 0127 are applied). Or the local promotion history could not be read
  or marked, so the sampler withheld the readings before any history write
  rather than store them unmarked. For the second cause, check
  `~/.local/state/minsky/conductor/promotions.sqlite` against the storage
  requirements in [conductor-promotions.md](conductor-promotions.md#storage):
  an owner-only regular file, not a symlink, with rows that still validate.
- Codex reports `no-candidates` for an empty scan page. With several candidates
  it reports the batch write outcome or, if none qualify, the newest candidate's
  refusal. Counts describe ticks, not individual sessions or readings.

After natural client activity, check receipt times in the configured database.
Backfill alone leaves them null. A quiet provider may have no rows.

```sql
SELECT provider, count(*), max(to_timestamp(received_at_ms / 1000.0)) AS latest_receipt
FROM capacity_quota_history WHERE received_at_ms IS NOT NULL GROUP BY provider;
```

Each tick reads at most 2,048 directory entries across today's and the six
previous local dates, plus one lookahead entry (see below). At that limit the job keeps one directory iterator
in memory and sleeps for the configured interval with the database closed.
It resumes from that position on the next tick and skips dates that aged out.
After the scan ends, the job exits and the next launch starts from today.
Restarts also begin from today. The scan is a single pass, newest date first:
a date is only used once it has been read completely, and a conversation takes
its newest rollout from the newest date it appears in, so an older original
never stands in for a resumed file. A date that cannot be read completely, or
whose path components are symlinks, ends the scan instead of exposing older
dates. Each page can process 2,048 directory entries and make 2,048 file
modification-time checks. Both budgets are shared across dates. Listing can
read one extra entry to detect whether more remain, charging it to the next
page. This allows a listing ending exactly at the boundary to finish without an
extra tick. The combined ceiling is 4,097 entry reads and file-time checks,
excluding directory checks and opens. File-time checks can pause
independently, even partway through a fully listed date. A page can return
previously queued candidates even if every new check finds stale files or the
scan has ended. An empty page during a scan delays further checks until the
next tick, which can age a candidate out of the freshness window.
On each page it samples up to eight most
recently modified Codex rollouts updated in the last two minutes, reading
at most 64 KiB of metadata
and 2 MiB of tail per file. It reads up to 16 MiB of Claude configuration.
Each provider has a three-second budget and the process has a 20-second
deadline. Large directories, older sessions, intermediate events and ticks missed
during sleep can leave gaps. The sampler only accepts measurements dated
within the preceding two minutes. Future, stale, undated and unverifiable
readings yield no new evidence. The original observation time remains intact,
the earliest actual receipt wins and the reset epoch remains null.

### Same-schema upgrades and rollback only

Use this recipe only after verifying both installed and replacement bundles
support the current database schema. During the 0124 cutover, keep jobs
stopped on failure. Never bootstrap a pre-0124 bundle against migrated
history. Recover a compatible bundle or restore the matching database backup
using the [cutover procedure](#one-time-cutover-from-0122-or-0123).

For an existing loaded sampler, run the definitions below from the new checkout.
Keep the same trusted executable paths and interval overrides. The upgrade
expects a verified Claude executable: if `claude --version` reports a version
outside the accepted range, `export CLAUDE_BIN` with the absolute path of an
accepted executable first, or the argument check fails and leaves the job stopped. Set `expected_args=3` only for intentional
Codex-only operation. These commands leave the separate calibration job
and Postgres history alone.

```bash
dir="$HOME/.local/lib/minsky/conductor"
label=local.minsky.capacity
plist="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"
expected_args=6

publish_capacity_sampler() {
  install -m 600 "$dir/$label.plist" "$backup/staged.plist" &&
    mv "$backup/staged.plist" "$plist" &&
    launchctl bootstrap "$domain" "$plist"
}

restore_capacity_sampler() {
  test -s "$backup/sample.js" && test -s "$backup/$label.plist" || return 1
  if launchctl print "$domain/$label" >/dev/null 2>&1; then
    launchctl bootout "$domain/$label" || return 1
  fi
  if test -e "$plist"; then
    mv "$plist" "$backup/displaced.plist" || return 1
  fi
  install -m 600 "$backup/sample.js" "$dir/sample.js" &&
    install -m 600 "$backup/$label.plist" "$dir/$label.plist" &&
    publish_capacity_sampler
}

upgrade_capacity_sampler() {
  backup=$(mktemp -d "$dir/rollback.XXXXXXXX") || return 1
  cp -p "$dir/sample.js" "$plist" "$backup/" || return 1
  printf 'Saved sampler pair in %s\n' "$backup"
  launchctl bootout "$domain/$label" || return 1
  mv "$plist" "$backup/withdrawn.plist" || return 1
  if bash scripts/prepare-capacity-sampler.sh &&
    test "$(plutil -extract ProgramArguments raw "$dir/$label.plist")" = "$expected_args" &&
    publish_capacity_sampler; then
    return 0
  fi
  echo 'Upgrade failed. Verify schema compatibility before manual recovery.' >&2
  if test -e "$plist"; then
    mv "$plist" "$backup/failed.plist" || return 1
  fi
  return 1
}
```

Run the upgrade and save the printed backup path. The old plist leaves
`LaunchAgents` before preparation can replace `sample.js`. A failed preparation,
argument check, installation or bootstrap leaves the job stopped for manual recovery.

```bash
upgrade_capacity_sampler
```

Verify the run count and a recent tick above. For recovery or a later rollback,
use the same shell or rerun just the definitions and set `backup` to the printed
directory. Keep the saved files until verification succeeds.

- If backup or unload failed, the original files are unchanged. Check the job
  with `launchctl print "$domain/$label"` before retrying. If moving the old
  plist failed after unload, the original bundle is still in place. Restart
  the intact pair with `launchctl bootstrap "$domain" "$plist"` if unloaded.
- After an interruption, incomplete recovery or unwanted upgrade, correct any
  disk or permission problem, reconfirm the saved bundle supports the current
  schema and run `restore_capacity_sampler` with the saved
  pair. It unloads a registered replacement, withdraws any installed plist and
  restores both files before bootstrap. If only bootstrap fails, the restored
  pair is ready for login. Check the job and retry bootstrap if unloaded.
- Verify the restored job before retrying the upgrade.

Disable without deleting history using

```bash
launchctl bootout "gui/$(id -u)/local.minsky.capacity" &&
  rm "$HOME/Library/LaunchAgents/local.minsky.capacity.plist"
```

For an isolated check, run `bash scripts/smoke-capacity-sampler.sh` on macOS
with Bun, Docker and the `psql` client on PATH. It creates a temporary home and
a disposable Postgres container and removes both on exit.

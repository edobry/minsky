# Turning Ops jobs off, to dry-run or live

Each background job has a mode. `off` never runs it. `dry-run` runs it and logs
what it would change. `live` runs it and writes.

Set it in the user config file (`~/.config/minsky/config.yaml`):

```yaml
ops:
  jobs:
    remainder-expiry: dry-run
    package-lifecycle: off
```

or with `minsky config set ops.jobs.remainder-expiry dry-run`. Ops reads the
file when it starts, so restart Ops after a change. No tray rebuild is needed.

| Job                 | Built-in default on a developer machine | Dry-run | Environment prefix  |
| ------------------- | --------------------------------------- | ------- | ------------------- |
| `adoption-sweeper`  | `dry-run`                               | yes     | `ADOPTION_SWEEPER`  |
| `package-lifecycle` | `dry-run`                               | yes     | `PACKAGE_LIFECYCLE` |
| `remainder-expiry`  | `off`                                   | yes     | `REMAINDER_EXPIRY`  |
| `toil-miner`        | `off`                                   | no      | `TOIL_MINER`        |
| `table-writes`      | `dry-run`                               | yes     | `TABLE_WRITES`      |
| `transcript-check`  | `dry-run`                               | yes     | `TRANSCRIPT_CHECK`  |

Plain `ops start`, which hosted deployments use, has every job `off` by default.

## Precedence

Decided separately for each job, first match wins:

1. **Environment variables.** If `<PREFIX>_ENABLED` or `<PREFIX>_EXECUTE` is set,
   the variables alone decide the job and the local setting is not used.
   `ENABLED` (`true` or `1`) turns it on; unset leaves the default. `EXECUTE`
   (`true` or `1`) makes it live; otherwise it is dry-run.
2. **The local setting** `ops.jobs.<job-name>`. Only the user config file is
   read, not the project's.
3. **The built-in default.**

Turning a job on never makes it live: that takes `<PREFIX>_EXECUTE` or `live`.
`toil-miner` has no dry-run, so it runs only when live (`TOIL_MINER_ENABLED=true`
with `TOIL_MINER_EXECUTE=true`, or local `live`).

A local `live` takes effect only in the supervised local daemon (default port and
state file). Another Ops process on the same machine runs that job in dry-run.
When Minikube or another owner runs a job, the tray sets the job's variable to
`false`, which outranks the local setting.

## What Ops reports

`GET /health` lists each job's `mode`, the `source` (`environment`, `local`,
`default` or `enrollment`) and `sourceDetail`, the variables or key that decided.
`localSettings` names the file read and lists problems: an unknown job name is
ignored, a value that is not a mode turns that job off, and a file that cannot be
parsed contributes nothing.

The Conductor jobs (`capacity-*`) are switched by their own enrollment and ignore
this setting.

### While the database is away

Under `--local-daemon` a job that needs the database is not started while the database
cannot be used. It starts as soon as the database answers again, without a restart of
Ops. `GET /health` then has two more fields, and only then:

- `database: { "reachable": false, "reason": ..., "waitingJobs": [...] }` at the top,
  with the names of the jobs that are due and held back, or owed a turn. `reachable:
false` stands for every database that cannot be used, also one that answers. `reason`
  tells them apart:
  - `not-set-up`: Ops has not been able to set up its database since it started. Either
    nothing accepts the connection, which ends by itself when the database is up, or the
    database answers but cannot be used as it is, for example because the `vector`
    extension is missing. That does not end by itself: the jobs wait until somebody
    repairs the database, and the start of the Ops log says what was wrong. Ops tries
    again at each check either way.
  - `no-answer`: the database was set up, and a test query now fails or takes more than
    five seconds.
- `waitsForDatabase: true` on each of those jobs. A job that is owed a turn keeps it
  until it has started again, also when the database is back, and its `dueAt` is then
  the time of the failed attempt.

`status` stays `ok` and the answer stays 200, so nothing restarts Ops because of it.

A job whose attempt failed because of the database is owed a turn: it runs again as soon
as the database answers, not at its next regular time. That is decided by the error (a
connection that was refused, timed out or lost, or Postgres saying that it is stopping or
starting), or by a database that still does not answer when the attempt has ended. A job
that fails for another reason waits for its regular turn. A job is started early at most
five times in a row, then it waits for its regular turn, so a database that comes and
goes cannot make it run every minute.

Not handled yet: an attempt that hangs and never ends is given up on after 15 minutes
and counts as an ordinary failure.

The capacity sampler, notices and refresh jobs are never held back. Plain `ops start`
does none of this: there a failed attempt waits its interval. One thing did change there
too: when the adoption sweeper cannot list the tasks, its run now counts as failed
(`errorCount`, `lastErrorAt`), where it used to count as finished.

## Reading adoption sweeper coverage

A dry run proposes follow-ups without filing them. Check the completion event before
using the proposal count. A failed positive control stops the sweep before it checks any
tasks (`adoption_sweeper.run_aborted`).

On a completed sweep, `tasksFound` counts recent DONE tasks. Each falls into one group.

- `specsRead` counts nonblank specs, including ones with no adoption signals.
- `specsAbsent` counts successful reads with missing, empty or whitespace-only content.
  These tasks have no signals to check.
- `specReadFailures` counts failed reads and tasks without a usable ID. Their signals are
  unknown. `adoption_sweeper.spec_read_failed` reports the totals without task text.

`tasksChecked` equals `specsRead` plus `specsAbsent`. Any failed spec read, unavailable
source check (`callsiteCheckUnavailableCount`) or failed search for an existing follow-up
(`followUpLookupUnavailableCount`) produces `adoption_sweeper.run_completed_degraded`.
The sweep finishes the other checks and Ops records the attempt as failed. Affected
items are skipped. An unavailable search cannot establish zero consumers, so it never
justifies a proposal or filing. Check the relevant failure event and the next sweep's
coverage before treating the results as complete.

The first signal with zero consumers triggers one lookup of existing follow-up titles
for the sweep. If it fails, `followUpLookupUnavailableCount` counts every affected
signal. The next sweep checks again. When filing is enabled, Ops reserves each title
before writing and records the new task ID on success. A lost reply leaves the title
reserved for the rest of that sweep.

For functions and classes, the search counts imports and identifier references in
production TypeScript and TSX under `src/` and `packages/*/src/`. It skips declaration
names, literal text and references inside the matching definition. A separate caller
in the same file counts. The search cannot distinguish shadowed names or follow
dynamic lookups. Other signal kinds and the positive control search raw text in all
`.ts` files under `src/`, including tests.

## The `table-writes` job

Once a day it compares how many rows Postgres inserted and updated per table with the reading
of the day before. Without `--state-file` the reading is `ops-table-writes.json` in the state
folder. The supervised `/state/ops/loops.json` keeps `/state/ops/ops-table-writes.json`.
Other daemons append `.table-writes.json` to their own state file path and start with a fresh
reading. The daemon reserves the name `ops-table-writes.json` and the suffix `.table-writes.json`
for readings. If a previous daemon kept its loop record under one of those names, move the
record to a separate path while stopped before starting either daemon. The job refuses to
replace an unrecognized file at a custom reading path.

Each reading names its database. A reading of another database is not compared.
The job names a table with more than 50,000 updates a day and more than ten updates per
new row. Tables that are updated on
purpose have their own limit and a reason in
`packages/domain/src/storage/table-writes.ts`.

Each completed run logs `table_writes.tick_finished` with `execute` and `outcome`.
For `nothing-found`, `found`, `already-open` and `filed`, `hours` is the time between
readings and `tables` counts all tables in the later reading. The `highest` list shows
up to three tables in descending order of updates per day, even if none exceeded its limit.
Each entry gives the table name (`table`), `updatesPerDay`, `insertsPerDay` and the
table's limit (`maxUpdatesPerDay`).

For table writes, `too-early` includes only `hours` alongside the mode and outcome.
`first-reading` and `restarted` carry no table comparison figures.

A caller that supplies index readings also gets an `indexes` field on any outcome.
The scheduled job does not collect these readings. Index figures never trigger task filing.
`total` and `invalid` describe the supplied snapshot. `compared` counts valid indexes with
at least five days of comparable history. Of those, `noScans` counts indexes of at least
40 MiB with zero observed scans. An inactive index may still enforce a constraint.

`largestInvalid`, `largestIdle` and `largestActive` each list up to three indexes, largest
first. The latter two use the same size and time thresholds. Entries give `table`, `name`,
`bytes`, `unique`, `constraint`, elapsed `hours` and the change in `scans`. Invalid entries
have null hours and scans. A conflicting database ID sets `unavailable`. An older snapshot
sets `stale` and leaves the newer baseline intact. Neither yields a scan comparison.
Database resets and counter decreases interrupt the window. An individual reset can go
undetected if the counter catches up between readings.

In dry-run a finding is the warning `table_writes.rewritten_tables` in the log. Live, it also
becomes a task with the tag `table-writes`, unless one is open. When nothing is wrong it files
nothing.

The scheduled check covers repeated writes of unchanged rows, whatever the code looks like. It does
not cover slow or repeated reads, unused indexes, waste below the limits, or the time before a
crash or restore of the database, which resets the counters.

## The `transcript-check` job

Once a day it says whether chats were stored late or with lines missing. It needs the chat
files (`~/.claude/projects`), so it works only in Ops on the machine that has them; the
cluster has it switched off.

It judges two things:

- **Late.** The Cockpit measures every five seconds how long the oldest line of a chat file
  has waited for the database (`transcriptSaving` on its `/api/health`) and keeps the totals
  in `transcript-save-delay.json` in the state folder. The job compares them with those of
  its last run. More than five minutes with a line over 30 seconds late is a finding.
- **Missing.** It reads up to twelve chat files that changed in the last day (four that are
  written now, three large, five quiet) and compares them with the database: lines missing
  in `transcript_lines`, lines left out of the readable chat, and turns that differ.
  A file that disappears after sampling is skipped. Other open errors fail the check
  and identify the affected chat.

In dry-run a finding is the warning `transcript_check.findings` in the log. Live, it also
becomes a task with the tag `transcript-check`, unless one is open. When nothing is wrong it
files nothing. A part that could not run (no totals from the Cockpit, no chat folder, a
database that fails during the run) is a finding too, and the run fails. Under
`--local-daemon` the job is not started at all while the database is known to be away:
then there is no run and no finding, and `/health` names the job as waiting (see "While
the database is away").

Not noticed: chats outside the sample, a delay under five seconds, lines from before
23 December 2026, turns of chats begun before that day or larger than 32 MB, a stored line
whose content differs from the file's, and lines of chats whose last ingest failed (the
event `transcript_check.tick_finished` names those chats with the number of lines, as
`ingestFailed`; they are no finding). A meter that ran only for a part of the day is not
judged either: the same event gives the share as `measuredShare`.

The supervised daemon records its run time and totals in `ops-transcript-check.json`,
even in dry-run. A daemon started with `--state-file /state/loops.json` reads and writes
`/state/loops.json.transcript-check.json` instead. Its runs leave the supervised daemon's
totals and the Cockpit's last-run time unchanged.

The Cockpit reports the supervised run time as `transcriptSaving.dailyCheckLastRanAt`
on `/api/health`. Its status is `daily-check-overdue` if the last run was more than two
days ago or there was none. This status appears only in the health response.

# Ops schedule handoff

Use this procedure only for an inactive, dry-run transfer of the
`package-lifecycle` schedule. Leave `OPS_REQUIRED_STATE_SHA256` **unset**
for native operation and disposable synthetic staging. An empty value
fails startup.

The first transfer into the cluster is done. The pod there no longer sets the
variable, because it runs a second job and the variable admits only this one
(`deploy/minikube/chart.ts`). What follows describes a new transfer.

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
   set `PACKAGE_LIFECYCLE_EXECUTE=false` and disable the other default jobs
   with `ADOPTION_SWEEPER_ENABLED=false`, `TABLE_WRITES_ENABLED=false` and
   `TRANSCRIPT_CHECK_ENABLED=false`.
   Retain the source interval.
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

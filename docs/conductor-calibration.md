# Conductor silent quota calibration

Frozen policy `quota-v1`, specified before inspecting real scores.
The core neither fits parameters nor emits advice. Keep individual predictions
in memory. They identify accounts. Only the aggregate report is intended for
private storage.

## Proposed evaluation, pending user agreement

Require **30 scored account windows, 10 observed exhaustions and 30 active UTC
days** in each receipt group before interpreting results. `sufficientEvidence`
checks only these counts. A group missing entirely has no support. Backfill
can never pass. Seek lower mean absolute error than both usage baselines,
more warnings with **at least 10 minutes** of lead, no increase in misses
(count late warnings as missed for this comparison) versus static 80%, and
**at most 0.1 false alarms per active day**. Review censoring and abstention
alongside the scores. Sparse evidence can make alarm rates look artificially low.

There is no promotion decision. Before any confirmatory evaluation, agree on
the criteria and a future start and end with the user. Reserve complete new
windows in that interval, run once on those rows in chronological order and
keep exploratory and retrospective results separate. Changing policy after
looking requires a new version and fresh holdout. Repeated snapshots overlap
and must never be summed.

## Replay and prediction

Supply validated quota observations and an inclusive cutoff in Unix milliseconds.
Consumption and cost are outside the input. Replay independently per provider,
account, limit, scope and duration. With migration 0123, the hourly evaluator
uses the [enrolled subscription](conductor-history.md#enrolling-subscriptions-in-local-postgres)
as the account grouping key. Unresolved aliases each keep their own stream.
Enrollment can therefore change replay results for a fixed cutoff. Retain
the mapping alongside the history when reproducing an evaluation.
The receipt replay uses only actual receipts
through cutoff, rejecting negative lag and lag over two minutes (the sampler
limit). The observed replay uses observation time alone, even when receipt is
missing or later. It describes what was measured, never what was known live.

Sort each stream by replay time, then observation time. Ignore older arrivals
and repeated measurements across sessions. Conflicting concurrent readings,
missing usage or reset, and expired allowances break continuity. A new reset,
change of share or drop starts a fresh history. Interruptions censor unresolved
predictions. A conflicting later copy retracts exhaustion at that measurement
and censors any forecast whose evaluation spans it, even after scoring.
The interval runs from the forecast's current measurement through the outcome,
including both endpoints and receipt lag. Issued predictions remain unchanged.
Forecasts starting at newer measurements keep their own outcomes.
Each reset earns at most one hit from undisputed readings.
A scheduled reset is a grouping key, not proof of a reset.

At most every ten minutes per stream, consider the newest usable non-full
measurement in an arrival batch. Count unsupported attempts and unusable new
measurements as abstentions. Require a reset strictly beyond the 30-minute
target and an anchor 10–30 minutes before measurement. Use the oldest such
point and project its percentage-point slope to replay time plus 30 minutes,
including receipt lag and capping at 100%. Compare with unchanged utilization
and consuming remaining headroom evenly until reset. Both warning rules
use identical issued opportunities, so this comparison excludes any advantage
a standalone 80% rule might have during warmup or gaps.

## Reading the report

- Eligible forecasts partition into scored, pending and censored. Score against
  the first reading at target or up to two minutes later. A full reading after
  issue through target resolves early at 100%. Full first observed after target
  cannot establish when exhaustion occurred. Without an outcome, allow the
  measurement tolerance plus two minutes for live receipt before censoring.
  Expiry ends this wait immediately, even without another reading.
  MAEs use paired scored forecasts in percentage points. Undefined means and
  rates are null.
- Count each account and scheduled reset once within its allowance. Count the
  first observed exhaustion even without a forecast. A projected 100% or current
  80% warning earns a hit only with useful lead to observed exhaustion. Use
  the earliest qualifying forecast covering the event. Shorter positive lead
  is late. No covering warning is a miss. Mean lead uses useful hits only.
- A verified non-full outcome with a warning incurs one false alarm per
  window at most, even if a later forecast correctly warns of exhaustion.
  A window with scored negatives and no observed exhaustion counts as one
  true negative only if that rule issued no warnings, including pending and
  censored ones. Unobserved outcomes never establish negatives.
  Divide false alarms by distinct UTC issue days in the group. This estimates
  a policy with at most one false alarm charged per window, not message volume.

## Run privately on macOS

For automatic hourly runs alongside the minute sampler, use
[tray-managed Ops](conductor-history.md#tray-managed-sampling-and-calibration-on-macos).
Use the independent LaunchAgent instructions below only when tray-managed
Conductor is disabled.

Use the sampler's existing Minsky configuration with an explicit Postgres
backend and a loopback connection string (localhost or 127.0.0.1 without
query options). The LaunchAgent needs that configuration in the user's home.
It loads no repository environment file. Keep credentials out of the plist.

The evaluator opens a read-only session. After migration 0123, it reads
`public.capacity_resolved_quota_history`. This view left joins
`public.capacity_quota_history` to `public.capacity_account_aliases` on
provider and account reference. It returns a nullable subscription ID
without accessing native account UUIDs. On 0122, the view is absent, so
the evaluator reads `public.capacity_quota_history` directly and groups by
alias. If the view exists but the evaluator cannot read it, the run fails.

From the repository, run once with `bun --no-env-file scripts/calibrate-capacity.ts`.
An optional positional argument supplies an inclusive Unix millisecond cutoff.
A successful manual run **replaces the latest report**, even for a past cutoff.
Stop the job first if comparing snapshots. For a disposable test with Bun and
Postgres tools on PATH, run `bash scripts/smoke-capacity-calibration.sh`.

Prepare an independent private bundle and inspect its settings before opting in.

```sh
BUN_BIN="$(command -v bun)" bash scripts/prepare-capacity-calibration.sh
dir="$HOME/.local/lib/minsky/conductor/calibration"
label=local.minsky.capacity-calibration
domain="gui/$(id -u)"
plutil -p "$dir/$label.plist"
```

Register for this login session to run at load and hourly while awake.
Check last exit status and report freshness after the first run.

```sh
launchctl bootstrap "$domain" "$dir/$label.plist"
launchctl print "$domain/$label"
report="$HOME/.local/state/minsky/conductor/calibration.json"
ls -l "$report"
bun -e 'const r=await Bun.file(process.argv[1]).json(); console.log(new Date(r.cutoffMs),r.rows,r.policyVersion,r.groups)' "$report"
```

Report version 1 wraps the silent policy report with provisional criteria,
input count and inclusive observation bounds. It covers the preceding 365
days, allowing 30 weekly windows with room for gaps. A window crossing
the lower bound can lose its anchor. Empty groups mean no evidence.
Receipt groups alone describe live performance. History enrichment can
change the snapshot even at a fixed cutoff. No result enables advice.

The job keeps one atomic, owner-only file and no output logs. A nonzero
exit leaves the last good report in place. Run manually to see a short
failure code. Check backend and loopback settings, schema availability
and local permissions. Each run allows five seconds to connect, 30 seconds
per database statement and two minutes overall. Invalid observations or
more than 2,500,000 rows fail the run. Review storage growth and memory
before revising the bound. Never treat a stale report as current.

Disable with `launchctl bootout "$domain/$label"`. This leaves the sampler
running. To repair or upgrade, disable, rebuild from a known good checkout
and repeat bootstrap. To uninstall after disabling, remove only the
calibration subdirectory and, if no longer needed, the report.

### Optional persistence across logins

For automatic startup at each login, use this block instead of the
session-only bootstrap above. If already loaded, boot out the job first.
A hard link publishes the staged plist only if the destination is absent.
Inspect any existing installation before changing it.

```sh
(
  set -eu
  agents="$HOME/Library/LaunchAgents"
  mkdir -p "$agents"
  stage=$(mktemp -d "$agents/.calibration.XXXXXXXX")
  trap 'rm "$stage/$label.plist" && rmdir "$stage"' EXIT
  install -m 600 "$dir/$label.plist" "$stage/$label.plist"
  ln -h "$stage/$label.plist" "$agents/$label.plist"
  launchctl bootstrap "$domain" "$agents/$label.plist"
  launchctl print "$domain/$label"
)
```

To disable across logins, unload the job and remove the copy you installed.
If bootstrap failed and the job is absent, only the removal is needed.

```sh
launchctl bootout "$domain/$label"
rm "$HOME/Library/LaunchAgents/$label.plist"
```

For a full uninstall, also remove the calibration bundle as described above.

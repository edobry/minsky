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
subscription, limit, scope and duration. The evaluator groups all readings
by their [durable subscription](conductor-history.md#native-subscription-identity).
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

## Plan changes split every series

Readings may carry the plan of the account: a Codex rate-limit line names it, and a Claude reading
gets it from the sign-in check, which records `ultra` (the `max_20x` tier) or `other` (any tier
that is not mapped). Calibration (`quota-v1`), burst
evidence (`burst-v1`) and the conditional replay all treat a plan change as a boundary that
a reset time alone does not mark, so a forecast is never fitted, and a prediction never scored,
across two known plans, even when the scheduled reset is unchanged.

- **Evidence is per subscription.** Readings from every allowance of an account decide where its
  plan changed, so a window whose own readings omit the plan is still split by another window's.
- **On each replay's own clock.** The receipt replay places a change by receipt time and the
  observed replay by observation time.
- **Never ahead of the evidence.** Readings before the first plan observation stay in an
  unlabeled segment; they are not given a plan seen later. Unknown readings neither start nor end
  a segment.
- **No inferred change time.** Readings between the last observation of one plan and the first
  of the next fall in an unresolved gap segment that belongs to neither plan and is replayed on
  its own. A plan that returns after another starts a new segment; the earlier run is not reused.
- **A tier that is not mapped.** `other` is a change from any named plan, and a change back starts
  a new segment. Successive `other` readings are one segment, so an account that stays on such a
  tier is still forecast; a change between two unmapped tiers is not seen.
- **Reporting.** A group for a known plan carries `planType`. Unlabeled, gap, `other` and legacy
  series keep the existing group shape. Conditional replay counts accounts, not segments.

The split removes history and never adds any, so a series with no plan evidence is evaluated
exactly as before.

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

## Burst evidence (`bursts`, `burst-v1`)

The report carries an additive, silent `bursts` section. It never warns, never
activates anything and leaves every `quota-v1` field unchanged. It is a
retrospective diagnostic: use it to learn whether short bursts are measurable,
not to promote a rule. Thresholds are the pre-agreed three rules and are not
tuned to any single event.

- **Rules.** Standalone 80%, a rise of 5pp within 60 seconds and a rise of 10pp
  within 120 seconds, compared side by side. They do not use the trend
  forecast's warmup: the first reading of a reset window may anchor a rise.
- **Strata.** Provider, scope, allowance duration and timing basis, so model and
  overall allowances are never collapsed. Windows are keyed by reset. Account
  and session identifiers group rows in memory only; the output holds counts.
- **Bounded strata.** At most 32 provider/scope/duration strata are reported,
  largest first; the rest are not aggregated and are counted in
  `excludedStrata` (strata and rows).
- **Timing basis.** `receipt` uses recorded receipt only. A row with a missing,
  negative or over-two-minute-lag receipt is `excluded` from warning generation
  and baselines, but its observed exhaustion still counts as an outcome (as in
  `quota-v1` replay). `observed` uses event time, is
  flagged `retrospective: true` and is never actual receipt.
- **Outcome horizon and denominators.** A warning is scored against the first
  observed 100% reading in the same reset window. Lead is observation minus
  warning arrival. Lead beyond 30 minutes is `early`, not a hit; 10–30 minutes is
  a `hit`; shorter positive lead is `late`; no warning before exhaustion is a
  `miss`. Without exhaustion, a follow-up reading at the horizon (within the
  measurement tolerance) below 100% gives a `falseAlarm`; a quiet, closed window
  with coverage in its last 30 minutes is a `trueNegative`. Everything else is
  `pending` or `unscorable` (`cadence`, `expired`, `sparse`, `interrupted`).
  Every window ends in exactly one of these per rule, so they sum to `episodes`.
  A rise rule is a `miss` only if an eligible pair of readings fit within its
  window and arrived before the exhaustion observation, regardless of the gap
  to exhaustion; otherwise it is `unscorable.cadence`. Static 80% needs one
  eligible earlier reading. A quiet window is a `trueNegative` for a rule only
  if that rule had an eligible pair (static 80%: one eligible reading); else it
  is `unscorable.cadence`. `opportunities` reports, per rule and variant, how
  many windows had such support.
- **Two passes.** Outcomes (windows, observed exhaustion, interruptions) come
  from every reading in observation order. Warnings come from a separate replay
  of only readings with a valid receipt, in arrival order, with its own
  windows, staleness, drift, disputes and baselines. That replay sees no
  outcome window, membership or exhaustion: it emits candidate warnings and
  opportunities, and only afterwards is each candidate attributed to the
  outcome window its own measurement belongs to, including accepted cumulative
  drift (a stale measurement goes to the window whose reset range covers it,
  searching at most 16 windows). A candidate no window claims is counted in
  `unattributed`, never credited. A credited rise whose receipt-side baselines
  all lie in another outcome window (receipt-less evidence showed a reset the
  receipt clock never saw) is still credited and counted in `crossWindow`. A
  receipt-less reading never changes receipt replay, and a late
  receipt never erases an observed exhaustion. Only evidence available at a
  reading's arrival can create or suppress its warning or opportunity; later
  exhaustion only classifies outcomes, using one strict pre-exhaustion
  predicate for warnings, `opportunities` and misses alike.
- **Deduplication.** One warning per rule per reset window. Repeats, duplicate
  copies across sessions and later qualifying readings earn no extra credit.
  Copies of one measurement that disagree are `disputed`: the reading is
  discarded, rise baselines break there and the window's outcomes are censored
  (`unscorable.interrupted`) unless exhaustion was observed first. On the
  receipt side a dispute acts from the conflicting copy's arrival. Censoring is
  resolved after all windows are known: each copy censors the window current
  at its measurement time and the one that opens next whenever their reset
  ranges cover its reset (both when drift ranges overlap and ownership is
  ambiguous); a copy claiming a window already superseded at its time is stale
  and ignored; a copy with no reset, or with a reset no window covers, censors
  both the window current at its time and the next. Tied copies from different sessions keep no
  session attribution, so their drops count as `unknownSession`. No value is
  imputed.
- **Stale and conflicting evidence.** A reading older than the newest, or from an
  older reset window, is `stale`/`staleReset` and unused. Reset times that move
  by at most a minute are `resetDrift`: the window is kept but baselines break. A
  larger change is a `resetChange` and starts a new window. Drift breaks rise
  baselines under both variants, including when a drop is skipped.
- **Drops.** A decrease within a window is ambiguous: a stale snapshot from
  another session or an unobserved reset. `evidence.drops` counts them as
  `sessionSwitch`, `sameSession`, `unknownSession` and `withResetChange`; none
  is assumed to be a redemption. `variants.break` re-anchors on a drop and
  discards earlier baselines; `variants.skip` ignores any reading below the
  last kept reading. Both variants partition reset windows identically, since
  a skipped reading still advances the reset reference. Comparing the two measures sensitivity to this
  ambiguity. Drop and drift evidence is taken from the `break` pass.
- **Cadence.** `gaps` buckets spacing between accepted readings in a window
  (60 s, 120 s, 600 s, longer) as the sampling-support diagnostic.

A dense multi-session burst, such as one 9-minute window with many readings from
eight sessions where every decrease coincides with a session switch, shows up
as many `sessionSwitch` drops and a large gap between the two variants. It
should be read as evidence about ambiguity, not as a basis for tuning.

## Run privately on macOS

For automatic hourly runs alongside the minute sampler, use
[tray-managed Ops](conductor-history.md#tray-managed-sampling-and-calibration-on-macos).
Use the independent LaunchAgent instructions below only when tray-managed
Conductor is disabled.

Use the sampler's existing Minsky configuration with an explicit Postgres
backend and a loopback connection string (localhost or 127.0.0.1 without
query options). The LaunchAgent needs that configuration in the user's home.
It loads no repository environment file. Keep credentials out of the plist.

The evaluator reads `public.capacity_quota_history` in a read-only session
after the 0124 cutover. It uses the direct subscription ID and omits native
account IDs. Missing subscription IDs fail validation. The report exposes
only aggregates.

From the repository, run once with `bun --no-env-file scripts/calibrate-capacity.ts`.
An optional positional argument supplies an inclusive Unix millisecond cutoff.
A successful manual run **replaces the latest report**, even for a past cutoff.
Stop the job first if comparing snapshots. For a disposable test with Bun, Docker
and the `psql` client on PATH, run `bash scripts/smoke-capacity-calibration.sh`.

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

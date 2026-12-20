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
account, limit, scope and duration. The receipt replay uses only actual receipts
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

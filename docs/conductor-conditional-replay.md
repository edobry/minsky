# Conditional capacity replay

An offline, read-only **shadow** replay. It asks how often a bounded, explicitly
conditional estimate built from observations older than the strict 90s horizon
would have been available, and how often it would have been optimistic. It
changes no live behavior: strict assessment (`ASSESSMENT_HORIZON_MS`), storage,
polling, CLI/MCP and the calibration report are untouched. **Nothing may be
activated on the strength of this report.** All thresholds are experimental and
need independent calibration first.

## Run

```
bun --no-env-file scripts/replay-conditional-capacity.ts <cutoffMs>
```

The cutoff is mandatory so a run is reproducible. Input is bounded to the year
before the cutoff and 2.5M rows. The Postgres session is read-only; no provider
network access occurs. Output is aggregate JSON on stdout with no account,
session or subscription identifier. Failures print a short code only.

## Method

- Decisions fall on a fixed 10-minute grid per series (verified subscription,
  source, limit, scope, window), from the first receipt until 60 minutes after
  the last receipt or the cutoff.
- **Availability is receipt time** (`receivedAt <= t`); **freshness is
  observation age** (`t - observedAt`). Later rows are never used to decide.
- **Strict:** age < 90s (exactly 90s is stale, as in `advice.ts`), not yet reset.
- **Conditional estimate** (age 90s to 60min inclusive): P90 historical burn over
  the prior 3h gives a projected use; require
  `demand <= (100 - projected - 2pp) / 2` for the fixed hypothetical demand of
  1 percentage point, backed by at least 8 distinct prior observations.
- **Abstain** (counted by reason) on: no evidence, missing receipt time, a
  receipt before observation, age over 60 minutes, null usage or reset, any
  reset in the lookback or at/before `t`, conflicting copies or share changes,
  sparse samples, declining readings, an observation gap over 30 minutes
  (missed collection), or demand over half the buffer.
- **Outcome** for each conditional-only decision is the next observation after
  `t`, within 60 minutes, received within 90s of observation, on the same reset.
  Classes: `scored`, `unknown` (nothing observed), `tooLate` (first observation
  beyond the window), `censored` (cutoff ends first), `unscorable` (stale
  receipt, reset or decline). Only `scored` enters a denominator; absent
  outcomes are never successes.
- **Scenario vs real:** `outcomes` are real observations. `scenario` is the
  hypothetical demand: an optimistic error is `actual + demand > 100`.
  `burstSensitivity` counts distinct scored decisions that a hidden extra burst
  of 5/10/20 pp would have made optimistic.
- Repeated grid decisions on the same evidence are collapsed
  (`distinct*` fields). `optimisticErrors` is the raw count and is **not** a
  safety claim; use `distinctOptimisticErrors` and `optimisticRate`.

## Limits

Local history cannot prove idleness elsewhere: other clients or devices may use
the allowance unobserved. Plan identity and collection failures in historical
data are unverified; missed collection is inferred only from gaps. Hidden
bursts between observations are invisible to scoring. Rows without a verified
subscription are excluded and counted in `unverifiedAccountRows`.

# Dispatch decision and outcome ledger

An **opt-in**, local record of worker-dispatch decisions (manual or recommended)
and what followed. It measures before any routing exists. It never schedules,
polls, spends, redeems, switches models or touches credentials.

Code: `packages/domain/src/capacity/dispatch-ledger.ts` (contract, pure
folding and baseline) and `sqlite-ledger-store.ts` (private local store).

## Agent-facing behavior

`createDispatchLedger({ enabled })` returns `null` unless enabled, so callers
write nothing by default. With a ledger:

1. `recordDecision` once per dispatch: request (task ref, kind, optional token
   estimate), up to 8 alternatives with `fit` (`fits` / `does-not-fit` /
   `unknown`), the recommendation (or `null`), the chosen provider and model,
   override reason **codes**, and `evidenceAt` (when the capacity evidence was
   observed; `null` if none was consulted). Choosing something other than the
   recommendation requires at least one reason code. Evidence dated after the
   decision is refused.
2. `acknowledge(decisionId, ackId, applied)` when a recommendation is seen.
   Acknowledging and applying are **not starts**.
3. `recordLaunch(decisionId, launchId)` when a worker really starts. Only the
   first launch counts; later ones are kept as `extraLaunchAttempts`.
4. `recordCompletion(decisionId, ...)` with outcome, wait, interventions and an
   optional usage delta. Replaying the same `completionId` is a no-op; a
   different one is refused (`already-completed`). `success`/`failed` need a
   launch.

Every call is idempotent by its id. Identifiers are bounded `[A-Za-z0-9_.:#-]`
strings of at most 64 characters; secret-shaped values are refused and unknown
fields are rejected, so prompt text, reason sentences and tokens cannot be
stored. Time comes from an injected clock and never runs backwards inside one
decision.

## Evidence limits

- Usage deltas are **account-level**. Quota observations and Claude
  consumption (`history-store.ts`) are different signals, and linking either to
  one worker is **UNVERIFIED**.
- `attribution` is `no-observation`, `ambiguous-overlap` (another recorded
  launch on the same provider overlapped the window) or
  `isolated-window-unverified`. The best case still says nothing about use
  outside the ledger. There is no "attributed" value.
- `usage: null` means nothing was observed. `costUsd: 0` with
  `costComplete: true` is an observed zero. They are never conflated.
- The ledger is bounded (50,000 events). Beyond that appends are refused with
  `ledger-full`; history is never pruned.

## Baseline

`baselineMetrics(records)` defines the pre-routing baseline:

| Metric           | Definition                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `starts`         | Decisions with a launch event.                                                                                                 |
| `avoidableWaits` | Decisions that waited (`waitedMs > 0`) while a non-chosen alternative was recorded as `fits` at decision time.                 |
| `interventions`  | Sum of reported interventions.                                                                                                 |
| `failedStarts`   | Decisions completed as `failed-start`.                                                                                         |
| `estimateError`  | Mean absolute relative token error over decisions with an estimate and a complete, isolated observation; `null` if no samples. |

## Reproducible verification

```bash
bun test packages/domain/src/capacity/dispatch-ledger.test.ts
bun scripts/replay-dispatch-ledger.ts
```

The script replays one acknowledgment five times and one Sonnet launch on
synthetic data and prints `starts: 1`, `acknowledged: 1`, and the isolated
attribution. The tests also cover overlapping launches (ambiguous), idempotent
completion, rejection of prompt text and secrets, and no-observation versus
zero cost.

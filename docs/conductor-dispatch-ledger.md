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
   optional usage delta carrying its `source`
   (`claude-consumption` / `codex-consumption` / `manual-delta`; quota
   percentages are a different signal and are not accepted) and the
   `observedFrom`/`observedTo` window the delta actually covers. Replaying the
   same `completionId` is a no-op; a different one is refused
   (`already-completed`), atomically inside the SQLite write transaction.
   `success`/`failed` need a launch. A launch after completion is refused
   (`launch-after-completion`); replaying an accepted launch id stays a no-op.
   Two times are kept apart: `completedAt` is the server-stamped recording time,
   and the optional `workerCompletedAt` is when the worker finished (defaults to
   recording time; refused as `worker-completion-after-recording` or
   `worker-completion-before-launch` if outside launch..recording). A usage
   window may close after the worker finished but not after recording
   (`observation-after-recording`). Estimate error uses `workerCompletedAt`, so
   a delayed measurement still counts.

Every call is idempotent by its id. What is validated, honestly:

- Task references must look like `<prefix>#<number>`; models must be in closed families
  (`claude-*`, `gpt-*`, `codex-*`, `o<digit>*`); other fields are closed enums,
  and unknown fields are rejected.
- Event ids (decision, ack, launch, completion) are caller-generated
  correlation keys: `[A-Za-z0-9_.:#-]{1,64}` with a credential-prefix
  denylist. That bounds format, **not provenance**: a caller can still put an
  arbitrary short token there. Producers must generate ids (random hex), never
  derive them from prompts or secrets.
- Returned records are detached copies; mutating them cannot change history.

Time comes from an injected clock and never runs backwards inside one decision.

## Recording real dispatches (opt-in)

Nothing is written unless `MINSKY_DISPATCH_LEDGER=1`. Then
`scripts/record-dispatch-ledger.ts` applies one JSON command (`decide`,
`acknowledge`, `launch`, `complete`, `report`) to a private SQLite file
(`~/.local/state/minsky/conductor/dispatch-ledger.sqlite`, directory 0700, file 0600) via `openDispatchLedger`. An operator or agent calls it at the existing
decision and outcome points; it does not alter dispatch behavior. Automatic
capture inside the `tasks_dispatch` command is deferred to the work owning that
command.

```bash
MINSKY_DISPATCH_LEDGER=1 bun scripts/record-dispatch-ledger.ts '{"command":"report"}'
```

## Evidence limits

- Usage deltas are **account-level**. Quota observations and Claude
  consumption (`history-store.ts`) are different signals, and linking either to
  one worker is **UNVERIFIED**.
- `attribution` is `no-observation`, `ambiguous-overlap` (another recorded
  launch on the same provider overlapped the delta's observed window) or
  `isolated-window-unverified`. The best case still says nothing about use
  outside the ledger. There is no "attributed" value.
- `usage: null` means nothing was observed. `costUsd: 0` with
  `costComplete: true` is an observed zero. They are never conflated.
- The ledger is bounded (50,000 events). Beyond that appends are refused with
  `ledger-full`; history is never pruned.

## Baseline

`baselineMetrics(records)` defines the pre-routing baseline:

| Metric           | Definition                                                                                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `starts`         | Decisions with a launch event.                                                                                                                                                              |
| `avoidableWaits` | Decisions that waited (`waitedMs > 0`) while a non-chosen alternative was recorded as `fits` at decision time.                                                                              |
| `interventions`  | Sum of reported interventions.                                                                                                                                                              |
| `failedStarts`   | Decisions completed as `failed-start`.                                                                                                                                                      |
| `estimateError`  | Mean absolute relative token error over decisions with an estimate and a complete, isolated observation whose window covers the whole launch-to-completion lifecycle; `null` if no samples. |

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

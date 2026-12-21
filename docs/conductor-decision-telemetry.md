# Conductor decision telemetry

An **opt-in**, local record of how often stale capacity evidence gets in the way of a worker
placement decision. It observes the trusted local `capacity.recommend` call (CLI, or MCP in a
process serving stdio and nothing else). It never changes advice, schedules, probes a provider,
messages anyone or leaves this machine.

Code: `packages/domain/src/capacity/decision-telemetry.ts` (allowlist, staleness classes),
`decision-telemetry-store.ts` (private store, opt-in switch), `decision-telemetry-report.ts`
(report and join API). Wiring: `src/adapters/shared/commands/capacity-recommend.ts`. Controls:
`scripts/decision-telemetry.ts`.

## Turning it on and off

Nothing is recorded by default.

```bash
bun scripts/decision-telemetry.ts --status
bun scripts/decision-telemetry.ts --enable     # persistent for this Mac: a marker file
bun scripts/decision-telemetry.ts --disable    # removes the marker; collected data is kept
```

`--enable` creates `~/.local/state/minsky/conductor/decision-telemetry.enabled` (directory 0700).
`MINSKY_DECISION_TELEMETRY=1` enables one process without the marker; `=0` forces it off even with
the marker. No global config is changed.

## What a call does

`capacity.recommend` takes three optional, opaque parameters:

- `intent`: `decide` (default) records; `diagnostic` asks the same question and records nothing.
- `decisionId`: omit on the first call. The result's `telemetry.decisionId` is a minted random id
  (`dec_` + 24 hex); pass it back on each retry to continue the same decision.
- `attemptId`: replaying the same attempt id records nothing new.

When the command is built with telemetry available, the result carries
`telemetry: { capture, decisionId?, attempt? }`. `capture` is one of `recorded`, `duplicate`,
`disabled`, `diagnostic`, `failed`, `refused` (store full or unusable id) and
`invalid-decision-id`. An untrusted (remote or HTTP-serving) caller gets no `telemetry` field, no
id and no write. A storage failure yields `failed` and the advice is returned unchanged.

Ids use the dispatch ledger's format `[A-Za-z0-9_.:#-]{1,64}`, so the same `decisionId` can be passed
to the ledger's `recordDecision` and to worker lifecycle recording.

## What is stored

Table `decision_telemetry_event` in the private dispatch-ledger SQLite file (file 0600). The
ledger's own table is untouched. Each row is a versioned (`v: 1`), strict, closed-allowlist JSON
event: decision and attempt ids, timestamp, policy horizon (90 s, provisional), outcome and
decision kind, reason codes, confidence, freshest and oldest evidence **age**, whether evidence
was valid, staleness class, unassessed accounts (handle `claude`/`codex` and a reason code), the
pin and model-filter size, workers and priority, demand provenance (`none`, `manual`,
`unknown-stated`) with a key count, and up to 8 alternatives (handle, model, fit, confidence).
Unknown fields and free text are rejected. Never stored: prompts, paths, account or token
identifiers, task text.

Limits: bounded at 20,000 events; past that appends are refused (`refused`), never pruned.
Rows that no longer parse against the current schema are skipped on read and left in place.

## Staleness classes

Per attempt, from the advice's reason codes:

| Class        | Meaning                                                                       |
| ------------ | ----------------------------------------------------------------------------- |
| `none`       | no stale evidence reported                                                    |
| `incidental` | stale evidence reported, but an assignment was still made                     |
| `stale-only` | no assignment, stale evidence reported, no other blocking cause               |
| `co-blocked` | no assignment, stale evidence reported, plus missing/unknown demand or no fit |
| `unknown`    | no recommendation was produced (untrusted, rejected, pin unavailable)         |

Accounts that could not be assessed at all (no signed-in client, provider unavailable) are listed
under `unassessed` and do not by themselves make an attempt `co-blocked`: one signed-in client
always leaves an unassessed peer.

## Report and join

```bash
bun scripts/decision-telemetry.ts report   # read-only JSON
bun scripts/decision-telemetry.ts join     # rows for joining by decision id
```

`report` gives unique decisions vs attempts, how many saw staleness, stale-only vs co-blocked
decisions, outcomes (unknown outcomes counted as unknown), `retryToUsable`, resolved and
unresolved stale decisions, declared waits, and a sensitivity view.

- `retryToUsable` is the **elapsed** time from the first stale attempt to the first later
  assignment. It is labelled `elapsed-between-attempts` and is not blocked time: nothing says
  anyone was waiting.
- A wait exists only when declared:
  `bun scripts/decision-telemetry.ts wait begin|end|abandon <decisionId> [waitId]` (needs telemetry
  enabled and an existing decision; otherwise exits 1). Only begin+end pairs give a declared wait
  duration. A stale decision with no later assignment and no declared end or abandon is
  `staleUnresolved` (censored), not "waited".
- `sensitivity` counts stale attempts whose oldest stored evidence age would have been within an
  alternative horizon (90, 180, 300, 600 s). It is a what-if over stored ages only; live policy is
  unchanged, and attempts with unknown ages are excluded.

Exported API for the adoption and launch-outcome correlation work: `decisionJoinRows(events)` returns `{ decisionId, firstAt, lastAt,
attempts, lastAdvice (outcome, decision, assigned handle+model, reason codes, staleness,
confidence), declaredWaitIds }`; `joinByDecisionId(rows, others)` attaches any records carrying the
same `decisionId` (ledger acknowledgements, worker lifecycle events). `readDecisionTelemetry()`
reads stored events whether or not telemetry is currently enabled.

## Data limits

- Covers only calls through the supported local path while enabled. Calls made while disabled,
  from remote contexts, or by other tools are unobserved.
- Single machine; no cross-machine join.
- Does not cover provider failures, adoption or override (acknowledgement is recorded by the
  dispatch ledger) or cost attribution.
- Timestamps come from the machine clock at call time; `capacity.assess` reads, the cockpit UI,
  probes and synthetic demos are never counted as decisions.

## Verification

```bash
bun test packages/domain/src/capacity/decision-telemetry.test.ts
bun test src/adapters/shared/commands/capacity-recommend.test.ts
```

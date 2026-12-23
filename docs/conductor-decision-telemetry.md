# Conductor decision telemetry

An **opt-in**, local record of how often stale capacity evidence gets in the way of a worker
placement decision. It observes the trusted local `capacity.recommend` call (CLI, or MCP in a
process serving stdio and nothing else). It never changes advice, schedules, probes a provider,
messages anyone or leaves this machine.

Code: `packages/domain/src/capacity/decision-telemetry.ts` (allowlist, staleness classes),
`decision-capture.ts` (off-path capture), `decision-telemetry-store.ts` (private store, opt-in
switch), `decision-telemetry-report.ts` (report and join API). Wiring:
`src/adapters/shared/commands/capacity-recommend.ts`. Controls: `scripts/decision-telemetry.ts`.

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

`capacity.recommend` takes three optional parameters:

- `intent`: `decide` (default) captures; `diagnostic` asks the same question and captures nothing.
  Use `diagnostic` for benchmarks and any call that is not a placement decision.
- `decisionId`: omit on the first call. Pass back the returned `telemetry.decisionId` on each retry.
- `attemptId`: a client-generated idempotency key for this attempt. Omit it and one is minted.

**Advice never waits on storage.** The recommendation is complete before capture starts. Capture
then does only a cheap local opt-in check and queues the write. The write runs on the next
event-loop turn, or synchronously from the process `exit` event if the process ends first, so a CLI
that prints its answer and exits still records. A write that fails is contained: the advice has
already been returned unchanged.

Because nothing is written yet when the answer returns, the result reports `telemetry.capture` as
one of:

| State                                       | Meaning                                                                 |
| ------------------------------------------- | ----------------------------------------------------------------------- |
| `pending`                                   | opted in; a write is queued under the returned `decisionId`/`attemptId` |
| `disabled`                                  | telemetry is off here; no id minted, nothing written                    |
| `diagnostic`                                | `intent: diagnostic`; nothing written                                   |
| `failed`                                    | the opt-in check itself failed; nothing written                         |
| `invalid-decision-id`, `invalid-attempt-id` | a supplied id is not a generated id shape; nothing written              |

Whether a `pending` write landed is not in the result; read it with `report` or `join`. The store
can still refuse it (unknown continuation, attempt limit, store full), and such a write is dropped.
An untrusted (remote or HTTP-serving) caller gets no `telemetry` field, no id and no write.

**Ids** are strict generated shapes: `dec_` / `att_` / `wait_` plus 24 lowercase hex, a subset of
the dispatch ledger's `[A-Za-z0-9_.:#-]{1,64}`, so one `decisionId` can be passed to the ledger and
to worker lifecycle recording. A first request's decision id is derived from its attempt id, so
replaying a lost first response with the same `attemptId` maps to the same decision and counts
once. A supplied `decisionId` must already be recorded or the write is refused. Validation also runs
at the store's append boundary. A client-generated attempt id is still caller data, constrained to
24 hex characters; generate it randomly and never derive it from an account or prompt.

## What is stored

Table `decision_telemetry_event` in the private dispatch-ledger SQLite file (file 0600). The
ledger's own table is untouched. Each row is a versioned (`v: 1`), strict, closed-allowlist JSON
event: ids, timestamp, policy horizon (90 s, provisional), outcome and decision kind, reason codes,
confidence, evidence ages, staleness class, per-option counts (considered, stale, stale-only), the
oldest stale age, unassessed accounts (handle `claude`/`codex` and a reason code), the pin and
model-filter size, workers and priority, demand provenance (`none`, `manual`, `unknown-stated`)
with a key count, and up to 8 alternatives (handle, model, fit, confidence). Unknown fields and
free text are rejected. Never stored: prompts, paths, account or token identifiers, task text.

Limits: 20,000 events and 10,000 attempts per decision. Past either, appends are refused, never
pruned. Rows that no longer parse against the current schema are skipped on read and left in place.

## Staleness classes

Computed over **every option the recommendation considered**, chosen or not, from each option's
windows, not from the pooled summary reasons.

| Class        | Meaning                                                                                      |
| ------------ | -------------------------------------------------------------------------------------------- |
| `none`       | no considered option had stale evidence                                                      |
| `incidental` | some option had stale evidence, but an assignment was still made                             |
| `stale-only` | no assignment, and at least one option's only recorded obstacle is stale evidence            |
| `co-blocked` | no assignment, and every stale option also has another blocker (missing demand, no fit, ...) |
| `unknown`    | no recommendation was produced (untrusted, rejected, pin unavailable)                        |

`stale-only` is deliberately conservative: it says staleness was the only recorded obstacle on an
option, not that refreshed evidence would have fit. Accounts that cannot be assessed at all (no
signed-in client) are listed under `unassessed` and never count as a second blocker.

## Report and join

```bash
bun scripts/decision-telemetry.ts report   # read-only JSON
bun scripts/decision-telemetry.ts join     # rows for joining by decision id
```

`report` gives unique decisions vs attempts, how many saw staleness, stale-only vs co-blocked
decisions, outcomes (unknown counted as unknown), `retryToUsable`, resolved and unresolved stale
decisions, declared waits, and a sensitivity view.

- Co-blocked decisions are split by what else blocked a **stale** option, from per-attempt counts
  kept on each stored attempt: `coBlockedWithMissingDemand` (demand missing or unknown on a stale
  option) and `coBlockedWithOtherBlocker` (no fit, allowance, conflicting evidence, ...). They are
  not exclusive, and missing demand on an option that is not stale counts toward neither. Attempts
  stored before those counts existed are unclassified (null), not zero: a co-blocked decision with
  no confirming attempt and at least one unclassified attempt is counted in
  `coBlockedMissingDemandUnknown` / `coBlockedOtherBlockerUnknown` instead, so confirmed + unknown +
  confirmed-absent always equals `decisionsBlockedByStaleAndOther`.
- `staleAttemptsUnknownAge` counts stale attempts left out of `sensitivity` because their stale
  window age is unknown.
- `retryToUsable` is the **elapsed** time from the first stale attempt to the first later
  assignment, labelled `elapsed-between-attempts`. It is not blocked time.
- Placement resolution and waiting are reported separately. `staleUnresolved` counts stale
  decisions with no later assignment, whatever happened to any wait; `staleUnresolvedByDeclaredWait`
  splits them into none, open, ended and abandoned. Ending or abandoning a wait is not a placement
  outcome.
- A wait exists only when declared:
  `bun scripts/decision-telemetry.ts wait begin|end|abandon <decisionId> [waitId]`. `begin` prints
  the `waitId`; `end` and `abandon` need it. The store accepts only begin, then one end or abandon
  at or after it, on a recorded decision; anything else exits 1. The report also ignores orphan or
  contradictory wait events. Only begin and end give a declared duration.
- `sensitivity` counts stale attempts whose oldest **stale window** (any option, chosen or not)
  would have been within an alternative horizon (90, 180, 300, 600 s). It is a what-if over stored
  ages only; live policy is unchanged and attempts with unknown stale age are excluded.

Exported API for the adoption and launch-outcome correlation work: `decisionJoinRows(events)` returns
`{ decisionId, firstAt, lastAt, attempts, lastAdvice (outcome, decision, assigned handle+model,
reason codes, staleness, confidence), declaredWaitIds }`; `joinByDecisionId(rows, others)` attaches
any records carrying the same `decisionId`. `readDecisionTelemetry()` reads stored events whether or
not telemetry is currently enabled.

## Upgrading an older table

No released version had a telemetry table; an earlier unmerged draft lacked the `decision_id` and
`kind` lookup columns. Opening the store adds whichever is missing and backfills them from each
row's JSON in one write transaction, so a stopped process leaves the old table or the finished one,
and the next open completes it. Nothing is deleted; a row that is not valid JSON stays in place,
unindexed, and is skipped by reads. The dispatch ledger's own table is not touched.

## Data limits

- Covers only calls through the supported local path while enabled; disabled, remote or other
  calls are unobserved.
- Single machine; no cross-machine join.
- Does not cover provider failures, adoption or override (acknowledgement lives in the dispatch
  ledger) or cost attribution.
- Timestamps come from the machine clock at call time; `capacity.assess` reads, the cockpit UI,
  probes and synthetic demos are never counted as decisions.

## Verification

```bash
bun test packages/domain/src/capacity/decision-telemetry.test.ts
bun test packages/domain/src/capacity/decision-capture.test.ts
bun test src/adapters/shared/commands/capacity-recommend.test.ts
```

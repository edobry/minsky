# Guard-Health Tracker + Escalation Detector

> Detail extracted from `.minsky/rules/hook-files.mdc` — design rationale and
> cross-references for this mechanism. The compiled rule corpus carries only a terse index entry;
> this file is the durable detail.

## Why this exists

Three classes of silent guard-layer failure went unnoticed by any agent or operator until manual
investigation: one merge gate crashed 18/18 times over two days (`ENOENT: posix_spawn 'git'`),
four gates crashed together on two separate days, and one guard skipped its core check on 12/12
fires. Every one of these guards has a documented fail-open posture — a crash is indistinguishable
from "ran clean and permitted" at the point of decision. This tracker closes that visibility gap:
it makes guard-layer failures a **visible, escalating signal** instead of a silent permit,
following the same architectural shape as the MCP disconnect tracker
(`src/mcp/disconnect-tracker.ts`) and the subagent dispatch tracker
(`src/mcp/subagent-dispatch-tracker.ts`): append-only log + aggregate surface + threshold
escalation.

## Capture plumbing — two paths

**(a) ADR-028 dispatcher-migrated guards (automatic).** `.minsky/hooks/dispatcher.ts`'s guard
loop wraps every matched guard's `mod.run()` in a try/catch. On a thrown error, it writes a
stderr diagnostic line (`[dispatcher:<event>] guard=<name> threw: <message>`) and then calls
`recordGuardError({ guardName, event, error, toolName, sessionId })` in the same catch block. This
covers every guard registered in `registry.ts`'s `GUARD_REGISTRY` — both the `PreToolUse` family
(`check-guessed-session-path`) and the full `UserPromptSubmit` family (16 guards) — with **zero
per-guard code changes**.

**(b) Standalone (non-dispatcher) hooks.** `recordGuardCheckSkip({ guardName, event, reason,
toolName, sessionId })` is exported from the same shared module for a standalone hook's own
catch block to call directly, when the guard's own logic catches an internal error and takes
its fail-open path WITHOUT throwing (so the dispatcher-side automatic capture in (a) never
sees it). This helper is built and ready to adopt; wiring it into the ~15 existing standalone
guards' own catch blocks is deliberately **not** done — see "Does NOT
cover" below.

## The shared module: `.minsky/hooks/guard-health.ts`

Dependency-free per `.minsky/hooks/SPEC.md`'s invariant (no `src/` imports — hooks keep
working even when the main codebase has type errors). Exports:

- `recordGuardError(input, options?)` / `recordGuardCheckSkip(input, options?)` — append one
  JSON line to the log. Both wrap their entire body in try/catch and NEVER throw — recording
  must never break guard execution, mirroring `logCalibrationRecord`'s (dispatcher.ts D4)
  swallow-all posture.
- `readGuardHealthEvents(options?)` — parse the on-disk JSONL log, skipping malformed lines.
  Missing file or read error resolves to `[]`, never a throw.
- `computeGuardHealthSummary(events, now)` — the pure aggregation core (fault-injection test
  target): per-guard failure counts (24h/7d, errors + check-skips) and a **consecutive-failure streak**.
- `getGuardHealthSummary(options?)` — convenience wrapper: read + aggregate, fail-safe.

**Persisted event shape:** `{ timestamp, guardName, event, kind: "error" | "check-skip",
errorClass?, message, causeClass?: "infra" | "logic", toolName?, sessionId? }`. One JSON object
per line, append-only, at `~/.local/state/minsky/guard-health-log.jsonl` (honors
`MINSKY_STATE_DIR` override, mirroring `disconnect-tracker.ts`'s `getStateDir()`). `causeClass`
is optional and `check-skip`-only — see "Failure-class distinction + escalation cooldown" below.

**Consecutive-streak semantics.** Since this tracker records only errors/check-skips (not
every successful fire — see "Does NOT cover" below), a guard's "streak" is computed
purely from its own error-log entries: walking backward from the most recent entry, each
additional entry counts toward the streak as long as the gap to its predecessor is `<=
STREAK_RESET_GAP_MS` (24h — reusing decision-defaults.mdc's project-wide "burst-detection
windows: 24h" calibration). A gap larger than that starts a fresh streak. This lets a guard
firing sparsely-but-reliably across a multi-day incident still count as one continuous streak,
while an isolated failure a week later starts over.

**Staleness age-out.** The gap-based rule above only resets a streak on a NEW event
arriving with a large-enough gap — it says nothing about a guard whose log simply stops
receiving new events. Without a recency check, a guard name that only ever appears in a single
historical burst (e.g. a test-fixture guard name) would recompute the SAME streak from the SAME
frozen events on every future read, pinning its escalation tier — including `"critical"` —
forever, with no way to self-heal. `computeGuardHealthSummary` therefore also checks the MOST
RECENT event's recency against `now`: if `now - lastEvent.timestamp > STREAK_RESET_GAP_MS`, the
streak is reset to `0` regardless of how long the historical streak was. A guard that hasn't
failed in over 24h is not an ongoing incident, so its streak — and any escalation derived from
it — ages out rather than persisting indefinitely.

## Escalation thresholds

Grounded in the explicit calibration "a gate that errors on 3+ consecutive fires is already
pathological" and decision-defaults.mdc §Thresholds:

- `escalation: "none"` — no guard has a streak `> ATTENTION_STREAK_THRESHOLD` (1), i.e. fewer
  than 2 consecutive failures.
- `escalation: "attention"` — at least one guard has 2+ consecutive failures (streak `>
ATTENTION_STREAK_THRESHOLD`).
- `escalation: "critical"` — at least one guard has 3+ consecutive failures (streak `>
CRITICAL_STREAK_THRESHOLD` (2)) — the explicit pathological threshold.

The overall `escalation` field is the max severity across every guard; `criticalGuards` /
`attentionGuards` name which guards are at each tier (disjoint sets).

## Read side + surfacing

**`debug_systemInfo.guardHealth`** — `src/mcp/guard-health-tracker.ts`'s `GuardHealthTracker`
singleton. This is a **duplicate** implementation of the read+aggregate logic in
`.minsky/hooks/guard-health.ts`, not a cross-import: the root `tsconfig.json`'s `"include"` is
`["src", "types", "tests", ...]` — `.minsky/` is not part of that program, and the hooks tree
is intentionally self-contained. Precedent for duplication-over-cross-import:
`.minsky/hooks/mcp-daemon-staleness-detector.ts` inlines its own daemon-state reader rather
than importing `src/mcp/daemon-state.ts`, for the same reason in the opposite direction. Since
guard processes are short-lived (a fresh Bun process per hook event, not a long-running
server), `GuardHealthTracker.getSummary()` re-reads the on-disk log fresh on every call —
unlike `DisconnectTracker`'s in-memory ring buffer, there is no persistent in-process event
list to maintain.

**Cockpit widget (`guard-health`)** — `src/cockpit/widgets/guard-health.ts`. Mirrors
`embeddings-health.ts`'s pattern exactly: `GuardHealthTracker.getInstance().getSummary()`
wrapped in try/catch, degrading to `{ state: "degraded" }` on any error. Registry-gated — no
per-widget enable flag, no new widget architecture.

**UserPromptSubmit injection (`guard-health-escalation-detector`)** —
`.minsky/hooks/guard-health-escalation-detector.ts`. ADR-028-registered (added directly to
`GUARD_REGISTRY`'s `UserPromptSubmit` family; no dispatcher/settings.json changes needed
beyond the family's shared host-cap budget bump, per the "Dispatcher host-cap
budget model" section of the guard-dispatcher framework doc). Only when overall escalation is
`"critical"`, it injects a warning naming every critical guard, its streak, its last error message,
and a `[infra]`/`[logic]` cause-class tag when known. A per-session cooldown — see "Failure-class
distinction + escalation cooldown" below — bounds re-injection rather than repeating it every turn.

Every message waits for this hook, and the decision log it needs for recoveries has no rotation and
passes 1 GB. So it does not call `getGuardHealthSummary()`, which reads that log whole. It computes
the same summary (`computeGuardHealthSummary`) from the failure log and as much of the decision log
as the warning depends on, read from the end in blocks of 256 KiB (`scanDecisionsBackward` in
`fire-log.ts`):

1. **Nothing**, if the failures alone make no guard critical: a clean decision can only end a
   streak. Also nothing if they make exactly one guard critical and this chat was told of that same
   signature within the cooldown: whether or not the guard has recovered, there is nothing to say.
   With two or more the log is read, because the recovery of one changes the signature and the
   others have to be named again.
2. **Back to the last failure** of every guard without a recovery, plus 10 minutes in case rows are
   out of order. Older rows cannot end the streak. A streak ages out after 24 hours, so this is at
   most a day of rows.
3. **Further back**, only when a note is about to be shown and it names a guard that has been quiet
   for an hour with no clean run found so far: the note tells a guard that is still broken from one
   that never ran clean. The scan stops at the first clean run. For a guard that never had one, it
   reads the whole log, once: `everRanClean` keeps the answer in
   `guard-health-escalation-notify/clean-runs.json`, for all chats, with the size of the log it holds
   for. The next search reads only what was added. Another log file in its place, or a lost memo,
   means searching again.

What counts as a recovery is the same as for `debug_systemInfo`: a valid row with `guardOutcome:
"decided"`, later than the guard's last failure. A missing or unreadable decision log counts as no
recovery, so the warning stays.

## Test write-isolation

The store path is injectable at both layers — the write side
(`.minsky/hooks/guard-health.ts`'s `recordGuardError`/`recordGuardCheckSkip`) accepts an
explicit `logPath`/`env` option, and the read side (`src/mcp/guard-health-tracker.ts`'s
`GuardHealthTracker`) accepts a constructor `logPathOverride`; both fall back to the
`MINSKY_STATE_DIR` env-var override (mirroring `disconnect-tracker.ts`'s `getStateDir()`) when
no explicit override is given. The discipline concerns **how the tests exercising the real
(unmocked) write/read path isolate**: pointing `MINSKY_STATE_DIR` at an assumed-unwritable literal
path (`/nonexistent/...`) and relying on the OS rejecting the write/read is an environment
assumption, not a guarantee — fixture rows (guardName `"throws"`, message `"boom"`,
`sessionId: "sess-1"`) can land in the operator's live `~/.local/state/minsky/guard-health-log.jsonl`
that way. Tests use real `mkdtempSync` scratch directories (cleaned up in `finally`/`afterEach`,
matching the `mkdtemp` real-fs pattern used elsewhere in the repo — see
`packages/domain/src/rules/operations/crud-operations.test.ts`) — `dispatcher.test.ts`'s "default
recordGuardErrorFn" test and `guard-health-escalation-detector.test.ts`'s "returns null when the
real guard-health log has no critical guards" test both follow it. A dedicated regression test,
`.minsky/hooks/guard-health-write-isolation.test.ts`, seeds a canary "live store" scratch file and
asserts it stays byte-identical after the real default `recordGuardError` write path fires against
a separately scoped `MINSKY_STATE_DIR`.

`guard-health-dispatcher-integration.test.ts`'s unwritable-state-dir test (verifying guards
still run when the tracker log is unavailable) follows the same discipline — its "unwritable"
directory is a subdirectory of a real `mkdtemp` scratch dir with a blocker file placed inside it,
not a literal path outside test control.

Purging fixture rows from a live store is a separate operator-context step: a session cannot reach
`~/.local/state/`. After a purge, verify via `debug_systemInfo` (`guardHealth.escalation: "none"`).

## Fail-safe posture

Every layer swallows its own errors:

- `recordGuardError` / `recordGuardCheckSkip` — wrapped in try/catch; a broken fs (missing
  directory, permission denied, disk full) never propagates.
- `readGuardHealthEvents` / `getGuardHealthSummary` — a missing or unreadable log file
  degrades to `[]` / the zero-filled summary, never a throw.
- `GuardHealthTracker.getSummary()` (the `debug_systemInfo` read side) and the
  `guard-health-escalation-detector` guard's `run()` both wrap their own logic in try/catch as
  defense-in-depth, even though the functions they call already guarantee no-throw.

This tracker itself must never become the next silent-failure incident it exists to prevent.

## Covers / Does NOT cover

**Covers:** in-process guard errors/crashes for every ADR-028 dispatcher-migrated guard
(automatic); check-skips on fail-open paths (via the shared helper, for hooks that call it);
aggregation, streaks, and escalation tiering; operator/agent-facing surfacing via
`debug_systemInfo`, the cockpit widget, and the UserPromptSubmit injection.

**Does NOT cover:**

- **A guard returning the wrong verdict without erroring** (a fail-open guard that runs clean
  but reasons incorrectly and permits something it should have denied). This tracker only sees
  thrown errors and explicit check-skip calls. Owner: the evaluation-loop RFC — its
  canary-verification design is the mechanism that would distinguish a broken guard from a
  wrong-but-clean one.
- **Out-of-process deaths** — a guard/dispatcher process killed by `process.exit()`, an OOM, or
  a host-level SIGKILL before/during the `catch` block never gets a chance to call
  `recordGuardError`. An example is an ungated module-level `main().catch(() => process.exit(0))`
  (as `auto-session-title.ts` once had) killing the whole dispatcher process. Owner:
  `.minsky/hooks/guard-entrypoint-gate.test.ts` (static scan for ungated
  `main()` calls) and `.minsky/hooks/dispatch-userpromptsubmit.e2e.test.ts` (e2e canary
  spawning the real dispatcher process end-to-end).
- **Retrofitting the ~15 existing standalone hooks** to call the shared helper. Built and
  ready to adopt; wiring each individual hook's catch block is out of scope for the tracker's
  own change ("do NOT fix individual guard bugs (siblings own those)") — touching each hook's
  file is exactly the class of per-guard change that scope guard excludes. Owner: each hook's own
  maintainer, or a dedicated follow-up task, at adoption time.
- **Per-fire logging of every SUCCESSFUL guard fire** and the canary-verification mechanism.
  Owner: the fire-log task, part of the evaluation-loop RFC.

## Cross-references

- the gap-analysis umbrella that surfaced the evidence
- `src/mcp/disconnect-tracker.ts` — architectural precedent
- `src/mcp/subagent-dispatch-tracker.ts` — architectural precedent
- `.minsky/hooks/dispatcher.ts` — capture path (a)
- `.minsky/hooks/guard-health.ts` — the shared record/read/aggregate module
- `.minsky/hooks/guard-health-escalation-detector.ts` — the UserPromptSubmit consumer
- `src/mcp/guard-health-tracker.ts` — the src/-side reader for `debug.systemInfo`
- `src/cockpit/widgets/guard-health.ts` — the cockpit widget
- the out-of-process-death regression class this tracker's "Does NOT cover" names explicitly
  (`guard-entrypoint-gate.test.ts` / `dispatch-userpromptsubmit.e2e.test.ts` own that class)
- the evaluation-loop RFC and its fire-log task, which own verdict-quality and full
  successful-fire logging respectively
- the write-isolation tests: `.minsky/hooks/guard-health-write-isolation.test.ts` and the two
  `mkdtemp`-based tests above
- `standalone-duplicate-matcher`'s probe runs in-process (not as a CLI shell-out) and threads the
  actual error message into the check-skip reason
- `causeClass` (infra/logic) failure classification +
  `guard-health-escalation-notify-store.ts`'s per-session cooldown (see "Failure-class
  distinction + escalation cooldown" below)

## Stale-escalation de-alarming

`guard-health.ts` records only FAILURES — there is no success event, so a guard that recovers
cannot reset its own streak. Between a streak's last failure and the 24h age-out
(`STREAK_RESET_GAP_MS`), the escalation therefore stays `critical` even though the guard may have
recovered (or simply stopped firing). A ~19h-old stale streak can read as a live incident and
drive a multi-hour misdiagnosis.

To distinguish stale from live without adding a write on every guard run:

- `computeGuardHealthSummary` (both copies — `.minsky/hooks/guard-health.ts` and
  `src/mcp/guard-health-tracker.ts`, kept in sync) stamps each `GuardHealthEntry` with
  `lastFailureAgeMs` (ms since the most recent recorded failure) and `stale` — true when
  `escalation !== "none"` AND the last failure is older than `STALE_ESCALATION_WINDOW_MS` (1h,
  shorter than the 24h age-out so it fills the recovered-but-not-yet-aged-out gap; long enough not
  to flap during a brief pause between a guard's fires). `escalation`/`consecutiveStreak` are left
  unchanged, so no information is lost.
- The escalation banner (`guard-health-escalation-detector.ts`) partitions the critical guards into
  LIVE (a failure within the window → the active "cannot be trusted" framing) and STALE. A
  stale-only escalation is DE-ALARMED — rendered as "likely recovered/dormant — verify" rather than
  the active-incident framing — and it still clears entirely once its last failure ages past 24h.

`lastFailureAgeMs` being large means "no failure seen recently," NOT "recovered" (the guard may not
have fired); the banner's "verify" wording reflects that. A structural clear-on-success would remove
the ambiguity but requires a write on every guard run (guard-health deliberately logs only failures)
— not built; a heavier follow-up.

## Failure-class distinction + escalation cooldown

**Why both exist.** Without a cooldown, a critical streak that persists unchanged would drive
`guard-health-escalation-detector` to inject its banner on every turn while escalation stays
`"critical"` — for one unchanging, already-known cause. Observed without a cooldown: the banner
was injected on 385 of 697 turns (55%) across about three days for a single unchanging cause.
A generic failure message with no diagnostic content in the persisted record compounds it: an
infra outage and a real probe bug read identically. The cooldown (below) bounds the repeat, and
`causeClass` makes the failure class diagnosable; these are the two gaps these mechanisms close.

**`causeClass`.** `standalone-dup-probe.ts`'s `ProbeFailure` carries
`causeClass: "infra" | "logic"`: every NAMED, anticipated degradation (domain-bootstrap
failure, persistence-provider unavailable, missing vector-storage capability, lexical-fallback
degradation, deadline expiry) is `"infra"` by construction; anything reaching the catch-all or
rejection sink is classified by `classifyCause(err)` — `TypeError`/`ReferenceError` (the
closest runtime signature of an actual code defect) -> `"logic"`, everything else (network
errors, timeouts, DB/HTTP failures) -> `"infra"`. Threaded through
`StandaloneDuplicateGuardDecision`'s `skip` variant, `recordGuardCheckSkip`'s optional
`causeClass` parameter, `GuardHealthEvent.causeClass` (both copies, kept in sync), and rendered
as a `[infra]`/`[logic]` tag on each critical-guard line in the escalation banner. A coarse MVP
by design (the guard-health tracker is not generally redesigned here) — good enough to stop an
infra outage and a real probe bug from reading identically, not a full error taxonomy.

**Per-session cooldown.** `.minsky/hooks/guard-health-escalation-notify-store.ts` adds a
per-session (keyed on the hook's `session_id`) cooldown gate in front of the injection, not a
change to escalation computation itself. `escalationSignature(summary)` composites every
currently-critical guard's name + its last failure's timestamp + message (deliberately
excluding `consecutiveStreak`/`failureCount24h`/`failureCount7d`, which drift purely from the
clock advancing and must not by themselves re-trigger a notification). `shouldNotifyEscalation`
surfaces when: no prior record exists for this session, the signature differs from the prior
one (a new failure, or a different set of critical guards), or `ESCALATION_NOTIFY_COOLDOWN_MS`
(1h) has elapsed since the signature was last surfaced — otherwise it suppresses. This
preserves the "never silently forgotten" design intent (a genuinely new failure or the
periodic reminder still surfaces) while bounding the every-turn repeat. Scope is per-session, not
global, mirroring `turn-end-scan-store.ts`'s per-session-file
pattern: a brand-new conversation always sees an active critical escalation at least once, even
if an unrelated concurrent session's cooldown is running. Fails open toward SURFACING on any
store read/write error.

## Liveness: a streak now resets on evidence of a CLEAN run

The summary carries `liveness` — `failing` / `recovered` / `dormant` — plus `lastCleanRunAt`,
joined from the fire-log's `guardOutcome: "decided"` records.

A streak resets on evidence of a clean run, not only on the 24h age-out; the age-out alone
collapses two different states into one: a guard that ran cleanly since its last failure, and a
guard that has not run at all. Those call for opposite responses — the first needs nothing, the
second is a possibly-dead detector. `recovered` and `dormant` are distinct states.

**A `crashed` record never counts as clean.** A fail-open guard writes `allow` on every crash, so
counting a crash as evidence of a clean run would report a permanently broken guard as
`recovered` — precisely inverting the signal the tracker exists to carry.

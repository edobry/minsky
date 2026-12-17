# Silent-Stretch Detector (calibration)

> Full narration, cross-references, and worked examples for this hook/guard, which the compiled
> rule corpus (`.minsky/rules/hook-files.mdc`) carries only as a terse index entry. This file is
> the durable detail.

A `UserPromptSubmit` hook that measures the just-completed conversation turn
for a **silent tool-only stretch** — a run of tool calls with no
user-visible assistant TEXT in between — and flags it when the stretch
crossed a cadence threshold without a heartbeat ever firing. In **v1 /
calibration mode** it logs matches to a JSONL file and injects **nothing** —
the injection gate (`INJECTION_ENABLED`) is `false`. This is the same
rollout pattern as `causal-premise-detector.ts` and
`retrospective-trigger-scanner.ts` (the detector ladder / ADR-024:
calibrate before injecting).

**Hook file:** `.minsky/hooks/silent-stretch-detector.ts` — this is the AUTHORITATIVE source;
compiled to `.claude/hooks/silent-stretch-detector.ts` by the hooks-compile pipeline
(see `hook-files.mdc`'s Recompile rule — `.claude/hooks/*` is generated, never hand-edited).

## Why this exists

Long tool-only stretches emit zero user-visible text, and the operator
cannot distinguish "working" from "hung." The failure mode: the operator
interrupts healthy, in-flight tool calls because there has been no visible
progress for too long ("I think you ran into the harness bug again. Maybe you're making
progress. I can't see it because there's been no UI updates in 24 minutes."). Stretches of 24
and 28 minutes of silence have both ended that way.

Each false interrupt costs operator attention and breaks agent flow. The fix
is two-layered:

1. **Discipline layer** (`user-preferences.mdc §Progress heartbeats during
tool-only stretches`) — a rule requiring the agent to narrate progress at
   least every 10 minutes or 15 tool calls, whichever comes first.
2. **Detection layer** (this hook) — calibration-first measurement of how
   often the discipline layer is actually followed, to eventually enable an
   automated reminder.

## Cadence (pinned at planning, 2026-07-15)

A silent stretch is flagged when EITHER threshold is crossed, whichever
comes first:

- **10 minutes** of wall-clock silence since the last assistant TEXT output, OR
- **15 consecutive tool calls** with no assistant TEXT output in between.

Grounding: the observed interrupts landed at 24 and 28 minutes of
silence, so this cadence yields at least two heartbeats before either
interrupt point. [`RFC: Communication
altitude`](https://www.notion.so/39e937f03cb481febdeae249014e356f) (Draft)
independently targets a ~10-minute heartbeat floor, which this cadence
matches.

## Measurement

The detector walks the just-completed turn (`extractLastAssistantTurn` from
`.minsky/hooks/transcript.ts`) line by line, tracking:

- The timestamp of the most recent assistant **TEXT** line (a line resets
  the tool-call counter to 0 when it carries non-empty text — mirroring the
  discipline-layer rule that narrating resets the silent-stretch clock).
- The count of `tool_use` blocks emitted **since** that line (or since the
  start of the turn, if the turn contains no text at all).

`gapMinutes` is the wall-clock distance between the last TEXT line's
timestamp (or the turn's start, i.e. the previous real prompt, if no TEXT
occurred) and the CURRENT real prompt's timestamp — i.e. the prompt that
just fired this hook. In the interrupt shape, that current
prompt IS the operator's interrupt, so `gapMinutes` directly measures how
long the operator stared at nothing before giving up and typing.

**Why not a naive `role === "user"` scan.** Claude Code records
`tool_result` blocks as USER-ROLE transcript lines. A naive scan keyed on
role would misclassify tool-result rows as human silence-breakers and
undercount the stretch — this is the same hazard `extractLastAssistantTurn`
was built to avoid, and the reason this detector reuses that
shared helper (plus `extractAssistantText`/`extractToolUseNames`,
per-line) rather than re-implementing transcript parsing. Skill-invocation
bodies also register as user-role text in the transcript, which the shared
real-prompt discriminator (`isRealUserPrompt`) already accounts for.

## Calibration JSONL

`.minsky/silent-stretch-calibration.jsonl` — each match record contains:
`timestamp`, `session_id`, `gapMinutes` (rounded to 2 decimals),
`toolCallCount`, and `hadTextInTurn` (boolean — whether the turn had ANY
assistant text at all, even if not enough to avoid the threshold).

## Override mechanism

Set `MINSKY_SKIP_SILENT_STRETCH=1` (or `true` / `yes`) to suppress detection
and emit an audit line to stdout (non-JSON, per sibling hook convention).
The shared ADR-028 `MINSKY_HOOK_OVERRIDE=silent-stretch-detector` channel
also works, since this guard is `GUARD_REGISTRY`-registered.

**Env-var registration:** `MINSKY_SKIP_SILENT_STRETCH` is registered in
`HOOK_ONLY_ENV_VARS` at
`packages/domain/src/configuration/sources/environment.ts` per the
`eslint-rules/no-unregistered-minsky-env-var.js` lint rule — the
name the code comment above `HOOK_ONLY_ENV_VARS` itself uses ("Exported so
the lint rule `eslint-rules/no-unregistered-minsky-env-var.js`
can grep this file for the canonical allowlist"). The override env-var
name's source of truth lives in the hook file as the exported constant
`OVERRIDE_ENV_VAR`.

## Fail-open posture

Any error reading the transcript or running measurement exits/returns `null`
(silent allow) with a `console.error`/`process.stderr.write` warning. The
hook never blocks the user prompt — this is a calibration-only guard,
`denyCapable: false`.

## Cross-references

- `.minsky/rules/user-preferences.mdc §Progress heartbeats during tool-only
stretches` — the discipline-layer sibling this hook calibrates
- `.claude/hooks/inject-dispatch-watchdog.ts` — sibling silence detector on
  the SUBAGENT side (covers a dispatched subagent's silence from the
  dispatching agent's perspective); this hook covers the MAIN agent's own
  silence
- `.claude/hooks/causal-premise-detector.ts` /
  `.claude/hooks/retrospective-trigger-scanner.ts` — sibling calibration-first
  detectors this hook's rollout pattern mirrors
- The detector ladder (calibrate before injecting) is the rollout pattern.
- The `ctx.transcriptLines` / `needsTranscript` wiring is what this hook consumes.
- The `eslint-rules/no-unregistered-minsky-env-var.js` ESLint rule + `HOOK_ONLY_ENV_VARS` form
  the env-var registration contract.
- [`RFC: Communication altitude`](https://www.notion.so/39e937f03cb481febdeae249014e356f)
  (Notion, Draft) — the strategic frame this hook's detector half implements
  (heartbeat floor, Phase 1; silent-stretch detection, Phase 3)
- ADR-028 — guard-dispatcher framework this hook is registered onto directly
  (authored on the framework, not migrated from a prior standalone hook)

## Evaluation stream

Beyond the calibration log described above, the detector writes an **evaluation stream** to
`.minsky/silent-stretch-evaluations.jsonl` recording **every measurement, fired or not**.

This is deliberately a **separate file** from the calibration log, and the reason is mechanical:
`coverage-receipt.ts` reads a calibration record's existence as evidence the detector FIRED, and
its discovery glob is `.minsky/*-calibration.jsonl`. Writing non-fires into that file would
corrupt the coverage signal.

It exists because a fire-only corpus can say "it happened again" but can never say "it stopped
happening" — and the second half is what ADR-032's tuning loop needs to close.

Deduped on the same turn anchor as the calibration record.

# `unrendered-result-field-scan`

PreToolUse observer on `mcp__minsky__session_pr_create`. Injects a warning on a match; fail-open, never denies.

## What it does

Reads the branch's diff against its merge-base with `main` and reports counter/flag fields the diff
ADDS to an exported `*Result` interface that nothing renders.

A field counts as **rendered** when its name appears in a string / template / array literal that is
**not inside a logger call**. Referenced only inside logger calls, or not at all, it is
plumbed-but-unrendered.

Diff-only: no corpus query, no database.

## Why a log call is not a render site

This is the whole discrimination, and the obvious rule gets it backwards.

The failure it targets: counters (`orphansDeleted`, `orphanDeleteFailed`) added to a
`WriteTurnsResult`, threaded into `ExtractAllTurnsResult`, and shipped with no output site
rendering either. Typecheck passes (the types line up). Tests pass —
`expect(result.orphansDeleted).toBe(3)` is exactly the assertion a never-rendered field satisfies.
Review rounds pass. Every one of those gates measures whether the field is CORRECT; none can tell
that from whether a human can SEE it.

The cost lands later: the orphan DELETE silently fails to fire and the command prints an ordinary
success line, because the two fields built to report that condition were never surfaced. The
diagnosis has to be rebuilt from raw SQL.

A rule of the form _"flag it if the name appears in no string literal, template literal, **or log
call**"_, run against the real fixture, **misses `orphansDeleted`** — whose only literal reference
is inside

```ts
logSink.warn(
  `writeTurnsForTranscript: removed ${orphansDeleted} orphaned turn row(s) for ` + …,
  { agentSessionId, orphansDeleted, currentTurnCount: turns.length }
);
```

— while correctly flagging its sibling `orphanDeleteFailed` (no literal references at all). It
would half-pass its own regression fixture, missing the field the failure actually turned on, and
do so silently. The failure IS "it was logged somewhere nobody was reading while the command
printed success", so crediting a log as a render reproduces the defect inside the detector.

## Two things the real diff broke that a hand-written one would not have

1. **The interface name lives in the hunk header.** For a field added to an EXISTING interface, git's
   `@@ … @@ export interface WriteTurnsResult {` section heading is the only place the interface
   name appears in the whole diff. Resetting interface tracking on every `@@` line means no
   added field is ever attributed to an owner and the detector reports nothing — silently, since
   "no owner" and "no fields" are indistinguishable downstream.
2. **The logger call is multi-line.** The call opens on one line and the field appears on two more,
   so a per-line test cannot see it. Paren depth is tracked from the opening line until it balances.

Both surface only when running the check against a real commit's actual diff rather than a
reduced fixture, which is the same lesson `stale-signal-sweep.md` records.

**Negative control:** with the hunk-header handling reverted, 4 of 11 tests fail, including both
fixture assertions for the originating counters.

## Scope

Deliberately narrow — a low-false-positive slice, not full coverage of "observability nobody can
see":

- Only exported interfaces whose name ends in `Result`.
- Only `number` / `boolean` fields (the counter and flag shapes).
- Test files excluded.
- A field added to a non-`*Result` type is out of scope by construction — the originating
  change's own `WriteOutcomeClassification` gains the same field and is correctly ignored.

## Posture

Advisory only, because the mechanical proxy ("does anything print it?") stands in for an undecidable
question ("was this meant to be visible?"), and errs toward flagging internal-only fields. Every
evaluation is recorded, fired or not, so the MISS rate is measurable rather than only the fire count
— a fire-only log cannot support a rung decision. Fail-open: a missed unrendered field is cheaper
than a blocked `session_pr_create`.

### The false-positive posture, measured

Read this before citing the guard's precision or proposing to graduate it.

Replayed over a pinned 400-commit range (`1efacf82d^..285927521`) with `bun
scripts/backtest-diff-guard.ts --guard unrendered-result-field-scan --rev-range
1efacf82d^..285927521`: **24 fires / 400 commits, a 6% fire rate.** Classified by the
ROLE of the `*Result` type each finding sits on:

- **16 of 24 — an internal decision type.** The `*Result` is the return of a pure function inside a
  hook, detector, or pipeline, and its fields feed the CALLER'S control flow: `ChainScanResult.chained`,
  `QuestionAnswerResult.matched`, `RenderPathEvidenceResult.hasArtifact`, `ExecResult.exitCode`.
  Nothing was ever meant to render these, so "no output site renders it" is true and irrelevant.
  This is the dominant false-positive class and it is mechanically excludable (see Post-tune below).
- **2 of 24 — rendered by a mechanism this guard cannot see.** `GuardEventsIngestResult`'s counters
  are a shared-command payload, and per **ADR-039** the CLI is render-by-default: `formatGenericObject`
  prints the payload keys of any result with no projection (189 of 225 commands reach it), naming no
  field in any literal. `InterceptorDetailResult` is rendered by cockpit web code the diff never
  touched. Both are structural — a diff-scoped literal scan cannot observe either render path.
- **6 of 24 — plausibly genuine, of which only 1 is counted**: the replay flags
  `WriteTurnsResult.orphanDeleteFailed` and `orphansDeleted` on the commit that introduced them —
  the exact originating failure, reproduced against the real historical commit. The other five
  (`WriteTurnsResult.chunkSplits`, `ToolCallProjectionRunResult.orphansDeleted`,
  `TurnStartTagsResult.truncated`, `ReferencedShortIdResult.truncated`,
  `SpawnsPipelineRunResult.spawnsSkippedNoToolUseId`) are **UNVERIFIED — not counted in precision**:
  no repo-wide render grep was run against any of them.

**Measured precision is 1 of 24 (4%).** The honest range is 1–6 of 24 (4–25%), and it collapses to
the lower bound until someone verifies the five. Do not quote the 6 as a numerator. That is the
argument for the advisory-only
posture it ships with, not an argument for tuning against this window — see the sibling
note in `stale-signal-sweep.md` on why tuning against the window used to measure is overfitting.

### Post-tune — 24 fires → 13 over the same pinned range

`isDecisionModulePath` excludes `*Result` types DECLARED under `**/hooks/**` or
`**/detectors/**` from consideration. Re-run over the identical range:

|           | fires / 400 commits | rate | confirmed TP | plausible range |
| --------- | ------------------- | ---- | ------------ | --------------- |
| pre-tune  | 24                  | 6%   | 1            | 1–6 (4–25%)     |
| post-tune | 13                  | 3.3% | 1            | 1–6 (8–46%)     |

The originating-commit fire survives — that is the criterion the narrowing had to not break, and
it is asserted as a test rather than only observed here.

**What still fires, and why it is left alone.** Of the 13: six are the plausible-genuine set
(unchanged); two are the ADR-039 / rendered-elsewhere class, explicitly out of scope; four are
internal decision types declared OUTSIDE the two roots — `SweepTickResult` (`src/cockpit/`),
`EnsureTokenResult` (`src/mcp/daemon/`), `MaximalCollapseResult` (`packages/domain/src/engprod/`),
`BunTestRunResult` (`scripts/`) — and one is `PrRoundBudgetResult` in a reviewer replay script,
unclassified. Reaching the four would mean a per-directory predicate each, which is the arms race
ADR-024 §Context names; they stay as measured residue so the number above is honest rather than
tuned.

**Why a path predicate at all**, given ADR-034 kept the analogous discriminator shape-based: its
objection was coverage of an open identifier space, which does not transfer to a closed set of
module roots, and its reopen condition 2 (a measured FP rate above 10%) is met at 67%. Three
shape-based alternatives were tried first and falsified against the real fixture — recorded on
`findUnrenderedResultFields` in the source, so the next author re-derives them from the diff rather
than from the idea.

## Wiring

Registered on `session_pr_create`, which is a dispatcher-spawning tool because of
`stale-signal-sweep`. The dispatcher's timeout in `.claude/settings.json` is DERIVED from the guards
on that matcher — `stale-signal-sweep` (18s) + this scan (12s) + a 5s margin = 35s. Re-derive it
when adding another.

The registry entry lives in its own module for the same reason its sibling's does: `registry.ts` is
at the 1500-line `max-lines` ceiling. This is the second guard to take that route; the planned
per-family split of `GUARD_REGISTRY` will delete both one-entry modules.

## Override

`MINSKY_SKIP_UNRENDERED_RESULT_FIELD_SCAN=1` (registered in `HOOK_ONLY_ENV_VARS`).

## Cross-references

`.minsky/hooks/unrendered-result-fields.ts` (pure core) ·
`.minsky/hooks/unrendered-result-field-scan.ts` (shell) · `stale-signal-sweep.md` (the sibling
defect: a field rendered under a WRONG name, vs this one's rendered NOWHERE — the two share the
`literalSpans` primitive) · the principle that a probe which cannot discriminate is not
verification.

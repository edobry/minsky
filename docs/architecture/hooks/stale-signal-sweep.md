# `stale-signal-sweep`

PreToolUse observer on `mcp__minsky__session_pr_create`. Injects a warning on a match; fail-open, never denies.

## What it does

Takes the branch's diff against its merge-base with `main`, extracts the operator-facing output
labels the diff **stopped emitting**, and greps three durable corpora for artifacts that still
quote them:

| Surface       | Query                                | Scoping                                               |
| ------------- | ------------------------------------ | ----------------------------------------------------- |
| Task specs    | `task_specs` joined to `tasks`       | non-terminal statuses only                            |
| Memories      | `memories`                           | `superseded_by IS NULL`                               |
| Accepted ADRs | `docs/architecture/adr-*.md` on disk | working tree, so an ADR added by this very PR is seen |

Matching is exact substring — no similarity metric. The token is lifted verbatim from the PR's own
diff, so there is no paraphrase axis for an embedding to widen.

## Why it exists

Fixing a signal fixes it **going forward** and retracts nothing. The conclusions already drawn from
the bad signal sit in the corpus stated as fact, and keep being planned against.

The failure mode it guards against: a CLI printing the WRITTEN count under a label that reads as
the EXTRACTED count (`extracted=${turnsWritten}`). One mislabel like that produces false findings,
including an entire phantom defect class ("extraction yields ZERO turns from a large non-empty
transcript") that gets written into one spec and handed to another as residual scope. Once the
label is fixed, the false findings stay in the corpus, being planned against, until someone
happens to re-run the number for an unrelated reason.

## The comment-line exclusion is load-bearing

Labels are collected from removed rendering lines, and labels the diff still emits are subtracted —
a label that merely moved is not a changed signal. **Comment lines are excluded from both sides**,
and that is not tidiness.

Running the extractor against the real diff of a mislabel fix (not a reduced fixture) shows its
added side carries the explanatory comment:

```
// list. The previous line printed `extracted=${turnsWritten}` — the wrong
```

That counts as an added `extracted=` emission, cancels the removed one, and makes the detector
report nothing **on the exact diff it exists to catch**. It fails that way silently: a cancelled
label is indistinguishable from a label that was never dropped.

The shape generalizes past this one commit. A PR that fixes a mislabelled signal is unusually likely
to NAME the old label in a comment explaining the fix — so the cancellation is _correlated with true
positives_ rather than randomly distributed. Regression coverage:
`.minsky/hooks/output-label-tokens.test.ts` carries that diff verbatim, and the comment case in
miniature.

## Measured false-positive shape

Measured against the live corpus for the originating token `extracted=` — six task specs contain
it:

| Reading                                                                                        | Count |
| ---------------------------------------------------------------------------------------------- | ----- |
| contaminated — the two the originating spec named                                              | 2     |
| contaminated too, and uncounted by that spec                                                   | 1     |
| **correct usage** (`extracted=549`, a clean redaction re-index 3.5 weeks BEFORE the label fix) | 1     |
| meta-references discussing the incident                                                        | 2     |

So a fire is **not** self-evidently a finding, and the originating spec's claim of "precisely the
two contaminated artifacts, and nothing else" was wrong in both directions. Two mitigations follow
from this: terminal-status scoping (the correct-usage spec was already DONE at PR time, the
contaminated ones were active), and the ubiquity ceiling (`MAX_ARTIFACTS_PER_LABEL`), which drops a
label matching more artifacts than a genuine stale-reading cluster would.

## Posture

Advisory only because the FP rate is unmeasured and known non-zero (above). Fail-open because a missed
stale reading is cheaper than a blocked `session_pr_create`, and because the sweep needs a live
database a canary process does not have — canary mode short-circuits to a recorded skip before any
DB is touched.

Graduation to any blocking tier is gated on a backtest, not on this module's authoring.
Per `/calibration-review`, a posture change routes to an operator Ask; a tune does not.

**Re-running the backtest.** The shared replay harness replays this guard over a range:

```
bun scripts/backtest-diff-guard.ts --guard stale-signal-sweep --rev-range <a>^..<b> [--include-terminal]
```

Prefer `--rev-range` over `--days`/`--limit` for anything you intend to quote. Those two are both
CEILINGS and git applies the count one after the date filter, so the effective window is whichever
binds FIRST — a "60-day, 400-commit" run where the count ceiling binds can actually span only 12
days (1148 first-parent commits fell inside 60 days). The harness reports the span it walked and
names the ceiling that bound it.

A re-run over a pinned range (`1efacf82d^..285927521`) covered 400 commits, 5 dropping a label, and
**3 fires** — one fewer than the original 4, which is the as-of-today corpus drift this guard's own
confidence note predicts (the quoting artifact for the fourth has since closed).

## Wiring

`session_pr_create` is **not** a dispatcher-spawning tool by default — a registration
without the dispatcher entry in `.claude/settings.json` would never run. `registry.test.ts`'s
dispatcher-parity block is what catches that. The registry entry
lives in its own module (`.minsky/hooks/registry-stale-signal-sweep.ts`) because `registry.ts` is at
the 1500-line `max-lines` ceiling.

## Override

`MINSKY_SKIP_STALE_SIGNAL_SWEEP=1` (registered in `HOOK_ONLY_ENV_VARS`).

## Cross-references

`.minsky/hooks/output-label-tokens.ts` (pure core) · `.minsky/hooks/stale-signal-sweep.ts` (shell) ·
`duplicate-signature-scan.md` (same matching class, different trigger and corpus) · the sibling
defect class of a field rendered NOWHERE, vs this one's rendered-under-a-wrong-name · the principle
that a probe which cannot discriminate is not verification.

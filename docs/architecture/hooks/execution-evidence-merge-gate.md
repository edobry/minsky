# Execution-Evidence Merge Gate

> Extracted from `.minsky/rules/hook-files.mdc` (doc-index convention). The compiled rule corpus
> carries only a terse index entry; this file is the durable detail, matching the sibling pattern
> used by every other guard hook.

PreToolUse on `session_pr_merge`: blocks a merge adding new **test files** or **operational
scripts** (`scripts/*.ts`) without an `Execution evidence:` block; dual-mode scripts need EACH
branch exercised. Hook: `require-execution-evidence-before-merge.ts`. Override:
`[unverified-tests]` title tag + follow-up task. Fail: open on an unresolvable repo, or when GitHub
answers that there is no pull request; a lookup or a file list that GitHub does not give refuses
(below). Siblings: `/prepare-pr` §1b, `/implement-task` §7a.

## Catch a missing section before publication

Follow `/prepare-pr` §3 before creation and every replacement. The read-only
`scripts/check-pr-execution-evidence.ts` calls `checkExecutionEvidence` on the
proposed title and full body with the actual files. Before merge, use its
`merge` mode to read the stored body and current file list. Compare the whole
diff and passing results for every required file and branch. A marker is a
format check. It cannot certify a run.

On create, integrate the current base and check the published branch. Include
the returned `preflightLine` as the first input line, followed by a newline and
the exact checked body. After the last push the GitHub adapter compares both
live refs, repository, branch names, final title, description and draft flag.
It rejects drift before sending a creation request and strips the local line
on a match. The successful create result and the review Ask also carry the
clean description. Legacy callers without the line retain their existing behavior.
The check does not lock either remote branch. Reconcile the actual PR after
creation. Changed inputs confer no exception and a failed lookup proves nothing.

Only a known missing marker on the pre-tool merge denial carries
`MERGE_EVIDENCE`. Verify the merge had no effect. Correct the evidence alone,
then read it back on the same PR and head. Confirm actual passing runs.
An unanswered lookup is a different failure. First verify the live PR, head and
files once GitHub answers. Neither the presence nor absence of a code grants
permission.

In either case, retry without asking only after confirming the attempted merge
wrote nothing and had no other effect. Verify caller, owner, target, revision
and current inputs. Scope must be unchanged and authority valid and unspent.
Rerun every original check including review and CI. Reconcile uncertain writes
before acting. Stop on permission denial or doubt and diagnose repeated errors.
The title exception requires separate operator permission and the follow-up task.

## A pull request GitHub did not answer about

The gate asks for the pull request once more (at most 5s). If that is not answered either, the merge
is refused, and the fire log records `crashed`. The `Execution evidence:` block and the
`[unverified-tests]` tag cannot be read then, and the gate has no override, so the only way through is
that GitHub answers. This holds also when the review gate has been overridden. It is an accepted
limit: a merge needs GitHub to answer anyway. "No open pull request" is an answer, and it only warns.

## A file list GitHub did not give

For a PR that was found, "the list could not be read" is not "the PR adds no test". The gate asks
for the list once more. If the second ask answers, the gate decides on that list. If it does not,
the merge is refused, unless the body has an `Execution evidence:` block or the title has
`[unverified-tests]`: then no list could make the gate refuse, and it allows with a warning. The
fire log records `crashed` in both cases. The second ask gets at most 15s, and less when the hook's
60s are running out. After a second ask, the warn-only checks are skipped once 20s have passed.

## AT-cross-reference trigger (calibration-first)

ADDITIVE third path, independent of the file-pattern triggers above (which remain the
unchanged, deterministic BLOCKING floor): resolves the bound task's `## Acceptance Tests` (via
`minsky tasks spec get <task> --json`), classifies each AT executable-vs-findings-shaped (skips
`state-ops`-kind tasks and findings-shaped text like "audit produces…" / "decision recorded…"),
and checks whether the `Execution evidence:` block addresses each executable AT by
number/keyword or an explicit `[atN-deferred: mt#NNNN]` marker.

Per the calibration ladder this is **WARN-ONLY**: an unaddressed AT appends a record to
`.minsky/execution-evidence-at-coverage-calibration.jsonl` and surfaces a WARN via
`additionalContext` — it never emits `permissionDecision: "deny"`. Not handled yet: graduating to
blocking (flip WARN to deny once the calibration false-positive rate is measured).

Override: `MINSKY_SKIP_AT_COVERAGE=1`. Fail: silent (no WARN) on any task-spec fetch/parse
error.

**Why this exists:** proxy checks do not establish that services boot on the required role. A
spec's literal AT that is silently deferred while a PR merges on proxy evidence leaves the actual
behavior unverified until production.

### The absent-vs-present-elsewhere partition (FP-4)

An unaddressed AT is additionally CLASSIFIED into one of two kinds, recorded as
`presentElsewhereAts` on `AtCoverageResult` and on the calibration record:

- **absent** — the AT's number appears nowhere in the PR body. A real coverage gap.
- **present-elsewhere** — the number IS referenced in the body, just not inside the block the
  scanner reads. A LOCATION gap: the author documented it, under a heading the extractor has
  no notion of (`## Testing`, `## Design/Approach`, …).

Without the partition the two are indistinguishable, which makes the flagged count
uninterpretable: "N of M pairs still flagged" gives no way to tell how many are real. That count is
the input to the 0-known-false-positive graduation bar, so partitioning it is a precondition for
the graduation decision rather than a reporting nicety.

**The probe is number-reference-only, deliberately.** Running the KEYWORD matcher over a whole
PR body would be near-certainly all-positive (a body reliably mentions its own subject matter,
and any ≥5-char non-stopword token counts), classifying substantially everything as a location
gap and carrying no signal.

**Recorded only, and it does NOT widen the scan.** A present-elsewhere AT is still counted
unaddressed and still warned about; nothing branches on the field. Accepting these locations as
evidence is a separate decision that this partition exists to inform, because widening carries
a false-negative risk — an AT number named in a `### Does NOT cover` bullet is not evidence.
Mirrored on the success-criteria surface as `presentElsewhereCriteria`;
`scripts/at-coverage-reclassify.ts --full` reports the split. The same partition exists as
`negativeControlUnmatched` in `test-first-evidence.ts`.

## Cross-references

- The original execution-evidence gate (test-file / script surface)
- The AT-cross-reference addition (this doc)
- Graduation from warn-only to blocking deny (not handled yet)
- The production-crash incident motivating both the original gate and this extension
- `/prepare-pr` §1b, `/implement-task` §7a — the paired preventive-phase skill steps

## Success-criteria cross-reference (calibration-first)

A FOURTH path, independent of the file-pattern triggers and of the AT cross-reference above.
It reads the bound task's `## Success Criteria` — a section that no other gate cross-references.
`validate-task-spec.ts` checks the heading's PRESENCE at creation time and
`task-prompt-generation.ts` checks `spec.includes("Success Criteria")` for a checklist table; no
other gate reads the content.

Implementation: `.minsky/hooks/success-criteria-coverage.ts`, called from this gate's entry
point. It reuses the spec markdown the AT run already fetched, so it adds **no** CLI call per
merge, and it shares `markdown-sections.ts`'s fence-aware scanning rather than re-deriving it.

### The classifier default is INVERTED, deliberately

`isExecutableAcceptanceTest` treats every AT as executable and SUBTRACTS findings-shaped text.
`isExecutableSuccessCriterion` does the opposite: it requires a POSITIVE match, and requires
**both halves** — a command shape (a backticked or bare `grep`/`rg`/`wc`/`find`, a `$ <cmd>`
line) AND an expected-result shape ("returns zero hits", "the count is N", "exit code 0",
"is empty").

The conjunction is load-bearing. Treating the two families as alternatives would classify a bare
`$ bun test` — a command with no stated expected outcome — as executable. That contradicts the
premise: the point is that such a criterion IS ITS OWN CHECK, and a command with no expected
result cannot settle anything by being run. The backticked-command shape has the same requirement.

The inversion itself is the other half of the design. An `## Acceptance Tests` list is
behavioral by construction; a `## Success Criteria` list is mostly judgment prose ("the control
renders with cockpit surface tokens"), with the executable ones a sharp minority. Inheriting
the AT default would flag nearly every criterion and bury the real signal — a detector's
unmatchable output trains readers to discount its correct output too. Under-flagging is the safe
direction while this is warn-only; the calibration log is how the pattern set widens on evidence.

### What counts as addressing a criterion

Any one of: a `[scN-deferred: mt#NNNN]` marker for that criterion number; a dedicated `SC<N>`
heading section in the PR body; a by-number reference in the evidence block (`SC3`,
`criterion 3`); or a distinctive keyword shared with the criterion's text.

The deferral marker is **per-criterion and numbered**, mirroring `[atN-deferred:]`. A bare
`[sc-deferred: ...]` cannot target one criterion, so a single marker would excuse an entire list.
That is precisely the "prose explaining the skip reads as coverage to a human and as nothing to the
gate" failure the marker convention exists to prevent.

### Being addressed is not the same as agreeing

The four tests above answer whether a criterion was REFERENCED. They compare nothing, so a PR
that names the criterion AND pastes the command's real output clears every one of them while the
output says the opposite of what the criterion asks for. The agreement half closes that.

**Both sides read counts through ONE shared list.** `extractAssertedCount` reads the count a
criterion states; `extractReportedCount` reuses it for the evidence and adds the shape a
criterion never has — a lone bare integer on its own line, which is what `wc -l` and `grep -c`
print. Two hand-mirrored matchers would drift on every widening.

**The capture list is a strict SUBSET of the classifier's expected-result patterns** —
`returns zero|no|N <unit>`, `the count is N`, `zero|0 <unit>`. It adds none: widening the
classifier changes which criteria the surface considers executable, and therefore the population
every calibration record is drawn from. `exit code 0` and `is empty` ARE classifier shapes and
are not counts, so they land as `not-comparable`.

**Attribution is bounded, and keyword association is not a basis for it.** The region whose
number belongs to a criterion is (1) a dedicated `SC<N>` heading section, else (2) the evidence
lines referencing it by number plus the block beneath, stopping at a blank line or a different
criterion's number, else null. Keyword overlap — the loosest of the four presence tests — is
excluded deliberately: it is where a wrong pairing would come from, and a confident false
disagreement costs more than no check. More than one bare integer in a region reads as null for the
same reason. The terminator recognizes ALL FOUR written reference forms (`SC2`,
`success criterion 2`, `criterion 2`, `sc-2`) from the same list the region STARTER uses; two
hand-mirrored lists would let an adjacent `Criterion 2:` line with no blank line before it bleed
into the previous criterion's region.

**What it emits.** A disagreement produces a WARN naming `asks for N, evidence reports M`, and a
calibration record; agreement produces nothing at all. The record carries `findingClasses`
(`unreferenced` / `disagrees`), `disagreeingCriteria` (number, text, expected, actual) and
`notComparableCriterionCount`. The classes are separated so `/calibration-review` can rate them
independently — their remedies differ ("run the command" versus "the output contradicts the
criterion"), so a shared false-positive rate over both would be uninterpretable. Posture is
unchanged: warn-only, never a merge block.

**The limit, measured.** A criterion such as `returns one hit per subcommand action` matches no
expected-result pattern at all, so it is not classified executable and the surface reports
`applicable: false`. Such an instance sits outside this check's POPULATION, not merely outside its
comparable subset; a test pins that.

### `SC<N>` heading recognition is this task's half of FP-4

The general FP-4 fix covers evidence under non-canonical headings such as `## Testing` or
`## Design/Approach`. `SC<N>`-shaped headings belong to the success-criteria surface, because it is
what DEFINES what an SC number means — recognizing the shape before that convention existed would
be guessing at a numbering nothing produced. A real-world instance is a PR body carrying
`## SC3 (...) — re-verified, closed as already-resolved`.

Matching is on the HEADING rather than by folding the section into the evidence text:
`collectHeadingSections` collects from AFTER the heading line, so the number — the only part
identifying WHICH criterion the section addresses — would otherwise be dropped.

### Injection half

`.minsky/hooks/inject-success-criteria.ts`, PreToolUse on `session_pr_create`, emits the
criteria verbatim into `additionalContext`. Registered as its own matcher block; the existing
`session_pr_create` PreToolUse blocks are multi-tool matchers that also cover `session_commit`,
and injecting on every commit would be noise.

Known limit: PreToolUse fires with the create call already in flight, so the injection cannot
shape the body being submitted — it prompts a follow-up `session_pr_edit`. The merge-time half
above is the backstop that makes that acceptable.

Override: `MINSKY_SKIP_SC_COVERAGE=1` (merge-time half). Calibration log:
`.minsky/execution-evidence-sc-coverage-calibration.jsonl`.

**Why this exists:** passing general validation (typecheck, lint, the full test suite) does not
establish that a criterion-specific check ran or passed. A one-line grep criterion that is authored
before implementation and never run can ship past all of them with the thing it checks still
unmigrated.

## Task-id resolution

This gate gets its target from the shared `merge-gate-task-resolution.ts` module. For the order, the
warning and the refusal see [Merge-Gate Task Resolution](./merge-gate-task-resolution.md).

## Blocking floor: which test files count

The floor covers `.test.tsx`/`.spec.tsx` as well as `.ts`. Before that, `isTestFile` matched `.ts`
only, so none of the 92 cockpit-web test files could reach it. Measured before widening over 699
merged PRs in the prior 60 days: 23 newly in scope, of which **2** would newly have been denied
(PRs #2339 and #2253, both lacking the evidence block). 21 of 23 already carried it, which is why
the widening shipped straight to blocking rather than calibration-first.

## The other warn-only surfaces

Five warn-only calibration surfaces ride this gate. The AT and success-criteria surfaces are
described above. The other three:

- **Test-first** (`MINSKY_SKIP_TEST_FIRST_EVIDENCE`): a bugfix-shaped PR MODIFYING an existing
  test must record a negative control, the test observed FAILING pre-fix.
- **Render-path** (`MINSKY_SKIP_RENDER_PATH_EVIDENCE`): a PR touching a user-facing render path
  should carry a URL or image the principal can open. The trigger is test-INDEPENDENT, because an
  unlooked-at render once shipped WITH passing happy-dom tests.
- **Consumer-account:** fires when a diff REMOVES a signal-producing call (`process.exit(`,
  `.emit(`, `.close(`, a state-file write), or newly GUARDS one so that it can stop running, under
  `src`/`packages`/`cockpit-tray`, and the body carries no `Consumer account:` section naming what
  consumed it and what replaces it. The finding is the missing account, never the change, which is
  often right. Wrapping a call on its own line reads as a removal. A guard inserted on a new line
  counts when the same diff hunk adds `if`, `else`, a bare `return;` or `continue;`, or `switch`,
  and still holds a signal call. Test, mock and fixture paths are excluded.
  `[consumer-account-deferred: mt#NNNN]` records a tracked deferral. It is the only surface reading
  diff HUNKS rather than the file list, so it alone makes a second `gh api` call, prefiltered to
  PRs touching a scanned root. `scripts/` is out: a one-shot script's exit is its own status code,
  supervised by nobody.

  It deliberately has NO override of its own. A warning blocks nothing, but it is still shown, and
  minting another per-guard `MINSKY_*` name is what ADR-028 D3 exists to stop. The hook does
  not read `MINSKY_HOOK_OVERRIDE`, so nothing skips this surface.

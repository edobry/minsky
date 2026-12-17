# `claim-provenance-scan`

**Trigger:** a task spec asserting a file-level COLLISION with named other work, a NEGATIVE
OWNERSHIP claim, a REMAINING-WORK assertion about another task, or a CAUSAL ATTRIBUTION to another
task, written with no call in the session that could have established it.

**Event:** `PreToolUse` on `mcp__minsky__tasks_create` · `tasks_spec_patch` · `tasks_edit` ·
`tasks_spec_search_replace`.

**Posture:** calibration-first, **record-only** — the guard writes a calibration record on every
path and injects nothing. Never denies. See `## Why record-only` for the measurement that decided
it. Tuning and graduation are tracked as open work on the guard's calibration data.

**Override:** `MINSKY_SKIP_CLAIM_PROVENANCE=1`.

**Implementation:** the collision and ownership entries live in the shared
`evidence-provenance-table.ts`.

## The seam is the finding

`tasks_spec_patch`, `tasks_edit` and `tasks_spec_search_replace` carry **no other PreToolUse guard
of any kind** (measured against `.claude/settings.json`). Only `tasks_create` is otherwise guarded.

That is not an incidental gap, because **the claims this guard targets are written into an
EXISTING spec**, which cannot go through `tasks_create`:

- `/implement-task` §0a is an entry gate on an already-READY task.
- `/plan-task` operates on an already-filed one.

So reading this as "a `tasks_create` guard, like its three siblings" would bind the check to the
one surface the failure does not use. `tasks_create` is covered too, for a new spec that carries the
claim at birth.

ADR-042 classifies the gate battery's rows at the READY and merge seams; this guard is **not** one
of those rows and does not contradict them. Those ask whether a GATE was discharged. This asks
whether a specific CLAIM in a spec is backed.

## Ordering is the whole check, and this seam makes it free

The negative-direction failure is not "the agent didn't search." It is a search that runs **after**
the claim is already in the spec: an agent that asserts "nothing covers this" and searches two
minutes later may find that another task has covered the work for hours. The `/plan-task` skill's
prose orders the search first; this guard is the mechanical backstop for when that discipline is not
followed.

At a PreToolUse seam the claim is still in `tool_input`, so every call in `ctx.transcriptLines`
necessarily **precedes** it. "Did the search already run?" is exactly the question, with no
timestamp comparison and no clock. At any later seam — commit, PR-create, merge — the same check
would need one.

## What discharges what

| Claim                                           | Discharged by                                                                      |
| ----------------------------------------------- | ---------------------------------------------------------------------------------- |
| File-level collision naming `PR #N`             | `pull_request_read` with `get_files`/`get_diff` **for that N**                     |
| File-level collision with a merge (no PR named) | `git_log` with a `path` or `grep` filter                                           |
| Negative ownership                              | `tasks_search` / `tasks_similar` / `refs_status`, preceding the write              |
| Remaining work on a named task                  | `tasks_status_get` / `tasks_get` / `tasks_spec_get` / `refs_status` **on that id** |

The PR join is **specific on purpose**. A collision claim can be built from a task's TITLE plus an
inference about where code lives, naming a file the named PR never touched. Accepting any
`pull_request_read` at all would rebuild that failure one level up, so reading a DIFFERENT PR's
files does not discharge a claim about this one.

## Direction of error

Per `evidence-provenance-table.ts`'s header, the two halves fail in opposite directions and are
tuned accordingly:

- **Recognizing** a claim in prose — a missed phrase is a false NEGATIVE (an unbacked claim goes
  unflagged). Safe, so this is where the narrowness lives. Both recognizers require TWO signals: a
  collision verb **and** a file-shaped token; an absence assertion **and** not being inside a
  duplicate-check record.
- **Discharging** it — a missed call shape fires at an author who did the work. Dangerous, so the
  recognizers in the shared table are generous (either `git_log` filter counts; both PR-read methods
  count).

**Task-level adjacency is deliberately NOT a trigger.** Gate (g) explicitly permits recording
"task-level adjacency, files unknown" when the other work has no PR — a weaker and more honest
finding. Firing on it would punish exactly that behavior.

**The duplicate-check record is out of scope**, stripped before scanning. It has its own three-tier
coverage (`require-duplicate-check-record`, `duplicate-signature-scan`,
`duplicate-check-search-provenance`), and matching it here would double-fire on one claim.

## Why record-only

Measured, not chosen out of caution. `bun scripts/replay-claim-provenance.ts
--sweep ~/.claude/projects/<project> --limit 40` replays each spec-write call against the
transcript PREFIX that preceded it — which is exactly what the live guard sees:

|                                               | count  |
| --------------------------------------------- | ------ |
| spec-write calls considered                   | 341    |
| carrying a collision or ownership claim       | 70     |
| **fired** (no discharging call in the prefix) | **16** |
| discharged (silent)                           | 54     |
| not adjudicable                               | 0      |

These are the hand-classified numbers, taken as the baseline WITHOUT paragraph-scoped PR
extraction. Two caveats a later reader needs:

- **The window slides.** It is the 40 MOST RECENT transcripts, and a measuring session is itself
  one of them and still growing, so repeated sweeps read different counts (for example 354 / 73 / 18
  versus 341 / 70 / 16 over the same configuration). Compare rates, not counts, and re-measure before
  concluding anything moved.
- **PR extraction is scoped to the collision paragraph, and the sweep with that scoping (371 / 74 /
  15, a 20.3% rate) has NOT been hand-classified.** A rate difference on a sliding window does not
  establish a precision gain; the one-true-positive figure above belongs to the hand-classified 16.

**All 16 were hand-classified. One was a true unbacked claim.** The rest:

1. **Prose that DISCUSSES a collision rather than asserting one — 12 of 16.** Gate-(g) verdict
   tables, duplicate-signature reconciliations, premise audits, task cross-reference lists, and a
   spec table describing what this guard checks. The paragraph is _about_ collision as a topic and
   names a file because the surrounding spec names files everywhere.
2. **The author says the read happened and the join missed it — 3 of 16.** Each says in the same
   paragraph that `get_files` was used. This is the dangerous direction: firing at someone who did
   the work.

The negative-ownership half fired **zero** times across all 40 transcripts, so its precision is
unmeasured rather than good.

Two matcher refinements are reflected in those numbers — same-paragraph proximity (31 → 26 fires)
and negation handling, so that "No overlapping in-flight work" no longer reads as a collision claim
(26 → 16). A further vocabulary pass is the arms race ADR-024 exists to end, so the remaining gap is
left for a structural discriminator instead.

Injecting at this precision is the failure mode where noise teaches the reader to discount the true
positives, and here it would fire hardest at the authors doing the most careful gate-(g) work.

## The tune

The dominant false class was never a vocabulary gap, which is why successive vocabulary passes each
bought a fraction and left it standing. The guard applies **ADR-024's Rung 1** — the
quotation/citation-aware prefilter that prescribes eliding "prose-quoted spans and explicit
discussion-framing" before matching. A gate-(g) verdict block IS explicit discussion-framing: it is
the recorded OUTPUT of the very check this guard demands. Relative to the RFC's roadmap this
matches phase 2, "propagate Rung 1 to the other existing hooks".

### What discriminates, and what deliberately does not

- **An audit RECORD is not a claim.** A markdown table, a majority of list items opening with a
  parenthesized gate letter, or three distinct inline enumeration markers in one paragraph.
- **Counted by ITEM, not by line.** This repo wraps at 100 columns, so a gate bullet spans three or
  four lines. Counted on lines, a real gate block scored 7 markers against 10 wrapped continuations
  and failed its own majority — the rule was correct about every line and wrong about the
  paragraph.
- **`(same file, line 43)` is a citation parenthetical**, elided before the verb test. `same file`
  is the weakest member of the verb list — unlike "collides", it is not inherently relational.
- **Discharge is per-PARAGRAPH.** A union across paragraphs would make a PR named in one a required
  read for a claim made in another. PR extraction is scoped to the collision paragraph, not the set
  of collision paragraphs collectively.
- **NOT eliding inline code spans.** The obvious reading of Rung 1 is "run `elideMarkdownNonProse`
  and match the residual", and that pass blanks code spans — which is where this corpus keeps its
  filenames. Controls that name their files in backticks would lose the file-token half of the
  conjunction and the fire rate would drop toward zero: a result that reads as a precision win and
  is the guard switched off. `claim-provenance-corpus-fixtures.ts` pins this.

### Rejected: requiring a counterparty

A collision is a relation, so "does the paragraph name a `PR #N` / `mt#NNNN` / a branch?" looks like
the structural rule. It is wrong, and recorded in-code so a later pass does not re-derive it: a
counterparty is routinely named DESCRIPTIVELY — "this conflicts with a merge that landed on
`src/thing.ts` yesterday" — which is the entire merge-shaped class `sessionReadMergeHistory` exists
to discharge. The AT2 test catches it.

### The join's misses, diagnosed (SC2)

A fired false positive occurs when the read was performed through a tool the discharge table could
not see. Verbatim, from two fired specs — both gate-(g) work done correctly:

> Open PRs read via `gh api .../files`: **#NNNN** … **#NNNN** … **#NNNN** …

> every one of the 12 open PRs checked … PR #NNNN via `get_files`, the other 11 via
> `git diff --name-only origin/main...origin/task/<branch>`

A standing cause is that the github MCP server dies when the Docker daemon is down and
`pull_request_read` answers "No such tool available", so the shell is what is left. The discharge
table therefore recognizes `gh api …/pulls/N/files`, `gh pr diff N --name-only`, and branch-range
`git diff --name-only` (the last discharges the merge-shaped claim only, since it names no PR). This
is the DISCHARGE axis, which this module's header says is deliberately generous — not the
recognition axis ADR-024 governs. Prior-conversation reads, the other candidate cause, were **not
observed** in any fire.

### Measured before/after

Same 40-transcript window, seconds apart, the tuning session excluded via `--exclude` (it writes
collision prose into specs and would otherwise count itself):

|                  | before | after |
| ---------------- | ------ | ----- |
| considered       | 410    | 413   |
| carrying a claim | 70     | 57    |
| **fired**        | **12** | **7** |
| fire rate        | 17.1%  | 12.3% |

Hand-classified, both runs: **false fires 10 → 5**; the two defensible fires still fire. Precision
~17% → ~29%. **This is short of ADR-024's signed-off sufficiency bar (0 known false positives, RFC
383937f0 Phase-0 (b)), and is recorded as a result rather than presented as a pass.**

### The residual five, and why each survives

1. **A second PR named in the same long paragraph.** Per-paragraph scoping is as far as the join
   goes; the author read one of the two PRs the paragraph names. Sentence-level scoping is the next
   granularity and is not implemented.
2. **A bolded disposition label** — "**Signature-scan candidates dispositioned** (…the path collides
   without the work colliding)". A record with no enumeration markers to count.
3. **Conditional mood** — "two concurrent edits … is exactly the collision this batch exists to
   avoid". A hazard to prevent, not a collision asserted to exist. No ready mechanism.
4. **Duplicate-check reconciliation prose**, where the overlap claimed is conceptual.
5. **A spec describing this guard's own false classes.** The self-referential case RFC 383937f0
   §Threats names outright.

Classes 2 and 4 are label-shaped; answering them with a label list is the arms race, so they are
left as residue rather than patched.

### The ownership half's zero fires, explained (SC4)

Not rarity, and not a broken recognizer — the JOIN. Over the same 40 transcripts, **25 spec-writes
carried a recognized ownership claim (6.7% of 372) and all 25 discharged.** Caught examples include
"No task owns the ADR text" and "**Phase placement: Phase 7, and it is unowned**". They discharge
because `sessionRanASearch` is **subject-blind and session-wide**: any `tasks_search` /
`tasks_similar` / `refs_status` anywhere in the prefix discharges any ownership claim, and a
planning session essentially always runs one. So "genuinely rare" versus "recognizer misses them"
is a false dichotomy.

The subject-binding primitives already exist on the shared table (`extractSubjectTokens` /
`callNamesSubject`). Binding the ownership discharge to them is **not done**, deliberately: it would
convert a half that currently never fires into one that fires at an unmeasured rate. The same shape
exists one guard over: subject-blind same-turn-read suppression on `code-mechanism-assertion`.

### Posture (SC5)

RECORD-ONLY. ADR-042 labels this guard's rows `advisory`, and **ADR-032 is the standing reason a
log-only to live flip cannot be justified from outcome data alone**: "the labeled response signal
that tuning would run on does not exist." No precision number can license the flip.

## Two more defects, found at review (PR #3050 R1)

1. **PR extraction was not scoped to the collision paragraph.** `citedPrNumbers` scanned the whole
   spec, so an unrelated `PR #9999` cited in a `## Context` list became a REQUIRED read: the guard
   demanded that every PR the spec mentions anywhere have had its files read, and fired otherwise.
   That fires at authors who _did_ read the PR their claim was about — the dangerous direction, and
   a plausible cause of the three "author says `get_files` was read" misses above. It is now
   scoped, and `collisionParagraphs` is the shared span so the recognizer and the join cannot drift
   apart.
2. **The comment described parsing the code did not do.** It claimed bare `#123` was taken when a
   collision verb was present; the regex only matches `PR #N`. The comment was corrected toward the
   code, and the reason is worth keeping: `\b#(\d+)` matches INSIDE every task reference, because
   `mt#NNNN` carries a word boundary right before its `#`. Taking bare `#N` would turn each of a
   spec's task citations into a PR whose files must have been read — the same over-demanding join
   defect 1 removes, reintroduced at a larger scale.

## A defect this guard's own tests caught

`normalizeToolName` in the shared table stripped only the `mcp__minsky__` prefix. The collision join
needs `mcp__github__pull_request_read`, which therefore never normalized and never matched — the
guard would have fired on every collision claim including correctly-researched ones, the dangerous
direction. The unit test's "silent when THAT PR's file list was read" case surfaced it. The strip is
now server-agnostic (`mcp__<server>__`), which is safe for the pre-existing callers because every
name they test for is a minsky tool no other server exposes.

Review would plausibly not catch this: the code reads correctly, and the failure mode is a silent
non-match rather than an error.

## Not-adjudicable is not clean

Two paths record `skipped` rather than `clean`, following
`duplicate-check-search-provenance`'s discipline:

- The call carries no authored spec text (an unlisted tool, or an empty field).
- `ctx.transcriptLines` is absent or empty.

A guard whose no-transcript path returned a pass would report an outage as a run of correct
behavior. `needsTranscript: true` is declared on the registration and is LOAD-BEARING —
`ctx.transcriptLines` is populated only for a registration that declares it, so without it the
guard records `skipped` on every live run: present, tested, green, and inert.

## The third class: a remaining-work assertion

**The claim:** a spec says some task still has work outstanding — "whoever takes this task should
X", "mt#NNNN still needs Y", "the remaining work is Z" — when nothing in the session read that
task's state.

### The incident, and why it needed a write-seam guard

A verified root-cause section is patched into a task's spec and closed with a rider such as
_"Whoever takes this task should confirm that trade still holds and then update the test plus a doc
note."_ — when that task's work was already complete and all of its success criteria already
satisfied. It surfaces only incidentally, when a later `/plan-task` gate reproduces the stated
failure and gets `matched 0 tests`.

**The tell is grammatical.** The verified half is past-tense and cites sources; the rider is
future-tense and cites nothing. Two epistemic acts in one edit, and only one got evidence — the
verified paragraph supplies the rider's felt credibility, so the rider is never evaluated as a
proposition at all.

That is why prose-level tiers pass while the rule is in context: a memory states the rule for the
adjacent `tasks_deps_add` surface, and the `/check-premise` skill's "Artifact-content and identity
claims" section describes this failure verbatim, but nothing invokes either. A trigger keyed on
self-recognition ("am I making a claim?") cannot fire here, because at compose time the rider does
not present as a claim; it reads as a helpful handoff note. **A guard that reads the TEXT is immune
to how confident the surrounding paragraph felt.** It is the third tier for one failure class,
which is the escalation ladder `/retrospective` prescribes rather than a repeated tactical patch.

### Resolving the subject

Two forms, and the second is what makes the class reach the originating failure:

- **Explicit** — the paragraph names `mt#NNNN`. Those are the subjects. (`md#N` is a documented
  task-id form and is deliberately NOT one — see "Subject id form" below for the measurement.)
- **Deictic** — the paragraph says "this task" and names no id. The referent is the `taskId`
  argument of the write itself, which is on the call.

Shipping only the explicit form would produce a class that **cannot catch the incident it was
designed against**: the rider names no id. Present, tested, green, and inert.

`mem#NNN` / `ask#NNN` / `ws#NNN` are deliberately not subjects — a memory has no status to read, so
treating one as a subject would demand a call that cannot exist. A paragraph with no resolvable
subject is **not adjudicable** and does not fire: a claim the author could not discharge by any
action is the shape that teaches a reader to discount the guard.

### The join is ID-scoped, unlike the ownership half

`sessionRanASearch` is presence-only — any search anywhere discharges any ownership claim — and the
measured cost was **25 ownership claims, 25 discharged, zero fires.** This class cannot work that
way, so `taskIdsWithStatusRead` returns the SET of ids actually read and every subject a paragraph
names must be in it. `refs_status` takes an array, so the match looks inside it.

The discharge set is deliberately **generous** (all four read tools) per the module's
direction-of-error rule: a spelling missed there fires at an author who looked the task up.
`tasks_list` is excluded as presence-only-by-another-route.

### Measured before shipping (AT4)

`bun scripts/replay-claim-provenance.ts --sweep <project> --limit 40 --detail`, replaying each
spec-write against the transcript PREFIX that preceded it. The tuning session is excluded because it
writes remaining-work prose into specs and would otherwise count itself. Both numbers, per the
script's header:

|                        | all 40 | this session excluded (39) |
| ---------------------- | ------ | -------------------------- |
| spec-write calls       | 340    | 339                        |
| carrying a claim       | 62     | 61                         |
| **fired**              | **18** | **17**                     |
| — file-level collision | 9      | 9                          |
| — remaining work       | 9      | **8**                      |
| fire rate over claims  | 29.0%  | 27.9%                      |

**All 8 hand-classified. One true positive, one defensible, six false:**

1. **TRUE** — the originating rider verbatim. The class catches the failure it was built for, on
   real recorded data rather than a fixture.
2. **Defensible** — a spec asserting another task is an unmet precondition, with no status read on
   it.
3. **Subject mis-resolution — 3 of 8.** The dominant false class. An explicit id in the paragraph is
   taken as the subject when the claim is actually deictic about the task being written: "the
   remaining work is to make the call SUCCEED" is about the task being written, while the paragraph
   also names another task. Explicit-wins is the wrong precedence when a deictic self-reference is
   present — and it mis-resolved the TRUE positive too (picking three other ids over the real
   subject), which fired correctly for a partly wrong reason.
4. **Self-referential — 2 of 8.** The spec of the class itself, once discussing the class as a term
   of art and once quoting `"whoever takes this task should…"` as an example of the shape. The
   second is a Rung-1 quotation-elision miss; RFC 383937f0 §Threats names the self-referential case
   outright.
5. **A discharge the join cannot see — 1 of 8.** The author enumerated five neighbours WITH their
   statuses ("— TODO.") and had plainly looked them up; the reads went through `tasks_search`, whose
   results carry a `status` per task but which is not in the status-read set. This is the dangerous
   direction — firing at an author who did the work.

**Subject id form.** `TASK_ID_RE` matches `mt#N` only, not `md#N`, even though `md#` is a documented
task-id form. Measured: `md#N` in this corpus is overwhelmingly placeholder text — 64 distinct
tokens repo-wide, led by `md#123` (110 occurrences), `md#999` (66) and `md#456` (16), which are the
tool description's own examples and test fixtures — and `refs_status` reports `md#1` / `md#100` /
`md#456` all `absent`. Matching it manufactures subjects no status read can discharge, which is the
one failure this class must not have. Re-running the sweep after narrowing left the class at 8
fires, so this removed no measured fire; it is a forward-looking correctness property, not a
precision gain.

**Not tuned.** False-positive tuning of this class is out of scope, and the guard is record-only so
the cost is a calibration record rather than a denial. Subject mis-resolution and the unseen
`tasks_search` discharge are the actionable findings and are tracked as open work on the guard.

### A discharge set that deliberately disagrees with a sibling's

A planned guard for **citation-provenance** claims — what a named artifact SAYS — states the
opposite rule about the same tools: a read must return the ref's own content (`tasks_spec_get`,
`memory_get`), and _"not a status read (`tasks_status_get`, `refs_status`), which returns no prose
and therefore cannot support a claim about what the artifact SAYS."_ It is not implemented yet.

That is not a contradiction to reconcile. The two classes ask different questions, so different
evidence suffices: "what does mt#NNNN say" needs prose, "does mt#NNNN still have work" is answered
by its state. A reader comparing the two tables should expect the divergence rather than treat one
as a bug.

**The honest limitation:** a task being TODO is not evidence its work is undone — the criteria, not
the status field, say that — and a task can sit TODO for weeks after being fully resolved. So a
`tasks_status_get` discharges this guard while being weak evidence for the underlying claim. That is
deliberate and matches how the family draws the line: this is a PROVENANCE check — did you look —
and correctness is the reviewer's spec-verification ("this checks presence… the reviewer's
spec-verification owns correctness"). A guard that tried to judge whether the author looked at the
RIGHT field would need the paraphrase axis ADR-024 exists to keep it off.

### Posture

**RECORD-ONLY.** Per ADR-032 no precision number can license a flip: "the labeled response signal
that tuning would run on does not exist."

### The inherited blind spot

A spec written through `tasks_edit --spec-file` carries no inline text on the call, so
`extractAuthoredSpecText` returns null and the guard records `skipped` — **for every class, this one
included.** A remaining-work claim written that way is invisible. Not handled yet: reading the spec
file for the `--spec-file` path.

## The fourth class: a causal attribution to another task

### The incident

An agent reports a PR's reviewer-bot silence as _"consistent with mt#NNNN being BLOCKED"_ — to the
principal in chat, AND durably into another task's spec via `tasks_spec_patch`. The cited task's
spec says close to the opposite: its premise was falsified, the operator fixed the underlying
condition, and its experiment concludes no code change is needed. It is BLOCKED on a different case
than the one at hand.

The claim was sourced from the task's TITLE, which even carries a disclaimer naming the case it was
not filed for. Nothing in the tooling flagged it.

### Why the three existing classes did not catch it

Not a recall gap in a matcher — a **discharge** gap, and the sharpest one this guard has.

`check-task-spec-read.ts` grants read credit for the task a spec write TARGETS ("writing the spec is
at least as strong a signal"), which is correct. But it resolves ONE id per call —
`resolveTargetTaskId` reads the tool's own `taskId` — so refs cited inside the spec BODY are never
examined. The write comes back clean AND credits a read of the task it just wrote.

This guard runs at that seam, and none of its other three classes fits: the claim asserts no file
collision, no absence of an owner, and no outstanding work. The nearest is the remaining-work class,
and it is the instructive one — **its discharge is `taskIdsWithStatusRead`, whose tool set includes
`tasks_get`.** A bare `tasks_get` returns title, status, kind and tags, which is exactly the surface
this claim was built from. Routed through that join, **the wider set would discharge the very claim
it exists to catch.**

### What discharges it

`taskIdsWithSpecRead` — deliberately a STRICT SUBSET of `taskIdsWithStatusRead`:

| Call                                                                                  | Status set | Content set          |
| ------------------------------------------------------------------------------------- | ---------- | -------------------- |
| `tasks_spec_get`                                                                      | ✅         | ✅                   |
| `tasks_get` **with** `includeSpec`                                                    | ✅         | ✅                   |
| `tasks_get` (bare)                                                                    | ✅         | ❌ — returns a TITLE |
| `tasks_status_get`                                                                    | ✅         | ❌                   |
| `refs_status`                                                                         | ✅         | ❌                   |
| `tasks_spec_patch` / `tasks_spec_search_replace` / `tasks_edit` **with a spec field** | —          | ✅ (authorship)      |
| `tasks_edit` metadata-only (`--kind`, `--title`)                                      | —          | ❌                   |

The principle is `check-task-spec-read.ts`'s own, applied to a join: _"A status field says where a
task sits in the lifecycle. Only its BODY says whether it is still worth doing."_

**The two sets must NOT be merged.** The remaining-work class is right to accept a status read — "is
mt#NNNN still outstanding?" is a status question. This class is right to refuse one. Two questions,
two joins; a shared one would be wrong for whichever it was not tuned for.

### What triggers it, and what deliberately does not

A causal/explanatory connective and an `mt#NNNN` ref **in one SENTENCE**. The siblings use the
paragraph; this is stricter, because these connectives are far commoner in ordinary spec prose than
a collision verb, so a paragraph-wide conjunction would measure co-occurrence rather than
attribution — the failure that cost the collision class 8 of 8 sampled fires before it narrowed.

**The vocabulary is SAMPLED, not invented**, per the discipline `warn-unwired-task-relationship.ts`
states for its own. Counted over `docs/` + `.minsky/rules/`, as sentences carrying both the
connective and an `mt#` ref: `because` 45 · `which is why` 7 · `the reason` 5 · `explains` 2 ·
`consistent with` 2 · `due to` 1. `caused by` measured zero here and is kept on separate evidence —
it is one of `/create-task` §2c's five named causal triggers. **Six other candidates measured zero
and were dropped rather than carried on plausibility**: `accounts for`, `on account of`, `stems
from`, `attributable to`, `that is why`, `explained by`.

Three suppressions:

- **A relationship phrase yields to the unwired-relationship guard.** `blocked on` is not in the
  connective list: `warn-unwired-task-relationship` runs on this same seam and carries `blocked by`
  / `gated on` literally. Two guards firing on one claim at one seam is the collision
  `stripDuplicateCheckRecords` already prevents for the duplicate-check sibling.
- **A gate-report paragraph is a record, not a claim** — reusing `isAuditRecordParagraph`, the
  largest measured false class on the sibling classes and the one that fires hardest at the most
  careful authors.
- **Fenced blocks and blockquotes are elided; INLINE CODE SPANS ARE NOT.** ADR-024's Rung 1
  prescribes eliding markdown non-prose, but `elideMarkdownNonProse`'s second pass blanks code
  spans, and this corpus writes real refs inside backticks routinely. `check-task-spec-read.ts`
  records the same reason for its ask regex: _a backticked `mt#NNNN` is a real reference, not a
  quotation of one._ Blanking them would delete the ref half of the conjunction and drive the fire
  rate toward zero — a result that reads as a precision win and is the guard switched off.

A `## Members` list, a cross-reference list and a duplicate-check candidate list all name refs
without explaining anything, and none fires.

### Known recall gap, named rather than guessed at

The CLI spellings (`minsky tasks spec get …`, `minsky tasks get --include-spec` through `Bash` or
`session_exec`) are NOT matched. This follows `evidence-provenance-table.ts`'s own standing
discipline for the same omission on `STATUS_READ_TOOL_NAMES`: the CLI channel is left out because it
is UNMEASURED, and should be added _"on measured fires, not on anticipation."_

The direction of error is a FALSE FIRE at an author who read the spec through the CLI — the
dangerous direction — so this is the first thing to check when classifying calibration records.
Recovering it needs the command-manifest resolution `check-task-spec-read.ts` performs
(`cliSpecEngagements`), which is why it is not a one-line addition.

### Posture

RECORD-ONLY, like its three siblings, for their measured reason rather than caution: the
40-transcript replay put the host guard at 16 fires over 70 claims with ONE true positive, and 12 of
the 16 were prose DISCUSSING a claim rather than asserting one — gate reports and duplicate-signature
reconciliations. That is precisely this class's negative-control population. The class graduates on
its own calibration data per ADR-032.

## Cross-references

- `.minsky/hooks/evidence-provenance-table.ts` — the shared discharge table
- `.minsky/hooks/duplicate-check-search-provenance.ts` — same claim shape, `tasks_create` only
- `.minsky/hooks/check-task-spec-read.ts` — the target-task read credit whose one-id scope leaves
  this seam open, and the source of the status-vs-body principle
- `.minsky/hooks/warn-unwired-task-relationship.ts` — the relationship axis the fourth class yields
  to
- `docs/architecture/adr-042-gate-battery-enforcement-shape.md` — why this is not a gate-battery row

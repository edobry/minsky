# duplicate-check-search-provenance

Fires when a `tasks_create` spec's duplicate-check record **claims a search that never ran in this
session**. Calibration-first (records, never denies). Override:
`MINSKY_SKIP_SEARCH_PROVENANCE=1`.

## Why it exists

Three guards stand on the duplicate-check record, and each asks a different question:

| Guard                            | Question                               | Tier |
| -------------------------------- | -------------------------------------- | ---- |
| `require-duplicate-check-record` | Is the record PRESENT?                 | deny |
| `duplicate-signature-scan`       | Are its VERDICTS true?                 | warn |
| this one                         | Did the search it claims actually RUN? | warn |

The first is satisfiable by writing prose. The second is silent whenever the verdicts happen to be
right. So a spec could assert _"searched `tasks_search` for '<query>' across all statuses"_ with no
such call anywhere in the session and pass both.

## Originating incident

An `agent_spawns` investigation produced a real finding and was converted straight into a task
carrying exactly that fabricated narrative. Four tasks already owned the work — one (DONE) had
shipped the new task's own first criterion weeks earlier, one owned the 290 undiscriminated rows
with a better diagnosis, one the ambiguous-link sweep, one the reconciliation mechanism. The
closest was filed **84 minutes earlier by another actor on the same table.** The new task was
closed as a duplicate.

`duplicate-signature-scan` caught it, correctly — because the fabricated provenance happened to
coincide with wrong verdicts. When it does not, no duplicate is filed, nothing downstream is wrong,
and a false statement about process stays in the record.

## Why this member of its family is mechanizable

The `assertion-without-verification` anchor has repeatedly recorded _"no detector,
deliberately"_, because its members turn on whether a claim about the **world** is true — not
something a hook can judge.

This claim is about the **session**: the call is in the transcript or it is not. The author is the
only witness to a provenance claim, which is what makes it both uncheckable by a reader and
trivially checkable by a guard.

## The discharge compares the QUERY, not just the tool

A discharge that is `sessionRanASearch` — a membership test over the session's tool NAMES — lets
**any search discharge any claimed search**, so a record naming queries that were never issued
would clear as long as the session had searched for something else. The guard's own header argues
for the stronger form (_"the CORRESPONDING call either appears in the transcript's tool list or it
does not"_); the guard therefore checks the query, not merely that **a** call appeared.

It branches on whether the record NAMES a query:

| The record…                         | Discharge                                                       | Calibration `reason`          |
| ----------------------------------- | --------------------------------------------------------------- | ----------------------------- |
| quotes a query after a search verb  | that query must be covered by an actual `tasks_search` argument | `named query matched a call`  |
| claims a search without quoting one | any search tool discharges it                                   | `search claim matched a call` |

**Coverage is asymmetric and the threshold is measured.** `queryTokenCoverage` asks what fraction of
the NAMED query's discriminating tokens appear in an actual one, so refining a query by ADDING terms
still discharges at 1.0 — a missed match fires at someone who did the work, which is the dangerous
direction. Replaying the live corpus, the 25 branch records naming a query scored 23 at 1.00, one at
0.67, one at 0.33, with nothing in between; `NAMED_QUERY_COVERAGE_THRESHOLD` is **0.75**, at the
permissive end of that empty band.

The two records the named-query discharge flagged were hand-checked and are true positives, one of
them an independently found fabrication.

**Only `tasks_search` participates.** `refs_status` takes `refs` and `tasks_similar` takes `taskId`
— neither carries a query, so neither can be compared against one. A record whose claim is a
cross-reference names no quoted query either, so it lands on the presence branch.

Replay: `bun scripts/replay-duplicate-check-search-provenance.ts`. From a session workspace it needs
`--log` and `--transcript-dir`, because `calibrationLogPath` resolves the clone's own project key.

## What it deliberately does not fire on

- **The sanctioned form.** `Duplicate check: no candidates found.` reports an OUTCOME, not an
  action. Firing there would punish the one form `/create-task` Step 1a prescribes.
- **Instructions.** _"run `tasks_search` for duplicates before filing"_ is a requirement being
  quoted, not a claim to have met it. Instruction phrasings are excluded explicitly and win when a
  record contains both — a missed claim is a false negative (safe), a misread instruction is a false
  positive aimed at an author who did the work.
- **Prose outside the record.** Only the duplicate-check paragraph is read, so a `## Summary` saying
  "searched the corpus for X" cannot reach the pattern.
- **`refs_status`.** Counts as a search: cross-referencing candidate ids is a search of the task
  graph by another route. It carries no query, so it discharges on presence only — see the
  named-query section above.
- **Quoted prose that no search verb introduces.** Records quote task titles, verdicts and criteria,
  and none of those is a claimed query. A quoted span counts only within 250 characters after a
  search verb; treating every quoted span as a query manufactures a false positive on exactly this
  shape.

An unavailable transcript records `skipped`, never `clean` — a claim that cannot be adjudicated must
not read as a pass.

## Direction of error, and why it is not an ADR-024 arms race

A phrase the pattern misses produces a false **negative**. Recall is bounded by the record's own
sanctioned forms rather than chased across paraphrases, which is the dynamic ADR-024's ladder exists
to end. Rung 1 with an armed evidence stream is the posture that ADR prescribes for this shape.

## Expected false-positive sources

1. **The search ran in an earlier session** for the same task — invisible to a per-session
   transcript. Expected to dominate early counts.
2. **A dispatching parent ran it** — a subagent filing on instruction has no such call of its own.
3. **Not** `/create-task` Step 1a: that calls `tasks_search` in-session, so a `matched` record on a
   skill-routed create is a true positive (the skill-bypass case).

If 1 and 2 together exceed half the `matched` records over the first window, session-scoped tool
history is too narrow a falsifier and the check should be narrowed or replaced by requiring the
record to cite its search inline.

**Source 2's inverse was the larger one, and it is handled.** The list above anticipates a
subagent whose PARENT searched; what the calibration log actually showed was a subagent that
searched ITSELF and was flagged anyway, because `ctx.transcriptLines` is the parent's lines by
construction and the subagent's `tasks_search` sits in its own `agent-<id>.jsonl`. Over 30 days, 16
subagent `tasks_create` calls carried 5 search claims: judged against the parent, 4 fired; judged
against the writer, 2 — and 3 of the parent's 4 fires were records whose named query the subagent
had run. This guard INJECTS on `matched`, so each of those warnings reached an agent that had done
the work. The guard therefore judges a subagent's create against the subagent's own transcript via
`resolveWriterTranscriptLines` (`transcript.ts`), writer-only — the same helper and the same
measurement as `evidence-record-provenance.md §Which transcript is judged`. Source 2 as written is
a TRUE positive under writer-only semantics: the one such case in the window was a record claiming
an unnamed search the writer never ran, cleared by an unrelated parent search. The record carries
`writerAgentId` and `judgedTranscript` so a reviewer can open the file the verdict rests on; an
`agent_id` with no per-agent candidate records `skipped`, never a parent-judged verdict.

## Implementation note

The registration MUST declare `needsTranscript: true`. `ctx.transcriptLines` is populated only for
registrations that do (ADR-028 D6), and the session's tool list is this guard's entire
discriminating half — without it the guard records `skipped` on every live run. Unit tests cannot
see the omission, because they construct the context directly; `registry.test.ts` asserts the
coupling for every guard whose source reads `transcriptLines`.

## Cross-references

The incident above · the named-query discharge · the general rule that a compliance record can
assert a check that never ran · the `assertion-without-verification` family anchor ·
`require-duplicate-check-record` / `duplicate-signature-scan` (the sibling tiers) · the same
presence-to-subject repair on `claim-provenance-scan`'s ownership half (the precedent this extends) ·
the orthogonal axis of whether the search could have REACHED the owner, as distinct from whether it
ran · ADR-024 (detection-mechanism ladder; its amendment scopes the ladder to the prose trigger,
which the named-query discharge does not touch) · ADR-028 D6 (transcript resolution).

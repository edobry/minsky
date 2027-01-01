# Memory-staleness annotation

**Status:** shipped — trigger 1 (tracking-task retirement), trigger 2 (measurement decay), trigger 3 (task-state assertions) ·
**Surfaces:** `memory_search` and `memory_get` ·
**Source:** `packages/domain/src/memory/staleness.ts`

A memory that documents a workaround usually names the task that will retire it — _"Budget:
retire when mt#NNNN ships"_, _"Tracking task: mt#NNNN"_, _"this bridge holds until mt#NNNN
lands"_. Without this feature, that clause is inert prose: nothing fires when the task lands,
so the record keeps surfacing in `memory_search` with a prescription that has already been
superseded, and readers apply it.

This annotates the record at read time with the observed delta: the tracking task the
memory itself names has reached a completed status. It does not edit, retire, or rank the
record.

## Current and historical versions

By default, `memory_search` and related results from `memory_similar` omit superseded
versions. Both use the live memory rows to check project, type, scope and version.
Related results also exclude the source memory, even when requested by short ID.

To search history, run `minsky memory search --include-superseded` with your query or set
`excludeSuperseded` to `false` in MCP. An explicit `excludeSuperseded` value takes precedence
over `includeSuperseded` when both are supplied.

`memory_get` still returns the version its ID names. Its `supersededBy` field points to the
next version. Use `memory_lineage` to follow the chain. Ordinary `memory_list` results also
include historical versions.

### Interpreting search results

Both reads rank by cosine. Each score uses the lengths of both vectors, so an embedding
with a length other than one can still rank correctly. The displayed score ranges from
zero to one. Negative cosines display as zero but retain their relative order. A minimum
similarity includes hits exactly on the threshold.

For up to 2,048 eligible IDs the service scores every available vector. Above that bound
it also checks up to 2,048 nearest candidates from the existing L2 index. It checks their
eligibility, reranks the combined set by cosine and marks the page `candidate-limit`.
If the extra lookup or its eligibility check fails, the service still scores the original
eligible IDs and keeps that warning. If scoring fails, it returns `storage-unavailable`.
A closer memory may still be outside both windows. The service loads full bodies only for
the final hits and the source of a related-memory lookup.

An empty result without an `issue` or degradation means no match. Callers of the domain
service can use `similarWithStatus` to get the same diagnostics as `search`. The existing
`similar` method returns just the result array.

| `issue`                 | Meaning                                                                           |
| ----------------------- | --------------------------------------------------------------------------------- |
| `candidate-limit`       | The service reached its candidate bound. Results can be incomplete.               |
| `index-gap`             | Some eligible rows have missing or unusable vectors. Other hits remain available. |
| `eligibility-changed`   | A selected memory disappeared or stopped matching before its body was loaded.     |
| `source-unindexed`      | The source has no usable vector. Its body remains available by ID.                |
| `source-not-found`      | The supplied ID did not resolve to a memory.                                      |
| `embedding-unavailable` | The provider failed or returned an unusable query vector.                         |
| `storage-unavailable`   | A read failed.                                                                    |
| `unsupported`           | The storage adapter lacks the required vector operations.                         |

Before repairing an index, compare the provider, model and revision used for indexing and
querying, the dimensions and normalization applied at each step, and the indexed content
hash or revision against the current body. A vector's length alone cannot establish which
model produced it or whether its source changed. Reading a memory does not reindex it.

## Which reads are annotated

**Both `memory_search` and `memory_get`.** Annotating only inside `search()` would be the wrong
half: an agent reaches a memory **by id** when something already told it which memory matters —
a handoff naming `mem#NNNN`, a spec cross-reference, a family root cited by a prior task — so the
fetch-by-id reads are the load-bearing ones, and the speculative search reads should not be the
only ones getting the banner.

`MemoryService.getWithStaleness` routes through the **same** `annotateStaleness` pass, on a
one-element result list, rather than reimplementing it. Parity is therefore structural: a fourth
trigger added later lands on both surfaces at once, with no second implementation to keep in
step. `get()` itself is deliberately left un-annotated — it is the internal read for callers
that want the row, not a verdict about it.

## What a reader sees

Only an affirmative finding renders anything:

```
⚠️ POSSIBLY OBSOLETE — this memory's tracking task completed (mt#NNNN is DONE). The
structural fix it was written to bridge may already have shipped; verify before acting on
its prescription.
```

Note what it does **not** say. It does not assert the memory is wrong — the detector has no
standing to reach that verdict. It reports that the memory's own stated retirement condition
has been met and leaves the judgment to the reader.

## Detection

Two sources, in priority order.

**1. `associations.tracksTask`** (ADR-012 Shape A) — exact and indexed, no false positives.

**2. Retirement-clause patterns over the body**, used when the association is absent.

Older records may lack `tracksTask` until the backfill runs
(`scripts/backfill-memory-associations.ts`, idempotent and dry-run by default).
Removing a tracking link also leaves that key absent. In both cases the reader checks
the description and body for a retirement clause.

`memory_supersede` inherits omitted association keys. When the tracking task changes,
pass the new task IDs in `associations.tracksTask` so the replacement uses them from
its first read. To remove the link in the same write, pass `{"tracksTask":[]}` as
`associations`. If the clause no longer applies, remove it from the replacement's
description and body too.

### The pattern set, and why it is narrow

Patterns come in two families.

**Self-anchoring** — the phrasing itself states a retirement relationship:

| Form                                   | Example                             |
| -------------------------------------- | ----------------------------------- |
| `retire when/once/after mt#N`          | `Budget: retire when mt#NNNN ships` |
| `tracking task[:] mt#N`                | `Tracking task: mt#NNNN`            |
| `tracking: mt#N` (colon required)      | `Tracking: mt#NNNN`                 |
| `bridge … until mt#N`                  | `bridge until mt#NNNN ships`        |
| `superseded/subsumed/replaced by mt#N` | `Superseded by mt#NNNN`             |

**Conditional** — `until` / `once` / `when mt#N ships|lands|completes|merges|is done`. These
require a **retirement anchor** (`retire`, `budget`, `bridge`, `interim`, `temporary`,
`stopgap`, `workaround`, `holds`, `obsolete`, `delete this`, `this memory`, …) on the **same
line**, within 140 characters either side of the match.

The anchor is checked on **both** sides because the canonical phrasings put it on different
ones: _"bridge until mt#X ships"_ before, _"Once mt#X ships, delete this"_ after. It is bounded
to the line so a stray anchor in a neighbouring bullet cannot vouch for an unrelated clause.

**The line bound has a known cost, accepted deliberately.** A clause hard-wrapped away from its
anchor does not fire:

```
This entry is a bridge, and it
remains in force until mt#NNNN lands.     <- no anchor on this line -> silent
```

Widening across lines would re-admit the shape where a neighbouring bullet
supplies the anchor:

```
- This entry is a bridge for something else entirely.
- Subtask E: push transport, scheduled for when mt#NNNN lands
```

Both directions are pinned by tests (`anchor scanning is line-bounded`), so a future widening
has to change a test rather than silently move the trade-off. The asymmetry that makes this the
right default: a miss costs one un-annotated memory, while a false positive costs a banner on a
current memory, on a surface read dozens of times a session. Only the conditional family
consults the anchor — self-anchoring forms like `Tracking task: mt#N` are unaffected by line
position.

A **bare `mt#NNNN` mention never fires.** Memories cite tasks constantly for ordinary
cross-reference, and 500+ tasks reached DONE in a 22-day window — a general task-id
match would flag most of the corpus.

### Why the anchor requirement exists

It was measured, not designed in. Treating the conditional forms as
self-anchoring fires on **194 of 1206** live memories (16.09%). Spot-checking the output
found a task-cluster memory flagged because a subtask bullet read:

> `**mt#NNNN** — Subtask E: push transport (polling v0 → SSE migration when mt#NNNN lands)`

That sentence schedules other work. It says nothing about whether the memory containing it is
still true — and no amount of care reading the pattern list would have surfaced that, because
the grammar is identical to the genuine form.

With the anchor requirement: **131 of 1206 (10.86%)**, and the task-cluster memories stop
firing.

### The quotation prefilter, and the second defect it closed

The anchor requirement fixed the first precision defect and left a second one it could not see: a
clause the record **quotes** rather than declares. The grammar is identical, so — exactly as with
the task-cluster case above — no reading of the pattern list could surface it. Two live shapes:

| Record shape  | Matched text                       | Context                                                                            |
| ------------- | ---------------------------------- | ---------------------------------------------------------------------------------- |
| **Prose**     | `retire when mt#NNNN ships`        | a **prose quotation** of a DIFFERENT memory's budget, inside an incident narrative |
| **Code span** | `` `Retire when mt#NNNN ships.` `` | a **code span** — the record's own documented discrimination-control fixture       |

So the text scan now matches the **residual** after ADR-024 Rung 1 elision
(`packages/domain/src/text/prose-elision.ts`): markdown code spans / fenced blocks / blockquote
lines, then prose-quoted spans. Both halves are load-bearing — the prose quotation survives markdown
elision untouched, and the code span needs it.

Measured over the live corpus (1343 memories), comparing the text path with and
without the prefilter: **10 records stop producing a ref, 0 gain one.** All 10 were producing a
_stale_ banner, and the three `Temporary mechanism budget` records keep their genuine clause
while losing only the backticked `tracking task: mt#NNNN` **example** — which is what a
one-sided fix would destroy.

**The corpus-wide fire rate does not move (149 of 1343, 11.09%), and that is not the fix failing.**
The write path derives `associations.tracksTask` from the same extractor, and
`extractTrackingTaskRefs` checks the association FIRST — so all 10 records already carry a minted
association and keep rendering stale from it. The prefilter stops NEW false associations at the
source; repairing the already-minted ones is not handled yet.

**Known false negative, accepted deliberately.** ADR-024's half (b) is _"prose-quoted spans **and
explicit discussion-framing**"_, and only the first ships. A record quoting its OWN budget —
_`("retires when mt#NNNN and mt#NNNN land …")`_ — is elided too, because nothing yet
distinguishes whose clause is being quoted. Two of the ten are this shape. The
trade is a record that goes un-annotated against records that were being annotated wrongly; if
self-quotation proves commoner than 2-in-10, that is the evidence for building the framing half,
not for widening the patterns.

### Why it does not reuse `bridge-memory-retirement.ts`'s patterns

`.minsky/hooks/bridge-memory-retirement.ts` solves what looks like the same problem
and its `isBridgeCandidate()` is deliberately **loose** — the bare word "bridge" anywhere, or
any mention of the task id. Copying it here would be wrong, because the two run in opposite
directions with opposite error budgets:

|                            | Direction       | Runs                | Optimizes for | A false positive costs                      |
| -------------------------- | --------------- | ------------------- | ------------- | ------------------------------------------- |
| `bridge-memory-retirement` | task → memories | once, at DONE       | **recall**    | one line a human skims                      |
| this module                | memory → tasks  | every search result | **precision** | a banner on a current memory, every session |

## The three-way verdict

`computeStaleness` returns one of three outcomes, and the distinction is load-bearing:

| Outcome      | Meaning                                      | Renders? |
| ------------ | -------------------------------------------- | -------- |
| `stale`      | ≥1 tracking task is DONE or CLOSED           | **yes**  |
| `current`    | every tracking task resolved, none completed | no       |
| `unresolved` | ≥1 tracking task could not be resolved       | no       |

`unresolved` exists so that _"we could not answer"_ never collapses into _"we answered,
nothing is stale"_ — the same discipline `packages/domain/src/tasks/spec-freshness.ts` adopted
with `checked: false`. A check that could not run must not read as a check that passed.

Both `current` and `unresolved` render **nothing**. That is the silence contract: a detector
that emits on every result trains readers to skip it. `unresolved` stays distinguishable in the
structured field for anyone who asks; it just does not shout.

A record declaring no retirement clause at all gets **no `staleness` field**, which is the
common case: measured over 1,339 live records, **333 (24.9%)**
declare something any trigger can key on — an association, a retirement clause, or a task-state
assertion — and **75.1%** declare nothing and cost no lookup.

## Trigger 3 — task-state assertions

Triggers 1 and 2 both detect a memory declaring **its own** expiry. The most common thing a
long-lived family root actually contains is neither: a statement about **another task's** state.
Lineage sections are made of them, and they rot silently — the sentence was true when written and
nothing re-derives it.

The failure this targets: a task-planning pass fetches a family root by id, carries its
description of a surface as _"still blind"_ into a spec as current fact, when the analyzer for it
had shipped twelve days earlier. Neither of the other triggers can see that.

### The pattern set is one form, and the reason is checkability

Measured over the live corpus (1,339 records):

| Candidate form                              | Records    | Shipped? |
| ------------------------------------------- | ---------- | -------- |
| `mt#N (STATUS)` — parenthetical             | 120 (9.0%) | **yes**  |
| `mt#N is/was still\|now\|scoped\|already …` | 53 (4.0%)  | no       |
| `mt#N remains …`                            | 9 (0.7%)   | no       |

The split is **not** by frequency. The parenthetical names a status TOKEN, so the claim can be
compared against the task record and a mismatch is a fact. _"mt#NNNN is still blind"_ names no
status; deciding whether it is now false means reading what "blind" meant, which is a judgment no
comparison can make. Shipping only the checkable form keeps this trigger's precision a property of
the mechanism rather than of a heuristic needing calibration.

The closing paren is deliberately **not** required, because the corpus routinely qualifies the
status inside the same parenthetical — `mt#NNNN (DONE 2026-08-14, PR #NNNN)`,
`mt#NNNN (PLANNING, stalled ~83 days)`. Anchoring on `)` would miss both, and an annotated status
is if anything more likely to be stale than a bare one.

### What it is worth

Of **174** claims across those 120 records: **121 accurate, 53 (30.5%) now wrong**, of which
**47** assert a non-terminal status for a task that has since reached DONE or CLOSED. Zero refs
failed to resolve. Roughly a third of the explicit status claims in this corpus are false.

### Two deliberate non-behaviors

1. **It never touches `extractTrackingTaskRefs`.** That function has a second consumer:
   `memory.create` derives `associations.tracksTask` from it, and the read path then
   takes the association fast path without re-scanning text — so a false match there is minted
   once into structured data and is immune to every later fix (re-deriving already-minted
   associations is not handled yet). Trigger 3 is a sibling of
   trigger 2's `annotateMeasurementDecay`: read-path only, so its worst case is a transient
   advisory a reader dismisses.
2. **Promotion to `stale` requires the terminal subset.** A lineage bullet reading `mt#NNNN (TODO)`
   when that task is now IN-PROGRESS is dated and says nothing about whether the record's prescription
   holds; promoting on it would flag a third of the corpus's family roots as obsolete. So
   promotion needs a drifted assertion whose task went terminal — 47 of the 53, nearly all the
   signal without the tail carrying almost none. Non-promoting drift is recorded in
   `taskStateDrift` and renders nothing, preserving `note`'s "present only when stale" invariant.

Trigger 3's refs union into trigger 1's existing lookup, so it adds **no** query.

**Quotation prefilter: WIRED.** All three triggers now match on the ADR-024 Rung 1
residual — but triggers 2 and 3 take it DIFFERENTLY, and the difference is measured rather than
stylistic.

**Trigger 3 composes it directly.** `PARENTHETICAL_STATUS` is not backtick-dependent, so elision
removes a claim only when the claim itself is quoted. Measured over 1354 memories: 194 carry an
assertion and exactly **4 lose one**, all four genuine false positives —

| What it was quoting                                                          |
| ---------------------------------------------------------------------------- |
| a **superseded version of its own bullet** ("this bullet previously read …") |
| a **guard's stdout**, inside its code fence                                  |
| **another spec's stale claim, quoted in order to correct it**                |
| a `>` **blockquote** listing filed tune tasks                                |

The third is the sharpest: the sentence exists to say the claim was wrong, and the un-elided
detector flags the record for containing the claim it was correcting.

**Trigger 2 takes it as a SPLIT — gate on elided, cited subjects from raw.** Its
`CITED_PATH_PATTERN` and `CITED_TABLE_PATTERN` require literal backticks, because a cited subject
is backticked precisely BECAUSE it is a symbol. Measured: whole-haystack elision fixes the gate on
**1** record (one that quotes its own `## MEASURED <date>` heading) and strips the cited
subsystems from **55** of the 60 measurement-carrying records. Since `subsystems` feeds the
intervening-change lookup, that is the input the verdict is computed from, not decoration — naive
composition fails trigger 2's own originating-incident replay test (a measured-numbers record against the later task that invalidated them). Same-length
elision filler (`ELISION_FILL`) is what makes reading raw at an elided offset legal.

**Trigger 3 has a reported rate.** `scripts/verify-memory-staleness.ts` imports trigger 3's
extractor from the `packages/domain/src/memory` barrel; the script's third section reports 194
carrying an assertion, 75 drifted, 63 firing (4.65%).

**`unresolved` also emits a structured warning.** A memory naming a task id the task graph
cannot account for is worth knowing about even though it must never block or annotate the
search, so `annotateStaleness` logs the memory id and the unresolved ids together. The decision
of what to warn about is a pure function (`collectUnresolvedRefs`) rather than an inline
condition, so it can be tested directly — `tests/setup.ts` silences winston's Console under the
in-process harness, which would make an "assert the log line appeared" test assert nothing. A
`stale` verdict with an unresolved sibling does **not** warn: it resolved what it needed to, and
the annotation already fired.

## Response shape

`MemorySearchResult` gains an optional `staleness`:

```ts
{
  record: MemoryRecord,
  score: number,
  staleness?: {
    outcome: "stale" | "current" | "unresolved",
    source: "associations" | "text",
    completedTasks: { taskId: string; status: string }[],
    unresolvedTasks: string[],
    note?: string,   // present only when outcome === "stale"
    measurement?: MeasurementDecay,   // trigger 2
    taskStateDrift?: TaskStateDrift,  // trigger 3
  }
}
```

### Choosing which results to open

By default, MCP `memory_search` returns the full `record` shown above. Leave
`modelView` off when you need every body. For discovery, a client that offers the
option can send `modelView: true`. The order, scores, metadata and warnings stay
intact. The first record stays complete. A later record can have
`contentOmitted: true` in place of `content`. An omitted body differs from an
empty string.

Before relying on an omitted record, call `memory_get` with its `id`. Compare the
returned `id` and `updatedAt` with the search hit. Read the new warnings even
when both fields match. A tracked task can change without an edit to the memory.
If the lookup fails or either field differs, repeat the search without `modelView`
and reassess the current result.

Hits with freshness annotations or tracked tasks retain their bodies. History
requests, degraded searches and unfamiliar response shapes stay complete.
A large first result can exceed 8 KiB on its own.

### `memory_get`'s shape is ADDITIVE

The domain method returns `MemoryReadResult` — `{ record, staleness? }`, the same `staleness`
type with no `score`, because a fetch-by-id has no query to be relevant to.

The **MCP/CLI response deliberately does not adopt that wrapper.** `memory.get` has always
returned the record's fields at the top level, so the command spreads the record and puts
`staleness` alongside:

```ts
// memory.get response — every pre-existing field stays at its existing path
{ id, shortId, type, name, description, content, /* … */, staleness?: { … } }
```

Nothing that consumed `memory.get` before sees a shape change, and the key is **absent
entirely** — not `null` — for a record declaring no retirement relationship, matching
`MemorySearchResult`'s optional-not-`"current"` convention. When probing for it, test
`has("staleness")` rather than reading the value: a `jq '{staleness}'` projection over a
record that lacks the key prints `null`, which is indistinguishable from a present-and-null
field.

Computed per response and **never persisted** — the stored record is untouched, so the verdict
itself cannot go stale.

## Where it is wired

| Site                                                 | Role                                                                 |
| ---------------------------------------------------- | -------------------------------------------------------------------- |
| `packages/domain/src/memory/staleness.ts`            | pure detection core (no I/O)                                         |
| `packages/domain/src/memory/task-status-lookup.ts`   | batched status query — the only piece touching a DB                  |
| `packages/domain/src/memory/task-state-assertion.ts` | trigger 3's pure detection core                                      |
| `MemoryService.search()`                             | annotation pass; unions refs across the page, one lookup per search  |
| `MemoryService.getWithStaleness()`                   | the fetch-by-id surface; same pass, one-element list                 |
| `src/adapters/shared/commands/memory/index.ts`       | injects the production lookup; spreads `staleness` into `memory.get` |
| `.minsky/hooks/memory-search.ts`                     | **carries the note into injected agent context**                     |

That last row is the one that makes the feature real. The injector's parser rebuilds each
result field-by-field, so a new response field is dropped unless explicitly carried — server-side
detection alone would have shipped a feature that runs, passes its tests, and produces nothing
(`work-completion.mdc §Invocation path`). The note renders **above** the description, because
budget truncation cuts from the end and would otherwise drop the warning on exactly the long
records most likely to have gone stale.

## Consumers that deliberately do NOT render it

- **Cockpit memory widgets** (`src/cockpit/web/widgets/MemorySearch.tsx`, `MemoryDetail.tsx`,
  `src/cockpit/widgets/memories-*.ts`) — unaffected; the field is optional and additive. Not
  rendered in v1: the annotation is written for an agent about to apply a prescription, and
  surfacing it in the browsing UI is its own design question. A natural follow-on, not a gap.
- **`src/mcp/middleware/memory-enrichment.ts`** — the middleware spike, opt-in and default-off.
  Unaffected.

## Verifying it

```
bun scripts/verify-memory-staleness.ts            # fire-rate summary
bun scripts/verify-memory-staleness.ts --verbose  # list each firing record
bun scripts/verify-memory-staleness.ts --json     # structured output
```

Skips cleanly (exit 0) with no SQL-capable persistence configured. Fails above a **25%**
fire-rate ceiling — a detector that fires on most results is noise regardless of per-case
correctness. Re-run it after any pattern change; the ceiling is the regression guard, and the
`--verbose` list is how a suspected false positive gets found.

## Not covered

- **Dated-measurement staleness** — covered by trigger 2. See
  [Trigger 2 — measurement decay](#trigger-2--measurement-decay) below.
- **Figure-level attribution.** v1 annotates the RECORD. A record whose turn-table numbers were
  invalidated by a later task while its blob numbers were untouched is the counter-example, so
  decaying the whole record would have been as wrong as decaying none of it. Attributing decay
  to individual figures needs a per-claim provenance the schema does not carry — a stated
  narrowing, not an oversight.
- **Cross-project task references.** `mt#NNNN` only.
- **Auto-retirement.** This annotates; it never deletes, edits, or supersedes. The write-side
  counterpart is `.minsky/hooks/bridge-memory-retirement.ts`, which prompts at
  task-DONE time; offline bulk consolidation is memory Phase 2.

## Trigger 2 — measurement decay

Trigger 1 keys on a clause the author WROTE. Trigger 2 keys on what they could not have
written, because they could not know which future task would invalidate their numbers: a
**dated measurement** whose cited subsystem has changed since it was taken.

`packages/domain/src/memory/measurement-decay.ts`. A record needs all three to fire:

1. **A measurement-bound date** — `measured 2026-07-30`, `Baseline 2026-05-12`,
   `the 2026-06-30 measurement`. NOT `as of <date>` or `verified <date>`: those match session
   boundaries and status checks, and the loose first cut was dominated by `handoff_*` records
   because every handoff carries a "Statuses verified in-turn at …" line.
2. **A figure with a magnitude unit** — `%`, `MB`, `rows`, `updates`, optionally with an SI
   prefix (`14.2 M updates`). A bare integer is a task id or a year; neither decays.
3. **Something that landed on a cited subsystem since** — a completed task whose spec cites one
   of the memory's own backticked paths or table names.

Age alone is never staleness. A ten-month-old measurement of something nobody has touched is
still accurate, and stays silent.

### Two bounds, both added because the live run demanded them

**A 5-day age floor.** Grounded in observed cadence per `decision-defaults.mdc §Thresholds`:
that is this project's budget window, and roughly 23 tasks complete per day here, so below it
"something touched that subsystem" carries no information.

**A specificity requirement on non-path subsystem tokens** (14 chars). `task_specs` appears in
a large share of specs; matching on it means the subsystem is not what selected the tasks.

Without them a live run fires on **38 of 39** candidates — including a baseline
recorded ONE DAY before the run — with the same few task ids recurring as "intervening" across
unrelated memories. With them: **27 of 37, 2.22% of the corpus.** A 54-day-old measurement still
fires; day-old baselines do not.

### The known weakness, stated plainly

The intervening-task signal rests on `tasks.updatedAt`, which the schema bumps on **any** row
mutation rather than on completion. A task finished in June but reparented last week satisfies
`updatedAt >= since` for a measurement taken in August. The two bounds above limit how wrong
that can look; they do not fix it. A real fix needs a completion timestamp the `tasks` table
does not carry. `task_specs.updated_at` has the same defect.

### Reading the annotation

A measurement-decay verdict is `stale` with EMPTY tracking-task fields. It
can also **promote** a trigger-1 `current` verdict: an open tracking task says nothing about
whether the record's numbers still hold. When both fire, both notes render.

### Handoffs are not excluded by genre

`handoff_*` records are ~44% of firings. Not filtered out in v1, deliberately: a handoff whose
figures describe a changed subsystem is arguably a TRUE positive, and the only argument against
annotating it is that a handoff is self-evidently historical. That is a usefulness judgment, to
be made on measured data rather than pre-empted — `scripts/verify-memory-staleness.ts` reports
the handoff share separately so the revisit has evidence. Read
`RFC: Conversation succession — handoffs as first-class substrate entities` first if handoffs
gain their own lifecycle.

## See also

- ADR-012 — the `associations` design this extends
- `.minsky/hooks/bridge-memory-retirement.ts` — the write-side half
- `spec-freshness.ts` — the sibling drift check this borrows its three-valued contract from
- The same detection shape is applied to task specs.

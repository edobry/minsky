# `warn-unwired-task-relationship`

A task spec states a relationship to another task in prose — _"hard prerequisite for mt#NNNN"_,
_"feeds mt#NNNN"_, _"is part of mt#NNNN"_ — and the matching structural edge is never wired.

Family root: the imprecise-structure-encoding memory. Record-only.

## The failure is a confident wrong answer, not silence

This is the part worth internalising, because it decides both the priority and the seam.

The obvious reading of an unwired edge is that the graph stays _quiet_ about a relationship — the
related task simply never surfaces as next-work. That reading is wrong, and it understates the cost
by a lot. Two shipped consumers derive their answers from graph edges alone:

- **`tasks_orchestrate`** computes `blockedBy` purely from `listDependencies`
  (`src/adapters/shared/commands/tasks/orchestrate-command.ts:96-114`). A child with no edges is
  therefore reported as `ready: true, blockedBy: []`.
- **`tasks_available`** scores readiness as
  `totalDeps === 0 ? 1.0 : completedDeps / totalDeps`
  (`packages/domain/src/tasks/task-routing-service.ts:130`), so a task with no edges ties at a
  perfect 1.0 with one whose dependencies have all completed.

So an unwired prerequisite does not produce a gap. It produces a **positive assertion that blocked
work is dispatchable**, from the primitive whose entire job is to answer that question.

A measured instance: an umbrella task was filed with four children, the dependency ordering was
written in prose in three separate places, and `tasks_deps_add` was never called.
`tasks_orchestrate` on the umbrella reported:

```
2 of 2 subtask(s) ready for dispatch
  mt#NNNN  ready: true,  blockedBy: []
  mt#NNNN  ready: true,  blockedBy: []
```

Both were blocked. After wiring four edges the same call returned `0 of 2`.

**The agent this targets is the one following the correct procedure** — consulting the graph rather
than reading specs — and the cost rises precisely as orchestration is trusted more. An unattended
supervisor walking a task DAG is the direction that makes it expensive, and it depends on this
guard.

## Why a guard, after four recurrences of discipline

The failure recurred four times over 84 days under a memory-tier fix. The memory's access log shows
it was read about fifteen minutes before the children of one occurrence were filed — the memory tier
had its chance inside the same quarter-hour and the class recurred anyway. Whether it rendered into
the filing agent's context cannot be established from an access timestamp, so treat that as
suggestive rather than proven; the argument does not depend on it. Four recurrences of a
memory-tier fix is the argument.

## Mechanism

### Seam

PreToolUse on the whole spec-authoring seam:
`tasks_create | tasks_spec_patch | tasks_edit | tasks_spec_search_replace` — the same four tools
`claim-provenance-scan` covers, and for the same reason: some occurrences are four `tasks_create`
calls, but others write the prose into an **existing** spec, which cannot go through create.

The spec body is resolved through `readAuthoredSpecText`, so a `tasks_edit --spec-file`
write is scanned rather than silently missed.

### The two halves are asymmetric on purpose

Following `evidence-provenance-table.ts`'s framing:

| Half                                  | A miss here is                                                                 | So it is               |
| ------------------------------------- | ------------------------------------------------------------------------------ | ---------------------- |
| **Recognizing** an assertion in prose | a false NEGATIVE — an unwired edge goes unflagged, which is today's status quo | narrow, deliberately   |
| **Discharging** it                    | a false POSITIVE at an author who wired the edge correctly                     | exact, never heuristic |

Because the discharge half is exact at every seam, **precision is bounded by the recognition half
alone.** That is what keeps this guard off ADR-024's ladder: there is no paraphrase axis on the
discharge side to climb it for.

### Recognition (ADR-024 Rung 1)

`elideQuotedAndCodeContexts` blanks fenced blocks, inline code spans, blockquotes and
double-quoted prose with same-length whitespace, so offsets survive and a spec _discussing_ a
relationship — a gate report, a quoted incident narrative, this page — does not read as asserting
one.

On the residual, a phrase and a task id pair when they sit within `ASSERTION_WINDOW_CHARS` (80) of
each other, in **either** direction. Both directions are real: one occurrence's text is
`(mt#NNNN, hard prerequisite for SC2)` with the id first, while the family memory's worked example
is `mt#NNNN feeds mt#NNNN` with one on each side. A single-direction window would miss the
incident that motivated the guard.

**The phrase set is sampled from real specs, never invented.** Every entry in
`RELATIONSHIP_PHRASES` appears verbatim in the family memory or its recurrence entries. A guessed
vocabulary has high recall against text nobody writes and none against the text that produced the
incident.

Two suppressions beyond elision, both bounded:

- **Leading negation** — `NEGATION_LEAD_RE`. Adapted from
  `operator-deferral-detector.ts`'s `NEGATION_LEAD_PATTERN` rather than imported: that constant
  deliberately omits a bare `no`/`not`, which is right for its subject matter and wrong here. A spec
  can contain _"**No dependency edge to mt#NNNN**"_ — a deliberate non-edge stated as a bare
  determiner, and exactly the case that must not fire.
- **Negating complement** — `NEGATING_COMPLEMENT_RE`, the direction a lookback cannot see
  (_"waits on nothing in mt#N"_). The same blind spot exists in `ask-routing-deferral-detector.ts`,
  whose own constant is module-private and tuned to that detector's verbs, so this one is
  re-derived rather than imported.

A spec naming **its own** id in a relationship phrase is describing itself; there is no self-edge to
wire, so it is excluded.

### Discharge

| Seam                 | Source of truth                                                                                            | Cost                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `tasks_create`       | the call's own `dependsOn` (string or array) and `parent`                                                  | none — the task does not exist yet, so the payload IS the complete edge set |
| the three edit seams | one query against `task_relationships` for `from_task_id`, which carries both axes discriminated by `type` | one indexed lookup behind `GRAPH_READ_TIMEOUT_MS`                           |

**A graph-read failure is `skipped`, never `clean`.** An unreachable database that returned "no
edges" would make every assertion look unwired — an outage would render as a burst of confident
false positives at exactly the moment nobody can check them.

The graph is only consulted when the spec actually states a relationship; a spec with no assertion
returns before any IO. That is why the guard's 12s budget dominates its dispatcher entry's derived
sum while costing nothing on the common path.

### The axis matters, and the advisory says which

The family memory's two axes are orthogonal, and conflating them is one of its recorded failure
modes:

- **dependency** (data-flow / blocking) — "do A before B". `tasks_deps_add`.
- **parent/child** (decomposition) — "B is one component of A". `parent:` at create, or
  `tasks_reparent`.

A phrase is tagged with the axis it implies, and discharged only by the matching edge — except
`unclear` (`follow-up to mt#N`), which is discharged by **either**. The guard cannot tell which axis
that author meant, so demanding the one it guessed would fire at someone who wired the other, which
is exactly what the family memory asks to avoid.

## Posture

Record-only (`recorderEffect()` alone, `denyCapable: false`, `tuningOwnership: "advisory"`),
calibration log `unwired-task-relationship`.

`INJECTION_ENABLED` is `false`, and `buildAdvisory` is wired to that flag rather than left
unreferenced — so the copy is exercised by tests and cannot rot into the
"present, tested, green, and inert" shape.

### The recognition half is measured, not assumed

`scripts/replay-unwired-task-relationship.ts` ran the recognizer over the **whole existing spec
corpus** — 4,477 specs:

|                   |                                                 |
| ----------------- | ----------------------------------------------- |
| specs scanned     | 4,477                                           |
| specs with a fire | 1,032 (**23.1%**)                               |
| assertions found  | 1,335                                           |
| by axis           | dependency 996 · decomposition 273 · unclear 66 |

Eighteen fires were hand-classified. **Six were correct at first measurement.** The twelve that were
not split into four named classes, none of which a wider phrase list would fix:

- **The phrase's object is not a task (6).** _"`asks_create`-over-MCP depends on minsky-mcp being
  up"_, _"already shipped part of item 1"_, _"silent on what may depend on it"_. The nearest id is
  in the window but is not what the phrase governs. Not handled yet.
- **The direction is reversed (4).** _"mt#NNNN depends on this task"_, _"Blocks full end-to-end
  operation … (mt#NNNN)"_. A real relationship stated from the other end, so the advisory named the
  inverse edge — worse than silence, because a followed instruction leaves the graph asserting the
  opposite of the truth. **Fixed — see §Direction below. All four now resolve correctly, taking the
  sample to 10/18.**
- **The subject is not this task (1).** A spec says _"mt#NNNN … child of mt#NNNN, not this task"_ —
  an assertion about two OTHER tasks. Not handled yet.
- **A negation form the matcher misses (1).** _"premise-independent of mt#NNNN rather than gated on
  it"_ — `rather than` is not in `NEGATION_LEAD_RE`. Not handled yet.

**Verdict: 10/18 is still below ADR-024 sign-off (b)'s 0-known-false-positive bar, so injection
stays off.** Precedent: `claim-provenance-scan` is recorder-only on a measured ~6%. Injecting at
this precision is a known failure mode, and it would fire hardest at the most careful authors — the
remaining misses sit in specs whose prose is _discussing_ the task graph carefully.

**What graduation still requires, and why it is not "more phrases".** The dominant remaining class —
object-is-not-a-task — is a failure of having no model of what a phrase GOVERNS. Proximity is a
stand-in for grammatical government, and that is where the stand-in breaks. Widening the phrase list
raises recall against the same broken pairing and makes precision worse. That is a mechanism
question in ADR-024's sense, not something to patch here.

### Direction: an inverse phrase demands the inverse edge

The class-not-instance scan found **six** members across both axes, because English relationship
phrases come in inverse pairs and a matcher that records only the AXIS cannot tell them apart:

| relation                    | phrases                                                | required edge, id as object |
| --------------------------- | ------------------------------------------------------ | --------------------------- |
| `subject-depends-on-object` | depends on, blocked by, gated on, waits on, fed by     | this → other                |
| `object-depends-on-subject` | prerequisite for, hard prerequisite for, blocks, feeds | **other → this**            |
| `subject-child-of-object`   | part of, child of, subtask of                          | this is the child           |
| `object-child-of-subject`   | parent of, umbrella for                                | **other is the child**      |

`parent` edges are stored child→parent, so a task that IS a parent has no outgoing `parent` row at
all: a query on `from_task_id = <this>` only could never discharge _"parent of mt#N"_ no matter how
correctly the child had been reparented. The read fetches both directions in one query, and
`isDischarged` switches on the resolved edge rather than the axis.

**Position resolves subject from object.** An id BEFORE the phrase is its subject; one after is its
object. That flip is why a sentence like _"(mt#NNNN, hard prerequisite for SC2)"_ resolves
FORWARD, which is what its author meant, while _"this is a hard prerequisite for mt#N"_ resolves
inverse. Same phrase, opposite verdicts, decided only by where the id sits.

**A create seam cannot decide an inverse assertion at all**, and that is tracked separately from
"the edge is absent". `dependsOn` / `parent` on a `tasks_create` describe the task being created, so
no author could ever declare that another task depends on it. `DeclaredEdges.inverseKnown` carries
the distinction, `isAdjudicable` drops those assertions before the discharge test, and the
calibration record counts them in `undecidable` — because a clean verdict reached by dropping every
assertion is a different fact from one reached by finding every edge.

Verified live against the real graph, both directions of the case:

```
tasks_spec_patch on mt#NNNN, "this task is the parent of mt#NNNN"   (the named task IS its child)
  -> clean    "every assertion has a matching edge"
tasks_spec_patch on mt#NNNN, "this task is the parent of mt#NNNN"   (the named task is not a child)
  -> matched  ["other-child-of-this:mt#NNNN"]
```

Attention cost is **measured at 958 chars** via `renderProbe`, with all three rendered dimensions
saturated at once — the capped list, the overflow suffix, and one remedy line per axis present. It
is a proved ceiling rather than a sample because every dimension is bounded, and the module's own
test asserts `renderWorstCase().length` against the registration's declared `attentionCost`, so the
two cannot drift the way a hand-maintained comment can (`turn-end-unwalked-task-scan`'s comment
claimed 470 against an actual 519).

## Override

`MINSKY_HOOK_OVERRIDE=warn-unwired-task-relationship`.

**No bespoke `MINSKY_SKIP_*` var, deliberately.** ADR-028 D3's consolidation to one override
variable is operator-confirmed, with the migration of existing names still in progress; the
`operator-override` population has gone 34 → 99 since D3 was accepted. The module contains no
override check at all — `dispatcher.ts:1062` calls `checkOverride(reg.name, …)` for every registered
guard before invoking it. A new `HOOK_ONLY_ENV_VARS` entry is therefore not needed.

## What this guard does NOT do

- **Auto-wire the edge.** Warn only — the author picks the axis and the direction. Guessing would
  reintroduce the axis confusion the advisory exists to prevent.
- **Deny.** Never, on any path.
- **Make the task graph well-formed in general.** The draft RFC _backlog prioritization_
  (Notion `3ae937f0`) measured 407 of 725 open tasks with no edge in either direction,
  and records that the graph-reorganization track was CLOSED rather than completed. This guard
  targets the far narrower subset where the author has already NAMED the relationship — which is
  where the edge is most likely to be correct.
- **Catch a write that never reaches a PreToolUse guard.** A spec written through the CLI reaches
  the DB via a subprocess; that hole is not handled yet.

## Cross-references

The imprecise-structure-encoding family memory · `.minsky/hooks/claim-provenance-scan.ts` (same
seam, same shape) ·
`docs/architecture/adr-024-detection-mechanism-ladder-for-guidance-hooks.md` (Rung 1 and the
calibration-first posture) · `docs/architecture/adr-028-guard-hook-dispatcher-consolidation.md` D3
(the override) · `docs/architecture/adr-042-gate-battery-enforcement-shape.md` (why the write seam) ·
the unattended DAG supervisor (depends on this guard).

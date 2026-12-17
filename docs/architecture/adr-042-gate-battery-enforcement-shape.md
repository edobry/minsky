# ADR-042: Which `/plan-task` gate criteria get a mechanical backstop, and where each one fires

**The call: a gate criterion earns a mechanical backstop only when discharging it leaves a STRUCTURED trace — an artifact the checker can read or a tool call it can join against — and each backstop fires at the seam where that trace first exists, which for most of the battery is NOT the READY transition.**

## Status

**Proposed** — 2026-08-16. Ratification is pending rather than assumed, and is
routed to the principal as ask#10650.

**Proposed is a merge-able state in this corpus**, so the children that have shipped against this
ADR are not evidence it was accepted — ADR-041 states the same for itself, and ADR-037 and ADR-040
are also on main in it. Acceptance is a separate operator step on the merged document, recorded in
this line when it happens.

**What acceptance is waiting on.** `documentation-taxonomy.mdc` makes an Accepted ADR
**immutable** — later changes require a new superseding ADR rather than an edit — and this one is
still absorbing row corrections. Ratifying now would force a superseding ADR for edits that are
currently one-liners. The natural trigger to revisit is its last two rows landing (the gate (p) ADR
nominator and the gate (n) integration heuristic) and the amendment rate falling.

## Context

`/plan-task` carries fifteen gate criteria. The skill's own gate (n) states the enforcement
position plainly: _"gate (n) is exactly as strong as the `/plan-task` process that runs it."_
The proposal to mechanize gates (h), (n) and (p) filed three children, one per gate (the
enumeration-scope check, the integration heuristic and the ADR nominator). Each of those children
would otherwise answer the same two questions independently: _is this gate mechanizable at all?_
and _at which lifecycle event?_ Answered three times, they drift; a battery of fifteen prose gates
acquires fifteen bespoke enforcement shapes. This ADR answers both once.

### Two premises the battery's own text carries, both corrected here

**"No gate in this battery is mechanically enforced today"** (gate (n), verbatim) is over-stated, and the
conclusion drawn from it is not right:

- **`validate-task-spec.ts` already DENIES** at `mcp__minsky__tasks_create` when a spec over 100
  characters lacks `## Success Criteria` or `## Acceptance Tests` — two of gate (a)'s five required
  sections, enforced at `error` tier, today.
- **Three of the four `tasks_create` guards are gate-(g)-shaped**: `require-duplicate-check-record`
  (the spec must carry a `Duplicate check:` line), `duplicate-check-search-provenance` (a claimed
  search must appear in the session's tool calls), and `duplicate-signature-scan`.

So the honest statement is not "nothing is enforced" but **"the battery is partially enforced at a
seam that is not its own."** Everything shipped fires at `tasks_create`. Nothing fires at the READY
transition the battery actually gates.

**The policy-coverage detector is not the vehicle.** Its corpus loader
(`packages/domain/src/detectors/policy-coverage/corpus-loader.ts`, since deleted) loaded five
sources — the task spec, `CLAUDE.md`, `.claude/rules/*` + `.minsky/rules/*`, memories, and
`.minsky/policy/*`. The skills tree, where these gates live, is in none of them; and per ADR-008
§Router the detector answers a different question entirely (does policy name an action's category
AND its authority). It was measured live and dormant (mem#1045) — 6,108 invocations, zero records in
seven days — and an audit measured its decision at 97.7% "covered" across 1,760 records. **This ADR
therefore decides enforcement shape independent of that detector's fate.** The detector's retirement
(ask#8752, answered retire) removes the proposal's named vehicle and changes nothing below.

### The discriminator, and why it is not a preference

A checker that parses the agent's PROSE to decide whether a gate was discharged re-introduces the
paraphrase axis. ADR-024's Context scopes its ladder to exactly that family — `UserPromptSubmit`
hooks "that detect behavioral trigger phrases in the agent's own output" — and names the failure it
ends: _"each miss has historically been answered by adding another regex family (R1 → R5) — an arms
race."_ A checker that reads an ARTIFACT (a heading is present or it is not) or joins against TOOL
CALLS (the search ran or it did not) has no paraphrase axis and is outside that family.

So the per-gate question is not _should we mechanize it?_ but **does discharging it leave a
structured trace?** Gates whose discharge is a judgment — _is this criterion testable? does this ADR
govern? did I enumerate every consumer?_ — are discipline-tier by construction, not by preference,
and no amount of effort moves them.

### The event axis has two inputs, not one

A common restatement of ADR-031 — "a tool-call read belongs at the latest moment available" — is
too wide. ADR-031's constraining fact is about the transcript FILE — _"`Stop` fires EARLIER in
wall-clock than the next `UserPromptSubmit` … The transcript file therefore has strictly more
flush time at prompt-submit than at Stop"_ — and its subject is the eleven-member turn-scanning
detector family, which has no other source for a turn's tool calls. **A guard that fires AT a tool
boundary is handed that tool's input by the harness and never reads the transcript.** Flush time
does not bear on it.

What does bear on it is **where the evidence first exists**, plus a second consideration ADR-031
does not address: **the battery is bypassable.** mem#416 enumerates four paths by which a task
reaches shipped code without `/plan-task` ever running — TODO → IN-PROGRESS directly via
`session_start`, shipping under a different task id, manual `tasks_status_set`, and external
advancement past PLANNING. A backstop on the READY transition fires only if someone sets READY. That
is why a merge-time check ("was this task ever gated at all?") exists separately from the
enumeration-scope check: they ask different questions at different seams.

### One implementation constraint, priced from a live diff

`GUARD_REGISTRY` is split into per-family modules, and the array's own comment records the
organizing principle: _"Each family is the SEAM its guards fire on — the tool boundary, the prompt,
the turn's close — not one tool name."_ Seven families exist: task-create, pr-create,
command-string, delegation, prompt-injection, prompt-scan, turn-end. Adding a guard costs a module,
a test, a `docs/architecture/hooks/<name>.md` page, a family registration, a `hook-observers.mdc`
entry, an `interceptor-catalog.json` entry, and an override var in `environment.ts` — measured from
the changed-file list of a comparable guard-adding change, not estimated. The three proposed
children were specced before the split landed, and none prices this.

**There is no family for the battery's own seam.** `mcp__minsky__tasks_status_set` carries two
STANDALONE hooks (`tasks-status-set-guard.ts`, `check-task-spec-read.ts`) and the dispatcher is not
wired onto that matcher at all. `session_pr_merge`'s six guards are likewise standalone.

## Decision

We will classify every gate criterion by the structured-trace discriminator, and place each
mechanizable one at the seam where its evidence first exists — creating one new guard family for
the battery's own seam, and wiring the dispatcher onto `tasks_status_set` to host it.

### The table

`create` = `mcp__minsky__tasks_create` · `ready` = PreToolUse on `mcp__minsky__tasks_status_set`
where the target status is READY · `pr` = `mcp__minsky__session_pr_create` · `merge` =
`mcp__minsky__session_pr_merge`.

| Gate                         | Discharge leaves                                                    | Class                                                         | Event                                                         | ADR-031                                              |
| ---------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------- |
| (a) spec sections            | the five headings, in the spec                                      | **mechanize**                                                 | `create` — widen `validate-task-spec.ts` from 2 headings to 5 | deviate: artifact read, no transcript                |
| (b) criteria testable        | a judgment                                                          | discipline                                                    | —                                                             | n/a                                                  |
| (c) scope bounded            | In-scope / Out-of-scope lists, in the spec                          | **mechanize**                                                 | `create` — same guard as (a)                                  | deviate: as (a)                                      |
| (d) no blocking questions    | cited task ids + their statuses                                     | **mechanize** (dep half only)                                 | `ready` — statuses at READY are the question                  | deviate: status read, no transcript                  |
| (e) refs fresh               | `path:N` pairs the checker can stat                                 | **mechanize**                                                 | `ready` — refs age between create and READY                   | deviate: filesystem read                             |
| (f) subtasks filed           | a judgment (does this decompose?)                                   | discipline                                                    | —                                                             | n/a                                                  |
| (g) parallel work            | the three probe calls, in the transcript                            | **mechanize**                                                 | `ready` (scope) + `merge` (existence)                         | **match** — transcript join; latest moment available |
| (h) contract propagation     | the sweep call's directory arguments                                | **mechanize**                                                 | `pr` + `merge` — **re-scoped, see below**                     | **match** — as (g), but read mid-turn; see below     |
| (j) premise label            | prose applying a label                                              | discipline — paraphrase axis, ADR-024                         | —                                                             | n/a                                                  |
| (k) third-party verification | four probe calls                                                    | mechanize, **not worth it** — see below                       | —                                                             | n/a                                                  |
| (l) authoritative source     | a judgment trigger; a search on discharge                           | discipline (trigger is judgment)                              | —                                                             | n/a                                                  |
| (m) citation verification    | a judgment trigger; a read on discharge                             | mechanize, **not worth it** — see below                       | —                                                             | n/a                                                  |
| (n) external integration     | new `octokit.rest.*` / outbound host / webhook route, **in a diff** | **mechanize**                                                 | `pr` — **not `ready`; no diff exists at plan time**           | deviate: diff read                                   |
| (o) problem statement        | a causal claim in prose — **plus, on FAILURE, an emitted banner**   | **mechanize (partial)** — the FAILURE verdict only; see below | `asks_create` / `asks_edit`                                   | deviate: transcript join on a read spec              |
| (p) decision record          | in-scope paths ∩ ADR corpus (**one of two corpora** — see below)    | **mechanize** (partial)                                       | `ready`                                                       | deviate: corpus grep                                 |

**Nine** rows get a backstop. Of the six that do not, **four** are discipline-tier by construction
and two are mechanizable but priced out below.

**The `(o)` row is partially mechanized.** Its stated input is _"a causal claim in prose"_, but
this ADR's own discriminator asks whether discharging a gate leaves a structured trace, and the
discharge is ours to shape: `/plan-task` Step 4 EMITS a literal banner (`PROBLEM STATEMENT
FALSIFIED`, defined once as `FALSIFIED_BANNER_TOKEN` in `.minsky/hooks/check-task-spec-read.ts`) at
the moment a gate-(o) FAILURE is recorded. A presence check reads that banner — a literal form with
no similarity metric, so ADR-024's ladder does not govern it.

**The mechanization is deliberately PARTIAL, and the boundary is the point.** Only the FAILURE
verdict is mechanized. Whether a pass discharged gate (o) CORRECTLY remains a judgment no marker
can carry, so the row's original reasoning stands for everything except the one fact the emitter
already knows. Reading the verdict back out of prose instead was measured over 897 active specs and
rejected: a fixed phrase set fires on 94 with roughly one true positive, and 32 of those sit on a
line naming a different task. Every "deviate" is the same deviation and it is the ADR-031
scoping correction above, not a departure from its reasoning: the read is not a transcript read, so
flush time is silent and the seam follows the evidence. The two "match" rows are transcript joins.
Gate (g)'s takes ADR-031's rule as written. **Gate (h)'s cannot, and the reason is worth stating
rather than leaving to whoever next reads the column:** its shipped guard fires at a PreToolUse
boundary MID-TURN, so ADR-031's remedy — move the read to `UserPromptSubmit`, which has strictly
more flush time — is not an available option there. It is the same KIND of read ADR-031 is about,
at the one seam ADR-031's choice does not reach. The reduced flush window is therefore an accepted,
stated property of that row rather than an unnoticed one.

### Why (k) and (m) are mechanizable and still do not ship

Both are joinable — (k) against `gh api` / registry probes, (m) against a read of the cited id — and
the per-module cost above is what decides them:

- **(k)** has a low base rate. A spec naming a NEW third-party dependency is rare, so a module plus
  its six satellite artifacts buys few fires.
- **(m)** has a precision problem, and it is instructive. The gate fires only when a citation
  _drives a structural choice_ — a judgment. A checker joining every cited `mem#N` / `ADR-NNN`
  against a session read would fire on all of them, most of which drive nothing. **The narrower
  check — "the spec cites an id and no read of it appears in the session" — is defensible on its own
  merits and should be filed as its own task if wanted. It is not gate (m)'s backstop**, and calling
  it one would let a partial cover a gate it does not answer.

### Family placement

Every seam named above already hosts a shipped guard, so no event assignment here rests on reading
the vendor hook-lifecycle docs alone — each has a working precedent to check against:
`validate-task-spec.ts` at `create`, `stale-signal-sweep` / `unrendered-result-field-scan` at `pr`,
`tasks-status-set-guard.ts` and `check-task-spec-read.ts` at `ready`, and six guards including
`require-review-before-merge.ts` at `merge`. That is the strongest available evidence that a
PreToolUse guard at each of these matchers receives the tool input it needs — stronger than the
documentation, because it is running.

**What wiring the dispatcher onto `tasks_status_set` actually commits us to** (read from
`dispatcher.ts` rather than assumed, because later work acts on this paragraph):

- **The matcher is the TOOL, not the transition.** Every `tasks_status_set` call would enter the
  dispatcher — PLANNING, IN-PROGRESS, IN-REVIEW, BLOCKED, all of them — and the READY filter has to
  live inside each guard. READY is a small fraction of that traffic, so a `ready` row must
  return early and cheaply on the other transitions. `getGuardsForEvent` returning an empty list
  short-circuits before any context resolution, but a matched-then-discarded guard does not.
- **Guards run sequentially, each behind a dynamic `import()`**, so latency is additive, not
  parallel.
- **A registration's `timeoutMs` is declarative and unenforced.** The dispatch loop never reads it —
  `registry.test.ts` asserts each registration DECLARES one, and nothing bounds a guard by it. A
  `ready` guard that reads a spec and scans a transcript is therefore unbounded from the
  dispatcher's side; bound it yourself.
- **The advisory budget is shared, not per-guard.** `MERGED_CONTEXT_BUDGET_CHARS` (6156) covers
  every guard's `additionalContext` on the event combined; over budget, the lowest-priority
  fragments are dropped and named. `ready` rows compete with each other for it — only
  one (the gate (p) nominator) has a filed task, so this is a constraint on the seam's future rather than a live
  contention.
- **The seam becomes mixed.** `tasks-status-set-guard.ts` and `check-task-spec-read.ts` stay
  standalone unless separately migrated, so they sit outside the dispatcher's first-deny-wins
  ordering and outside the merged context. That is tolerable — it is how `session_pr_merge` already
  works — but it is a property to know, not to discover.

A crashing guard is caught and the loop continues, so none of the above can take the seam down; the
risk is latency and silently-dropped advisories, not failure.

Rows at `create` and `pr` join the existing `registry-task-create-guards.ts` and
`registry-pr-create-guards.ts`. The `ready` rows need a **new `registry-status-set-guards.ts`**,
plus a one-time change adding `dispatch-pretooluse.ts` to `.claude/settings.json`'s
`mcp__minsky__tasks_status_set` matcher block. The `merge` row follows the existing
standalone convention of that seam rather than introducing a family for one guard.

**Who pays for that wiring.** The cost is owned by the gate (p) ADR nominator — the only `ready`
row with a filed task. The enumeration-scope check shipped at `pr` instead (§Sibling
reconciliation), so it never incurs it. The nominator's own `## Scope` defers its trigger surface
to this ADR, so it re-points here automatically; the COST does not re-point automatically, which is
why it is named here explicitly. The nominator has three ways to discharge it and must state which:
pay the wiring, move its own row to a seam that already has a family, or drop the row. **What it
must NOT do is inherit the enumeration-scope check's re-scope as a finding about the READY seam in
general** — the disqualifying measurement is about gate (h)'s trigger reading the SPEC'S PROSE, and
gate (p)'s trigger reads the spec's `## Scope` path list, which is a different artifact with a
different availability at READY. Check it; do not assume it either way.

The other three `ready` rows — (d) dep-status, (e) refs-fresh, and (g)'s scope half — have no filed
task, so they are unaffected either way. All three read task state, the filesystem, or the
transcript rather than the spec's prose, which is the property gate (h) turned out to lack.

### Posture is out of scope, and stays operator-reserved

This ADR decides SHAPE only. It changes no gate's text and decides for no row whether it BLOCKS.
Every new row ships calibration-first per ADR-024's ladder and carries ADR-032's shipped
`tuningOwnership` label — `advisory` for the claim-provenance rows ((d), (e), (g), (h), (n), (p)),
`invariant` for the spec-shape rows ((a), (c)), which is what the existing `validate-task-spec.ts`
already is. ADR-032 (Accepted 2026-08-03, extending ADR-028 §D2/§D4) is the standing reason a
log-only → live flip cannot be justified from outcome data alone: the labeled response signal that
tuning would run on does not exist.

The split in that paragraph is the load-bearing part. A **shape** check reads one artifact and
asks whether a heading is present — it has no join, so it has no way to be wrong about one, which
is why it can ship denying. A **provenance** check joins a claim against a tool call, and a missed
call shape is a false positive fired at an author who did the work
(`evidence-provenance-table.ts` states this asymmetry for its own recognizers). Those two do not
belong at the same posture on day one.

### Amendment (2026-08-25): a row this table did not contain

The table above defines gate (h)'s backstop trigger as _"the sweep call's directory arguments"_ — a
transcript join, shipped as `enumeration-scope-check` — and gate (p)'s as _"in-scope paths ∩ ADR
corpus"_. **Neither is `in-scope paths ∩ the PR's changed files`**, which reads the same ARTIFACT as
(p)'s row and joins it against a different thing: not the ADR corpus, but the diff.

That join answers a question no other mechanism asks. Gate (h) makes an author enumerate a
contract's consumers into the spec's in-scope list; nothing otherwise checks whether the PR TOUCHED
them. So an enumeration can be complete, correct, recorded, and partially executed, with no signal:
a spec can name a doc explicitly, the implementation never touch it, and the omission surface only
when a reviewer re-derives the impact rather than reading the list the author already wrote.

| trigger reads                  | mechanization                                 | seam                                     | ADR-031 posture    |
| ------------------------------ | --------------------------------------------- | ---------------------------------------- | ------------------ |
| in-scope paths ∩ changed files | **mechanized** (`spec-scope-execution-check`) | `pr` — needs a diff, same as (h) and (n) | deviate: diff read |

It fires at `PreToolUse` on `mcp__minsky__session_pr_create` in `registry-pr-create-guards.ts`,
joining the family this ADR's §Sibling reconciliation already established there — zero additional
wiring, per the cost note that section records for the enumeration-scope check. Recorder-only and
`advisory`, per §Posture: it is a claim-provenance row, and its dominant false positive is a
CONDITIONAL enumeration line ("update **if** SC3 adds fields") whose condition did not fire — a
judgment a path comparison cannot make.

**Consequence for the gate (p) nominator** (still the only `ready` row with a filed task). This
ADR gives it three ways to discharge its wiring cost: _"pay the wiring, move its own row to a
seam that already has a family, or drop the row."_ The `spec-scope-execution-check` ships a STRICT
in-scope path extractor (`extractInScopeFiles(spec, { strict: true })`) at the `pr` seam, inside
that family — so the second option is materially cheaper than when this ADR first priced it, and
the parser the nominator needs already exists. It still must state which option it takes.

### Sibling reconciliation

- **Gate (h) enumeration-scope check** — **re-scoped from `ready` to `pr`.** It shipped at
  `PreToolUse` on `mcp__minsky__session_pr_create` (`registry-pr-create-guards.ts`), and this row
  records why, because the discriminator that moved it is this ADR's own.

  The row was written on two premises. The implementation measured both, and the second is what
  moved the row:

  1. **"The sweep's directories are structured arguments" — false, and NOT a reason to move.**
     Across the on-disk transcripts, searching by tool name is `Bash` 27561, `session_grep_search`
     339, `repo_search` 180, `Grep` 21, `git_search` 9, `Glob` 5 — ~98% of it is a shell command
     string. That is handled by parsing the string; it says nothing about the seam.
  2. **"The change type is inferable at READY" — false, and this one IS a reason to move.** At READY
     the spec does not yet name the artifact. The spec of the guard's reference recurrence, as
     surfaced at its own READY transition, contains **zero** `/api/…` routes, **zero** `contract/`
     references, **zero** `-shape.json` and **zero** `docs/` paths; it says "principal-channel" and
     "health" as bare words. A trigger able to fire there would have to key on those bare words —
     prose, with a paraphrase axis, which is the ADR-024 arms race the §Discriminator section above
     exists to stay out of.

  That task is the shipped guard's one reviewer-confirmed recurrence, so a READY-seam version could
  not see the case the row is built on. The enumeration-scope check's acceptance test names that
  standard: _"a check that cannot see it is not this check."_

  **The seam-comparison figures are not a fire-rate contest, and must not be read as one.**
  `bun scripts/replay-enumeration-scope.ts --sweep <transcript-dir> --seam-compare` reports two
  percentages over two different denominators (600 transcripts, 1091 READY
  transitions with 51 (4.7%) where a spec read named a serialized surface; 1161 PR-create calls with
  14 (1.2%) decided). The READY figure is deliberately generous — it counts a path token from **any**
  spec read in the prefix, including specs of unrelated tasks — so it is an upper bound on RECALL
  and is silent on precision. The argument for the move is premise 2, not the ratio.

  Consequence for the wiring: see §Family placement. This row no longer pays for
  `registry-status-set-guards.ts` or the `tasks_status_set` dispatcher wiring.

  **Scope of this finding.** It is about gate (h)'s trigger needing the CHANGE TYPE, which lives in
  the spec's prose at READY. It is not a finding about the READY seam as such, and rows (d), (e) and
  (g) — which read task state, the filesystem, and the transcript — are untouched by it. Gate (p)
  must be checked on its own terms rather than assumed either way.

- **Gate (p) ADR nominator** — **confirmed** as the `ready` row for (p), and **re-priced**: with
  the enumeration-scope check moved to `pr`, the nominator is the only filed `ready` row and
  therefore owns the `registry-status-set-guards.ts` family module and the `tasks_status_set`
  dispatcher wiring. §Family placement states the three ways it may discharge that, and states that
  the enumeration-scope check's re-scope is not by itself a reason for this row to move. Its spec
  already notes pricing an extension of `corpus-loader.ts` before writing a grep; that module has
  since been deleted (§Consequences, Resolution of the detector question), so a standalone corpus
  read is the only option rather than a preference.

  **Scoped correction: the nominator covers ONE of gate (p)'s two corpora, and must say so.**
  Minsky's accepted decision records are split by policy — `documentation-taxonomy.mdc` routes ADRs
  to `docs/architecture/` and RFCs to Notion. This row's trace ("in-scope paths ∩ ADR corpus") is
  therefore a partial read, and a grep cannot be widened to close it: Notion is not on disk. Two
  consequences for whoever builds the nominator. First, its SILENCE is evidence about the ADR corpus
  only, and its output must say which corpus it searched rather than implying "no record governs
  this." Second, this does not change the row's verdict — mechanizing the in-repo half is still
  worth it — but it caps what the backstop can claim, which matters because the gap it cannot see is
  the one that already cost a design collision (a mechanism shipped in Accepted RFC 390937f0's
  Piece C territory while gate (p) ran and passed). The three-pass search covering both corpora
  lives in gate (p)'s prose.

- **Gate (n) integration heuristic** — **re-scoped.** Its mechanism reads a diff and its title
  promises the gap "surfaces at plan time." No diff exists at plan time. It moves to the `pr` seam
  and becomes a merge-lane backstop for a plan-time gate. Its value is unchanged; its claim about
  WHEN is not.
- **Merge-time venue for (g)/(h)** — **confirmed, and distinct from the enumeration-scope check.**
  The enumeration-scope check asks "the sweep ran; did it cover the prescribed directories?" at `pr`
  (originally `ready`; see its bullet above). The merge-time check asks "was this task ever gated at
  all?" at `merge`, which is the only seam that catches mem#416's four bypass paths. Neither
  subsumes the other — and the re-scope widens the gap rather than closing it, since a `pr`-seam
  check is even further from the merge-time question than a `ready`-seam one was.

## Consequences

**Easier.** A fourth detector task inherits a row instead of re-deriving two decisions. The
"nothing is enforced" premise stops propagating — the corrected statement, that the battery is
partially enforced at a seam that is not its own, is now written down with its evidence. And the
four discipline-tier gates stop being read as unbuilt backlog: they are terminal, by a stated
criterion, and the battery's honest ceiling is visible.

**Harder.** The first `ready`-seam guard pays for a new family module and the dispatcher wiring.
That cost lands on the gate (p) nominator (§Family placement). Two more guards accrete on `tasks_create`,
whose family already carries four. And the battery now has backstops at four different seams, so
"where is gate X enforced?" becomes a table lookup rather than one answer.

**A row's seam is a prediction, and it can be wrong.** The table is not settled by being written:
a row moves when its seam's premises are measured false. Gate (n) moved at authoring time and gate
(h) on measurement during implementation, both by this ADR's own discriminator rather than against
it. An implementer who measures a row's premises false should re-scope the row and amend here
rather than build to a seam the evidence does not reach.

**Committed.** Eleven rows are mechanizable and four are not, by a criterion rather than by
appetite; of the eleven, nine get a backstop and two are priced out — that gap between "could be
built" and "is worth building" is the reason the classification is three-way rather than binary,
and a future task proposing (k) or (m) should argue the cost, not the feasibility. A row's event
follows its evidence; posture stays operator-reserved and calibration-first; and any future gate
added to the battery gets classified here before a detector is specced for it.

**Resolution of the detector question.** ask#8752 was answered **retire**: the policy-coverage
detector is deleted. Nothing above changed, which is what this ADR's independence from that answer
was for. One consequence lands on a row: the gate (p) nominator's spec had priced extending
`corpus-loader.ts` before writing its own grep, and that module no longer exists — this ADR's
existing guidance to "prefer a standalone corpus read" is now the only option, not a preference.

## Cross-references

- Related ADRs: ADR-024 (mechanism ladder — scopes the prose-parsing family this avoids), ADR-031
  (lifecycle event — its flush-time reasoning, correctly scoped), ADR-032 (threshold tuning +
  `tuningOwnership`, extending ADR-028 §D2/§D4), ADR-008 §Router (policy-coverage semantics —
  still the record for the policy-first close path; its research question 9 is answered
  RESOLVED-BY-RETIREMENT)
- Source read for the gate-(h) seam amendment: `.minsky/hooks/enumeration-scope-check.ts` (the shipped
  guard — its `ctx.transcriptLines` read is why the (h) row's ADR-031 column stays `match`),
  `.minsky/hooks/registry-pr-create-guards.ts` (its registration),
  `scripts/replay-enumeration-scope.ts --seam-compare` (the seam measurement),
  `docs/architecture/hooks/enumeration-scope-check.md`
- Asks: ask#8752 (policy-coverage mechanism decision — CLOSED 2026-08-16, answered **retire**;
  see §Consequences)
- Memory entries: mem#416 (the battery is bypassable — four paths), mem#1045 (measured the detector
  live and dormant — accurate when written, and the measurement that led to its retirement; its "read tool-call state, not prose" lesson still holds), mem#776 (search the ADR corpus
  before proposing a mechanism)
- Source read for this ADR: `packages/domain/src/detectors/policy-coverage/corpus-loader.ts`
  (**deleted**; retained here because it is the provenance for this ADR's SC3 finding —
  read at authoring time, no longer openable),
  `.minsky/hooks/validate-task-spec.ts`, `.minsky/hooks/registry.ts` + its seven family modules,
  `.minsky/hooks/evidence-provenance-table.ts`, `.claude/settings.json`,
  `tests/domain/plan-task-gate-letters.test.ts`

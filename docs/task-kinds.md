# Task Kinds — Engineering Guide

Minsky tasks have a `kind` field that selects the **per-kind workflow definition**:
the state machine, allowed transitions, terminal states, and the mapping tables
that describe how to represent tasks of this kind in external tools (GitHub Issues,
Linear, Jira).

This document covers:

- What task kind is and why it exists
- The kinds: `implementation`, `umbrella`, `state-ops`, and `work-package` (ADR-046)
- The workflow definition shape (state machine + mapping tables)
- How to add a new kind
- Cross-references and backfill

---

## The concept

### Lifecycle axis vs. work-content axis

Task kind operates on the **lifecycle axis**: which state machine applies to this task?
It is orthogonal to the **work-content axis**, which classifies what kind of
work a task involves (research, design, implementation, refactor, docs, test, chore).

| Field  | Axis         | Values (v1)                               | Answers                              |
| ------ | ------------ | ----------------------------------------- | ------------------------------------ |
| `kind` | Lifecycle    | `implementation`, `umbrella`, `state-ops` | Which state machine applies?         |
| `type` | Work content | (future)                                  | What kind of work does this task do? |

### Why kind exists

The original state machine (`TODO → PLANNING → READY → IN-PROGRESS → IN-REVIEW → DONE`)
was designed for tasks that ship via a pull request. It worked well for implementation
tasks but broke down for **umbrella tasks** (epics, tracking issues) that:

- Aggregate child tasks without producing a PR of their own
- Complete when all children complete, not when a PR is merged
- Don't have a planning gate (READY), code review phase (IN-REVIEW), or a PR-merged terminal state (DONE)

The motivating case was an umbrella task that sat at READY
with all 10 children DONE. The state machine had no clean terminal path — DONE requires
an IN-REVIEW transition, but there's no PR to review. The workaround was to CLOSE the
task with a completion note, which misrepresents completion as abandonment.

---

## v1 Kinds

### `implementation` (default)

The existing state machine, encoded as data. Tasks created before kinds existed
have this kind by default (via the `kind TEXT NOT NULL DEFAULT 'implementation'` column).

**States:** `TODO`, `PLANNING`, `READY`, `IN-PROGRESS`, `IN-REVIEW`, `DONE`, `BLOCKED`, `CLOSED`

**Transitions:**

```
TODO      → PLANNING, CLOSED
PLANNING  → READY, TODO, BLOCKED, CLOSED
READY     → PLANNING, BLOCKED, CLOSED
IN-PROGRESS → IN-REVIEW, BLOCKED, PLANNING, CLOSED
IN-REVIEW → IN-PROGRESS, DONE, BLOCKED, CLOSED
DONE      → CLOSED
BLOCKED   → TODO, PLANNING, READY, CLOSED
CLOSED    → TODO (reopen)
```

**Terminal states:** `DONE`, `CLOSED`

**Special cases (enforced by the gate, not the workflow data):**

- `READY → IN-PROGRESS` can only happen via `session_start`, not `tasks_status_set`.
- `PLANNING → IN-PROGRESS` must go through READY first.

**Parent-DONE guard.** A transition to `DONE` is refused while the task has
children and any child is non-terminal. It fires on the DONE target **regardless of
kind** — every workflow shares a single success terminal, so this one
guard is also the umbrella/state-ops closeout guard. Semantics:

- **Terminal** for the check is the domain predicate `isTerminalTaskStatus()` —
  the union of the workflow registry's terminal states, `DONE` / `CLOSED`.
- On refusal the error names every incomplete child with its status, e.g.
  `Cannot set task mt#X to DONE: 2 child task(s) not terminal (DONE/CLOSED):
mt#A (PLANNING), mt#B (TODO). Resolve one of: ...` followed by the three suggested
  resolutions (set the children to DONE/CLOSED first; amend the parent's
  success criteria if scope was reframed; or walk the parent through CLOSED if the
  rollup is being abandoned). A child whose record cannot be read counts as
  incomplete (`(unreadable)`).
- A task with zero children transitions to DONE freely — this guard only fires when
  the task actually has children.
- Enforced in `setTaskStatusFromParams` (`tasks/commands/mutation-commands.ts`,
  helper `assertChildrenCompleteForDone` over the `findIncompleteChildren` core).
  Domain-layer only — no Claude Code hook — since the `tasks.ts` facade
  already routes every `tasks_status_set` / `tasks_dispatch`
  caller through this gate server-side. Requires an injected `taskGraphService`
  (the MCP/CLI registry always injects one); direct domain callers without it
  skip the guard rather than fail.
- This guard does not look at `CLOSED`: abandoning a parent with open children remains
  legal. `CLOSED` by hand is still asked about the task's own open boxes; see
  "Closing by hand: open boxes" below.
- Failure mode it prevents: a parent set DONE while its lynchpin child sat at PLANNING;
  the pinned regression fixture lives in
  `packages/domain/src/tasks/parent-done-closeout-guard.test.ts`. Umbrella-flavored
  facade coverage lives in `umbrella-closeout-guard.test.ts`.

**Tool mappings:**
| State | GitHub Issues | Linear | Jira |
|-------|--------------|--------|------|
| TODO | open | Backlog | To Do |
| PLANNING | open | Todo | In Planning |
| READY | open | Todo | Ready |
| IN-PROGRESS | open | In Progress | In Progress |
| IN-REVIEW | open | In Review | In Review |
| DONE | closed | Done | Done |
| BLOCKED | open (+ label) | Backlog (+ label) | Blocked |
| CLOSED | closed | Canceled | Canceled |

---

### `umbrella`

A simpler lifecycle for epic/metadata tasks with no associated PR.

**States:** `TODO`, `PLANNING`, `IN-PROGRESS`, `DONE`, `CLOSED`

**Transitions:**

```
TODO       → PLANNING, CLOSED
PLANNING   → IN-PROGRESS, CLOSED
IN-PROGRESS → DONE, CLOSED
DONE       → CLOSED
CLOSED     → TODO (reopen)
```

**Terminal states:** `DONE`, `CLOSED`

**Key differences from `implementation`:**

- `IN-PROGRESS → DONE` is a legal operator-set transition (no merge event required).
  What distinguishes umbrella completion is the PATH, not the terminal's name: every kind shares the single success
  terminal `DONE`. (Legacy `COMPLETED` rows were migrated by
  `0055_collapse_completed_to_done`.)
- No `READY` state — umbrella tasks don't have a planning-completeness gate before work starts.
- No `IN-REVIEW` state — umbrella tasks don't go through a PR review phase.
- No `BLOCKED` state — umbrellas that are blocked can just stay `IN-PROGRESS` or revert
  to `PLANNING`.
- `PLANNING → IN-PROGRESS` does NOT require going through READY first (no `session_start`
  restriction for umbrellas).

**Closeout guard.** Umbrella closeout ("all children done") is enforced by the
**Parent-DONE guard** documented under the `implementation` kind above —
one guard for every kind. An umbrella whose children
are not all DONE/CLOSED cannot reach DONE; the error names the incomplete children.

**Tool mappings:**
| State | GitHub Issues | Linear | Jira |
|-------|--------------|--------|------|
| TODO | open | Backlog | To Do |
| PLANNING | open | Planned | In Planning |
| IN-PROGRESS | open | In Progress | In Progress |
| DONE | closed | Completed | Done |
| CLOSED | closed | Canceled | Canceled |

Linear's natural primitive for umbrella tasks is **Project** (not Issue), which is
reflected in `mappings.linear.type = "Project"`. Jira's natural primitive is **Epic**.

---

### `state-ops`

No-code / pure-state tasks — triage sweeps, config-only ops, decision records, and
**investigations** — that terminate honestly without a session workspace or a PR.

**Investigation tasks live here.** There is no separate `kind: "research"`: with a single
success terminal its state machine would be identical to state-ops, and the classification-axes RFC's decision frame (Q1)
reserves new kinds for state-machine differences. Investigation-shaped work — "audit X and
report", "compare A/B and decide", "root-cause Y" — is filed as `kind: "state-ops"`; the
work-content distinction (research vs. ops) belongs to the future `type` axis.

**States:** `TODO`, `PLANNING`, `READY`, `IN-PROGRESS`, `DONE`, `CLOSED`

**Transitions:**

```
TODO        → PLANNING, CLOSED
PLANNING    → READY, TODO, CLOSED
READY       → IN-PROGRESS, PLANNING, CLOSED
IN-PROGRESS → DONE, PLANNING, CLOSED
DONE        → CLOSED
CLOSED      → TODO (reopen)
```

**Terminal states:** `DONE`, `CLOSED`

**Key differences from `implementation`:**

- `IN-PROGRESS → DONE` is a legal direct operator transition — "objective achieved
  without a PR-merge event" (single success terminal).
- `READY → IN-PROGRESS` is a **legal direct transition** via `tasks_status_set`. The
  implementation-kind special case that reserves this transition for `session_start`
  (`status-transitions.ts`) is gated on `kind === "implementation"` and does not apply
  here — a state-ops task has no code workspace to create a session for.
- No `IN-REVIEW` state — no PR review phase (no PR is produced).
- No `BLOCKED` state — a blocked state-ops task can revert to `PLANNING` instead.

**Key difference from `umbrella`:**

- `state-ops` **keeps the `READY` planning gate** that `umbrella` skips. A state-ops
  task still goes through `/plan-task` before work starts; it just doesn't require a
  session workspace to move past `READY` into `IN-PROGRESS`.

**Findings-gated DONE + no-session walk:**

- **`session_start` refuses state-ops tasks** with an error naming this flow — there is
  no code workspace to clone. Work happens in the main agent context.
- **Any transition to `DONE` requires closeout evidence**: a populated
  `## Closeout evidence`, `## Findings`, or `## Outcome` section in the spec
  (`checkCloseoutEvidence()` in `status-transitions.ts`, enforced kind-aware in
  `mutation-commands.ts`). The deliverable of a state-ops task IS that section.
  A trailing qualifier is fine when a delimiter introduces it — `## Findings (2026-07-31)`,
  `## Outcome — recommendation`, `## Closeout evidence: deployed` — but a bare continuation
  (`## Findings summary`, `## Outcomes`) is refused, and the refusal says so rather than
  reporting the section as missing.
- **The walk**: `tasks_status_set` READY → IN-PROGRESS → do the work → record findings
  via `tasks_spec_patch` → `tasks_status_set` → DONE, with `accounting` when the spec
  still has open boxes (see "Closing by hand: open boxes" below). `/plan-task` Step 4 encodes this
  (it skips the `/implement-task` chain-walk for this kind), and its gate criteria adapt:
  (b) accepts findings-shaped success criteria; (h) reports N/A.

**Tool mappings:**
| State | GitHub Issues | Linear | Jira |
|-------|--------------|--------|------|
| TODO | open | Backlog | To Do |
| PLANNING | open | Todo | In Planning |
| READY | open | Todo | Ready |
| IN-PROGRESS | open | In Progress | In Progress |
| DONE | closed | Done | Done |
| CLOSED | closed | Canceled | Canceled |

---

### `work-package`

A claimable bundle of tasks with an authored briefing (ADR-046 — Phase 1 of the
conversation-succession RFC). The package IS a task: its spec is the briefing, it gets an
ordinary `mt#N` id, and two side tables carry what the task row cannot —
`work_package_members` (the ordered member REFERENCE set; not parent/child, no rollup, no
graph edge) and `work_package_transfers` (the append-only transfer log; `origin` is a
per-transfer fact).

**Vocabulary boundary:** _a task says what to do; a work package says what to pick up; a
handoff says what changed hands; a docket says what's mine._ `handoff` names the ACT of
transfer, never this entity; `docket` is reserved for the future per-agent view (build
nothing against it). And never bare "package" — in an engineering codebase that word is
taken; always the two-word form.

**Two origins**, each with its own required briefing sections (`Origin:` line in the spec):

- `groomed` — a curator bundles open tasks for any agent to pick up. Requires `## Members`
  (ordered task refs, per-member rationale) and `## Grouping rationale`.
- `succession` — a finishing conversation packages its in-flight work; `/handoff`'s terminal
  step writes one. Requires `## Situation`, `## Decisions`, `## Tried and rejected` (what was attempted and dropped, and why; "nothing", with its reason, is a valid answer, an empty section is not), `## Provenance`. A conversation
  that already HOLDS a package does not mint another: `tasks package succeed`
  rewrites that package's members and briefing from the new succession briefing, appends a
  `succession` transfer carrying the outcome, renders the transfer log into the spec's
  `## Transfers` section, and releases the claim — the same row re-enters the pool. Called
  with a member list or with nothing but notes, it keeps the stored briefing, and refuses when
  that briefing has no `## Tried and rejected` section or an empty one, whatever its origin. Every
  transfer writer (create, release, complete, succession) re-renders that section after its
  commit, best-effort: the log is the source of truth and the section is its
  projection; `tasks packages refresh-transfers` is the one-shot that repairs a missing or
  stale one.

Create-time validation (domain-side, every surface) refuses a missing/illegal origin, missing
per-origin sections, and any cited entity ref that does not resolve (the
phantom-citation class). A member already queued by another open package produces an
ANNOTATION naming the sibling — never a refusal (reference ≠ reservation).

**States:** `TODO`, `READY`, `IN-PROGRESS`, `DONE`, `CLOSED`

**Transitions:**

```
TODO        → READY, CLOSED          (drafting → open for claim)
READY       → TODO, DONE, CLOSED     (pull back to drafting; completed by the sweep; abandon)
IN-PROGRESS → DONE, CLOSED
DONE        → CLOSED
CLOSED      → TODO (reopen)
```

**Terminal states:** `DONE`, `CLOSED`. No PLANNING, IN-REVIEW, or BLOCKED.

**Key differences from every other kind:**

- **`READY → IN-PROGRESS` is reserved for the claim path** (`tasks claim` / `tasks_claim`) —
  the same restricted-transition pattern `implementation` uses for `session_start`. The claim
  is one conditional UPDATE writing `claimed_by`/`claimed_at` atomically with the status, so
  two concurrent claims get exactly one winner. `tasks release` returns a claimed package to
  `READY`, clears the identity, and appends a transfer-log entry (`origin: "release"`).
  Claim identity is engagement-long ownership on the tasks row — deliberately NOT the
  15-minute presence-claims table (a different grain).
- **`session_start` refuses the kind** — a package is claimed, then its member tasks are
  worked as ordinary tasks (each with its own session).
- **Consumer-side default-deny:** `tasks_available`, routing, backlog counts, and the
  workstream widget exclude the kind unless an explicit `kind: "work-package"` filter names
  it. A package is picked up deliberately, never auto-served.
- **Its status is kept honest by a sweep, not by hand.** The `package-lifecycle`
  loop on `minsky-ops` (every 15 min; `minsky tasks packages sweep` is the one-shot form,
  dry-run by default) does two things: a READY or IN-PROGRESS package whose every member is
  terminal goes `DONE` with an `origin: "completed"` transfer naming the members (a package with
  zero member rows is reported, never closed); and an IN-PROGRESS package whose claim is older
  than 24h and whose holder has shown no presence (`presence_claims`, refreshed on every
  task-bearing tool call) inside that window is released back to `READY`. A conversation that
  ends normally releases its own `conv:`-scoped claims sooner via the
  `release-work-package-claims-on-session-end` hook (`minsky tasks release-conversation`);
  a claim recorded under a daemon-scoped `proc:` id — shared across conversations — waits for
  the sweep. Reopening a completed package is the ordinary `CLOSED → TODO` edge after a
  `DONE → CLOSED`; the transfer log keeps the `completed` entry either way.

**Tool mappings:**
| State | GitHub Issues | Linear | Jira |
|-------|--------------|--------|------|
| TODO | open | Backlog | To Do |
| READY | open | Todo | Ready |
| IN-PROGRESS | open | In Progress | In Progress |
| DONE | closed | Done | Done |
| CLOSED | closed | Canceled | Canceled |

---

## Closing by hand: open boxes

This holds for every kind. `tasks_status_set` to `DONE` or `CLOSED` is refused while the
task text has open boxes (`- [ ]`) that are not accounted for. Nothing is changed, and the
refusal lists each open box with a four-character id. The answer is the same call again
with `accounting`:

| What became of the boxes      | `accounting`                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------- |
| Everything open was delivered | `{"rest": "delivered: <where>"}`                                                            |
| Some were dropped or moved    | `{"a1b2": "dropped: <why>", "c3d4": "moved: <open task id>", "rest": "delivered: <where>"}` |
| The task is a duplicate       | `{"rest": "duplicate: <task id>"}`                                                          |

- A delivered box is ticked. A dropped or moved box stays unticked and gets a dated line
  under `## Removed from the plan`, so it is not asked about again.
- `rest` covers only delivered boxes. Dropped and moved boxes are named one by one.
- An id that names no open box of the task is refused and named. A mistyped id is never
  covered by `rest`.
- `moved` needs a task that exists and is open. `duplicate` needs a task that exists and
  is not the task itself; it takes no other entry, and it is checked and recorded also for
  a task without open boxes.
- A closing by hand that accounts for open boxes, or names a duplicate, writes one dated line
  under `## Closing record`.
- On the command line the entries are `--accounting "rest=delivered: <where>"`, repeated
  once per entry.

`BLOCKED` by hand needs one line with two parts, separated by `;`: what the task waits
for, and who picks it up. Both parts must be there:
`{"blocked": "<what it waits for>; <who picks it up>"}`. The line is written under
`## Blocked`. The refusal shows the open boxes once.

A merge is never refused for open boxes. The merge result lists them (`openBoxes`),
whichever of the merge call and the webhook set the task to `DONE` first, and the task
gets one line with their number under `## Closing record`. If that line cannot be
written, the merge still succeeds and the result says why (`openBoxesNoteError`).

Not handled yet:

- A backend that keeps no task text (GitHub Issues) cannot save ticks or lines. The
  closing goes through after the answer, and the reply says that nothing was saved
  (`closingNotSaved`).
- Open criteria that are plain list items, not boxes, are not asked about.
- `rest: delivered` is taken at its word; nothing checks where the work was delivered.

## Workflow definition shape

The registry lives at `packages/domain/src/tasks/workflows.ts`. Each entry has this shape:

```typescript
interface Workflow {
  states: string[]; // Complete set of valid states
  transitions: Record<string, string[]>; // Adjacency list: from → [to, ...]
  terminal: string[]; // States with no further progression
  mappings: {
    githubIssue: {
      type: "issue";
      labels: string[]; // Labels applied to GitHub issues of this kind
      stateMap: Record<string, string>; // task state → GitHub issue state
    };
    linear: {
      type: "Issue" | "Project"; // Linear entity type
      stateMap: Record<string, string>; // task state → Linear workflow state name
    };
    jira: {
      issueType: string; // Jira issue type name
      workflowName: string; // Jira workflow scheme name
      stateMap: Record<string, string>; // task state → Jira workflow state name
    };
  };
}
```

The mapping tables are the **spec for future migration** to external tools. When Minsky
eventually integrates with GitHub Issues, Linear, or Jira, these tables provide the
field-by-field mapping without additional reverse-engineering.

---

## How the gate dispatches on kind

`validateStatusTransition(from, to, kind?)` in `packages/domain/src/tasks/status-transitions.ts`:

1. Reads `kind` from the task (defaults to `"implementation"` when unset).
2. Calls `getWorkflow(kind)` to look up the workflow (falls back to `implementation`
   for unknown kinds — backward-compat).
3. Checks `workflow.transitions[from]` for `to`. Throws `ValidationError` if not found.
4. Includes `(kind: <name>)` in the error message for non-implementation kinds.

The implementation-kind special cases (READY→IN-PROGRESS reserved for `session_start`,
PLANNING→IN-PROGRESS requires READY first) are enforced before the registry lookup and
apply only when `kind === "implementation"`.

---

## Adding a new kind

Adding a new kind requires **two changes only**:

1. **Registry entry**: add a new entry to `WORKFLOWS` in `packages/domain/src/tasks/workflows.ts`
   with the full workflow definition (states, transitions, terminal, mappings).

2. **Type union**: add the kind string to `TaskKind` in the same file.

No schema changes, no gate refactoring, no migration script required. The `kind` column
is a free-form text field; new kind strings are immediately valid.

Example (illustrative, not in v1):

```typescript
// In workflows.ts:
export type TaskKind = "implementation" | "umbrella" | "spike";

WORKFLOWS["spike"] = {
  states: ["TODO", "IN-PROGRESS", "FINDINGS-RECORDED", "CLOSED"],
  transitions: {
    TODO: ["IN-PROGRESS", "CLOSED"],
    "IN-PROGRESS": ["FINDINGS-RECORDED", "CLOSED"],
    "FINDINGS-RECORDED": ["CLOSED"],
    CLOSED: ["TODO"],
  },
  terminal: ["FINDINGS-RECORDED", "CLOSED"],
  mappings: {
    /* ... */
  },
};
```

### Future kinds (not in v1)

These are illustrative extension patterns that use the registry without any gate changes:

| Kind    | Use case                            | Key difference                                       |
| ------- | ----------------------------------- | ---------------------------------------------------- |
| `bug`   | Bug reports with reproduction steps | `REPRODUCED`, `ROOT-CAUSE-FOUND` intermediate states |
| `spike` | Research/investigation              | `FINDINGS-RECORDED` terminal instead of DONE         |
| `rfc`   | Design proposals                    | `DRAFT → REVIEW → PUBLISHED` workflow                |
| `chore` | Maintenance tasks                   | Simplified `TODO → IN-PROGRESS → DONE`               |
| `docs`  | Documentation tasks                 | Same as chore; different tool mapping                |

Each is one registry entry. No schema or gate changes.

---

## Backfill heuristic

The migration script (`scripts/migrate-task-kinds.ts`) backfills `kind` on existing
tasks using this heuristic:

```
kind = "umbrella"  when:  hasChildren AND NOT hasPr
kind = "implementation"  otherwise
```

Where:

- `hasChildren` — task appears as `toTaskId` in a `parent`-type relationship
- `hasPr` — any session linked to this task has a non-null `prBranch` or `prState`

The heuristic is conservative: it prefers to leave ambiguous tasks as `"implementation"`
rather than mis-classify them.

### Promote-only semantics

The script is **promote-only**: it never changes a task whose current kind is
anything other than `"implementation"`. Only `"implementation"` (the default kind,
and the kind every task had before kinds existed) is eligible for promotion to
`"umbrella"`. A task already classified as `"state-ops"`, a hand-set
`"umbrella"` on a leaf task (see the reclassification section below), or any other
kind is always left untouched — even when the hasChildren/hasPr heuristic above
would, taken alone, suggest a different kind for it.

The guard exists because the bare heuristic would demote tasks that were deliberately
reclassified outside its signal:

- `state-ops` back-annotations. They have no children of their own and no PR, so the
  bare heuristic computes `"implementation"` for them — a demotion of a manual
  `state-ops` classification.
- Hand-classified `umbrella` leaf tasks (children of the task-graph reorganization epic;
  see the reclassification section below). They have no children of their own either, so
  the bare heuristic also computes `"implementation"` for them — a demotion of a manual
  `umbrella` classification.

The script only ever computes `"umbrella"` or `"implementation"`; without the guard it would
treat any mismatch between that computation and the task's current kind as a change to
apply, silently demoting any non-default kind the heuristic doesn't know about. The
promote-only guard closes this: a task's current kind is only ever changed when it is
presently `"implementation"`.

The classification decision is implemented as a small pure function,
`classifyTaskKind()` in `scripts/migrate-task-kinds-classify.ts` (unit-tested in
the sibling `.test.ts` file), so the promote-only logic can be verified without
a live database connection.

Dry-run output distinguishes three dispositions per task:

- `[PROMOTE]` — currently `"implementation"`, heuristic says `"umbrella"` — would
  be applied under `--execute`.
- `[SKIPPED]` — currently a non-default kind, heuristic disagrees — reported for
  visibility, never applied ("skipped (non-default kind, preserving manual
  classification)").
- `[  OK  ]` — no change needed either way (shown only with `--verbose`).

**Usage:**

```bash
# Preview (no changes made):
bun scripts/migrate-task-kinds.ts

# Apply (promotions only — never demotes a non-default kind):
bun scripts/migrate-task-kinds.ts --execute

# Preview with all tasks listed:
bun scripts/migrate-task-kinds.ts --verbose
```

---

## Reclassification of originating incidents

Umbrella classification covers epics and tracking tasks that aggregate children without a PR of
their own (for example a cockpit bundle umbrella and a task-graph reorganization epic), and also
hand-classified leaf tasks that are children of such epics. Hand-set umbrella classifications are
preserved by the backfill's promote-only guard above. An umbrella reaches its success terminal
`DONE` through the umbrella path (`IN-PROGRESS → DONE`, guarded by the Parent-DONE guard); legacy
`COMPLETED` rows were migrated to `DONE` (`0055_collapse_completed_to_done`).

---

## Changing a task's kind

A task's kind selects **which state machine applies to it**. So a kind change can move a task into a workflow that does not recognize its current status — leaving it with no valid transitions at all.

`implementation`'s state set is a superset of the other two, so nothing strands moving _to_ it. The stranding directions are:

| Target kind | Statuses it does NOT recognize  |
| ----------- | ------------------------------- |
| `umbrella`  | `READY`, `IN-REVIEW`, `BLOCKED` |
| `state-ops` | `IN-REVIEW`, `BLOCKED`          |

### The kind change is refused, not migrated

`tasks edit --kind` refuses a change whose target kind does not recognize the task's current status, naming the conflict and the statuses that _would_ be legal:

```
Cannot change kind from "implementation" to "umbrella": the task's current status
"READY" is not a valid state for "umbrella", so the task would have no valid
transitions. Set the status to one of [TODO, PLANNING, IN-PROGRESS, DONE, CLOSED]
first, then re-kind.
```

It refuses rather than auto-migrating the status because **no defensible cross-kind status mapping exists**: implementation `READY` asserts a planning gate _passed_, while umbrella `PLANNING` asserts investigation is _underway_. Equating them would destroy an audit-relevant distinction. Set a legal status explicitly, then re-kind — two separately-audited steps.

**The dry-run shows the consequence before you commit.** Running `tasks edit --kind` without `--execute` renders a `Kind change consequence:` block alongside the kind diff, so the conflict is visible at preview time rather than surfacing as an error.

### Bulk re-kind

`tasks bulk-edit --kind` applies the same rule per record:

- A stranding record is **excluded from the change set entirely**, so it is absent from the dry-run token and cannot be applied even by a redeemed token. It is reported under `blocked` with its conflict.
- Compatible records in the same batch still convert — one blocked record does not suppress the rest.
- If _every_ record is blocked, the dry-run says so explicitly rather than reporting "no changes needed".
- The check runs **again at execute time**, before any write. Status is not part of a change record, so a status change between dry-run and execute is invisible to the drift check; the re-check catches it and aborts the whole execute.

### Recovering an already-stranded task

The check makes new strandings impossible, but if you encounter a task from before it shipped:

1. Re-kind **back** to its previous kind — this restores its status as a legal state.
2. Set a status legal in **both** kinds. `TODO`, `DONE`, and `CLOSED` are legal in all four
   (`PLANNING` in all but `work-package`).
3. Re-kind forward again; it now passes the check.

Step 2 alone is enough if the task is not yet stranded.

---

## Parked tasks: the `auto-expired` tag and the reopen path

`CLOSED` carries one more meaning than "abandoned or superseded by hand": the backlog
remainder's disposition (RFC `3ae937f0` Phase 1). An open task that is untouched for 90+ days
(`updated_at`), not owned by a session (`IN-PROGRESS` / `IN-REVIEW`), not a container or claim
kind (`umbrella`, `work-package`), and matched by **no live standing pointing** is **parked**:
`→ CLOSED`, tagged `auto-expired`, and its spec gains an `## Auto-expired (<date>)` section naming
the pointing ids it was checked against. The tag plus the section are what distinguish a park from a
hand-close; a hand-closed task is never touched.

A parked task **comes back on its own**: when a live pointing's query matches it — on the daily
sweep, or immediately inside `tasks pointings declare` for the new pointing's query — it takes the
`CLOSED → TODO` reopen edge every kind carries, loses the tag, and gains a
`## Resurrected (<date>) by pointing <id>` section.

Two guards: with **zero live pointings nothing is parked** ("outside every live pointing" is vacuous
then), and the scheduled sweep parks at most `REMAINDER_EXPIRY_TICK_CAP` (50) per tick. Where it
runs and how to run it by hand: `docs/standing-pointings.md §The remainder`.

---

## Cross-references

- `packages/domain/src/tasks/workflows.ts` — the workflow registry
- `packages/domain/src/tasks/status-transitions.ts` — the gate that dispatches on kind
- `packages/domain/src/storage/migrations/pg/0036_add_task_kind.sql` — DB migration
- `scripts/migrate-task-kinds.ts` — kind backfill script (promote-only)
- `scripts/migrate-task-kinds-classify.ts` — extracted, unit-tested classification function
- `scripts/smoke-task-kinds.ts` — smoke test for the system
- CLAUDE.md `## Task Lifecycle` — overview of the current state machine
- CLAUDE.md `## Verification surfaces` — the merge gate that atomically sets DONE
- `packages/domain/src/tasks/workflows.ts` — `checkKindChangeStatusCompatibility`, the kind-change status-compatibility refusal

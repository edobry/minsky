---
name: create-task
description: >-
  Create a new task with a properly structured spec. Takes task intent and
  generates a spec with required sections (Summary, Success Criteria, Scope,
  Acceptance Tests, Context) before calling tasks_create.
user-invocable: true
---

# Create Task

Create a new Minsky task with a properly structured specification. This skill ensures every task has measurable success criteria and acceptance tests.

## Arguments

Required: A description of what the task should accomplish. Can be a brief intent ("add retry logic to session start") or a detailed requirement.

Optional flags (included in the description):

- `--parent <taskId>` — set a parent task for subtask relationships
- `--tags <tag1,tag2>` — add tags for thematic batching (pass as `tag: ["a", "b"]`)
- `--backend <backend>` — specify task backend (default: minsky)

## Process

### 1. Analyze the intent

Read the user's description and identify:

- **What** needs to be done (the deliverable)
- **Why** it matters (the motivation — a bug, a missing feature, tech debt)
- **Where** in the codebase it applies (if known)

If the intent is vague, ask one clarifying question before proceeding.

### 1a. Check whether the task already exists (mt#3585)

**Before writing the spec**, call `mcp__minsky__tasks_search` with the intent and `all: true`
(without it DONE and CLOSED tasks are left out) and read the top hits: a DONE task may have already
shipped the fix; a CLOSED one may record why it was abandoned.

Then record the outcome in the spec's `## Context`, in one of two forms. Start the line with
`Duplicate check:` in both; without it `tasks_create` is refused.

- **Candidates found** — name each (`mt#NNNN`, title, status) plus a one-line reconciliation:
  **subsume** (same outcome and one task is a subset of the other: fold the narrower into the
  broader; when this one is the narrower, stop and add to that task instead of creating a new one),
  **coordinate** (same outcome but independent work), **supersede** (that task is stale; say why this
  replaces it), or **confirm-orthogonal** (state explicitly why the scopes do not actually overlap).
- **None found** — the literal line `Duplicate check: no candidates found.`

Checkable from the spec text alone: one of those two shapes is present, or the step did not run.
This mirrors `/plan-task` gate (g)'s hard-reconciliation requirement, moved to the moment where a
duplicate costs nothing to avoid.

**The standalone-duplicate guard's silence is NOT evidence of novelty.** A parentless
`tasks_create` is routed through `runStandaloneDuplicateGuard`, which warns only when a hit is
closer than a distance threshold of 0.65. Measured on two real duplicates (mt#3568 → mt#2632,
mt#3566 → mt#3339): the true duplicate scored ~1.03–1.05 and, in one case, ranked BELOW an
unrelated task. The guard ran on both creates and correctly stayed silent by its own calibration.
It cannot surface this class, so a clean `tasks_create` tells you nothing — you have to look.
(Why the metric fails is mt#450's; do not re-derive it here.)

**Two shapes where this step earns its keep**, both from the originating incident:

- A **follow-up you are filing mid-session** off something you just learned. Momentum makes it
  feel novel; that is precisely when you have not looked.
- A task whose framing is **yours rather than the codebase's** ("the generalizable half of X",
  "the other side of Y"). A differently-framed duplicate is exactly what similarity search misses.

### 2. Research the codebase

Before writing the spec, search the codebase to ground the spec in reality:

- Find the files/modules that will be affected
- Check for existing related work (similar tasks, prior attempts)
- Identify dependencies or blockers

This prevents specs that reference non-existent files or miss existing infrastructure.

### 2a. Verify load-bearing dependency claims (mt#3050)

If the drafted spec asserts that an EXISTING component, tool, or seam **supplies a
capability the task will consume** — a claim shaped like "X is sourced from /
supplied by / comes from the Y seam" — that assertion is load-bearing: downstream
work gets sequenced on the assumption it's true. Before Step 3 finalizes the spec,
each such claim must satisfy ONE of:

- **Cited** — name the FILE the component lives in AND the specific symbol/shape
  (function, type, exported member) that actually provides the capability. This
  is a mechanical presence check on the spec text itself: a file path and a named
  symbol, not a description of research activity.
- **`UNVERIFIED`** — if the file was not actually read this turn, mark the claim
  with the literal word `UNVERIFIED` (e.g., "the router default is UNVERIFIED as
  sourced from `tasks_route`") instead of asserting it as settled fact.

Checkable from the spec text alone: either a path + symbol citation is present
for the claim, or the literal marker `UNVERIFIED` is present. Step 2 ("Research
the codebase") names an activity; this step is the falsifiable gate on that
activity's OUTCOME for dependency claims specifically — advice to "research the
codebase" is not itself verifiable, which is exactly what failed in the
incident below.

**Incident this closes (R13, mt#3043, 2026-07-22):** a spec asserted the
router-suggested default would be "sourced from the existing `tasks_route` /
`tasks_estimate` seam" without reading `task-routing-service.ts`. The named
component actually exposes task-GRAPH routing (`AvailableTask`/`RouteStep`/
`TaskRoute` — readinessScore, blockedBy, dependencies), not model-complexity
routing. One file read falsified the premise — but only AFTER the task was
filed, sequenced behind other work, and presented to the principal as the next
thing to build.

**Proportionality (cf. mt#2309):** this is a narrow presence check on
load-bearing dependency claims, not the full `/plan-task` gate battery
(cite+quote+map+verdict across every claim in a spec). Process weight matches
work weight — a task-creation-time step, not a planning-phase audit.

### 2b. Record the isolation control before filing a "flaky" task (mt#3524)

If the drafted spec attributes a test failure to **flakiness** — the words _flaky_,
_intermittent_, _load-dependent_, _load-sensitive_, _under parallelism_, _under
contention_, or _passes in isolation_ — that attribution is a **diagnosis**, not an
observation, and it is load-bearing: it routes the task toward a tolerance fix and away
from looking for a real defect. Before Step 3 finalizes the spec, the flakiness claim must
satisfy ONE of:

- **Control recorded** — the spec states the ISOLATION CONTROL that was actually run: the
  command, and its observed result (`bun test --preload ./tests/setup.ts --timeout=15000
<file>` → `N pass / M fail`). A control that PASSES in isolation supports the flake
  reading; a control that FAILS falsifies it, and the task is a real defect wearing a
  timing symptom.
- **`UNVERIFIED`** — if the control was not actually run this turn, mark the attribution
  with the literal word `UNVERIFIED` (e.g. "UNVERIFIED as load-dependent — isolation
  control not run") rather than asserting flakiness as settled. **Put it beside the claim
  it qualifies** — a marker excuses only the claim it sits next to (mt#4166), so one
  `UNVERIFIED` on a side note does not cover a diagnosis three sections away.

**A DENIAL takes different evidence, and counts are not it (mt#4166).** Denying the mode —
_not flaky_, _not load-dependent_, _fails deterministically_ — is a claim about how the
failure behaves **across** load conditions, so a measurement from ONE condition cannot
reach it, however carefully the counts were recorded. Discharge a denial with a literal
`Load control:` record naming both runs:

```
Load control:
`bun test <file>` alone on an idle machine → 67 pass / 0 fail
`bun test <file>` with the gated suite running → 55 pass / 12 fail
```

**The label is a heading for the record, not the record.** Both runs must actually be there:
the check requires two test invocations and observed counts within the lines under the label,
so `Load control: was never run` and a bare `## Load control` heading do NOT silence anything —
they carry the label and assert the opposite of compliance.

Counts alone silence an ATTRIBUTION (they at least show the failure is real) and no longer
silence a denial. If you cannot run both conditions now, mark the denial `UNVERIFIED`
beside itself rather than recording one run and calling the question settled — that is
exactly what mt#4158 did, and the 52-second figure it rested on was the author's own
background test suite.

Checkable from the spec text alone: for an attribution, a command plus its observed
pass/fail counts, or the literal marker `UNVERIFIED`; for a denial, the literal
`Load control:` label, or `UNVERIFIED` beside the denial. Note the asymmetry with §2a — there, the
cheap check is a file read; here it is running one command, which is why "it failed under
load, so it's flaky" is so easy to file without ever testing it.

**Incidents this closes (2026-08-03).** Two of the three most recently examined members of
the flaky-test population were misdiagnosed, both from a TIMING SIGNATURE rather than a
control:

- **mt#3557** — filed as "three tests time out at 15s under full-suite CI." Run in
  isolation, they FAIL rather than pass: the tests resolved live Telegram credentials via
  Pulumi and **sent real messages to the principal's channel on every full-suite run**. CI
  has no network route to Telegram, so the same defect wore a timeout costume. Every
  tolerance-shaped remedy — a bigger bound, a quarantine lane, a bounded retry — would have
  left the live sends in place.
- **mt#3551** (second instance) — filed as a wall-clock assertion failing "~5002ms against
  a 5s bound," 3/3, with `main` "consistently red." That is bun's **default 5s per-test
  timeout**, not an assertion; the real bound is 13s and is never reached; CI allows
  100 s per test and `main` was never red.

Both filings were consistent with the data in hand and both were wrong. The isolation
control is the cheapest thing that separates "the machine was busy" from "this is broken."

**Enforcement:** `flakiness-control-detector` warns at `tasks_create`; it does not refuse.

**Proportionality (cf. mt#2309):** a presence check on one claim in specs that make it, not
a new gate battery. Most specs never mention flakiness and this step costs them nothing.

### 2c. Cite the emission site before asserting a root cause (mt#3957)

If the drafted spec reports an **observed symptom** (an error string, a log line, a status,
a wrong value) and asserts a **cause** for it — the phrases _root cause_, _cause CONFIRMED_,
_diagnosis (definitive)_, _the reason is_, _caused by_ — that assertion is the single most
load-bearing sentence in the spec: it decides what gets built. Before Step 3
finalizes the spec, the causal claim must satisfy ONE of:

- **Emission site cited** — the `path:line` that PRODUCES the observed symptom, plus one
  sentence stating that the asserted cause's branch can reach that line. Both halves are
  required; the line alone does not establish reachability.
- **`UNVERIFIED`** — if the emitting line was not actually read this turn, mark the cause
  with the literal word `UNVERIFIED` (e.g. "UNVERIFIED as caused by the swallowed refusal —
  emission site not read") rather than asserting it as settled.

Checkable from the spec text alone: either a `path:line` plus a reachability sentence is
present, or the literal marker `UNVERIFIED` is.

**Cite the EMISSION site, not the cause's own code.** This is the whole discipline, and it
is what separates §2c from §2a. Citing the code you believe is at fault confirms only that
the code exists — it cannot tell you whether that code is what produced the string you saw.
The emission site can, because reaching it is a branch question with a yes/no answer.

**The adjacent-channel trap.** An observation taken from a DIFFERENT entry point than the
one that produced the symptom is evidence about THAT entry point, and says nothing about
the symptom's cause. When both mention the same mechanism, the mismatch is invisible — the
evidence reads as confirmation precisely because it is topically adjacent. Ask which call
actually emitted the string you are explaining, and go read the line that emits it.

**Incident this closes (2026-08-11, mt#3955).** `session_start` refused with "session
appears abandoned … re-run with `--recover`", and re-running WITH `recover: true` returned
the byte-identical error. The filed spec carried a section headed `## Cause CONFIRMED`: the
guarded delete refused and the refusal was swallowed. The evidence was a refusal message
from calling `session_delete` DIRECTLY — a different code path from the one that emitted the
symptom. Both mention the live-actor gate, so it read as confirmation.

It was wrong. The real cause was `SessionService.start` dropping the `recover` flag
entirely, so the recover branch was never entered and nothing was ever swallowed. The
falsifier was one read: `validatePreconditions` in
`packages/domain/src/session/start-session-operations.ts` emits that exact string, in the
fall-through beneath
`if ((liveness === "stale" || liveness === "orphaned") && params.recover)` — so it
is reachable ONLY when `recover` is falsy, which falsifies "the delete refused" immediately.

`/plan-task` gate (o) caught it about 20 minutes later, so nothing shipped wrong. But gate
(o) runs only at planning: a task dispatched straight to an implementer never meets it, and
a spec's own confident diagnosis is exactly what a later reader inherits as settled.

**Proportionality (cf. mt#2309):** a presence check on the causal claim in specs that make
one, not the `/plan-task` gate battery. A feature request, a refactor, or any spec that
asserts no cause never triggers it.

**Enforcement tier: prompt-time prose (this step), with the deterministic sibling scoped and
unblocked.** The trigger vocabulary is a regex and the satisfaction condition is a presence
check on agent-authored spec text — the same shape as
`.minsky/hooks/require-duplicate-check-record.ts`, which ships **deny-tier** on this exact
`tasks_create` surface. That guard's own rationale is why the calibration-first objection
does not apply: "a deterministic test on text the agent itself authored … ADR-024's ladder
governs trigger-phrase guidance hooks with recall/precision axes, and a literal-form
presence check has neither." Calibration-first is **mechanism-scoped, not surface-scoped**.
The remaining question is enforcement POSTURE, which is the operator's call per mt#3769 —
routed as an ask rather than decided here.

### 2d. A criterion that reserves a decision to the principal needs the reserving ACT (mt#3855)

If the drafted spec contains a criterion shaped like **"the principal approves X before merge"** —
_principal approves_, _principal decides_, _pending principal sign-off_, _gated on principal
review_, _<name> to choose_ — that criterion is a claim about who owns a decision, and it is the
most consequential kind a spec can carry: a later turn will read it as authorization to HALT
finished work. Before Step 3 finalizes the spec, each such criterion must satisfy ONE of:

- **Provenance cited** — quote the **principal act** that reserved it: a principal message, an ask
  response, or the LABEL of an option the principal explicitly selected. Name which.
- **Phrased as input-welcome instead** — "offer X for principal input; do not block merge on it."
  This is the right default when nobody actually reserved anything and you simply want their eyes
  on it. The exception is an open question that itself falls in a reserved category, unless a wrong
  answer costs only a quick edit (`key-workflows.mdc §Skill-chain semantics`): file the Ask before
  anything is built on it and cite its id.

Checkable from the spec text alone: a quoted act with its source named, the criterion is
phrased so it cannot gate a merge, or, for an open question that is the principal's, the question
was put to them as an Ask and its id is cited.

**Your own option previews are not provenance.** The trap is specific and worth naming: you write
an `AskUserQuestion` option whose preview says a decision is "yours to write", the principal
selects that option for the STRUCTURE it labels, and the embedded clause reads afterward like a
reservation they made. **Selecting an option endorses its LABEL, not side-commitments buried in
agent-authored description or preview text** — those need their own explicit confirmation first.

**Incident this closes (R6, mt#3838, 2026-08-08).** Exactly that chain: option-preview clause →
selection read as endorsement → spec criterion ("Principal approves the final hero headline before
merge", added as an amendment) → a halt on a reviewer-APPROVED, checks-green PR citing that
criterion plus the reserved category "naming". mt#3596's positive-citation test passed, because
"naming" IS a reserved category — the fabrication had moved upstream from the halt RATIONALE into
the RESERVATION, where no gate was looking. Principal: _"it was you who decided that, i didnt 'keep
it for [myself]'."_

**Scope limit, stated plainly.** This step runs at `tasks_create`. R6's criterion arrived by
**amendment**, not at creation, so this check would not have caught that instance — it is
defense-in-depth for the cheapest moment, not the whole fix. The load-bearing half is on the
CONSUMPTION side, where a halt must now cite the reserving act and agent-authored text is named
non-provenance: `key-workflows.mdc §Skill-chain semantics` and `/plan-task` Step 4, pinned by
`tests/domain/plan-task-halt-citation.test.ts`. A bad criterion that gets written can no longer be
cited to hold a merge.

**Enforcement tier: prompt-time prose (this step).** Same shape as §2a–§2c — a presence check on
agent-authored spec text — and mechanizable on the same argument, but the trigger vocabulary here
is looser than theirs ("X to choose" has no fixed form), so a deterministic sibling would need its
own calibration rather than riding on the duplicate-check-record precedent. Not filed as a task
until this prose has a recurrence to justify one.

**Proportionality (cf. mt#2309):** most specs reserve nothing and pay nothing for this step.

### 3. Generate the structured spec

Write a spec with ALL required sections:

```markdown
## Summary

<1-3 sentences: what this task does and why>

## Success Criteria

- [ ] <Measurable criterion 1>
- [ ] <Measurable criterion 2>
- [ ] ...

## Scope

**In scope:** <what's included>
**Out of scope:** <what's explicitly excluded>

## Acceptance Tests

- <Concrete test 1: action -> expected result>
- <Concrete test 2: action -> expected result>
- ...

## Context

- Duplicate check: <candidates with reconciliation, or "no candidates found.">
- <Relevant background, related tasks, prior art>
- <Links to code, issues, or documentation>
```

**Quality rules for each section:**

- **Summary:** Lead with the deliverable, not the problem. Include the "why."
- **Success Criteria:** Each item must be independently verifiable. Use checkboxes. Avoid "should work correctly" — specify what "correctly" means.
- **Scope:** Name specific things that are OUT of scope to prevent scope creep.
- **Acceptance Tests:** Each test is an action+assertion pair. Include happy path AND edge cases.
- **Context:** Link to related tasks, PRs, or code paths. Include grep patterns that should return zero/non-zero results after completion.

**A spec that introduces a recovery layer** (sweeper, retry, fallback, alert, dead-letter queue, periodic sync, health check, circuit breaker, or any mechanism meant to recover from a class of failure) MUST contain BOTH `### Covers` (the failure modes it recovers from, enumerated) and `### Does NOT cover` (the failure modes outside its reach, each with the task that owns it, or "no current owner — must be filed"). The reviewer checks the diff's actual behavior against the second list; a code comment is not evidence, and a later Success Criterion or Acceptance Test wins on conflict. Trigger words: "missed", "silent", "drop", "fail", "lost", "stale", "expired", "unhealthy", "out-of-sync" beside a recovery mechanism.

**A spec that introduces an event-driven or polling mechanism** (webhook handler, scheduled job, cron, sweeper, watcher, poller) MUST name the concrete invocation path: what starts it, what calls it, how it is wired in. These fail silently in three shapes. Nothing calls it, or only a stub does. It runs, but a dependency inside it is dead and the failure became the same value as an empty result: never swallow a dependency failure into a "nothing to do" value, log the actual error. The change REMOVES the signal a consumer depended on (a process exit, an emitted event, a closed connection, a state file): enumerate what CONSUMED it before calling the design complete. Trigger words: "fires", "triggers", "polls", "watches", "scheduled", "periodic", "on event", "listener", "handler".

### 4. Create the task

Call `mcp__minsky__tasks_create` with:

- `title`: concise task title (under 80 chars)
- `spec`: the full structured spec from step 3

If `--parent`, `--tags`, or `--backend` were specified, pass `parent`, `tag` (a list) and `backend`.

**Gate:** before calling `tasks_create`, confirm all five:

1. Every load-bearing dependency claim in the drafted spec passes Step 2a — cited
   (file + symbol) or marked `UNVERIFIED`. Do not call `tasks_create` while an
   uncited, unmarked dependency claim remains in the spec.
2. The spec's `## Context` carries Step 1a's duplicate-check record — either named
   candidates with a reconciliation, or the literal line
   `Duplicate check: no candidates found.` Both are mechanical presence checks on
   the spec text; neither is satisfied by having _thought about_ it.
3. Every flakiness attribution in the drafted spec passes Step 2b — the isolation
   control's command and observed pass/fail counts, or marked `UNVERIFIED`.
   (Added by mt#3957: §2b declares itself required but was never listed here, so
   nothing pointed at it from the gate. The step's own text is unchanged.)
4. Every causal root-cause claim in the drafted spec passes Step 2c — the EMISSION
   site cited as `path:line` plus a reachability sentence, or marked `UNVERIFIED`.
   Citing the code you believe is at fault does not satisfy this; the cited line
   must be the one that produces the observed symptom.
5. Every criterion reserving a decision to the principal passes Step 2d — the
   reserving ACT quoted with its source named (principal message, ask response, or
   an option LABEL they selected), the criterion rephrased as input-welcome so it
   cannot gate a merge, or, for an open question that is the principal's, the Ask to
   them filed and its id cited. Your own option-preview text is not provenance.

### 5. Confirm

Report the created task ID and a one-line summary to the user.

### 6. Chain-walk decision (mt#2689)

Task creation is NOT a terminal action by default. After reporting the ID, classify the
just-created task and act on the classification — do not end the turn on the report alone:

- **(a) Incident-response task** — filed for a problem the user reported in the live
  conversation, or one discovered during this conversation's work, and none of the (b)
  exemptions applies. **Continue the chain now**: invoke `/plan-task <id>` (and, on gate-pass, `/implement-task <id>`) in the same
  turn. A user report of an active operational problem IS a change request for this
  principal; the harness-level "user is describing a problem → report findings and stop"
  exception is overridden by project rules (`Take direct action without asking`, `Do not
defer identified, actionable work`). Filing the task and giving a workaround is not the
  deliverable — the fix is. Per Work Completion: **"Artifact creation is not progress."**
- **(b) Exempt** — stop, and name which applies: **filed for later** by design (a tracked
  follow-up, a decomposition child, a deferred idea); **asked only to file** ("file a task
  to…", "track this"); or **found on the way** while another task is active (keep working
  that one and surface the new task at the close; walk only if it blocks the deliverable or
  would recur in this session).

**Halt conditions** (the only valid reasons to stop after filing an incident-response task):

- The user explicitly deferred ("just file it", "track it for later", "don't fix it yet").
- The task requires decomposition or is blocked on an external/principal-owned decision
  (route that decision through an Ask, per the escalation-packaging discipline).
- A parallel-work probe shows another actor holds the work (surface the collision instead).
- The scope is too large for the current turn — say so and propose the split; do not
  silently stop.

**The tell:** a closing line shaped like "this will keep recurring until mt#X lands" or
"the fix is tracked in mt#X" without doing the work in the same turn is the failure mode
this step exists to prevent (R3 of the stop-at-handoff family, 2026-07-08 — mt#2674 was
filed with a complete root-cause and spec, then the turn ended; the user had to prompt for
the implementation). `/classify-before-deferring` fires on the same shape.

## Example

User: `/create-task add a --dry-run flag to the session delete command`

Result:

```
Title: Add --dry-run flag to session delete command

## Summary

Add a `--dry-run` flag to `minsky session delete` that shows what would be deleted without actually deleting. This prevents accidental session loss.

## Success Criteria

- [ ] `minsky session delete --dry-run <session>` prints session details and "would delete" message without deleting
- [ ] `minsky session delete <session>` (without --dry-run) behavior unchanged
- [ ] Flag registered in CLI help text
- [ ] MCP tool `session_delete` accepts `dryRun` parameter

## Scope

**In scope:** --dry-run flag, CLI + MCP parameter, output formatting
**Out of scope:** Interactive confirmation prompt (separate task), bulk delete

## Acceptance Tests

- Run `minsky session delete --dry-run <existing-session>`: prints details, session still exists after
- Run `minsky session delete --dry-run <nonexistent-session>`: error "session not found"
- Run `minsky session delete <session>`: deletes normally (regression check)

## Context

- Duplicate check: no candidates found.
- Session delete is in `src/adapters/shared/commands/session/management-commands.ts`
- Related: mt#687 (session lifecycle improvements)
```

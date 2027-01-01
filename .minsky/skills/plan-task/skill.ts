import { defineSkill } from "../../../packages/domain/src/definitions/factories";
import { GATE_BATTERY } from "./gate-battery";
import { ACT_ON_RESULTS } from "./act-on-results";

export default defineSkill({
  name: "plan-task",
  description:
    "Drive a task through PLANNING to READY: investigate the spec, surface gaps, file subtasks, and run the gate check. Use when: 'investigate mt#X', 'plan mt#X', 'look into mt#X', \"what's the gap for mt#X\", 'bring mt#X to ready', 'research mt#X', 'analyze mt#X spec'. Does NOT create new tasks (use /create-task) and does NOT implement (use /implement-task).",
  userInvocable: true,
  content: `
# Plan Task

Drive an existing task from TODO through PLANNING to READY: investigate its spec, surface gaps,
file any needed subtasks, and run the PLANNING → READY gate check.

Required argument: a task ID (e.g., \`/plan-task mt#915\` or \`investigate mt#915\`).

This skill owns the **TODO → PLANNING → READY** state arc. The steps, in order: 1 transition to
PLANNING, 2 read and verify the spec, 2.5 premise audit, 3 the gate check, 4 act on the results.
The cases and reasons behind the steps: \`docs/rules-rationale/plan-task.md\`, and the tasks and
memories named in brackets.

### Step 1: Transition to PLANNING (idempotent)

Always the first step. Call \`mcp__minsky__tasks_status_get\`, then branch on the status:

- **TODO** → call \`mcp__minsky__tasks_status_set\` to transition to **PLANNING**.
- **PLANNING** → proceed without re-transitioning.
- **READY** → already gate-passed. Continue at Step 4, "All gate criteria pass", item 4 (for
  \`state-ops\`, item 3). Run the gate again only if the user asked for that.
- **IN-PROGRESS / IN-REVIEW / DONE / CLOSED** → past the planning phase. Inform the user and stop;
  do not walk the status backward.
- **BLOCKED** → surface the blocker, do not transition.

### Step 2: Read and verify the spec

1. Call \`mcp__minsky__tasks_spec_get\` to load the full task specification.
   In Codex use this entire literal script in a separate exec call. Replace \`mt#N\`
   with the actual ID. Omit the section filter, output directive and other statements.

   \`\`\`js
   text((await tools.mcp__minsky__tasks_spec_get({taskId:"mt#N",page:1})).content[0].text)
   \`\`\`

   Increase the literal page number from 1 through \`page.total\`, one call at a time
   in this conversation. Verify the same task, total and \`sha256\` and the digest
   of the joined content. Restart at 1 after any missing or changed page. A summary
   or grouped read cannot establish the record. Recheck the current revision before READY.
2. Check that the spec is substantive. An empty or title-only spec is itself a blocking gap:
   surface it now.
3. Do gate (e)'s check now, in the main checkout. Step 3 records the result and checks references
   added since.
4. **Heartbeat.** During this step and the premise audit, follow
   \`user-preferences.mdc §Progress heartbeats during tool-only stretches\`.
5. **Search BEFORE you write an ownership claim (mt#3806).** This applies when rescoping is about
   to put into the spec a claim about *who owns something* ("unowned", "no task covers this",
   "nothing handles this") or a file-level collision with named other work. Run the search that
   would falsify it FIRST: \`mcp__minsky__tasks_search\` with \`all: true\` for ownership, \`get_files\` or
   \`git_log --path\` for files (gate (g) check 1). **A negative ownership claim must cite the search
   that supports it, or not be written.** Gate (g) still runs in full at Step 3.
6. **Enumerate EVERY required-actions section, not just the template's (mt#4177).** This applies
   on a re-run, when the task already carries a gap report.
   - Grep the spec's headings for \`required actions\`, case-insensitively and at any depth. Later
     amendments use variants such as \`### Required actions added\` or
     \`### Further required actions\`.
   - The pattern over-matches on purpose, so sort the matches into OWED and RESOLVED. A heading
     like \`## Required actions resolved (2026-08-16)\` RECORDS a discharge; do not discharge it
     again.
   - Discharge each action in every OWED section before READY, or defer it explicitly with a
     reason. A second owed list is not optional context.
   - Name each section you found in the audit output, and which kind it is.

### Step 2.5: Premise audit

Answer all four checks below explicitly in your planning output, before the gate check. Give each
its own sub-section with its (i)/(ii)/(iii)/(iv) label. **READY recommendations, closure
recommendations, amendment recommendations, and new-task creation calls are blocked until all four
answers are stated.**

#### Premise check (i) — Open hypotheses

Does the parent investigation, or the spec being planned, explicitly leave premises open that this
task treats as settled?

- Name each open premise that is carried forward as a resolved fact.
- Identify what evidence or decision would resolve it.
- Either gate the task on that resolution, or rescope to be premise-independent.

If none exist, state: "(i) No open premises identified."

#### Categorization check (ii) — Scope/label fit

Does the plan rely on a categorization (scope label, file pattern, tier, classifier verdict), and
does it actually fit this change, or is it inherited from a heuristic built for another purpose?

- Name any categorization the plan depends on.
- Verify it was designed for this type of change, not just pattern-matched.
- If it is suspect, file a separate task to fix the classifier rather than building on its bad
  output. Do not proceed on a categorization you cannot validate.

If none is relied on, state: "(ii) No inherited categorization relied on."

#### Parallel-work check (iii) — In-flight overlap

Before recommending closure, amendment, or new tasks, run \`mcp__minsky__tasks_search\` with
subsystem keywords from the task being planned. Report any in-flight task that touches the same
files, subsystem, or problem class.

If there is no overlap, state: "(iii) No overlapping in-flight tasks found."

#### Framing check (iv) — Symptom vs. structure

Before recommending implementation, ask: "Is this fixing a symptom of a deeper structural issue?"
If fixes keep recurring in the same area (sanitizer iteration #N, prompt iteration #N, classifier
patch #N), surface the structural reframe as a follow-up RFC, even when shipping the tactical
patch.

**Socratic-premise sub-check.** Put the premise questions to yourself; do not wait for the user to
ask them: "What exactly is this fixing?", "What are the actual sub-operations of this thing, and
are they being conflated?", "Is this the third time we've patched this?" Decompose the operation
being patched into its parts, above all when stuck on a tactical recommendation; do not just
pattern-match on the shape of the cluster. If no structural reframe results, document why.

**Architecture-consistency sub-check (mt#1856).** A spec that proposes a **new capability,
abstraction, substrate, or module** must do one of these, or it fails this sub-check:

- (a) name **which existing pattern it extends**: a sibling ADR's capability slot (e.g., an ADR-002
  persistence-provider capability), an existing module's interface, or an established convention;
- (b) give **explicit justification for a new pattern**: why the existing pattern doesn't fit and
  what alternatives were rejected.

**Strategic frame.** Before you specify a fix, check for a named concept it belongs to (cockpit,
mesh, attention-allocation, asks, System 3*); do not take the request at face value. For connecting
a user's tactical ask to an existing frame, see the memory "Connect tactical asks to strategic
frames before specking".

**Design-intent-assertion citation sub-check (mt#1676).** This applies when the recommendation
depends on an **asserted claim about Minsky's design intent**, with phrases such as "X is part of
Minsky's design intent," "the right move per the strategic frame," "X is the role of surface Y,"
"this surface is for A, not B," "the design trajectory is Z". Either (a) **cite a specific corpus
source** (task ID, memory ID, Notion page ID, ADR number, CLAUDE.md section), or (b) **explicitly
disclaim it as a hypothesis** ("I'm asserting this without evidence; treat as hypothesis"). If
neither is present, the sub-check fails: surface the gap before recommending the action.

If no structural issue is suspected, state: "(iv) No recurring pattern identified; tactical fix is
appropriate."

${GATE_BATTERY}${ACT_ON_RESULTS}`,
});

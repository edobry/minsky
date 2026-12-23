/**
 * Step 4 of /plan-task: act on gate results, plus the key constraints.
 *
 * The pass/fail branches, the three-bucket gap classification, and the key constraints.
 * tests/domain/plan-task-halt-citation.test.ts asserts against the halt-condition list this
 * fragment carries.
 *
 * Extracted from skill.ts by mt#4698; the fragments are concatenated back in source order.
 */
export const ACT_ON_RESULTS = `### Step 4: Act on gate results

**What goes where (both branches).** The **task record** carries the structured detail in full:
premise-audit answers, per-criterion verdicts, gap report. Write it to the spec via
\`mcp__minsky__tasks_spec_patch\`. **Chat** carries 1-3 sentences of plain language (each branch below
says how many): what the task is trying to do, what the investigation found, what happens next, and
a \`minsky://task/mt%23<id>\` deeplink to the record. Never put the structured half in chat: NO gate
letters, premise-audit labels, or criterion tables (\`user-preferences.mdc §Plain-language first in chat reports\`,
\`communication-contract.mdc §The Tier-1 turn-report contract\`).

**Emit no raw HTML in chat** (mt#3371). The terminal prints the tags of \`<details>\`/\`<summary>\`,
\`<br>\`, \`<sub>\` and inline \`<table>\` as text and collapses nothing. In PR bodies and Notion pages
\`<details>\` works and stays available.

**All gate criteria pass:**

**First, a second reading for a plan that carries a sign.** Whoever wrote a plan cannot see its
gaps; a model that thinks differently can, and a gap found now costs a spec edit instead of the
work built on it. A reading costs a model run, so it goes to few plans, chosen by signs and not by
how hard the work feels. Run \`bun scripts/plan-reading-signs.ts mt#X\`. It reads the spec text and
prints the signs and \`read: yes\` or \`read: no\`:

- \`several-prs\`: the plan itself (not its Context, its out-of-scope text or a quotation) says the
  work lands as more than one pull request or phase;
- \`all-agents-rule\`: In scope changes a rule every agent loads (\`.minsky/rules/\`, \`CLAUDE.md\`,
  \`AGENTS.md\`);
- \`live-data\`: In scope changes stored data (a migration, a backfill, an \`--execute\` run).

If the command cannot run, apply the three signs to the spec by hand. A reading the principal asked
for counts as a sign. **On \`read: no\`, skip the rest of this paragraph and write nothing about it.**

On \`read: yes\`:

- **The reader is a model that did not write the plan:** \`fable\` for a plan by Opus or Sonnet,
  \`opus\` for a plan by Fable or by any other model.
- **In Claude Code:** one \`Agent\` call, \`subagent_type: "general-purpose"\`, \`model\` as above. **Elsewhere**
  (Codex, or no \`Agent\` tool): \`claude -p --model <reader> '<brief>'\` from a shell. Never a metered API
  key for this.
- **The brief is fixed, and carries none of your conclusions:** "Read the spec of task mt#X
  (\`mcp__minsky__tasks_spec_get\`, or \`minsky tasks spec get\`). You did not write it. Find what its
  author could not see: a premise nobody checked, a simpler way, a case the criteria miss, a step
  whose failure nobody would notice. At most five findings, the costliest first, each with the spec
  line it is about. Change nothing. If you find nothing, say so."
- **Act on each finding:** change the spec, or say in one clause why not. A change to \`## Scope\` or
  \`## Success Criteria\` re-runs the gates it touches.
- **Record it in the task**, a few lines, in its own section:

\`\`\`
## Second reading
Reader: <model>; plan by <model>. Signs: <signs>.
- Found: <finding>. Changed: <what changed in the spec | nothing, because ...>
\`\`\`

**A missing reader never stops the work.** One attempt: if the tool or the model is not there, the
call errors, or no answer comes, write \`## Second reading\` with \`Not done: <reason>\` and go on to
item 1. Do not retry in a loop, and do not ask the principal to arrange a reader.

1. Append a \`## Planning Audit (READY)\` section to the spec via \`mcp__minsky__tasks_spec_patch\`,
   with the full premise-audit answers and per-criterion verdicts.
2. Report in chat: 1-2 sentences on what was checked and why the task is ready, plus the deeplink.
3. Call \`mcp__minsky__tasks_status_set\` to transition the task to **READY**. (\`umbrella\` tasks have
   no READY: set IN-PROGRESS and stop there, skipping item 4; the work is done in their child tasks.)

   **state-ops kind — no-session walk (mt#455).** For \`kind: "state-ops"\` tasks, skip item 4
   except its request check and halt conditions: check those first, and stop if the request was for
   a plan or a halt holds. Do not invoke
   \`/implement-task\`: \`session_start\` refuses the kind. Walk the task in main-agent context instead:
   (i) \`tasks_status_set\` READY → IN-PROGRESS (a legal direct transition for this kind);
   (ii) do the investigation / state operation; (iii) record the deliverable in the spec via
   \`tasks_spec_patch\` under \`## Findings\`, \`## Outcome\`, or \`## Closeout evidence\`;
   (iv) \`tasks_status_set\` → DONE, which is refused unless that evidence section is populated. It
   is also refused while the spec has open boxes: the refusal lists them, and the same call with
   \`accounting\` (\`{"rest": "delivered: <where>"}\`, dropped or moved boxes by id) passes. Then
   continue the conversation's next step as usual.

4. **Check what the request that started this work asked for.** A request for a plan (plan,
   investigate, look into, what is the gap, bring to ready, research, analyze the spec) ends here:
   report the plan, name \`/implement-task mt#X\` as the next step, and do not start building. A
   request to work (build, implement, fix, do, work on; a worker's brief, \`/implement-task\`,
   \`/orchestrate\`) goes on.

   **Continue the lifecycle: invoke \`/implement-task mt#X\` directly.** Do NOT stop and hand the
   next-step instruction back to the user (memory \`4b83ff51\`).

   **Only halt before \`/implement-task\` if** one of these explicit halt conditions holds:

   - The user said something during planning that explicitly defers implementation ("don't implement yet", "just plan it", "I'll handle the impl").
   - The READY transition itself surfaced a new blocking signal (e.g., dependency status check failed mid-transition).
   - The task is gated on a principal-owned decision — and you can NAME which reserved category from \`principal-context.mdc §Decisions Eugene reserves\` it falls under.
   - The plan needs input from the principal, is uncertain, or is sensitive, each as
     \`key-workflows.mdc §Skill-chain semantics\` defines it.

   **The third condition is a positive citation test, not a judgment call (mt#3596).** Name the
   category out loud before halting on it. The closed list:

   - Naming (product names, customer-facing terms, domain naming that sets precedent, agent
     self-presentation to external parties)
   - Architectural moves that affect customer experience or product surface
   - Authorization for shared / production state changes
   - Scope changes to in-flight work
   - Vendor commitments
   - Framework choices when stakes are principal-level
   - Preferences that set a durable default (the default model, a standing tool or format
     choice). A one-off preference call is the agent's — make it and say what you picked.

   This is a COPY. The canonical source is \`principal-context.mdc §Decisions Eugene reserves\`: edit
   there first; if the two disagree, that file wins.
   \`tests/domain/plan-task-halt-citation.test.ts\` fails on divergence.

   **If you cannot name one, it is not a principal decision and the chain walks.** Ask positively,
   against the closed list; do NOT settle the question against the known-bad list below. A rationale
   that names no category is one of three things, none of them a delegation boundary:

   - **Low confidence.** Say so plainly and work more carefully. The tell: the halt follows a
     failure, an error, or a loss of confidence, not anything about the work itself.
   - **Missing information.** Run the lookup; \`/classify-before-deferring\` is for this.
   - **A real decision that is simply yours.** Make it, and say what you decided.

   Only when a category IS nameable does the halt stand, and then it routes through \`asks_create\`
   per the Ask-or-cite-ask paragraph below, never through chat prose.

   **Naming the category is necessary and NOT sufficient — cite the reserving ACT (mt#3855).**
   A reservation needs **principal provenance**, which is exactly one of three things: a quoted
   principal message, an ask response, or the LABEL of an option the principal explicitly selected.
   **Agent-authored artifact text is NOT provenance** — not a spec criterion, not an option's
   description or preview, not a PR body, not a memory. Citing your own prose as a decision record
   is self-citation (\`claim-confidence.mdc §The corpus is agent-authored\`).

   **An open question that itself falls in a category is the principal's even without such an act,
   unless a wrong answer costs only a quick edit** or no downside can be named (\`humility.mdc
   §Stakes filter\`). File the Ask
   BEFORE anything is built on it; its answer is the act. An agent's note that something is reserved
   counts neither way: judge the question itself.

   **Selecting an option endorses its LABEL, not a side-commitment buried in its preview.** To make
   such a clause binding, confirm it on its own before encoding it as a principal decision.

   **The first condition is a positive citation test too (mt#3855).** Quote the principal's words
   AND name which step the quote defers. **A request to EXPLAIN is not a deferral of the work being
   explained.**

   **A quote must SUPPORT the claim — this binds on both conditions.** Read the quote back and ask
   whether it states the thing you are about to attribute to it.

   **Worked examples:**

   - Valid: "Should this cockpit surface be called Attention or Inbox?" is **Naming**, and nobody has
     decided it. The halt stands and routes through \`asks_create\`.
   - No category: the agent halted on a planned task with "re-attempting the change that took
     production down is your call". The nearest category, production state changes, covers changing
     production, not writing code that still goes through review, CI and a merge gate. The chain
     walks.
   - A reservation the agent fabricated: it wrote "Principal approves the final hero headline before
     merge" into the spec itself, then halted an approved PR on that criterion and "naming".
   - A real quote that defers nothing: *"Hold on, help me understand the session film stuff. What's
     going on here?"* was cited as a pause on implementation. It names no step, so the chain walks.

   **Confabulated halt rationales** (illustrative, NOT the test — each names no category):

   - "Planning is the skill's scope; implementation is a separate skill."
   - "User might want to review the gate report before I proceed."
   - "The next move is user-driven."

   A request for a plan is not one of these: the check at the top of this item ends it.

   When a brief affirmative ("proceed", "continue", "go", "ok", "yes") arrives at any planning
   hand-off point, treat it as confirmation to walk the chain forward, NOT as acknowledgment to stop.

   **Multi-next-step disambiguation guard (mt#1842).** Before the chain-walk, check whether this task
   is one of several possible next moves: call \`mcp__minsky__tasks_parent <this-task>\`; if a parent
   exists, call \`mcp__minsky__tasks_children <parent>\`, pass the ids to \`mcp__minsky__refs_status\`
   for status and title, and count tasks in walkable state (TODO + spec-substantive, READY,
   IN-PROGRESS). If the count is ≥ 2, invoke \`/disambiguate-next\` and surface the option set in
   user-facing output BEFORE the \`/implement-task\` call. Exception: the prior agent turn explicitly
   recommended THIS specific task as next, and the user's brief affirmative followed that
   recommendation.

   **Ask-or-cite-ask at closeout (mt#2471).** This applies when a gate criterion surfaced a
   dependency or open question that is gated on a **principal-owned decision** (the spec records it
   as "principal wants further discussion" or "resolve before dependent impl", or the gate halted on
   "external decision the user owns"). Route it through the Ask substrate: file it via
   \`mcp__minsky__asks_create\` (kind \`direction.decide\`, packaged per
   \`humility.mdc §Escalation packaging\`, \`parentTaskId\` set) OR cite the id of an existing open ask
   that covers it. How to file, wait and keep working meanwhile:
   \`work-completion.mdc §Blocking operator Asks\`. Do NOT refer to the decision by pointer in chat
   prose ("the rail-axis discussion", "needs your call") and end the turn. For a NON-principal
   deferral (a next step that a lookup or standing default resolves), use
   \`/classify-before-deferring\` instead of an ask.

**One or more gate criteria fail:**

1. Task remains in PLANNING. Do **not** call \`tasks_status_set\` → READY.
2. **Classify every blocking gap before filing or reporting.** Identify independent work and
   schedule any external watchers first. Respect an explicit request to defer a step. Each gap is one
   of THREE kinds, and the gap report records which:

   - **agent-actionable** — YOU can discharge it, here, in this turn: a stale spec reference, a
     criterion grounded in something that does not exist, an unreconciled overlap with another task, a
     fix-shape call that names no reserved category. This is the largest bucket.
   - **operator-actionable** — a human has to act. **Positive citation required, exactly as a HALT
     requires one** (mt#3596, tests above): name which category from \`principal-context.mdc
     §Decisions Eugene reserves\` the open question falls in, OR quote the principal's words deferring
     this specific step. A gap that can cite neither is agent-actionable.
   - **self-resolving** — an external condition clears it on its own, with no operator involvement:
     an open PR merging, a CI run finishing, a deploy completing, a rate-limit window resetting. Gate
     (g) hits are USUALLY this kind, when the blocker is someone else's open pull request. Choosing
     to subsume or coordinate is yours to do.

3. **Write the structured gap report to the task spec** via \`mcp__minsky__tasks_spec_patch\`:
   append a section from this template. It does NOT go in chat.

\`\`\`
## Gap Report (PLANNING — not yet READY)

### Blocking gaps
- [criterion letter] [agent-actionable | operator-actionable | self-resolving] <what the spec says,
  what you checked, what came back>
- [criterion letter] [agent-actionable | operator-actionable | self-resolving] <...>

### Criteria that pass
- [criterion letter] <verdict, and what it rests on>

### Premise audit
<the four answers in full>

### Required actions before READY
1. <concrete action the user or agent must take: spec section, and the text to add or change>
2. <...>

To re-run the gate after fixes: \`/plan-task <task-id>\`
(The re-run enumerates EVERY required-actions section in the spec, not only this one: Step 2
item 6. A LATER list may be appended; do not renumber this one.)
\`\`\`

   **If gate (o) failed because the asserted cause was tested and did NOT reproduce, ALSO write the
   falsified banner (mt#4561).** Only the banner makes that readable to later agents and checks.
   Prepend it to the spec, **above \`## Summary\`**:

\`\`\`
> **PROBLEM STATEMENT FALSIFIED — YYYY-MM-DD.** Gate (o) did not reproduce the cause this spec
> asserts. Evidence: \`## Gap Report (PLANNING — not yet READY)\`. Do not implement or recommend
> this task until the problem statement is re-established.
\`\`\`

   \`PROBLEM STATEMENT FALSIFIED\` is a literal token (\`FALSIFIED_BANNER_TOKEN\` in
   \`.minsky/hooks/check-task-spec-read.ts\`): do not paraphrase it, and do not move it below a
   heading, because the check honours it ONLY in the top block. Write it now, when you KNOW the
   verdict; do NOT infer a verdict from prose later.

4. **Choose how to route a principal-owned decision before filing.** For a direct in-chat choice use
   \`AskUserQuestion\` (options inline). For an operator Ask follow
   \`work-completion.mdc §Blocking operator Asks\`. If independent work remains, file asynchronously and
   retain the receipt. If the decision gates all remaining work, use \`blocking: true\` with a fresh
   receipt. For an existing Ask, keep its id and original receipt instead of filing again. Use
   \`mcp__minsky__asks_create\` for a new Ask, packaged per \`humility.mdc §Escalation packaging\`. Do NOT
   bury the decision as a bullet inside the spec's "Required actions" (mt#3369).

5. **Emit a plain-language chat message**: 2-3 sentences naming what the task is trying to do and
   what actually blocks it, with the deeplink to the recorded gap report. If step 4 filed an ask, cite
   the ask id (\`[ask#N](minsky://ask/<uuid>)\`) so the principal knows a decision is queued for them.
   While work or a supported wait remains, send this as a progress update and keep the turn active.

6. **Handle each gap in the same turn.** Apply every relevant branch.

   - **Every gap self-resolving → do NOT stop. Arm a watcher and say so.** In the main checkout, arm
     one background poll on the specific unblocking event, per
     \`work-completion.mdc §External self-resolving waits\`, and close in the shape that rule
     prescribes: "PR #N is what this waits on; I've armed a poll and will re-run the gate when it
     merges — no action needed from you." Ending with "re-run the gate once #N merges" hands the wait
     to the operator; do not do that.

     Use \`mcp__minsky__pr_watch_create\` only with a session, passing \`session\`: it does not push, and
     its wake reaches you only through a later allowlisted tool call for that session
     (\`src/mcp/middleware/wake-enrichment.ts\`).
   - **Any gap agent-actionable → do NOT stop. Discharge it in THIS turn, then report what you
     did.** Repair the stale ref, write the missing criterion, do the reconciliation, make the call.
     If discharging it changes what the task needs, re-run the gate on the repaired spec rather than
     ending on a report about it.
   - **Any gap operator-actionable → pause the gated action** once the citation holds. When only the
     decision remains, adopt the same Ask with its id and receipt per
     \`work-completion.mdc §Blocking operator Asks\`. Keep the turn active and renew pending waits.
     After successfully claiming the answer, honor the decision and re-run the gate if authorized. If
     the wait is unarmed, report the gap and the existing Ask without filing another.

   **Why this step exists:** mem#641 (the watcher), mt#4694 (the three kinds).

## Key constraints

- **Never set DONE** — only the merge + post-merge audit flow does that, except for \`state-ops\` tasks
  (Step 4).
- **Never start a session** — that is \`/implement-task\`'s responsibility.
- **Create tasks only through \`/create-task\`**, gate (f)'s subtasks included.
`;

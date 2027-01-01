---
name: handoff
description: >-
  Write on handoff, summary, what we did, where do we resume, 3+ PRs,
  2+ MCP disconnects or 2+ retrospectives. Read on handoff <id>, handoff mem#N,
  resume from handoff, pick up the handoff, continue from <handoff ref> (link/id),
  opening handoff memory.
user-invocable: true
---

# Handoff Skill

When a supervisor changes apps, use `/move-supervisors` alongside this handoff.
Only the named successor may take over after release. Keep the request audit below.

Produces a standardized end-of-conversation summary capturing what he wants to reach in his own words, shipped work, what was tried and rejected, queued work, process artifacts, and recommended next sessions. Distinct from `/retrospective` (failure analysis) and `/incident-memo` (multi-incident synthesis): handoff is the multi-success state-capture for resumption.

The structured payload (work queue: task ids + statuses + next actions + operational notes) is
persisted as a **succession-origin work package** — a claimable `kind: "work-package"` task
whose spec is the briefing (ADR-046, mt#2911; this replaced the mt#2827 memory record). Chat
only ever shows a pointer to that record plus a plain-markdown human summary — the chat prose
is advisory, never the source of truth.

## Arguments

To resume, supply a work package or legacy handoff memory reference.
To write, optionally supply a hint about what to focus on (e.g., "for next agent," "summarize the bypass cluster"). If omitted, summarize the entire current conversation.

## When to invoke

Bare `handoff` produces a handoff, while `handoff` plus a reference consumes one.

**Receiving.** Go directly to [Continuation guidance](#continuation-guidance-for-the-receiving-conversation)
for `handoff <id>` (including `handoff mt#N` and `handoff mem#N`), "resume from handoff",
"pick up the handoff", "continue from <handoff ref>", or a fresh conversation whose first
message names a handoff memory. If the reference is unclear, ask which handoff to read.

**Writing.** Use [Process](#process) for the following requests and signals.

- **Explicit user requests**: "handoff," "summary," "what did we do," "where do we resume," "give me a status," "produce a handoff for the next agent"
- **Auto-trigger signals** (no explicit invocation needed):
  - Conversation has shipped **3+ PRs** in this session
  - Conversation has run **2+ retrospectives**
  - Conversation has hit **2+ MCP disconnects** (operational friction signal)
  - User signals end-of-session intent ("stopping here," "let's pick this up later," "I need to step away")
- **Not a trigger**: an approaching compaction or a context-density indicator. The same chat goes on
  afterwards, so save its state with `/smart-compact`. A reading marked `ESTIMATED` measures against
  an assumed context window that may be several times too small (mt#4968): compare it with Claude
  Code's own status line (`context_window.used_percentage`) first, and never relay it as fact.
- **Skip** if the conversation is short and single-purpose (one PR shipped, one task done) — a normal end-of-turn summary suffices, not a full handoff.

## Process

### 0. Check every request and every direction he typed

**A chat, or a move of chats, is finished only when the request audit reports 0 gaps and no
direction without a record.** Silence from him means open, not done.

**A direction is not a request.** A goal, a strategy, a principle or a proposal he approved outlives
the work. No answer, merged PR or task about the topic finishes it; it stays, in his words, until he
ends it. An answer settles a question and nothing else.

1. `bun scripts/request-audit.ts extract` lists his messages, what the chat said that he never
   answered, and Codex inputs whose author is unverified. For a move, include every old chat and
   its predecessors back to the first with `extract <chat id> ...`.
   A Codex chat can show zero personal messages when its local identity matches and a
   recognized delivery from another chat accounts for the input. The peer count tells you
   how many messages were excluded from his words. Still judge unanswered questions, check
   every predecessor and account for the delegated work. A zero count settles none of these.
   If a continuation is missing or changed, recover it before relying on the audit.
2. Judge each message as the command explains and record where each chat came from.
   For `from: "unverified"`, keep the text and ID. A sender label may be a paste. Neither matching
   words nor timing proves who sent it. Account for a possible request and keep it open as a gap
   if unresolved. Never use disputed text as his answer, approval, withdrawal or standing direction.
3. Close every gap: file or extend a task and tell its owner, or put the question to him in an ask.
   Work this chat leaves behind goes into the package of step 8, which is then its owner.
4. Put every direction on record in his own words: in the Direction section of its area's task, or
   in a memory when it applies to all work. Quote it in the package of step 8 as well. Never reword
   it; your reading may stand beside it, marked as yours.
5. `bun scripts/request-audit.ts check <folder> --brief <task id of the package>`, after step 8
   (`--last` only when no chat follows this one). Give its counts in the handoff. While it exits
   non-zero, write "not finished" with the numbers, and list the rows.
6. Show him the directions from `directions.md` in that folder, one line each with his words, and
   ask what is missing or wrong. He sees that faster than any check does. Ask in a message of its
   own, right after the handoff summary: the summary itself stays a state document.

For a move, a separate agent then samples 30 requests and traces each one to its owner. The folder
holds his private messages: quote none of them in the repository, a PR or a log. His directions are
quoted in a Direction section, a memory, the package and the chat with him, and nowhere else.

### 1. Identify what he wants to reach

Lead the handoff with every goal, strategy, principle and approved proposal he stated, in this chat
and in the chats it took over from. Quote each one in his own words, with date and chat; quote an
approval together with the proposal it answered. Take them from step 0's list. Do not paraphrase,
and do not stop at his first request: a reworded or missing direction is how one gets lost. Then
say in one line what triggered this conversation. The next agent gets the "why" before the "what."

### 2. Survey shipped work

Walk the conversation for:

- **Tasks transitioned to DONE** or IN-REVIEW with merged PRs — list with task ID, title, and merged PR number
- **PRs merged** — by PR number, with merge commit hash if visible
- **Status changes** of importance (TODO → READY escalations, BLOCKED → unblocked)
- **Production-effective deliverables** — services restarted, env vars set, infrastructure changed

List format: one `-` bullet per item — task ID, status, what shipped. Handoff chat output
never uses pipe (`|`) tables; see `## Output format` below for why.

### 3. Survey process artifacts

Durable changes that aren't code:

- New / updated **memory entries** (`mem#N`)
- New / updated **CLAUDE.md or `.minsky/rules/*.mdc` rules**
- **Notion memos** posted (with URL)
- **Skills added or modified** under `.minsky/skills/`

These survive the conversation; the next agent finds them when it looks, so name each one with its id. Calling them out reminds the user what changed in the system, not just in the codebase.

### 4. Survey queued work

Tasks filed but not implemented in this conversation:

- **TODO** — newly filed, not yet planned
- **PLANNING** — being investigated, not yet ready to implement
- **READY** — bumped or filed-as-ready, awaiting `/implement-task`
- **IN-REVIEW** — PR open, awaiting merge or further iteration

For each, name the task ID, status, and one-sentence scope. Do NOT exhaustively list pre-existing tasks unrelated to this conversation.

**Every item in this section MUST carry a real task id. If you have identified work and there is
no task for it, FILE IT — with `/create-task` — BEFORE writing the handoff.** The handoff RECORDS
the queue; it does not substitute for it. A memory is read only by whoever dereferences that one
pointer; a task is in the queue, routable, and surfaced by `tasks_list` and the cockpit. There is
no such thing as a queued item that is "noted here for now" — that is an unfiled item wearing a
filed item's clothes, and this section is where it becomes invisible, because the section looks
like it already accounts for everything.

Originating incident (2026-08-18): this section accepted the line _"Run-folding — NOT YET FILED.
This is the top next action."_ — the principal's own request, self-labelled as unfiled, sitting in
a list of filed items and named as the highest priority. The same handoff DID file two
lower-priority tasks, so this was not running out of time; the format simply permitted prose where
a task belonged. The principal caught it: _"why did you leave that one task unfiled...? how are we
supposed to work on it exactly..?"_

**Status values in this section are a WRITE-TIME SNAPSHOT, not live state.** Say so, with a
timestamp, rather than writing them as present-tense fact — the receiving side re-derives them
with `refs_status` (see `## Continuation guidance`) and needs a baseline to diff against. This is
the ref-shaped case of the general rule in step 5.

### 5. Identify open threads

What's mid-flight or unresolved?

- PRs awaiting review or merge
- Investigations that surfaced a problem but didn't fix it
- Spec calibrations the user might want to review before implementation

**Ask-or-cite-ask for principal-gated threads (mt#2471).** If an open thread is gated on a
**principal-owned decision** (architectural direction, scope, framework, naming — the kinds
`humility.mdc` reserves for the principal), do NOT surface it as chat prose ("X needs your
call", "that decision is yours") and end the handoff. Route it through the Ask substrate:
file it via `mcp__minsky__asks_create` (kind `direction.decide`, packaged per
`humility.mdc §Escalation packaging`) OR cite the id of an existing open ask. Chat prose
evaporates and never reaches the attention surface; an ask persists and is answerable on the
cockpit `/ask` surface. (For a non-principal next-step a lookup or standing default resolves,
that's a normal "Suggested next sessions" entry, not an ask.) This is the handoff enforcement
of the escalation-packaging family (mem#258; R4 2026-06-12 was an end-of-session
handoff that named the mt#2372 lens decision in prose with no ask).

**A thread that names concrete actionable work needs a task id too.** Step 4's requirement is not
escaped by moving the item down here. Distinguish the two shapes: a genuinely OPEN QUESTION
("should the rail axis be time or task?") belongs in this section as prose, and a decision the
principal owns routes to an ask per the paragraph above; but "the merged work caused a UI
regression" is WORK, and work carries an id. If you cannot tell which you are writing, ask whether
someone could be assigned it — if yes, file it.

**Claims about substrate state that are NOT task/PR/ask refs must be re-derived or timestamped.**
`refs_status` re-validates ref-shaped claims, and the receiving side is instructed to run it — so
those are covered. Nothing covers the rest: a backlog count, a queue depth, a review or deploy
state, a service's health, "N items are unprocessed", "nobody has looked at X". Before writing one,
either **re-derive it at write time** (run the sweep, read the endpoint, query the count) or
**write it as an explicitly timestamped snapshot that names what settles it** — "as of 2026-08-18
19:36Z, four logs were past threshold (settle: `observability_calibration-review`)" — never as
present-tense fact. **Include the DATE, not just the time:** a handoff is often
read hours or days later, and a bare `19:36Z` is ambiguous across a midnight boundary — which defeats
the baseline it exists to provide. Staleness cannot be detected against a baseline that was never
recorded.

**A snapshot with no settler is an authoring defect, because a timestamp gives the reader nothing to
RUN.** A date says WHEN the claim was true; it cannot say whether it is true NOW, and the receiving
side is instructed to check before repeating it (`## Continuation guidance` step 3). Naming the
command is what makes that instruction executable — without it the successor's only honest label is
`unknown` per `claim-confidence.mdc`, which wastes the snapshot you took the trouble to record.

**Characterizations need the ARTIFACT to read, not a command to run.** A sentence asserting what a
state MEANS — "that ask is a real unanswered question, not debris"; "this task is still blocking X" —
is an agent-authored judgment (`claim-confidence.mdc §The corpus is agent-authored`), and **no status
command can falsify a judgment.** The tell is a judgment word — _real, genuine, still, merely,
debris, blocking, actually, worth_ are the common ones, not the whole set, so match on the SHAPE (a
verdict about the state rather than a reading of it) rather than on this list. Record **where the judgment came from** — the ask's body, the PR's diff,
the spec section — so the successor can re-form it instead of inheriting it.

**Originating incident — the characterization half** (2026-08-20, mem#1166): a handoff called ask#9278 _"a real unanswered question,
not debris"_; the next session re-derived the ask's STATE correctly with `refs_status`, reported
"Still yours," and the principal answered _"looks like it was resolved...?"_ They were right — the
ask's own title began _"RESOLVED — reviewer restored…"_ and its question opened **"RESOLVED. No
action needed from you."** The state check passed and the
wrong claim rode straight through it, because the inherited sentence was never a claim about the
state column at all.

**This is the failure that survives doing the ref check correctly**, which is what makes it worth
its own instruction. **Originating incident — the state-claim half** (2026-08-18, mem#1089): a handoff re-derived all six of
its task refs with `refs_status`, said so in its own header, and then asserted in a narrative
section that a calibration backlog was _"the genuinely unactioned item from that session … none was
reviewed."_ A pass had cleared that backlog 49 minutes before the handoff was written. Every
pointer in the record resolved; the false claim was in the prose, where there was no pointer to
validate. The next agent acted on it and found the work already done.

**List what was tried and rejected, and why.** The next agent starts cold, and the first idea it
has is usually the one this conversation already had. Without this list it walks the same dead ends,
or redoes the whole investigation to be sure. Walk the conversation for every approach that was
attempted, measured or seriously considered and then dropped, and write one line each:

- **what** was tried, concretely enough to recognise it (the command, the design, the file);
- **why** it was dropped: what was observed, with the number or the error where there was one;
- **what would change that**: the condition under which it is worth trying again, or "nothing: it
  cannot work, because ...".

This is not the investigation log (see the anti-patterns): the log is the path, this is the list of
doors found closed. A rejection that was a guess and not an observation is marked as a guess, so
the successor may test it. If nothing was tried and dropped, write "Nothing was tried and
rejected" and why (for example: the first approach worked). The list goes into the package as
`## Tried and rejected`; the package is refused when that section is missing or empty, and
`tasks_package_succeed` refuses in all of its forms: without a new briefing it checks the stored one.

### 6. Recommend next sessions

In **priority order**, list 1-4 specific next-session kickoffs. Each entry:

- The exact slash command (`/implement-task mt#X`, `/plan-task mt#Y`, etc.)
- One-line rationale ("highest leverage; closes the silent-failure detection gap")

Order by impact, not by task ID. The first item should be the one you'd start with if you only had time for one.

### 7. Recommend resume location

State explicitly: **resume in same conversation OR new session.** Apply this rule:

- **Resume in new session if** any of: conversation has 4+ PRs merged, 2+ MCP disconnects, 2+ retrospectives, or fresh task scope (different concern from current work)
- **Continue same session if** none of the above AND there's a specific cheap continuation (one more commit on an open PR, one merge)

When in doubt, recommend new session. Cost of fresh-context restart is low; cost of context-collapse mid-action is high.

### 8. Write the durable payload: succeed the package you hold, or mint one

Before rendering anything to chat, persist the full structured handoff payload as a
claimable `kind: "work-package"` task — the durable, machine-checkable artifact (ADR-046,
mt#2911; it replaced the mt#2827 memory record); chat prose is advisory only. **Which write
depends on whether this conversation already holds a package** (mt#5133):

- **This conversation CLAIMED a work package** — it ran `tasks_claim` on one, or the prompt
  that started it named a package it then claimed per `## Continuation guidance` step 1 —
  → call `mcp__minsky__tasks_package_succeed` on THAT package and **mint nothing**.
  ADR-046 decision 3 is mutate-plus-log: the package row persists across hops, and a
  handoff is the act by which it re-enters the pool carrying state. Pass `taskId` (the
  package you hold), `notes` (the outcome: what shipped, what remains, the judgment that
  must survive the fold) and `spec` — the full replacement briefing below, exactly as a
  create would take it. The command replaces the member set from the briefing's
  `## Members`, replaces the spec, appends a `succession` transfer under your identity,
  renders the whole transfer log into a `## Transfers` section of the spec, and releases the
  claim so the SAME package returns to READY. There is no predecessor to close, because
  nothing new was minted — minting per hop is what produced the 7-link chain
  mt#5030 → … → mt#5119 with its origin still open.
  - A package whose members are ALL finished has nothing left to re-offer: the command
    refuses an empty member set. Leave the members as they are and the lifecycle sweep
    (mt#5132) completes the package, or set it DONE directly — do not mint a new one to
    carry an empty queue.
  - The same refusals as a create apply (an unresolvable cited ref, a missing required
    section), plus one more: a package that is not IN-PROGRESS is refused — succession is
    the act of the conversation that holds it. If your claim was released underneath you
    (the sweep's staleness backstop, or another conversation's release), re-claim it first
    if it is READY; if it is DONE/CLOSED, mint as below.
- **This conversation claimed nothing** → call `mcp__minsky__tasks_create` with
  `kind: "work-package"` as before; the briefing is the same either way.

- `title` (create only): `Handoff: <short cluster description>`
- `spec` — the **briefing**, built from steps 1-7 as plain markdown (same no-tables
  discipline as chat output, step 9), with the succession-origin sections the create seam
  validates (the succeed command runs the same validation):
  - The line `Origin: succession` near the top.
  - The line `Duplicate check: no candidates found.` (or the candidates).
  - `## Situation` — first his directions, each quoted in his own words with date and chat
    (step 1; the request audit refuses a package that only rewords one), then what shipped and what process
    artifacts landed (steps 2-3), and where things stand now.
  - `## Decisions` — contestable judgment made on the principal's behalf, each with its
    rationale: the reasoning that must survive the fold.
  - `## Tried and rejected` — step 5's list: what was tried, why it was dropped, what would
    change that. Required: the create and the succeed both refuse a briefing without it.
  - `## Provenance` — which conversation wrote this, when, and from what evidence; any
    non-ref state claim carries its as-of timestamp plus the command that settles it
    (step 5's discipline).
  - `## Members` — the queued work from step 4 as an ordered list, each entry a task ref
    (`mt#N`) with a one-line rationale. **Every queued item carries its task id**, without
    exception — the receiving agent re-validates the whole queue with one `refs_status`
    call, and that call has nothing to pass for a prose item. An un-ref'd bullet is silently
    dropped from the re-validation, so the successor inherits it as if it had been verified.
  - Open threads, suggested next sessions, and the resume recommendation follow as ordinary
    sections.
- The create REFUSES an unresolvable cited ref (any `mt#N` / `ask#N` / `mem#N` / `ws#N` that
  does not exist — mem#676 R5's phantom-citation class, now structural) and a missing
  required section. Fix the briefing and re-create; do not route around the refusal.
- A member already queued by another open package comes back as an ANNOTATION naming the
  sibling — record it in the briefing's open threads ("coordinate, don't race"), it is not a
  refusal.

On the CREATE branch, then call `mcp__minsky__tasks_status_set` to move the new package
`TODO → READY` — a handoff package is open for claiming the moment it is written. (READY →
IN-PROGRESS is reserved for the claim path; the successor runs `tasks claim`, not a status
set.) On the SUCCEED branch the release inside the command already returned the package to
READY; there is no status to set.

Capture the package's `mt#N` id — the one you succeeded, or the one create returned — the
chat pointer in step 9 cites it.

### 9. Render chat output: pointer + summary, no tables

Chat output is a **pointer plus a compact human summary** — never the full payload restated,
and never a substitute for the durable record written in step 8. Render:

1. A `minsky://task/mt%23<n>` deeplink to the work package from step 8, per
   `cockpit-deeplinks.mdc` (label: the bare `mt#<n>` ref, or a short readable description).
   Also state the id in plain text beside the link (e.g. "work package mt#4800") — if the
   link degrades or the paste mangles the URL, the bare id alone recovers the briefing via
   `tasks_spec_get`.
2. A **plain-markdown** summary per `## Output format` below — headings and `-` bullet lists
   only. **Never render a pipe (`|`) table or Unicode box-drawing characters anywhere in
   handoff chat output** — see "Why no tables" in `## Output format`.

## Output format

Lead with the durable-artifact pointer from step 8, then the plain-markdown summary. Use this
exact structure:

```markdown
Handoff package [mt#<n>](minsky://task/mt%23<n>) recorded: <short cluster description>

## Handoff — <short cluster description> (<date range>)

**Requests:** <counts from the audit> — finished | not finished, N gaps: ...
**Directions:** <how many on record, ended by him, without a record>

### What he wants to reach

- "<his words>" (<date>, <chat>) — <your reading, marked as yours, or nothing>
- "<his yes>", to: "<the proposal he approved>" (<date>, <chat>)

<!-- One line per goal, strategy, principle and approved proposal, from step 0's list. Never
reworded, and never only his first request. Write "None stated." when the audit found none. -->

**Started by:** <one line on what triggered this conversation>

### What shipped (production-effective)

- **mt#X** task description (PR #N) — what changed
- **mt#Y** ...

### Tried and rejected

- <what was tried> — dropped because <what was observed>; worth another try only if <condition>

<!-- Step 5's list. "Nothing was tried and rejected", with why, when that is the case; never leave it out or empty. -->

### Process artifacts landed

- New rules: ...
- New / updated memory entries: ...
- Notion memos: ...

### Queued (filed, not implemented)

<!-- The task id is MANDATORY on every line here, not illustrative. A bullet with no id does
     not belong in this section — file the task first (step 4). Statuses are a write-time
     snapshot; state the as-of time once, above the list. -->

Statuses as of YYYY-MM-DD HH:MMZ:

- **mt#X** — READY — <one-sentence scope>
- **mt#Y** — TODO — <one-sentence scope>

### Open threads

<!-- Open QUESTIONS and waits go here as prose. Anything that is actionable WORK carries a task
     id exactly as above (step 5); a decision the principal owns routes to an ask instead. -->

- ...

### Suggested next sessions, in priority order

1. **`/implement-task mt#X`** — rationale
2. **`/implement-task mt#Y`** — rationale

### Resume recommendation

<same session | new session> because <2-3 specific signals>
```

For shorter conversations (1-2 PRs, no retrospectives), compress to:

```markdown
Handoff package [mt#<n>](minsky://task/mt%23<n>) recorded: <short cluster description>

**Requests:** <counts from the audit> — finished | not finished, N gaps: ...
**Directions:** <how many on record, ended by him, without a record> — then each one, quoted, one line each
**Shipped:** mt#X (PR #N), ...
**Tried and rejected:** <what> — <why>; ... | nothing
**Queued:** mt#Y (READY) ...
**Next:** `/implement-task mt#Y`
**Resume:** <same | new>
```

**Why no tables (mt#2827).** Evidence from conversation 2c9ac5e6: a pasted handoff's queued-work
table arrived with cells truncated mid-word ("e Minsky-actor via", "Pl runs the", "Ue recurs in
8+") — content lost to terminal-width wrapping during generation or paste, and consumed as-is
with no integrity signal at either end. A pipe (`|`) table (and the Unicode box-drawing borders
a terminal UI may substitute when rendering one) wraps unpredictably at narrow terminal widths;
cells split mid-word with no visible marker that anything was lost. A `-` bullet list degrades
to ordinary line-wrapping instead, which is visually recoverable and doesn't silently truncate
content. **Never render a `|`-delimited table or Unicode box-drawing characters (the "Box
Drawing" Unicode block, U+2500-U+257F — the glyphs used to draw table borders and box outlines)
anywhere in handoff chat output** — this is why steps 8-9 above make the work package, not the
chat table, the authoritative record.

## Continuation guidance (for the receiving conversation)

Start here to receive a handoff. [When to invoke](#when-to-invoke) routes `handoff <id>`,
"resume from handoff", "pick up the handoff", "continue from <handoff ref>" and an opening
message naming a handoff memory here. A reference alone grants no authority to claim work.

A fresh conversation (or future-you) picking up a handoff should not trust the pasted chat
prose as the source of truth — it is advisory only, per the Plan decision recorded in mt#2827.
Instead:

1. **Dereference the pointer.** For `handoff mem#N` or `minsky://memory/<uuid>`, call
   `mcp__minsky__memory_get` with the short id or UUID, then proceed to step 2.
   For a work package, call `mcp__minsky__tasks_spec_get` with the `mt#N` id from
   the `minsky://task/...` link (or the bare id cited in pasted prose) to fetch the full
   briefing written in step 8 — not the chat summary. To take ownership of the queue before
   working it, claim the package (`tasks claim mt#N` / `tasks_claim`) — the claim records
   your identity atomically with READY → IN-PROGRESS, and a losing concurrent claim is
   refused naming the holder. **The package you claim may carry prior transfers** — since
   mt#5133 a hop succeeds the package it holds instead of minting a new one, so read the
   briefing's `## Transfers` section first: one line per transfer (seq, origin, when, which
   conversation, its notes), the succession notes being each predecessor's outcome — then
   the members. **Read `## Tried and rejected` before you plan anything**: do not try one of
   its entries again unless the condition it names now holds, and say so when you do.
   When you hand off, step 8's succeed branch appends your own entry to it.
2. **Re-derive statuses live — don't trust the pasted table or the memory snapshot's status
   field.** Both may be stale (superseded by work that happened after the handoff was written)
   or, for pasted prose, corrupted by paste/terminal-wrap. Call `mcp__minsky__refs_status` with
   the full list of refs from the briefing — task ids, PR numbers, and asks / memories /
   workspaces by either their `ask#N` / `mem#N` / `ws#N` short id or their uuid. One call
   re-validates the whole queue against live state (task status, PR merge state, ask response
   state) in a single round trip — or `mcp__minsky__tasks_status_get` per task id if only task
   statuses are needed. Pass every ref to this one call; do NOT hand-route asks or memories to
   `asks_get` / `memory_get` around it. Handoffs used to do exactly that, because before mt#3354
   the short-id forms came back `found: false` — a silent misread, not a missing record. That is
   fixed; the workaround is now just an extra round trip that can drift out of sync with the rest
   of the queue. The rows for asks / memories / workspaces also carry the full `uuid` (mt#3685),
   so a linked citation — `[ask#N](minsky://ask/<uuid>)` per `cockpit-deeplinks.mdc` — needs no
   second per-entity lookup; use it, especially in a closing message handing the principal
   pending decisions (mem#623 R4).

3. **Re-check the two claim classes `refs_status` cannot reach — before repeating either to the
   principal.** Step 2 covers ref-shaped claims and nothing else, so a payload can pass it
   completely and still carry a false sentence in the prose between its pointers:

   - **A non-ref state claim** (a backlog count, a queue depth, a deploy or service state) carries
     the command that settles it, per step 5 of `## Process`. **Run that command.** If none was
     recorded, the claim is `unknown` per `claim-confidence.mdc` — say so rather than repeating it,
     and do not upgrade it by re-deriving something adjacent.
   - **A characterization** — what a state MEANS, marked by a judgment word (e.g. _real, genuine,
     still, merely, debris, blocking_; the list in step 5 is illustrative, so match on the shape) —
     is settled by **opening the artifact**, never by
     a status call. Read the ask's body, the PR's diff, the spec section. A status call returning
     exactly what the handoff predicted is not corroboration here: it is silent on the question.

   Include causal explanations ("that is why") even when the surrounding facts check out.
   In your working record, name each characterization, the artifact you opened and what it
   confirmed or contradicted. Mark an unsettled characterization `inferred` in that record
   and say why. Its truth remains `unknown` when reporting to the principal. If you found
   no characterizations, record that explicitly.

4. **Proceed from the live-verified queue**, not from the briefing's status snapshot or
   any pasted-prose summary. (The briefing's member rows carry `status_at_write` — a
   staleness baseline for exactly this comparison, never an authority.)

This makes a corrupted or partial paste recoverable by construction: the pointer alone —
`tasks_spec_get` followed by `refs_status` — reconstructs the full, currently-accurate work
queue, independent of whatever text actually survived into the chat.

## Anti-patterns

- **Don't include investigation logs.** The conversation has the journey; the handoff has the destination. Raw debug output, MCP errors, dismissed reviewer findings — all noise for the next agent. The approaches that were tried and dropped are NOT log: each goes in `Tried and rejected` with its reason (step 5), one line, without the path that led there.
- **Don't enumerate every task in the system.** Only tasks this conversation touched (filed, edited, merged, escalated). The reader can `tasks_list` for the rest.
- **Don't editorialize the work.** "We did great work today" is editorial. "mt#1556 + mt#1558 merged; reviewer service is healthy" is factual.
- **Don't repeat the retrospective.** If the conversation ran a retrospective, link to where it was produced (in chat or in Notion); don't re-narrate the analysis.
- **Don't speculate about next steps the user hasn't endorsed.** Recommend "the work that's filed and READY," not "things I think we should also do."
- **Don't render pipe tables or box-drawing characters.** A `|`-delimited markdown table (or the
  Unicode box-drawing a terminal UI may render one as) wraps unpredictably and can truncate
  cells mid-word with no visible integrity signal (see `## Output format`'s "Why no tables").
  Use `-` bullet lists for every section, including the queued-work list.
- **Don't record unfiled work in the queued section.** `NOT YET FILED` in a list of filed items is
  the failure this format must not accept — file it, then list it. The same applies to actionable
  work hidden in `Open threads`: if someone could be assigned it, it has an id.
- **Don't assert un-derived substrate state.** Re-deriving task refs does not verify a backlog
  count, an ask state, or a deploy state — those carry no ref for `refs_status` to check. Re-derive
  it at write time, or write it with an as-of timestamp AND the command that settles it. A record
  can pass every pointer check it has and still be wrong in the prose between them.
- **Don't repeat a handoff's claim to the principal at verified altitude without probing it.** This
  is the READ-side twin of the bullet above, and the two fail independently: that one is about what
  you WRITE into a handoff, this one about what you SAY after reading one. A handoff is a durable,
  authoritative-looking artifact, so its sentences arrive already sounding checked — you have less
  reason to doubt a claim you inherited than one you formed yourself, which is exactly backwards.
  Before a handoff's claim enters a principal-facing message, run its settler (state claim) or open
  its artifact (characterization) per `## Continuation guidance` step 3, or label it `unknown`.
  Originating incident (2026-07-22, mem#676): mem#673 recorded _"`hook-files.mdc` exceeds the 15K
  ceiling → EVERY commit currently needs `MINSKY_SKIP_SIZE_BUDGET=1`"_. It was **already false when
  written** — the rule had been split and verified under the ceiling ~23h earlier — and the next
  session repeated it to the principal verbatim, inside a planning report, at verified altitude. One
  ~10s command falsified it.
- **Don't end with a question.** The handoff is a state document. If a question is needed, it goes in a separate turn. Step 0's question about his directions is always needed, and goes in the message right after the summary.

## Key principles

- **Audience: the next agent (or future-you), cold start.** Write so a fresh context can pick up without rereading the conversation. Cite task IDs and file paths concretely.
- **State, not narrative.** What IS, not what HAPPENED. Past-tense "shipped" is OK; "we then decided to..." is not.
- **Tight is better than complete.** A 200-line handoff is unread. A 60-line handoff is consulted. Default to compression; expand only when the cluster is genuinely complex.
- **Cite durable artifacts by path.** "`mem#607`" not "the memory we updated." "CLAUDE.md `Recovery layer spec discipline` section" not "the new rule."
- **Recommendation, not menu.** "Start with `/implement-task mt#1310`" is actionable. "Here are the open tasks" is a tasks-list copy.
- **Handoff is a distinct artifact from a normal turn-end report.** A short conversation (1-2 PRs, no retrospectives) that doesn't meet this skill's auto-trigger thresholds should still close with a Tier-1 turn-end report per `communication-contract.mdc` (BLUF: what happened / what you need to know / what's next) — not a compressed handoff. Invoke this skill's full structure only when the auto-trigger signals above actually fire.

## Citing uuid-keyed records (mt#2696)

Memories and Asks are keyed by Postgres `uuid` primary keys, not by a stable name
like a task ID or a rule section. When a handoff cites one, the id form used
determines whether the next agent can actually dereference it:

- **MUST** carry the **short id** (`mem#N`, `ask#N`, `ws#N`), linked with the
  full UUID when you have it.
- **SHOULD** carry the record's **name alongside** the id (a memory's `name`
  field, an Ask's `title`) as a search fallback.

Example: `mem#607 (wave-orchestration pattern)` — not just `the
wave-orchestration memory` (no id at all).

## Origin

Filed 2026-05-05 as mt#1580 from a long working session (2026-05-02 → 2026-05-05 reviewer-outage cluster) where the user asked for a handoff summary 4-5 times ad-hoc. The patterns above were the ones that converged after iteration. The skill standardizes them so future requests don't require re-prompting for the same shape.

# Bind/Advance Spec-Read Guard

> Extracted from `.minsky/rules/hook-files.mdc` — full narration, cross-references, and worked
> examples for this hook/guard. The compiled rule corpus carries only a terse index entry; this
> file is the durable detail.

A PreToolUse hook on `mcp__minsky__tasks_status_set` (READY transition),
`mcp__minsky__session_start`, and `mcp__minsky__tasks_dispatch` (existing-task mode
only) that blocks advancing a task to READY, or binding a session to it,
when that task's spec was **never surfaced in-session**. This is Seam 1 of the
"task-hijack" guard: bind / advance / complete a task you never read.

**Hook file:** `.claude/hooks/check-task-spec-read.ts`

**`tasks_dispatch` coverage.** `tasks_dispatch` collapses
task-status-walk + `session_start` + prompt-generation into one call. When
dispatching an EXISTING task (a `taskId` param is present), the command performs
the same advance/bind internally, IN-PROCESS — invisible to this hook if it only
matched `tasks_status_set`/`session_start`, since a PreToolUse event fires once per
TOP-LEVEL harness tool call, not per internal domain-function call. Guarding
`tasks_dispatch` directly is how the one-call path composes this guard rather than
silently bypassing it. New-task mode (`title`, no `taskId`) is NOT guarded — a
freshly created task has no pre-existing spec to have skipped reading.

**How it works:**

1. Resolves the target task id from `tool_input` — `taskId` for `tasks_status_set`
   (only when `status == "READY"`; other transitions pass) and for `tasks_dispatch`
   (only when `taskId` is present — existing-task mode), `task` (falling back
   to `taskId`) for `session_start`. Ids are normalised (lowercase, strip `#` /
   whitespace) so `mt#NNNN` / `MT#NNNN` / `mtNNNN` compare equal.
2. Resolves the transcript CANDIDATE set via `resolveTranscriptCandidates` in
   `.claude/hooks/transcript.ts`: the given `transcript_path`, plus —
   when the hook input carries a non-empty `agent_id` (present only for
   subagent-originated tool calls, per the upstream hooks reference) — the
   dispatched agent's own per-agent file at
   `<session-dir>/subagents/agent-<agentId>.jsonl`, plus every sibling
   `agent-*.jsonl` under that `subagents/` dir as a fallback. When the given
   path is itself a per-agent file, the PARENT session's top-level transcript
   is added too (tree semantics in both directions), and all candidates are
   deduped. This is needed
   because the harness passes background-Agent-dispatched subagents the
   PARENT session's top-level transcript path, not their own file — so scanning
   only the given path would false-positive-block every dispatched implementer whose
   orchestrator had not itself read the spec.
3. `parseTranscript()`s each candidate in order and scans **all** lines for
   EITHER a spec-surfacing READ (via `findToolUseInputs`: a
   `mcp__minsky__tasks_spec_get` — or a `mcp__minsky__tasks_get`
   with `includeSpec: true` — tool_use whose `taskId` matches the target) OR a
   same-transcript spec-AUTHORSHIP action (see below),
   short-circuiting on the first hit (sibling files are only read on the
   would-deny path).
4. If neither a spec-surfacing call nor a same-transcript authorship action
   for the target exists anywhere in the session's conversation TREE (parent +
   dispatched agents), the call is denied; otherwise it passes. A spec read or
   authorship by the orchestrator legitimizes its subagents' binds and vice
   versa; a session where no read happened anywhere still denies.

**Same-transcript spec-authorship credit.** A spec READ is not the
only way a session can have engaged a task's identity and content — WRITING
it is at least as strong a signal. `specWasAuthored()` credits, as
read-equivalent, any of the following occurring **in the same transcript
tree** as the guarded call:

- `mcp__minsky__tasks_create` with a non-empty `spec` input, whose result
  BOTH explicitly confirms success AND reports the created task's id
  (`taskId`) matching the target. Because `tasks_create` never receives a
  `taskId` as INPUT — the backend mints one — the correlation goes through
  the RESULT: `findCreatedResourceIds()` (in `transcript.ts`) pairs
  each `tool_use` block's Claude-Code-stamped `id` (`toolu_...`) against the
  later `tool_result` block carrying the same `tool_use_id`, JSON-parses that
  result's text content, and returns the FULL parsed result object alongside
  the extracted `taskId`. An uncorrelated call (no result yet), a non-JSON
  result (the command's own error path — `tasks.create` throws when `spec`
  is missing), or a result lacking the field all resolve to "no created id"
  rather than throwing.
  - **Server-side confirmation.** The local `spec` input
    alone is not trusted as proof a spec was persisted — that's what the
    CALLER asked for, not confirmation the domain layer accepted it.
    `specWasAuthored()` additionally requires `result.success === true` in
    the correlated JSON. This is the strongest signal actually available in
    the transcript: the success response
    (`createSuccessResponse({ taskId, task, ... })`) does not echo the spec
    content back, but `TasksCreateCommand.execute` only reaches its success
    path AFTER `createTaskFromTitleAndSpec` persists the spec — any failure
    (including the empty-spec `ValidationError`) throws before a `taskId` is
    minted, so `success === true` co-occurring with a matching `taskId` is
    not obtainable except via a real, accepted creation.
- `mcp__minsky__tasks_spec_patch` whose `taskId` input matches the target.
- `mcp__minsky__tasks_spec_search_replace` whose `taskId` input matches the
  target.
- `mcp__minsky__tasks_edit` whose `taskId` input matches the target AND which
  carries a non-empty spec-writing operation — `specContent`, `spec`, or
  `specFile` (the set `edit-commands.ts`'s `hasSpecOperation` recognizes; the
  full-spec-replacement path `tasks_spec_patch`'s fail-closed message points
  callers to). A metadata-only `tasks_edit` (status/kind/title/tags, no
  spec-writing field) is NOT credited.

**Result-parsing robustness.** `extractToolResultText()`
(the helper that reads a `tool_result` block's text before JSON-parsing it)
is deliberately not pinned to `{ type: "text" }` exactly — it accepts ANY
block carrying a string `text` field, and recurses one level into a block
that nests its text under its own `content` array (an embedded-resource-style
wrapper). This guards against a differently-tagged or more deeply nested
content shape silently under-crediting authorship and producing false positives
on a session that wrote the spec itself.

**Why authorship counts.** A session that authors tasks via `tasks_create` (with a full spec
body) and then advances them to READY or binds them in the SAME transcript is a routine
orchestration shape (`/orchestrate`'s parent+subtask decomposition), not a task-hijack risk.
Without the credit, each such task needs a redundant `tasks_spec_get` round-trip that re-fetches
content the session just wrote.

**Partial-edit decision.** **ANY same-transcript `tasks_spec_patch` /
`tasks_spec_search_replace` call targeting the task counts, with no minimum
edit size and no patch-count threshold.** Rationale:

- This guard's stated purpose (see the header above) is **task-hijack
  prevention** — the failure mode is a session that had NEVER
  engaged the target task's identity at all, advancing/binding a completely
  unrelated task by accident. It is explicitly NOT a read-completeness
  gate (verifying the agent absorbed the FULL spec before acting) — that
  concern belongs to `/plan-task`'s planning-gate discipline, a different
  layer with a different enforcement point.
- A `tasks_spec_patch` / `tasks_spec_search_replace` call structurally
  REQUIRES the caller to name the target task id and supply content
  addressed to it. That is unambiguous identity engagement with the
  CORRECT task regardless of the edit's size — a one-line typo fix and a
  200-line rewrite are equally strong evidence the session is not
  accidentally hijacking an unrelated task. Introducing a size/count
  threshold would add an arbitrary, hard-to-calibrate knob that does not
  correspond to any distinguishing signal in the actual failure mode
  (mistaken identity, not incomplete reading).
- Symmetry with `tasks_create`: the spec-body SIZE supplied to `tasks_create`
  is likewise never checked (any non-empty `spec` string counts) — a
  patch-size threshold would treat the two credited authorship paths
  inconsistently for no principled reason.
- Cross-session authorship still blocks (see below), which is the boundary
  that actually matters for task-hijack prevention: a same-transcript patch
  proves THIS session engaged the correct id; a stale patch from a
  different, unrelated transcript proves nothing about the CURRENT session's
  engagement.

**Cross-session isolation (regression-tested).** Authorship recorded in a
DIFFERENT session's transcript still does NOT satisfy the check — this is
structural, not a special case the authorship logic has to implement itself.
`resolveTranscriptCandidates()` only ever walks the GIVEN transcript's own
conversation tree (the given path, its per-agent subagent files, and the
parent-session file in the reverse direction) — a prior, unrelated session's
`.jsonl` file is never a candidate for the CURRENT session's scan. The same
tree-scoping that isolates the spec-READ check isolates the
spec-AUTHORED check identically, with no additional code required. A spec authored in
one session and advanced unread in a later, separate session still blocks.

**The CLI evidence channel.** Minsky exposes the same commands through
two surfaces, and every predicate above names MCP tools only, so a session that
read and amended a spec through `minsky tasks spec get` and `minsky tasks edit
--spec-file` — the documented fallback when the MCP daemon is down — would look
identical to one that never opened the task, and be DENIED at `session_start`. The
guard therefore credits the CLI spellings as well.

**Which channels count as evidence, and why each.** A spec is credited as READ
when the transcript carries any of these for the target task id:

| Channel  | Spelling                               | Why it counts                                          |
| -------- | -------------------------------------- | ------------------------------------------------------ |
| MCP read | `tasks_spec_get`                       | the result surfaces the spec body                      |
| MCP read | `tasks_get` with `includeSpec: true`   | same, gated on the flag                                |
| CLI read | `minsky tasks spec get <id>`           | the CLI spelling of the first row                      |
| CLI read | `minsky tasks get <id> --include-spec` | the CLI spelling of the second, gated on the same flag |

**Codex exec reads.** In Codex a model calls tools from JavaScript, in one `exec` call. The
transcript then holds two records: the script with what it showed (`response_item`), and one entry
for every call the script made (`event_msg`, `item_completed`). `codexSpecReads()` accepts either of
two proofs. Ordinary Claude reads still count. A request for one page alone never counts as
an ordinary MCP or CLI read.

**First proof: the entry of the call, and its text shown.** It holds for a script of any form: a
helper, several calls at once, an answer handled before it is printed. Both halves are needed.

1. The entry is an `McpToolCall` on the `minsky` server with the status `completed`, of
   `tasks_spec_get` without `section`, or of `tasks_get` with `includeSpec: true`. Its answer is one
   JSON text with `success: true`, `taskId` and `task.id` equal to the id that was asked for, and a
   spec that is not empty.
2. The whole spec text stands in one text part of one of the next 20 `exec` outputs after the entry,
   as it is or in a JSON string (up to three deep). Escape signs outside a JSON string are an edited
   text. Another tool's output, and the status line that Codex puts first, are not what a script showed. The entry alone is no proof: a script can call the tool and
   show nothing. A clipped display lacks a part of the text, so it does not count; for a long spec
   that leaves the pages, below. An edited one does not count for the same reason.

Pages may be read this way too, also all in one script. Each must be shown whole, and the rule for
joining them is the one below. A page call that failed breaks the sequence: start again at page 1.
A helper read that gave no credit leaves the task simply unread, so the agent may read it properly
and go on. Codex's documentation calls the transcript format unstable. An
entry that this code does not recognise gives no credit, so a change there leads to a refusal and
never to a false pass.

**Second proof: an exact script and its output.** It needs no entry, and it is what the refusal
tells the agent to use.

| Channel        | Accepted script (the ENTIRE `exec` input)                                                 |
| -------------- | ----------------------------------------------------------------------------------------- |
| Codex MCP      | `text((await tools.mcp__minsky__tasks_spec_get({taskId:"mt#N"})).content[0].text)`        |
| Codex MCP page | `text((await tools.mcp__minsky__tasks_spec_get({taskId:"mt#N",page:1})).content[0].text)` |
| Codex CLI      | `text(await tools.exec_command({cmd:"minsky tasks spec get 'mt#N' --json"}))`             |

For long specifications, use the page form. Replace `mt#N` with the task ID and
start at page 1. Read each response in a separate exec call, increasing the
literal page number through `page.total`. Omit any output-budget directive or
section filter. Each part holds up to 4,096 bytes of JSON-escaped content. Only
the first can include directions. A missing or changed page means starting
again at 1. Keep the stored specification intact.

The guard joins consecutive pages of the same task in the same transcript.
It checks each page number, the total and the SHA-256 of the complete text.
Until every page arrives and the joined text matches that digest, the guard
gives no credit. A complete set qualifies for both advancement and workspace
creation. A single page qualifies only when it is the complete set.

For this second proof the script must be exactly that literal call. An optional terminal
semicolon and whitespace are the only extras, the id's quotes must match, and any
additional statement (before or after) disqualifies it, because the paired output
only says which script produced the JSON, not which statement. The call must be a
`completed` `exec` `custom_tool_call` in the SAME transcript as a
`custom_tool_call_output` with the same unique `call_id`. The output must have
a `Script completed` header and exactly one body. A mixed result or a clipped
ordinary read bearing a token omission marker cannot count. The body must parse as a complete result
(`success: true`, `taskId` and `task.id` equal to the requested id, non-empty
`content`; for the CLI form `exit_code: 0` with the same JSON in `output`). The
validated body feeds BOTH ask advisories: the unread check credits it, and the
falsified-banner check reads the same `content`, so the two cannot disagree.

and as AUTHORED when it carries any of: `tasks_spec_patch`,
`tasks_spec_search_replace`, a `tasks_create` whose correlated result confirms
the created id, a `tasks_edit` carrying `specContent`/`spec`/`specFile`, or the
CLI `minsky tasks edit <id>` with `--spec`, `--spec-file`, or `--spec-content`.
The CLI rows mirror their MCP counterparts exactly, including the negative
cases: a bare `minsky tasks get <id>` prints metadata and is not a read, and a
metadata-only `minsky tasks edit <id> --kind …` is not authorship.

**What does NOT count, deliberately.** A CLI `minsky tasks create --spec-file`
is not credited. The MCP credit for `tasks_create` correlates the minted task id
out of the tool RESULT (`findCreatedResourceIds`); recovering it from CLI stdout
text is a different mechanism from the manifest resolver this channel is built
on. Residual, not handled yet: a session whose ONLY engagement is a CLI task creation still
denies.

**How a command is resolved — a generated oracle, never a pattern.** Commands
are resolved through the `commandId` stamp in
`src/generated/completion-manifest.json`, the same oracle
`cli-mcp-substitution` uses. The manifest is generated from the shared command
registry, so the accepted spellings and their flags cannot drift from the CLI
the way a hand-maintained list would. It also carries each leaf's positional
`arguments` and per-option `takesValue`, which is what lets the guard recover
the TARGET TASK ID rather than merely recognising the command — the difference
between crediting a read and crediting _a read of the right task_. Argv is
parsed against the LEAF's own option table rather than at the point the manifest
walk stops, because the walk consumes a token following an unrecognised flag: in
`minsky tasks spec get --json mt#NNNN` it would otherwise swallow the id.

An option the manifest does not list is assumed to take a value. That direction
is deliberate: over-consuming can only cause a positional to be MISSED, leaving
the guard exactly as it behaves without this channel, whereas under-consuming
would let a flag's value be read as a task id — inventing an engagement with a
task nobody named. A miss is recoverable; a fabricated id is not.

**The matcher is unchanged, and that is the point.** The CLI-blind family splits into three
consequences, and this guard is the one that BLOCKS WRONGLY: it is the only blind
guard whose discharge evidence comes from prior tool-call records rather than from the call
being guarded. That makes the repair an EVIDENCE-side one. The guard already
fires correctly — it runs on `session_start`, sees the call, and reaches its
decision — so the prescription for the REGISTRATION-blind guards (widen
the matcher onto `Bash`) does not apply here and would be expensive if applied:
this module reads the transcript to decide, so it would pay a full transcript
parse on every bash call in the session. Nothing in `.claude/settings.json`
is involved.

**Not governed by ADR-024's ladder.** ADR-024 scopes its rungs to
`UserPromptSubmit` guidance hooks matching behavioral trigger PHRASES in the
agent's own prose. A parsed command string resolved against a generated oracle
has no paraphrase axis, so there is no rung to climb. Same boundary
`detect-cli-mcp-substitution.ts` records for itself. Note the distinction from that guard's family: the
command-string guards register ON `Bash` and decide from the live command, while
this one registers elsewhere and reads command strings retrospectively. Same
matcher class, different seam.

**The widening reaches `duplicate-check-candidate-read` by construction, and
that is intended.** That detector COMPOSES `specWasSurfaced` rather than
duplicating it, so a duplicate-check candidate whose spec was
read on the CLI is correctly reported READ. Isolating the
guard behind a private predicate would have preserved a known-wrong behavior in
the consumer. Its tests pin both directions.

**Why full-transcript, not last-turn.** Claude Code records `tool_result` blocks
as user-role lines, so a turn slice keyed on user-role boundaries silently drops
tool calls from earlier turns. The spec is
typically read in an earlier turn than the READY/`session_start` call, so the
guard scans every line rather than a turn window. The scan is a single O(n) pass,
well within the 10s PreToolUse budget.

**On hit** the hook returns `permissionDecision: "deny"`. Only a missing
recorded READY read in a readable transcript for an identified task carries
`READY_SPEC_READ`. A bind, dispatch, missing transcript or permission denial
cannot use this path. Failed sibling discovery, a malformed record or an
unanswered read for that task cannot establish absence. A verified complete
read still counts. The code grants nothing.

Read the whole final spec as above. Verify each file and line reference, approach,
owner, scope and blockers. A coherent set of pages can be stale. Immediately
before READY, fetch page 1 again and compare its current full-spec `sha256` with
the digest of the assembled read. Start at 1 on any gap or change. Reassess a
changed plan separately.

The code identifies the missing read. It grants no authority and is not required
to retry a failed check. Verify the original action wrote nothing and had no other
effect. Confirm the read is complete and current, the same caller still owns the
action, the scope is unchanged and authority remains valid and unspent. Rerun
every original check on fresh facts without asking again. For a refused bind,
verify no workspace was created. Reconcile incomplete evidence, timeouts and
possible dispatch effects before acting. Never replay a dispatch or bypass a
permission denial. Stop and diagnose repeated failures.

**Fail-open posture:** the entrypoint is wrapped in try/catch; any error — or a
missing `transcript_path` — exits 0 = allow. A non-READY `tasks_status_set`, an
unguarded tool, or an unresolvable id also passes silently.

## The ask seam — the same premise, advisory

The three tools above are ACTIONS ON a task. `asks_create` and `asks_edit` are a
RECOMMENDATION ABOUT one: the payload names a task id, and the principal reads it
as a work candidate. The guard's premise — this session never engaged the task's
content — fails identically there, so the same transcript scan runs; only the
remedy differs.

**Advisory, not deny, and the reason is an asymmetry rather than a hedge.** An
unread reference costs a re-read. A denied `asks_create` can strand an
escalation, including a `severity: "incident"` one — the only channel that
reaches the principal's phone. A flip to deny is operator-reserved per ADR-032
and routes through the disposition ask `/calibration-review` files. The output is
`additionalContext` with no `permissionDecision`, the shape `check-branch-fresh.ts`
uses for its warnings.

**Where ids are read from:** the `question`, each option's `label` and
`description`, and each `contextRefs` entry's `ref` (a bare string or an object;
the entry's `kind` is not consulted). `parentTaskId` is deliberately excluded —
it names the task an ask was filed FROM, which the filing session has almost
always just been working, so reading it would fire on the ordinary case rather
than the recommending one.

**Which spellings count, and the one measured floor.** The
extractor matches the delimited forms `mt#NNNN` / `mt-NNNN` / `mt_NNNN` at any
digit count, and the bare form `mtNNNN` only at **three digits or more**. The
floor is measured, not chosen: across the 10,201 asks in the corpus there are
323 bare-form matches — 308 `mt` + 4 digits, 10 `mt` + 3, 1 `md` + 3 — and **all
four `md` + 1-digit matches are literally `md5` / `MD5`**, the hash algorithm.
Real task ids run 1 to 4 digits with exactly one at or below 2, so the floor
removes the entire observed false-positive class at the cost of one task's bare
spelling. A delimiter removes the ambiguity, so the delimited branch has no
floor.

A `#`-only pattern would miss an alternate spelling ENTIRELY on 9 of 7,938 asks
(0.11%), since an alternate spelling nearly always co-occurs with a `#` form in the
same payload. But **77 asks carry a hyphen form and 177 a bare form**, and in those
the id a `#`-only pattern missed may be the unread one, so the miss is partial rather
than total — which is why the extractor accepts the alternate spellings.

`.minsky/hooks/loop-preflight-pr-merge-check.ts`'s `extractTaskIds` carries a
`#`-only pattern. It is **deliberately not widened**: it serves a
different consumer (`/loop` preflight over user-typed prompts, not ask payloads),
it normalises its output to the `mt#N` form, and no corpus of loop prompts has
been measured — widening it blind would repeat exactly the mistake the floor
above exists to avoid. The check that would settle it is the same one run here,
against loop-prompt text.

**One transcript pass, not one per id.** `unreadAskTaskIds` parses each candidate
transcript once and tests every still-pending id against it, draining as they are
credited and stopping early when nothing is left. Calling
`specWasSurfacedInAnyTranscript` per id would re-parse the same file once per
reference; a six-reference ask is ordinary. `MAX_ASK_TASK_REFS` (20) bounds a
pathological payload — it is a backstop, not a tuning knob.

**Why the READ and not the verdict.** The obvious alternative is to read the
falsification out of the spec's prose. A fixed phrase set (`do not implement`,
`do not build`, `do not re-open`, `CLOSED as falsified`, `falsified` in a heading),
with fenced blocks and inline code spans elided per ADR-024's Rung 1, fires on
**94 of 897 active tasks with roughly one true positive**. Two reasons it cannot be
tightened into working:

- It cannot separate a verdict on the WHOLE TASK from a live directive about part
  of one — an "Out of scope … do not implement" line, a "do not build
  independently of the sibling embeddings tasks" line, a "Do NOT build a
  second symbol-matching layer" line.
- It cannot tell whose task the verdict is about — 32 of the 94 fires sit on a
  line naming a DIFFERENT task id.

That is ADR-024's paraphrase axis; the correction this leg applies is to key on the TOOL
CALL, never on a phrase set. The read is machine-recorded,
so this leg has no matcher to tune and never joins the recall arms race. The
residual it accepts — an agent that reads a falsified spec and recommends it
anyway — is not handled here; it is addressed by changing what a failed gate writes
rather than by trying to read prose back out.

**Why this exists.** An ask recommended building a task whose spec had recorded that the
work was measured and killed (its closing line read _"do not implement the
Summary/Success Criteria above as written."_). The filing conversation made many
spec-surfacing reads across other task ids; the recommended task was not among them. It DID
read the umbrella whose prose supplied the stale "never built" claim. No check caught it.

**Override mechanism:** Only with separate operator permission, set `MINSKY_SKIP_SPEC_READ_CHECK=1` (or `true` / `yes`)
to allow advancing/binding a genuinely-unread task. The override emits an audit
line to stdout (non-JSON, so Claude Code's hook-output parser ignores it —
matching the sibling-hook audit convention) naming the env-var value, tool, session
id, and ISO timestamp.

**Env-var registration:** `MINSKY_SKIP_SPEC_READ_CHECK` is registered in
`HOOK_ONLY_ENV_VARS` at
`packages/domain/src/configuration/sources/environment.ts` per the
`custom/no-unregistered-minsky-env-var` ESLint rule. The override
env-var name's source of truth lives in the hook file as the exported constant
`OVERRIDE_ENV_VAR` so the hook, test, and this rule cannot drift.

**Relationship to an always-block-first-attempt pause.** An earlier design for "block READY
without spec analysis" proposed an always-block-first-attempt pause and put spec-read
_detection_ out of scope as too brittle. Transcript helpers make detection feasible, so this
guard delivers that intent and only blocks when the spec was genuinely unread.

**Why this exists (bind/advance).** A Slidev-deck session bound itself to an unrelated naming
task, advanced it TODO → PLANNING → READY, and shipped the deck under it — without ever
calling `tasks_spec_get` for that task. The merge auto-DONE'd the naming task, and the
false DONE is irreversible.

**Cross-references:**

- Subagent-aware transcript resolution (`resolveTranscriptCandidates` in `transcript.ts`)
- Same-transcript spec-authorship credit (`specWasAuthored()` and
  `findCreatedResourceIds()`), including the `tasks_edit` spec-writing operation
  (`specContent` / `spec` / `specFile`)
- The task-hijack parent guard; Seam 2 is the merge-time PR-task-correspondence guard in
  `applyPostMergeStateSync`
- The Guessed-Session-Path Guard (sibling PreToolUse guard)
- The role=user tool_result turn-boundary hazard this guard sidesteps by scanning the full
  transcript
- The discipline memory "the merge AUTO-marks DONE; auto-DONE is irreversible" (the
  structural escalation target)
- `HOOK_ONLY_ENV_VARS` and its ESLint rule (env-var registration contract)
- One-call dispatch for existing tasks (`tasks_dispatch` `taskId` mode); this guard covers the
  collapsed call rather than being bypassed by it

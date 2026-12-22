# Substrate-Bypass Detector

> Full narration, cross-references, and worked examples for this hook/guard, which the compiled
> rule corpus (`.minsky/rules/hook-files.mdc`) carries only as a terse index entry. This file is
> the durable detail.

A `UserPromptSubmit` hook that inspects the most-recent assistant turn in
the session transcript and detects when the agent bypassed a canonical
Minsky substrate (DB tables, skills, MCP tools, file-edit tools) in favor
of an ad-hoc inline path. On match, the hook injects an `additionalContext`
reminder naming each matched surface, the matched phrase, and the
canonical substrate the agent should have used. This is the structural
escalation of the substrate-bypass pattern documented in
the build-path-as-research memory: five recurrences
across recommendation-time and action-execution-time surfaces
confirmed memory-tier + corpus-rule-tier enforcement was insufficient.

**Hook file:** `.minsky/hooks/substrate-bypass-detector.ts`

**Five trigger surfaces** (each exported as a separate pure detector
function for testability):

1. **Verbal-commitment detection** (`detectVerbalCommitment`). Regex-matches first-person
   future-action phrases (`I'd update X`, `I'll save Y`, `going forward
I'll Z`, `next session I'll W`, `I should file X`, etc.) in the
   assistant text. Match fires ONLY when no corresponding tool_use line
   in the same turn invokes one of the execution tools:
   `mcp__minsky__memory_create`, `mcp__minsky__memory_update`,
   `mcp__minsky__tasks_create`, `Edit`, `Write`,
   `mcp__minsky__session_edit_file`, `mcp__minsky__session_edit-file`,
   `mcp__minsky__session_write_file`,
   `mcp__minsky__session_search_replace`. The verbal commitment
   evaporates at end-of-turn unless the encoding tool is called same-turn.

2. **Skill-bypass detection** (`detectSkillBypass`). Heuristic match on inline retrospective
   shape: assistant text contains 2+ section-heading markers
   (`Acknowledgment`, `Categorization`, `Root cause` / `Root Cause`,
   `Fixes`, `Retrospective:`) in the same turn. Match fires ONLY when no
   tool_use line in the same turn invokes the `Skill` tool with
   `skill: "retrospective"`. The inline retrospective shape bypasses
   the canonical `/retrospective` skill which enforces Step 0 (premise
   validation), Step 0.5 (triage), and Step 3 (recurrence check).

3. **DB-substrate bypass detection** (`detectDbSubstrateBypass`). Substring match on phrases
   (`v1 reads JSONL`, `read JSONL directly`, `extend the DB later`,
   `DB doesn't have`, `DB is incompatible`) combined with proximity-match
   (same paragraph, ≤300 chars) to the word `transcript`. Targets the
   bypass pattern where the agent frames an incomplete DB substrate
   as "incompatible" and routes around it by reading on-disk JSONL
   directly instead of extending `agent_transcripts` /
   `agent_transcript_turns`.

4. **Passive-outcome-as-mechanism detection**
   (`detectPassiveOutcomeAsMechanism`). Fires when a paragraph holds a
   passive-outcome phrase (`happen naturally`, `natural side effect`,
   `as a side effect`, `organically`, `over time`, `eventually`) within 300
   chars of a future-state verb (`will happen`, `will be`, `'ll happen`,
   `'ll be`, `should happen`, `would happen`, `is expected to`), and the
   sentence containing the passive phrase names no concrete actor (`I will`,
   `the hook will`, `the sweeper will`, `the scheduler will`, a task id
   followed by `will`, and similar). Code blocks, inline code and blockquotes
   are elided first. An outcome described with no actor, trigger, or
   execution path has no mechanism; the reminder asks for all three or an
   explicit statement that none exists.

5. **Operator-instruction-after-merge detection**
   (`detectOperatorInstructionAfterMerge`). Matches the agent telling the
   user to do manual work to activate a merged change: reinstall or rebuild
   "to see the fix", `you need to manually edit/add/configure/restart`,
   `hard-refresh`, editing a config file to enable a feature, or the inverted
   order ("to see the fix, rebuild"). It is suppressed when the turn invoked
   the `/retrospective` skill or renders a retrospective heading shape, and
   when the agent says it performed the action itself (`I ran`, `I've
rebuilt`, `for you`). Unlike the other four surfaces this one is log-only:
   on a match it appends a record to the `operator-instruction-trigger`
   calibration stream and injects no reminder. Its own skip variable is
   `MINSKY_SKIP_OPERATOR_INSTRUCTION_TRIGGER`, which skips only this
   surface's detection and calibration write. `MINSKY_ACK_SUBSTRATE_BYPASS`
   returns before any detection runs, so it also suppresses this surface's
   calibration record along with the other four.
   The canonical response it points at is doing the step yourself, or filing
   the automation gap (`decision-defaults.mdc §Turnkey, not portal`).

**Detection scope.** The hook inspects the just-completed logical turn —
the span between the last two REAL user prompts, via the shared
`.minsky/hooks/transcript.ts` helper. Because Claude Code records
`tool_result` blocks as user-role lines, the helper bounds the turn on real
prompts (text content) rather than every user-role line, so a turn spanning
several tool round-trips is NOT split at each `tool_result`. First-turn-of-session
(no prior real prompt) is silent. This shared helper is the single definition
of the turn-boundary logic for the UserPromptSubmit detector hooks
(substrate-bypass, retrospective-trigger, pre-narration).

**On match:** the hook emits a `HookOutput` with
`hookSpecificOutput.hookEventName: "UserPromptSubmit"` and
`additionalContext` containing the matched surfaces (truncated phrases +
canonical substrate), the required next action (call the bypassed
canonical substrate NOW — not describe it, not defer it), and the
override mechanism.

**Override mechanism:** Set `MINSKY_ACK_SUBSTRATE_BYPASS=1` (or
`true`/`yes`) in your environment before the user prompt to suppress the
warning. The override emits an audit line to stdout naming the env-var
value, session ID, and ISO timestamp:

```bash
MINSKY_ACK_SUBSTRATE_BYPASS=1 claude
```

The audit line is not valid JSON, so Claude Code's hook-output parser
won't interpret it as a HookOutput envelope. This matches the
sibling-hook audit convention in `parallel-work-guard.ts` and
`check-branch-fresh.ts`. Use only when the bypass is intentional and
acknowledged.

**Env-var registration:** `MINSKY_ACK_SUBSTRATE_BYPASS` is registered in
`HOOK_ONLY_ENV_VARS` at `packages/domain/src/configuration/sources/environment.ts`
so the env-var-to-config dot-path parser skips it at boot (per the
`custom/no-unregistered-minsky-env-var` ESLint rule). The
override env-var name's source of truth lives in
`.claude/hooks/substrate-bypass-detector.ts` as the exported constant
`OVERRIDE_ENV_VAR` so the hook, tests, and rule documentation cannot
drift.

**Fail-open posture:** any error reading the transcript, parsing JSONL
lines, or running detection exits 0 with a `console.error` warning.
The hook never blocks the user prompt — it is informational only.
Empty or missing `transcript_path` (typical of the first turn of a
session) also exits silently.

**Failure modes it guards against:**

- **Build-path-as-research at action-execution time.** After an explicit sequencing of
  "implement the observability tool FIRST, use hook tuning as its first test case", the agent
  compresses to in-house data extraction (grep + jq over `/tmp/<hook>.log`) and skips the SaaS
  evaluation step entirely.
- **Canonical-substrate bypass at scope-defining time.** When drafting a spec, the existing
  transcripts-DB substrate (`agent_transcripts`, `agent_transcript_turns`) is missing a needed
  field (for example attachment-line retention). The agent frames this as "DB incompatible with
  v1 use case → route around by reading JSONL directly." Accurate framing: "DB incomplete for v1
  use case → extend the canonical substrate."
- **Canonical-skill bypass at process-failure time.** The user explicitly asks for a
  retrospective and the agent writes one inline using the structural shape from the
  `/retrospective` skill rather than invoking it — bypassing Step 0 premise validation, Step 0.5
  triage, and Step 3 recurrence check.
- **Canonical-tool bypass at durable-artifact time.** In the inline retrospective, the agent
  writes "I'd update memory X" and asks the user "Want me to add that update?" — both deferrals;
  no `memory_update` call is made. The verbal commitment evaporates at end-of-turn.

**Originating memory:** `feedback_build_path_as_research_at_action_time`.

**Cross-references:**

- `decision-defaults.mdc §Build vs buy` — corpus rule the hook escalates
  from (this hook is the hook-tier escalation per the `/retrospective` skill's repeated-failure
  rule, since the corpus tier was insufficient).
- `feedback_build_path_as_research_at_action_time` —
  originating memory documenting the failure modes above.
- `feedback_build_vs_buy_default_for_non_core` — the recommendation-time
  slice of the same pattern family.
- `/declare-framework` — sibling skill enforcing framework
  selection at recommendation time (this hook is the action-time
  complement).
- The `custom/no-unregistered-minsky-env-var` ESLint rule + `HOOK_ONLY_ENV_VARS` form the
  env-var registration contract this hook's override env-var conforms to.
- `skill-staleness-detector.ts` — sibling UserPromptSubmit
  hook with the same context-injection shape.
- This guard's process-dispatch mechanism runs on the
  ADR-028 guard dispatcher (Phase 2a); its own detection logic (the
  detector functions above) is separate from the dispatch — see
  `docs/architecture/hooks/guard-dispatcher-framework.md` and
  `docs/architecture/adr-028-guard-hook-dispatcher-consolidation.md`.

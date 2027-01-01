# Subagent Routing — extended rationale

> Extracted from `.minsky/rules/subagent-routing.mdc` (a corpus trim). The
> compiled rule corpus carries only the per-dispatch directive; this file holds the mechanics
> detail that motivated each compressed section. Nothing here changes agent behavior — the
> directive text in the rule is the complete behavioral contract.

## Continuation

`SendMessage` IS invocable (deferred-tool list, loadable via `ToolSearch`) and reliably resumes
a **COMPLETED** subagent from its transcript with full context intact — validated
repeatedly. For review-fix rounds and follow-up
iterations on a subagent's own work, prefer `SendMessage`-resume of the same agent over a fresh
dispatch: no context rebuild, no prompt regeneration — bake the findings plus an explicit stop
condition into the message. Messaging a still-RUNNING subagent mid-flight ALSO works —
verified on Claude Code 2.1.218. A background
`general-purpose` agent was dispatched with five sequential steps and messaged while running:
`SendMessage` returned `Message queued for delivery to <agentId> at its next tool round`, and the
agent received the message verbatim mid-run, retained full prior context, and OBEYED the steer —
skipping a remaining step and going straight to its report. So mid-flight messaging both informs
AND steers: course-correct a running agent by messaging it rather than killing + re-dispatching.
**Delivery granularity:** the agent's NEXT TOOL ROUND — already-executed steps cannot be
retroactively undone, so steer REMAINING work. (The harness appends `Address this before
completing your current task.` to the delivered message.)

The earlier "cannot be messaged, kill + re-dispatch" guidance is superseded; it was scoped
to a then-untested case. The same goes for the conclusion that `SendMessage`
is gated behind `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS`: verified with that flag unset
in env and in all five settings locations, and no `~/.claude/teams/` directory (Agent Teams NOT
active), `SendMessage` loads and works anyway. Upstream promoted it into THE continuation
mechanism — Claude Code changelog: _"The Agent tool no longer accepts a `resume` parameter — use
`SendMessage({to: agentId})` to continue a previously spawned agent"_ and _"`SendMessage` now
auto-resumes stopped agents in the background instead of returning an error"_. Agent Teams
remains a separate, still-flagged feature; whether to adopt it or build a Minsky-native mesh
equivalent is not decided yet.

**Capability claims have a shelf life.** The "subagents can't be messaged" conclusion was correct
on v2.1.181 and false by v2.1.218 with no action on Minsky's side — while the memory
encoding it stayed active and kept propagating it into other conversations for ~5 weeks. Treat "capability X is unavailable" as a DATED OBSERVATION, not
a durable fact: re-probe before relying on it, and record the probe procedure alongside the
verdict so the next reader can re-run it cheaply.

**Stale pending note.** The continuation memory's own description still calls the rule-text
correction "pending" — it isn't; the rule's Continuation paragraph already carries it, so treat
that memory's pending note as stale.

## Never fork (mt#2865 incident narrative)

The rule's compiled form states the norm (never fork for a bounded lookup from an active
implementation context); this is the incident that grounds it. Confirmed at the transcript level:
a fork dispatched with a narrow, bounded, read-only instruction ("search memory...
report back under 300 words") instead ran ~70 minutes and ~197 tool calls, independently
implementing overlapping code, committing to the shared session workspace, and editing the shared
PR's title/body/author after the primary implementer had already finalized it — including writing
a false test-count claim into the PR body. The harness's OWN fork-boilerplate prompt already said
"you are NOT a continuation of that agent... execute ONE directive, then stop... do NOT spawn
subagents"; it did not hold. Prompt-level containment is not sufficient once a fork carries a full
implementation context — which is why the compiled rule directs a bounded read-only lookup to a
fresh minimal-context agent (`Explore` / `general-purpose`) instead.

The write-gate does not close the whole gap: it cannot stop a fork from THINKING like an
implementer. Narrowing the context a fork receives is a harness capability outside Minsky's
control.

## Undeclared nested fork dispatch is itself blocked (mt#3045)

The dispatch-intent write-gate (`dispatch-intent-write-gate.ts`, cited under Never-fork in the
compiled rule) is opt-in — it only fires once a declaration exists. The failure mode: a nested fork dispatched via the raw Agent tool
with NO declaration, so the gate never applies. `block-nested-fork-dispatch.ts` closes that gap
one layer earlier: a PreToolUse guard on the Agent tool denies a NESTED `fork` dispatch (the
calling agent's `agent_id` is itself set — i.e. a subagent, not the main thread, is doing the
dispatching) unless a live dispatch-intent declaration (read-only OR implementation) already
covers the calling subagent's session, or the launch-time `MINSKY_ALLOW_NESTED_FORK=1` override
is set. A top-level fork dispatch from the main agent is unaffected.

**Implementation reference (verified):** the guard is `.claude/hooks/block-nested-fork-dispatch.ts`.
The override env var is registered — not a free-text claim — in
`packages/domain/src/configuration/sources/environment.ts`'s `HOOK_ONLY_ENV_VARS` list, with a
comment naming `.claude/hooks/block-nested-fork-dispatch.ts` and describing it as the
launch-time-only override for an undeclared nested fork dispatch, confirming both the hook file
and the override are real, wired code — not an unverified assertion.

## Choosing the model (mt#3043)

`tasks_dispatch` accepts an optional `model`: a dispatch-model registry id (`sonnet` | `opus` |
`haiku` | `fable` — `packages/domain/src/ai/dispatch-models.ts`, the SAME registry the cockpit
launch picker reads, so the two surfaces cannot drift). Omit it to take the registry default; set
it when the task's difficulty warrants a specific tier. `suggestedModel` reflects the dispatcher's choice (it is not a hardcoded literal that carries no
caller intent), and is the value to pass as the
harness Agent-spawn `model` arg. An unrecognized id is REJECTED at the tool boundary rather than
silently defaulted, so a typo cannot quietly downgrade a dispatch.

## Reporting register (mt#2867)

Dispatch prompts set the subagent's reporting register explicitly — see
`communication-contract.mdc §Altitude register` for the full mechanics (receipts / standard /
executive, default-derivation table, override, severity triggers). The carve-out that matters
here: an escalation-to-Opus dispatch reports at **receipts regardless of model tier** —
escalation is a low-trust situation, and the stronger model must not invert the register just
because it happens to run Opus. `mcp__minsky__session_generate_prompt`'s Operating-Envelope
template does not yet emit register text into generated dispatch prompts (the `PromptType` enum
has no escalation-context field to key it on — a nontrivial addition, not done yet); until it does, name the register explicitly in the
`instructions` param whenever dispatching a struggling-context escalation.

## Cross-references

`communication-contract.mdc §Altitude register`; the sections above cover Agent Teams adoption,
the never-fork incident and nested-fork write-gate, the undeclared-nested-fork guard, the
dispatch-model registry, and the reporting register.

## Reusing a saved workspace prompt

Before dispatching a prompt saved before checksums were added, regenerate it with
`mcp__minsky__session_generate_prompt`. Put any changes in `instructions` and pass the returned
`prompt` verbatim to the Agent tool. Even an extra space in the body changes the checksum.
A legacy marker alone no longer passes the dispatch check. Saved transcripts still recognize
both marker formats and need no rewriting.

## Scoped rules in generated prompts

Claude Code's own file tools load a path-scoped rule only for a matching file in the folder the chat
started in. Minsky's file tools add the matching rules to their answers. The shell and `session_exec`
bring none, and Minsky's tools deliver no nested `CLAUDE.md`. The generated prompt therefore has a
`## Scoped Rules` section that tells the worker which route brings what.

**When it appears.** Only in prompts for Claude Code, and only when the workspace has a
`.claude/rules/` folder. Other clients get no section.

**What it lists.** With a file scope, each rule whose `paths` match a scoped file and each nested
`CLAUDE.md` above one, as paths relative to the workspace. The root `CLAUDE.md` is not listed
because it already loads. Without a scope it names no rule. A rule file or folder that cannot be
read is named as unread. Rule text is never copied into the prompt.

**What the worker does.** The section tells it that rules come with the answer when it reads, writes,
edits or search-and-replaces a file through Minsky's file tools. A rule over 8,000 characters comes as
name, first sentence and path only, to be read at that path before the file is changed. A search gives
a pointer only. Where no rule comes (the shell, `session_exec`, native tools outside the checkout the
chat started in), the worker checks `.claude/rules/` by hand, and it looks in a file's folders for a
nested `CLAUDE.md`. It also reads the files the prompt lists before working on the files in scope.

**How delivery works** is described in `docs/architecture/scoped-rules-in-file-tool-answers.md`. A
prompt that Minsky generates for a worker (`session_generate_prompt`, `tasks_dispatch`,
`tasks_dispatch-recover`, `tasks_prepare-claude-handoff`, the task supervisor) makes the rules arrive
again for that worker, whatever the parent was shown.

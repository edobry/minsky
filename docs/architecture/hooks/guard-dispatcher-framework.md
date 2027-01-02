# Guard-Dispatcher Framework (ADR-028 Phase 1–2b)

> Detail extracted from `.minsky/rules/hook-files.mdc` — cross-references and worked examples
> for this hook/guard. The compiled rule corpus carries only a terse index entry; this file is the
> durable detail.

A shared in-process framework (`.minsky/hooks/registry.ts` + `.minsky/hooks/dispatcher.ts` +
per-event entrypoints like `.minsky/hooks/dispatch-pretooluse.ts` and
`.minsky/hooks/dispatch-userpromptsubmit.ts`) that lets multiple guards share ONE spawned Bun
process per lifecycle event instead of each guard being its own `settings.json` registration
and OS process. This is the framework-primitives phase of ADR-028
(`docs/architecture/adr-028-guard-hook-dispatcher-consolidation.md`) — it runs alongside
every standalone hook file; only guards explicitly migrated (an entry in
`GUARD_REGISTRY`) run through it. SIXTEEN guards are migrated:
`check-guessed-session-path` (the Phase 1 PreToolUse pilot) plus the ENTIRE `UserPromptSubmit`
event — Phase 2a's six-guard guidance-detector family (`substrate-bypass-detector`,
`retrospective-trigger-scanner`, `pre-narration-detector`, `causal-premise-detector`,
`code-mechanism-assertion-detector`, `ask-routing-deferral-detector`) plus Phase 2b's remaining
nine (`auto-session-title`, `inject-current-time`, `inject-git-state`, `inject-prod-state`,
`inject-dispatch-watchdog`, `memory-search`, `skill-staleness-detector`,
`mcp-daemon-staleness-detector`, `calibration-review-cadence-detector`) — see the "Phase 2a
family migration" and "Phase 2b family migration" subsections below. Every other guard
documented elsewhere (PreToolUse siblings, PostToolUse, Stop, etc.) remains a
standalone `settings.json` registration.

**Why this exists.** ADR-028's measured baseline: 48 `settings.json` hook
registrations across 45 distinct files; a single `UserPromptSubmit` event spawned up to 14
separate Bun processes; `mcp__minsky__session_pr_merge` spawns 4. Each process independently
re-reads `.claude/settings.json` (`readHostCap`), independently parses the transcript
(`resolveTranscriptCandidates`), and independently hand-rolls override-env-var truthy-parsing
and calibration-log appending. `src/hooks/pre-commit.ts` (the husky pre-commit dispatcher) is
the in-repo proof this "one process, many pure-function checks" shape already works in
Minsky; this framework generalizes it to the Claude Code hook family. After Phase 2b, the
`UserPromptSubmit` event spawns exactly 1 process (down from 14) — the ADR's full target for
this event — see the Phase 2a and Phase 2b subsections.

**Framework files (all under `.minsky/hooks/`, compiled to `.claude/hooks/`):**

- **`registry.ts`** (D2) — the declarative schema. `GuardRegistration` names a guard's
  `event`, tool-name `matcher` regex, dynamic `module()` import, `timeoutMs`, optional
  `calibrationLog` name, and `denyCapable` flag. `GUARD_REGISTRY` is the single array every
  dispatcher consults — though its ENTRIES are filed across per-family modules
  and composed here rather than written inline; see
  [Where registry entries live](#where-registry-entries-live) below.
  `getGuardsForEvent(registrations, event, toolName)` filters by event
  - matcher (a matcher-less registration always matches once its event matches — the
    non-tool-event case). `findDuplicateRegistrations(registrations)` implements ADR-028
    D7(2)'s registry-completeness lint: two registrations sharing an event and an overlapping
    `|`-delimited matcher token are flagged — a mechanical query replacing manual
    `settings.json`-scanning that hides duplication (e.g. the literal string
    `"Edit|Write|NotebookEdit"` appearing verbatim in three separate blocks). Matcher-less
    registrations are flagged against each other ONLY as a genuine overlap risk relative to a
    matchered sibling; two matcher-less registrations on the SAME non-tool-scoped event are NOT
    flagged — that's the normal, by-design shape for a family of independent
    guards on an event with no tool name to match against (e.g. the six UserPromptSubmit
    guidance detectors), not an accidental duplicate.
- **`dispatcher.ts`** — the D1/D3/D4/D6 core services:
  - `runDispatcher(event, options)` — the D1 loop: read stdin ONCE, resolve the D6 context
    ONCE, filter `GUARD_REGISTRY` to guards matching `event` + `tool_name`, then for each
    matched guard: check the D3 override (skip + audit-line if overridden), invoke the
    guard's `run()` (catch-and-log-to-stderr on throw — one guard failing never disables the
    rest), and either short-circuit on the first `deny` from a `denyCapable` guard
    (first-deny-wins, an explicit registry-order property) or accumulate
    `additionalContext` fragments for a single consolidated `HookOutput` at the end. A
    matched-but-silent guard produces no stdout at all, matching every existing guard's
    "write nothing on allow" convention.
  - `checkOverride(guardName, env?)` (D3) — the unified override predicate for
    `MINSKY_HOOK_OVERRIDE=<guard-name>[,<guard-name>...]` (or the literal `all`).
    `buildOverrideAuditLine(event, guardName, sessionId, now?)` emits the shared format
    `[dispatcher:<event>] OVERRIDE: guard=<name> session=<id> ts=<iso>` — a non-JSON stdout
    line Claude Code's hook-output parser ignores, matching the sibling-hook audit
    convention. Migrated guards' OWN legacy override env vars (e.g.
    `MINSKY_SKIP_SESSION_PATH_CHECK`) remain honored independently by the guard's `run()` —
    the Phase 7 deprecation-shim lookup table (legacy-var-name -> guard-name) is not built
    yet.
  - `logCalibrationRecord(calibrationLogName, record, options?)` (D4) — appends one JSONL
    line to `.minsky/<calibrationLogName>-calibration.jsonl`, preserving the EXACT filenames
    `CALIBRATION_LOG_REGISTRY` (`src/domain/calibration/calibration-sweep.ts`) expects
    (e.g. `"causal-premise"` -> `.minsky/causal-premise-calibration.jsonl`) — no
    changes needed to that registry when a detector guard migrates onto this service.
    Best-effort (swallows fs failures) and fully fs-injectable for tests.
  - `resolveDispatchContext(event, input, options)` (D6) — resolves `hostCapSec` +
    `budgets` (via `readHostCap`/`deriveBudgets` from `./types`) and, when `transcript_path`
    is present, `transcriptCandidates` + merged `transcriptLines` (via
    `resolveTranscriptCandidates`/`parseTranscript` from `./transcript`) — ONCE per
    invocation, before any guard runs. Guards receive this as their `ctx` parameter and
    never call these primitives themselves — this closes the ENTIRE CLASS of "guard reads
    `transcript_path` naively, breaks for background-dispatched subagents" bugs at
    the framework boundary instead of per-guard.
- **`dispatch-pretooluse.ts`** — the PreToolUse entrypoint (`if (import.meta.main)` calling
  `runDispatcher("PreToolUse", { hookFilename: "dispatch-pretooluse.ts" })`, fail-open on any
  top-level error). The SOLE `settings.json` `PreToolUse` entry for every guard registered
  with `event: "PreToolUse"` in `GUARD_REGISTRY`.
- **`cloud-join-message.ts`** — not a guard. In a cloud session
  (`CLAUDE_CODE_REMOTE=true`), `dispatch-userpromptsubmit.ts` hands it the prompt before any
  guard. A message whose first line is one of the two markers of
  `packages/domain/src/session/cloud/join-message.ts` is blocked there, after a join of the
  private Tailnet when it carries a key, and no guard runs on it. Any other message goes to
  the guards.
- **`dispatch-userpromptsubmit.ts`** (Phase 2a) — the UserPromptSubmit sibling
  entrypoint, same shape: `runDispatcher("UserPromptSubmit", { hookFilename:
"dispatch-userpromptsubmit.ts" })`. The SOLE `settings.json` `UserPromptSubmit` entry for
  every guard registered with `event: "UserPromptSubmit"` in `GUARD_REGISTRY`. Sibling
  entrypoints for the remaining five lifecycle events (`dispatch-posttooluse.ts`, etc.) are
  not built yet — added when a family on that event migrates.

**Guard-module contract (how a guard migrates).** A migrated guard exports a `run(input:
ClaudeHookInput, ctx: DispatchContext): GuardOutcome | null` pure function alongside its
existing `if (import.meta.main)` standalone entrypoint (kept for direct CLI invocation/
debugging — ADR-028 defers removing it to Phase 6). `GuardModule.run` is declared
with METHOD SHORTHAND syntax (`run(...)`, not a `run: (...) => ...` property) specifically so
TypeScript's method-parameter bivariance lets both tool-scoped guards (`run(input:
ToolHookInput, ctx)` — a `ClaudeHookInput` subtype, e.g. the Phase 1 pilot) and non-tool-scoped
guards (`run(input: ClaudeHookInput, ctx)` exactly — e.g. every Phase 2a UserPromptSubmit
detector, which carries no `tool_name`/`tool_input`) satisfy the SAME `GuardModule` contract
without a union type or per-event generic parameter. `GuardOutcome` fields:
`deny` (only honored when the guard's registration has `denyCapable: true`),
`additionalContext`, `auditLines` (raw non-JSON stdout lines, e.g. the guard's own
legacy-override audit line), and `calibration` (logged via `logCalibrationRecord` when the
registration names a `calibrationLog`). Returning `null`/`undefined` means "no output" (silent
allow). See `check-guessed-session-path.ts`'s `run()` export for the tool-scoped reference
migration, or `retrospective-trigger-scanner.ts`'s `run()` for a non-tool-scoped,
calibration-logging one.

**Command guards start from two hand-kept blocks** of `.claude/settings.json`: the shell block
(`^(?:Bash|mcp__.+__session_exec)$`) and the one for the terminal tool and `Monitor`. A standalone
command hook goes into both, and each block's dispatcher timeout covers the guards routed to it.
`command-tool-coverage.test.ts` fails on a hook that one of them leaves out.

**Settings.json convention.** ONE dispatcher entry per migrated event+matcher
pair — e.g. the pilot's entry is the `dispatch-pretooluse.ts` command inside the existing
`PreToolUse` block with `matcher: "^(?:Bash|mcp__.+__session_exec)$"`. **Ordering rule:** when
a SINGLE guard migrates out of a `settings.json` block that has other, not-yet-migrated
siblings, the dispatcher's `hooks[]` entry takes the migrated guard's ORIGINAL array
position (same slot) so first-deny-wins execution order relative to those siblings is
unchanged — a NEW trailing block would silently reorder the pilot after every sibling that
happened to be declared first; when a WHOLE event's guards migrate as a group,
ordering moves out of `settings.json` array position entirely and into
`GUARD_REGISTRY`'s array order (D1's explicit registry-order first-deny-wins semantics).
Adding a guard to an ALREADY-migrated event+matcher pair means adding a `GUARD_REGISTRY`
entry — no `settings.json` edit. Adding a guard to a NOT-yet-migrated event+matcher pair
means a new standalone `settings.json` block, until that block's
guards are migrated as a group in a later phase.

**Minsky tools under any server name.** Claude Code names an MCP tool `mcp__<server>__<tool>`, and
the server part is whatever the user's configuration calls it: `minsky`, the former
`minsky-server`, or the id of a claude.ai connector. Two rules make a hook run and decide the same
for all of them:

- **A matcher in `settings.json` accepts any server name.** Write `^mcp__.+__tasks_create$` for one
  tool and `^(?:Bash|mcp__.+__session_exec)$` for a list. A matcher with other characters than
  letters, digits, `_`, `-`, spaces, `,` and `|` is a regular expression that may match anywhere in
  the name (https://code.claude.com/docs/en/hooks, "Matcher patterns"), so `^` and `$` are needed:
  without them `Edit` would also match `NotebookEdit`.
- **A guard sees one name.** `readInput` turns the name of every tool that Minsky registers into
  `mcp__minsky__<tool>`, and `parseTranscript` does the same for the calls in a transcript. Guards
  and `GUARD_REGISTRY` matchers compare with that name and need no change. The Grok terminal client
  names the same tools `run_terminal_command`, `read_file`, `search_replace`, `write` and `grep`,
  and names an MCP tool `<server>__<tool>`; `readInput` maps those onto the Claude and `mcp__` names
  before any guard runs. A translated file tool's `target_file` or `path` is also copied to
  `file_path` when that key is absent.

A tool of another server that has exactly the name of a Minsky tool is checked as if it were the
Minsky one: the hook input does not say which service is behind a server name, and a check too many
does less harm than a merge without one. The list of names in `types.ts` is generated by
`bun scripts/generate-hook-tool-names.ts`. The one matcher that names the server `minsky` is the one
of [`ask-permission-bridge`](./ask-permission-bridge.md), because that hook can allow a call.
`minsky-server-names.test.ts` fails for any other.

**Dispatcher host-cap budget model.** A dispatcher's `settings.json`
`timeout` is the HOST CAP for the whole process, and the dispatcher runs every matched guard
SEQUENTIALLY within that one process — so the entry's timeout must cover the FAMILY'S
worst-case SUM (every migrated guard's budget added together), not any single guard's budget.
Getting this wrong silently caps the family at whichever value was copied from one guard,
starving every guard after the first if the process runs long. Each guard's own
`timeoutMs` field in its `GUARD_REGISTRY` entry documents that guard's individual budget
(declarative, not enforced as a per-guard wall-clock cutoff inside `runDispatcher` —
see the Phase 2a section below); `readHostCap`/`deriveBudgets` (from `./types`, invoked once
by D6's `resolveDispatchContext`) derive the SHARED overall/fetch/git budgets from the
dispatcher entry's host-cap `timeout`, not from any individual guard's `timeoutMs`. When a
family migrates as a group (Phase 2a's UserPromptSubmit six-guard case), size the dispatcher
entry's `timeout` to at least the sum of the guards' pre-migration individual timeouts (minus
a modest process-spawn-overhead saving is defensible; guessing a single guard's old value is
not). The Phase 1 PreToolUse pilot's `dispatch-pretooluse.ts` entry (`timeout: 15`) does not
have this problem — exactly one guard (`check-guessed-session-path`, `timeoutMs: 5000`) is
registered there — but future `PreToolUse` family migrations (ADR-028 Phase 5) onto that
SAME entry need this same sum-sizing check applied before adding guards, not after.

**Pilot migration.** `check-guessed-session-path` (see its own section) runs on the dispatcher
IN PLACE — its command entry within the `Bash|mcp__minsky__
session_exec` `PreToolUse` block is `dispatch-pretooluse.ts`, at the guard's original
array position, alongside its not-yet-migrated siblings (`block-subagent-bypass-merge`,
`require-checks-on-bypass-merge`, `block-git-gh-cli`, `block-out-of-band-merge`) — per the
ordering rule above. Its own section's "Hook file" / behavioral documentation is unaffected
— the guard's pure-function logic (`findMissingInToolInput`, `buildDenialReason`)
is identical; only the process-dispatch mechanism differs.

**Phase 2a family migration.** The six UserPromptSubmit guidance detectors
(`substrate-bypass-detector`, `retrospective-trigger-scanner`, `pre-narration-detector`,
`causal-premise-detector`, `code-mechanism-assertion-detector`,
`ask-routing-deferral-detector`) run on `dispatch-userpromptsubmit.ts` as a GROUP — a
whole-event family, in contrast to the pilot's single-guard slice. Each guard's `run()`
mirrors its `main()`'s orchestration (override check, transcript-turn extraction, pure
detection, calibration/reminder construction) but reads `ctx.transcriptLines` — resolved ONCE
by the dispatcher's D6 shared context — instead of re-parsing `input.transcript_path` itself;
each guard's pure detection functions (the regex matchers, proximity-scoping, markdown-elision
helpers) are unchanged by the migration, and each guard's own `main()` / `if (import.meta.main)` CLI
entrypoint is unchanged and still independently invocable. `causal-premise-detector.ts` and
`code-mechanism-assertion-detector.ts` additionally drop their own `readHostCap`/
`deriveBudgets`/deadline bookkeeping inside `run()` — the dispatcher's D6 context already
resolves the host-cap budget once per invocation, before any guard runs, so there is no
equivalent "before transcript read" checkpoint left inside a per-guard `run()`.

- **Settings.json ordering:** per the ordering rule above, this is a WHOLE-EVENT-family
  migration (not a single guard sharing a slot with not-yet-migrated siblings), so the single
  `dispatch-userpromptsubmit.ts` entry took the FIRST migrated guard's
  (`substrate-bypass-detector`) original array slot in the `UserPromptSubmit` block, preserving
  relative order against the guards that had NOT yet migrated at the time (`auto-session-title`,
  `inject-current-time`, `inject-git-state`, `inject-prod-state`, `memory-search`,
  `skill-staleness-detector`, `mcp-daemon-staleness-detector` before it;
  `calibration-review-cadence-detector` after it — migrated in Phase 2b, see below).
  Evaluation order among the six migrated guards lives in `GUARD_REGISTRY`'s array order, which
  preserves the pre-migration `settings.json` relative order. The order of their notes in the
  merged block is by `contextPriority`, then array order.
- **Process-count reduction:** the `UserPromptSubmit` event's `settings.json` command count
  dropped from 14 to 9 (6 individual detector processes collapsed into 1 dispatcher process) —
  measured directly by counting `hooks.UserPromptSubmit[].hooks[]` entries before/after.
- **Dispatcher entry timeout:** the six pre-migration standalone entries summed to
  65s (15+10+10+10+10+10); the dispatcher entry is `timeout: 60` — sized to the family-sum
  model in "Dispatcher host-cap budget model" above, not copied from any single guard's old
  value (a single-guard value of `timeout: 15` would silently cap the whole six-guard family at
  the largest single guard's old budget).
- **`findDuplicateRegistrations`'s matcher-less-pair exemption is event-scoped:** the
  exemption documented in `registry.ts` ("two matcher-less registrations at the same event are
  not flagged") applies ONLY on `NON_TOOL_SCOPED_EVENTS` (`UserPromptSubmit`, `SessionStart`,
  `Stop`, `SubagentStop`, `SessionEnd`). On a tool-scoped event (`PreToolUse`/`PostToolUse`),
  two matcher-less registrations genuinely both match every tool call and are still flagged as
  duplicates — exempting matcher-less pairs on ALL events would silently disable the D7(2)
  check's core case for future `PreToolUse`/`PostToolUse` family migrations.
- **Calibration byte-compatibility:** `logCalibrationRecord` writes to the SAME
  `.minsky/<name>-calibration.jsonl` paths with the SAME record shapes the pre-migration
  hand-rolled `appendCalibrationRecord()` functions wrote — no watermark resets, no
  `CALIBRATION_LOG_REGISTRY` changes needed. Verified end-to-end (dispatcher fires -> guard
  matches -> calibration record written -> `calibration-sweep.ts`'s `runSweep`/
  `parseCalibrationRecord` reads it without error) by `scripts/smoke-dispatch-userpromptsubmit.ts`.
- **`policy-coverage-detector` is not on this dispatcher.** It is registered on `PreToolUse`
  (matcher `Edit|Write|NotebookEdit|mcp__minsky__session_edit_file|...`), not `UserPromptSubmit`,
  so it remains an independent PreToolUse registration.
- **Regex-scanner-family matcher consolidation** is ADOPTED at the
  process/scaffold layer by this migration — the six detectors share ONE process, ONE
  override-checking service (D3), and ONE calibration-logging service (D4), eliminating the
  copy-pasted `main()`/override-parsing/`appendCalibrationRecord()` scaffolds an audit named as a
  duplication finding. The literal framing of that consolidation (a single unified REGEX MATCHER
  across all six detectors' distinct pattern families) is NOT built — each guard's own
  pure detection functions remain separate modules. Whether that residual scope still warrants a
  task is left to the owning task's closeout.

**No override mechanism for the framework itself.** `checkOverride`/`runDispatcher` are
tested library code, not a guard — there's nothing to bypass. `MINSKY_HOOK_OVERRIDE` is the
override FOR migrated guards (see above), registered in `HOOK_ONLY_ENV_VARS`.

**Env-var registration:** `MINSKY_HOOK_OVERRIDE` is registered in `HOOK_ONLY_ENV_VARS` at
`packages/domain/src/configuration/sources/environment.ts` per the
`custom/no-unregistered-minsky-env-var` ESLint rule.

**Recompile rule.** All framework and guard source files live in `.minsky/hooks/`;
`.claude/hooks/*` is a GENERATED output (banner: "Generated by minsky compile. Do not edit
directly."). After editing ANY `.minsky/hooks/*.ts` file, run
`bun run minsky compile --target claude-hooks` (or `bun run src/cli.ts compile --target
claude-hooks` inside a session) to regenerate `.claude/hooks/*`, and commit sources + generated
outputs together — the pre-commit pipeline's compile-output-staleness check blocks
the commit otherwise. This RULE file (`hook-files.mdc`) is itself a compiled SOURCE for
`CLAUDE.md` / `AGENTS.md` / `.cursor/rules/hook-files.mdc` — after editing it, run `rules
compile` and verify EACH target regenerated (the no-`--target` invocation does not reliably
regenerate every output; `grep` the new section into `CLAUDE.md` specifically, and run
`--target claude.md` explicitly if `CLAUDE.md` is missing the update; regenerate the
`.cursor/rules/` output via `bun run minsky compile --target cursor-rules-ts` — the sole
`.cursor/rules/` writer).

**Phase 2b family migration.** The remaining nine `UserPromptSubmit` hooks —
`auto-session-title`, `inject-current-time`, `inject-git-state`, `inject-prod-state`,
`inject-dispatch-watchdog`, `memory-search`, `skill-staleness-detector`,
`mcp-daemon-staleness-detector`, `calibration-review-cadence-detector` — run on
`dispatch-userpromptsubmit.ts`, completing the `UserPromptSubmit` event (14 -> 1 spawn). Nine
standalone entries remain after Phase 2a, which is more than the seven the ADR's
"auto-session-title through mcp-daemon-staleness-detector" span names. Migrating all nine — not
just seven — is required for the acceptance condition ("ONE UserPromptSubmit process spawn... where 14 existed pre-ADR") to
hold literally.

- **`auto-session-title`'s scalar output required a framework extension.** Every other
  UserPromptSubmit guard's output is `additionalContext` (concatenated across the matched set);
  `auto-session-title` instead sets the session's display title via a `sessionTitle` scalar
  field on `hookSpecificOutput` — a Claude Code extension beyond the documented hook-output
  schema. `GuardOutcome.sessionTitle` (registry.ts) and `HookOutput.hookSpecificOutput.sessionTitle`
  (types.ts) carry it; `runDispatcher`'s aggregation also carries the last non-undefined
  `sessionTitle` from the matched set into the final `HookOutput` (in practice only one guard in
  the family ever sets it, so last-write-wins ordering is moot).
- **`inject-git-state` uses `ctx.budgets.gitTimeoutMs` (D6) instead of re-deriving its own host
  cap.** A standalone `computeGitTimeoutMs()` calling `readHostCap("inject-git-state.ts", ...)`
  would look for the guard's OWN `settings.json` matcher entry; under the dispatcher that entry
  does not exist (its budget is folded into the dispatcher's), so it would silently
  fall back to the 15s default instead of the correctly-derived per-family budget — `run()` uses
  the D6-resolved `ctx.budgets.gitTimeoutMs` instead.
- **Registry order was byte-preserved at migration, not append-order.** `GUARD_REGISTRY`'s
  UserPromptSubmit entries are ordered: the 8 Phase 2b hooks that preceded the Phase 2a dispatcher
  slot in the pre-migration `settings.json` (`auto-session-title` ..
  `mcp-daemon-staleness-detector`), THEN the six Phase 2a detectors (the slot they already
  occupied), THEN `calibration-review-cadence-detector` (which sat after the Phase 2a slot). The
  merged block is now ordered by `contextPriority`; array order decides only between notes at the
  same priority (see "One injected block per event").
- **Settings.json:** the `UserPromptSubmit` block is the single dispatcher entry, with timeout
  115 — the host-cap-SUM model applied additively: 60 (Phase 2a's six-guard family sum) + 55
  (Phase 2b's nine guards' individual worst-case budgets summed: 5+5+5+5+5+10+5+5+10) = 115.
- **Fixture parity tests** (`.minsky/hooks/dispatch-userpromptsubmit.phase2b-parity.test.ts`)
  prove, per hook, that the dispatcher-path `run()` and the standalone CLI entrypoint produce the
  same output for the same fixture input — override-audit-line parity (timestamp-normalized)
  where the hook has a bespoke override var, functional/silent-path parity otherwise. A separate
  test asserts the exact `GUARD_REGISTRY` UserPromptSubmit name order.

**Deferred to later ADR-028 phases:** Phase 4 — the merge-gate stack, blocked on the shared
PR-fetch layer; Phase 5 — remaining `PreToolUse` blocks; Phase 6 —
`PostToolUse`/`Stop`/`SubagentStop`/`SessionStart`/`SessionEnd`; the legacy-override-var
deprecation-shim lookup table; generating `settings.json`'s `hooks` block FROM the registry
(it is hand-maintained, with fewer entries per migrated family); removing
guards' standalone `if (import.meta.main)` CLI entrypoints.

**Cross-references:**

- `docs/architecture/adr-028-guard-hook-dispatcher-consolidation.md` — the full decision
  record (D1–D7), migration plan, and community-practice research this framework implements
- the regex-scanner-family matcher consolidation — adopted at the process/scaffold layer
  by the Phase 2a migration (see "Phase 2a family migration" above)
- the `.minsky/hooks/` -> `.claude/hooks/` compile pipeline this framework's
  source files depend on
- the transcript-resolution bug class D6 closes structurally
- the shared PR-fetch layer (`pr-context.ts`) the merge-gate stack migration (Phase 4)
  depends on
- `src/hooks/pre-commit.ts` — the in-repo single-dispatcher precedent this framework
  generalizes
- `.minsky/hooks/types.ts` — `readInput`/`writeOutput`/`readHostCap`/`deriveBudgets`, reused
  by `resolveDispatchContext`
- `.minsky/hooks/transcript.ts` — `resolveTranscriptCandidates`/`parseTranscript`, reused by
  `resolveDispatchContext`
- `scripts/smoke-dispatch-userpromptsubmit.ts` — live end-to-end verification (dispatcher fire
  -> calibration write -> calibration-sweep parse)
- Guessed-Session-Path Guard (below) — the pilot guard's own section

## One injected block per event, not one per guard

The dispatcher merges every guard's `additionalContext` into a **single** `hookSpecificOutput`.
You do not get N separate injections.

- **Order** is by the registration's optional `contextPriority` (higher first; equal keeps
  registry order).
- **On `UserPromptSubmit`, a note that asks for an action outranks a note that only informs.** A
  registration there whose text tells the agent to do something sets
  `contextPriority: ACTION_REQUEST_PRIORITY` (11, in `registry-effects.ts`) or higher; a note that
  only informs stays at 10 or below, or states nothing. Decide from what the text says. A guard
  that asks in one branch only returns `contextPriority` with that result, as `inject-prod-state`
  does for a severely stale snapshot. The hard-deadline notice (100) stays above all. The rule
  holds for prompt hooks only: `Stop` and tool-event hooks are not classed this way.
- **The block is capped** at the exported `MERGED_CONTEXT_BUDGET_CHARS` in
  `.minsky/hooks/dispatcher.ts`, whose doc comment carries the derivation. It is COMPUTED from the
  registry's own `attentionCost` annotations, so **read the constant rather than any figure quoted
  in prose** — a quoted number goes stale every time the corpus is trimmed.
- **Over budget, the lowest-priority fragments are dropped and NAMED in a trailing notice** —
  never silently. If one of them asked for an action, the notice says which. A dropped fragment
  still writes its calibration record, so measurement is unaffected by the drop.
- **Separate events still mean separate blocks.** A `Stop` observer and a `UserPromptSubmit`
  observer firing on the same turn produce two.

The practical consequence for guard authors: an advisory's rendered size is a shared resource.
Amend a guard's text by TRIMMING, not by raising its `attentionCost` annotation — raising one
widens the injection budget for every turn in the repo.

## Where registry entries live

`GUARD_REGISTRY` is the one array every dispatcher consults, and `registry.ts` exports it. The
ENTRIES are written in per-family modules, and `registry.ts` composes them with a spread.

| Module                                | Export                    | The seam it covers                                                                 |
| ------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------- |
| `registry-task-create-guards.ts`      | `TASK_CREATE_GUARDS`      | a task being minted (`tasks_create`)                                               |
| `registry-pr-create-guards.ts`        | `PR_CREATE_GUARDS`        | the agent writing its work out (commit / PR create / PR edit)                      |
| `registry-command-string-guards.ts`   | `COMMAND_STRING_GUARDS`   | a structured command string (every tool in `SHELL_COMMAND_TOOL_NAMES`)             |
| `registry-delegation-guards.ts`       | `DELEGATION_GUARDS`       | work handed outward — to a subagent (`Agent`) or the principal (`AskUserQuestion`) |
| `registry-prompt-injection-guards.ts` | `PROMPT_INJECTION_GUARDS` | `UserPromptSubmit` guards that read the world and inject context                   |
| `registry-prompt-scan-guards.ts`      | `PROMPT_SCAN_GUARDS`      | `UserPromptSubmit` guards that read the agent's just-completed turn                |
| `registry-turn-end-guards.ts`         | `TURN_END_GUARDS`         | the turn's closing message (`Stop`)                                                |

One export name is narrower than its contents: `PR_CREATE_GUARDS` also holds a guard registering
on `session_commit` and `session_pr_edit`. That is recorded in the module's own header; renaming
implies moving the file and deleting its stale generated mirror, which is not worth the churn for a
naming nicety, so the name stays until that family's boundary moves.

One entry stays inline in `registry.ts`: `calibration-review-cadence-detector`, whose position
IS its contract — it must remain the array's LAST element. Filing it in a module named for a
one-member family would be a one-entry-module pattern, and would put the invariant somewhere a
reader of the array cannot see it.

**A family is the SEAM its guards fire on, not one tool name.** `registry-pr-create-guards.ts`
records this in its own header: it holds guards registering on three write-path tools
(`session_pr_create`, `session_commit`, `session_pr_edit`), though its export carries the narrower
name. When you add a guard, pick the family whose seam matches what the guard is watching for; if none does, add a
module rather than widening a family past its header.

### Adding a guard

Add the entry to the family module, not to `registry.ts` — the file needs no edit at all unless
you are introducing a new family, which costs it one import and one spread. This is the point of
the split: family entries live in their own modules, which keeps `registry.ts` well under the
1500-line `max-lines` ERROR ceiling (before the split, `registry.ts` measured 1479 counted lines).

No current figure is quoted here on purpose: `bunx eslint .minsky/hooks/registry.ts` is the check,
and the count moves every few merges.

### Order is load-bearing, but only within a co-matching set

`getGuardsForEvent` filters by event, then by matcher, and the dispatcher runs the FILTERED list
in order with first-deny-wins. So two guards that can never match the same tool name are
order-independent of each other, while two that can are not. Families on disjoint matchers may
therefore be arranged freely; the guards INSIDE a family may not be reordered, and the two
`UserPromptSubmit` families must stay adjacent because together they are that event's whole
sequence bar the last entry.

`scripts/dump-guard-registry.ts` renders the per-`(event, tool)` dispatch lists plus a field
table for exactly this check. Run it before and after any registry reorganization and diff the
two — array position is a lossy proxy for behavior in both directions, so compare the dispatch
lists themselves.

## Override names

`MINSKY_HOOK_OVERRIDE=<guard>[,...]|all` is the canonical form. The per-guard `MINSKY_*` names are
legacy and being retired into it (ADR-028 D3 and Phase 7, re-confirmed by an operator answer on
2026-08-20). They still work, and many standalone guards read only their own name, not the
canonical form, so use what the denial message names. Do not mint a new one for a new guard: that population went from 34
to 99 after ADR-028 was accepted, which is the growth the consolidation exists to stop.

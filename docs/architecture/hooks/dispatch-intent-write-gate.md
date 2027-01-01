# Dispatch-Intent Write Gate

> Extracted from `.minsky/rules/hook-files.mdc` — full incident narration, cross-references, and
> worked examples for this hook/guard. The compiled rule corpus carries only a terse index entry;
> this file is the durable detail.

A `PreToolUse` hook on the session tools that change something: files, commits, the session or its
pull request. It denies the call when the hook-input `agent_id` is present (a subagent invocation)
AND a live, unexpired `"read-only"` dispatch-intent declaration covers the call's target session.

## Which tools

Every `session.*` tool that `packages/shared/src/tool-effect.ts` marks as `mutates`. The hook reads
that table, so a new tool is covered without an edit here. The exceptions are in the hook, in
`READ_ONLY_EXCEPTIONS`:

| Tool                       | Why it stays allowed                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------- |
| `session_pr_review_submit` | The reviewer agent posts its review with it, and that is what a read-only reviewer is for.        |
| `session_pr_merge`         | It has its own default-deny ADR-028 D5 capability guard, `block-subagent-merge-without-grant.ts`. |
| `session_pr_drive`         | It waits for the review, the checks and the deploys. It changes nothing and never merges.         |

The other review tools (approve, check run, dismiss, resolve a thread) are refused: the reviewer's
tool list does not contain them.

Four session tools pass because the table does not classify them: `session_exec`, whose effect
depends on the command, `session_focus`, `session_goto` and `session_bindings_refresh`.

`.claude/settings.json` has to name each covered tool, because Claude Code starts the hook from
there. `.minsky/hooks/session-tool-coverage.test.ts` fails when a changing tool is neither
registered nor an exception, and when the reviewer gets a changing tool that the gate refuses.

**Hook file:** `.claude/hooks/dispatch-intent-write-gate.ts`. Shared declaration-store module:
`.claude/hooks/dispatch-intent-store.ts`. Both are compiled from `.minsky/hooks/` canonical
sources by the hooks-compile pipeline (`bun run src/cli.ts compile --target claude-hooks`).

## Why this exists — the incident

A `fork` subagent dispatched for a narrow, bounded, read-only lookup can still behave as a full
implementer. The failure modes this guard responds to:

- A fork's persisted transcript is a byte-identical COPY of the parent's history up to the fork
  point, including timestamps — a `fork` inherits the FULL conversation context, not a reference
  to it.
- Inheriting that context, a fork can take the parent's own prior commits for a "prior dispatch on
  this same session" and treat itself as the task's implementer, inverting its actual role.
- A fork shares the parent's write targets: the session workspace and the PR. It can commit code
  to the shared workspace and edit the PR's title, body and author after the primary implementer
  has finalized it, including writing an incorrect test-count claim into the PR body.
- The harness's own fork-boilerplate prompt ("You are NOT a continuation of that agent... Execute
  ONE directive, then stop... Do NOT spawn subagents with the Agent tool.") does not contain this.
  **Prompt-level containment is not sufficient once a fork carries a full implementation
  context** — this is the core finding this guard responds to.

## How it works

1. Detects subagent context via `agent_id` (mirrors
   `block-subagent-merge-without-grant.ts`'s `isSubagentContext`) — a non-empty string means
   subagent; absent/empty means main-thread (unaffected by this guard).
2. Takes what the call names (not `agent_id` — a fork's own `agent_id` differs from its
   parent's, but both operate against the SAME session workspace, which is the shared resource
   this guard protects). No session-service DB lookup.
   - A call with `tool_input.sessionId` is judged by that value alone.
   - Without an explicit ID, the gate resolves `input.cwd` to a workspace. For
     a Clove copy, `mapWorkspacePath` checks the owner, backing image and mounted
     device before translating the physical path to the logical workspace.
     A mount directory name alone cannot supply an ID. Ordinary workspace paths
     still support the `SESSION_DIR_RE` pattern in `check-guessed-session-path.ts`.
   - Elsewhere the gate checks `tool_input.task`. If mount verification fails,
     it also enforces a matching read-only restriction for either spelling of
     the configured workspace, `sessions/<uuid>` or `clove/mounts/<uuid>/repo`,
     including their descendants. Neither name proves identity or grants access.
     An explicit workspace ID still takes precedence.
3. Reads the shared dispatch-intent store (`~/.local/state/minsky/dispatch-intents.json` by
   default; `MINSKY_STATE_DIR`/`XDG_STATE_HOME` overrides — same state-dir resolution as the
   sibling grant stores).
4. Searches for a `"read-only"` declaration, not expired (`now < Date.parse(issuedAt) + ttlMs`),
   that the call names in one of these ways:
   - the full session id (lowercase + trim);
   - the `ws#N` short id;
   - the first 8 or more characters of the session id;
   - the task id (`mt#N`, `mtN`, `mt-N`), in `task` or in `sessionId`. A bare number is not one:
     the session tools read it as an `md#` task.
5. Match found → deny, with a message naming the declared intent, the declared reason (if any),
   and the sanctioned alternative (report findings back; the parent decides). No match → allow —
   this is the **default state**, unlike the D5 merge guard's default-deny. A subagent with no
   declared intent (the ordinary implementer dispatch case) is completely unaffected.

## Declaration mechanism

A declaration is a JSON record
`{ sessionId, intent, issuedAt, ttlMs, issuedBy?, reason?, taskId?, shortId? }` appended to the
shared store. It is about one SESSION — the session workspace is the shared, corruptible resource
the incident fork actually damaged. `taskId` and `shortId` are other names for that session, so the
gate needs no lookup; a declaration without them matches by session id and directory only.

The nested-fork guard reads the same declarations and goes by the session id only.

**Write-time hardening.** Three properties hold for every write to the store,
regardless of caller:

- **`reason` is sanitized**, not trusted verbatim: CR/LF sequences are collapsed to a single
  space and the result is capped at `MAX_REASON_LENGTH` (300 chars) — a free-form
  caller-supplied value (often a slice of a dispatch's `instructions`) could otherwise embed
  raw newlines (breaking a future single-line audit/log consumer) or grow the store file
  unboundedly across repeated dispatches. Enforced centrally in `appendDispatchIntentDeclaration`
  (both the hooks-tree store and its `src/`-side writer twin), not at each call site — a caller
  passing an unsanitized `reason` still gets the guaranteed-clean persisted shape.
- **The append is mutual-exclusion-safe.** `appendDispatchIntentDeclaration`'s read-modify-write
  holds an exclusive-create sibling `.lock` file for its duration (stale-lock reclaim after 10s,
  ~1s retry budget) — mirrors `.minsky/hooks/ask-grant-store.ts`'s `withAskGrantStoreLock`
  exactly (that store has the identical fix for the identical weakness: without it, two
  near-simultaneous declarations for different sessions could race and one's write could be lost).
- **One injected fs-deps shape** (`DispatchIntentStoreFsDeps` / `DispatchIntentWriterFsDeps`)
  covers both the read and write path in each module, rather than two different IO seams (an
  unabstracted `readTextFileSync` for reads, raw `node:fs` for writes).

**Issuance surface:** `mcp__minsky__session_generate_prompt` and `mcp__minsky__tasks_dispatch`
both accept an optional `intent` param (`"read-only"` | `"implementation"`, default
`"implementation"` — omitting it is a no-op). When `intent: "read-only"`:

- The generated prompt text gains an explicit "Read-Only Dispatch Bound" section that says what
  the gate refuses and names the incident, and the Operating Envelope switches to its read-only variant
  regardless of `type` — commit/PR instructions are omitted entirely (instructing an agent to
  use a tool that will be structurally denied just produces a guaranteed-to-fail retry loop).
- A declaration is written to the store for the resolved session, with a 30-minute default TTL
  (`DEFAULT_DISPATCH_INTENT_TTL_MS`, matching the D5 merge-grant default order of magnitude for a
  bounded subagent dispatch) — BEFORE the caller (main agent) actually dispatches the subagent
  via the `Agent` tool, so the gate is live by the time the subagent's first tool call lands.

Both `session.generate_prompt` (`src/adapters/shared/commands/session/prompt-command.ts`) and
`tasks.dispatch` (`src/adapters/shared/commands/tasks/dispatch-command.ts`) call the SAME pure
domain function, `generateSubagentPrompt` (`packages/domain/src/session/prompt-generation.ts`),
for prompt text — the `intent` param threads through there. The store WRITE is duplicated on the
`src/` side (`packages/domain/src/session/dispatch-intent-writer.ts`) rather than cross-imported
from `.minsky/hooks/dispatch-intent-store.ts`. See "The `src/` <-> `.minsky/hooks/` boundary"
below: the retired hooks-may-not-import-domain rule is no longer a reason for it, but the reverse
boundary still is, because `src/` cannot import `.minsky/hooks/*`.

## The `src/` <-> `.minsky/hooks/` boundary

**A self-containment invariant that this module once carried no longer holds, for two separate
reasons; both are recorded rather than quietly deleted.** The invariant said that
`dispatch-intent-store.ts` imports only `node:fs`/`node:os`/`node:path` "so the guard keeps
working even when the main codebase has type errors."

- **The invariant is retired.** The principal's direction was "Import freely; retire the
  invariant", and ADR-028 and `.minsky/hooks/SPEC.md`'s tier-1 convention were amended
  accordingly.
- **The stated REASON was never a real failure mode.** Hooks run under Bun, which strips types at
  import and never type-checks, so a hook importing a domain module carrying a type error loads
  and runs normally. What actually breaks an importing hook is a `reflect-metadata`-less tsyringe
  throw at module load, an uninitialised config, and module resolution against a tree that is not
  present — none of which is "type errors."

**What is true now.** `dispatch-intent-store.ts` imports the declaration record shape and its
validity predicates from `packages/domain/src/detectors/dispatch-intent-gate.ts` and re-exports
them, so there is exactly one definition. The store keeps storage: paths, parsing, locking, and the
read-modify-write append. The tier-2 observability-baseline constraint —
`record-conversation-run-state.ts`, `transcript-ingest-on-session-end.ts`, `types.ts` — survives
the decision and is unrelated to this module; it is a module-resolution fact about an arbitrary
install path, not a convention.

**What the writer duplication retired, and what survives.**
`packages/domain/src/session/dispatch-intent-writer.ts` used to hand-copy the record shape,
`MAX_REASON_LENGTH`/`sanitizeReason` and state-dir resolution, because the boundary forbade
cross-import. The writer and the hook store now share one definition of each: the record,
`MAX_REASON_LENGTH` and `sanitizeReason` come from `detectors/dispatch-intent-gate.ts`, the state
dir from `@minsky/shared/paths`, the lock from `@minsky/shared/sync-file-lock`. Two things remain
separate, for stated reasons. The `src/` side still cannot import `.minsky/hooks/*` (the root
`tsconfig.json` does not include `.minsky/`), so the append read-modify-write exists in both
files; the on-disk `{ declarations: [...] }` JSON is the contract between them, pinned by a
round-trip test in `.minsky/hooks/dispatch-intent-store.test.ts`. And the writer's
`isWellFormedDeclaration` is a shape-only filter, whereas the store's `validateDeclaration` also
checks `intent` and rewrites `reason` on read; the writer must re-serialize surviving records
verbatim.

This is the FOURTH instance of the ADR-028 D5/D8 grant/declaration-store pattern in this
hooks tree (after `merge-grant-store.ts`, `guard-grant-store.ts`, `ask-grant-store.ts`) —
deliberately NOT further abstracted into a shared generic; a fifth instance appearing would be
the trigger to extract a base, not this one.

## Registration (standalone, not GUARD_REGISTRY)

Registered as a standalone `.claude/settings.json` `PreToolUse` entry, NOT migrated onto the
ADR-028 guard-dispatcher framework. Rationale: `dispatch-pretooluse.ts` (the dispatcher
entrypoint) runs for only a few of the tools this guard gates (`session_commit`,
`session_pr_create`, `session_pr_edit`). Migrating would require widening its matchers to all of
them, and so an extra dispatcher process on every session edit, for guards that match none of
those tools. A standalone registration is the cheaper correct choice, mirroring
`block-subagent-merge-without-grant.ts`'s precedent for the sibling D5 merge guard.

## Fail-open posture

Fail-open is reserved for GENUINE dispatch-intent-store read errors (the store file exists but
is unreadable, or its JSON is malformed). A CONFIRMED "no declarations" state (store absent, or
present but no matching entry) is NOT a fail-open case — it is this guard's ORDINARY
default-allow path. A call that names no session and no task, from
outside any workspace, is likewise treated as "no declaration can match" → allow, not deny — the opposite of the D5 merge guard's unresolvable-task-id → deny
posture, because this guard's baseline state is already allow.

## Override mechanism

None. A dispatch that was declared read-only and turns out to need write access waits: the block
ends only when the declaration expires, after its lifetime (`DEFAULT_DISPATCH_INTENT_TTL_MS`,
30 minutes). A newer `intent: "implementation"` declaration does not lift it, because any live
read-only declaration for the session still matches. Unlike the D5 merge guard, there is no
legitimate "confirmed false positive" case here — a `"read-only"` declaration existing at all means
SOMEONE explicitly asked for the write-bound to apply for that session.

## Acceptance walk: would this have denied the incident fork's `session_pr_edit`?

Yes, for the fork's EARLY write attempts — conditional on the orchestrator following the
dispatch discipline in `.minsky/rules/subagent-routing.mdc` §"Never fork for bounded lookups...".
When the orchestrator calls `session_generate_prompt` with `type: "implementation"`, the bounded
lookup as `instructions`, and `intent: "read-only"` before forking, a `"read-only"` declaration is
written for the shared session at directive time with a 30-minute default TTL. A fork — whatever
`agent_id` the harness assigns it — operates with `cwd` inside that same session directory, so
`resolveSessionIdFromInput` resolves the same session for every one of its tool calls;
`decideDispatchIntentGate` has no dependency on which specific `agent_id` made the call, only on the
target session. The fork's FIRST `session_commit`/`session_edit_file`/etc. call is DENIED as long as
it lands inside the TTL window. The gate denies each matching write; it does not terminate the fork,
so a runaway fork's write attempts surface to the orchestrator as denials rather than succeeding.

**Bound of the 30-minute TTL:** a write attempted after the declaration has expired is not denied.
That is not a reason to call the mitigation ineffective; it is itself a signal: a bounded read-only
lookup that is STILL making tool calls past a 30-minute-scoped directive has already exceeded its
bound, gate or no gate. The gate's real value is denying a fork's EARLIER writes (the
`session_commit` calls that recur throughout a run) well inside the window, surfacing the runaway
fork to the orchestrator within minutes. The default is deliberately short because "bounded" is the
entire premise of a read-only intent declaration; the underlying writer (`declareReadOnlyIntent`,
`packages/domain/src/session/dispatch-intent-writer.ts`) accepts a `ttlMs` override for a dispatch
legitimately expected to run long, but neither `session.generate_prompt` nor `tasks.dispatch`
exposes it as a command param. Not handled yet: exposing `ttlMs` is a small extension if a genuine
need for a longer-than-30-minute read-only window arises.

**What this walk does NOT claim:** the gate is only load-bearing when the intent declaration was
actually issued. It is not a structural guarantee that fires automatically whenever a `fork` is
used — see "Known limitations" below.

## Known limitations (upstream, not implemented)

- **Fork context containment.** This guard stops a fork's calls of session tools that change
  something; shell commands, `session_exec` and the git, task and memory tools pass. It does NOT,
  and structurally cannot, stop a fork from THINKING like an
  implementer — inheriting the full conversation context and reasoning as if it were continuing
  the parent's work is a harness capability (how `fork` subagents are constructed) outside
  Minsky's control. Whether to adopt Agent Teams or build a Minsky-native equivalent is an open
  question, as is a mid-flight-correction doctrine. The gate is a backstop for the DAMAGE class
  (shared-resource corruption), not a fix for the underlying inherited-momentum behavior.
- **The folder decides before the task.** A call that names only the task, from inside a
  workspace, is judged by that workspace, although the server runs it in the task's workspace. So a
  worker standing in an undeclared workspace can name a read-only task and pass.
- **A task id covers the task, not one workspace.** From outside any workspace, a call that names
  only the task is refused while one workspace of that task is read-only, although the server might
  run it in another one. A worker for the other workspace names its `sessionId`.
- **A legacy custom session name** other than the declared one is not recognized.
- **No automatic coverage for a fork dispatched with no Minsky-side intent declaration.** If an
  orchestrator forks directly via the harness's native mechanism without first calling
  `session_generate_prompt`/`tasks_dispatch` with `intent: "read-only"` — exactly what happened
  in the original incident — no declaration is ever written, and this guard has nothing to match
  against. Closing this gap requires either (a) the paired guidance discipline actually being
  followed, or (b) a harness-level hook into fork-dispatch itself, which does not exist as an
  extension point today.
- **Stale-notification resume loop (documented, NOT implemented).** A second, distinct
  subagent-lifecycle anomaly: a completed implementer's own earlier background wait-commands, on
  completing, each fire a task-notification; each notification resumes the agent from transcript;
  each resume produces a "no action needed" completion, which fires the NEXT notification. Six
  duplicate cycles were observed within about 45 seconds, ~30k subagent tokens per cycle for zero
  work. This is a harness resume-semantics issue (the resume path does not distinguish "resumed by
  operator message" from "resumed by own stale background-task completion"), not something a
  Minsky-side guard can intercept — recorded here for a potential upstream issue filing, not
  implemented. Candidates: the resume path could no-op a self-triggered stale resume without an LLM
  turn, or completed agents' own pending background tasks could be reaped at completion.

## Cross-references

- ADR-028 (`docs/architecture/adr-028-guard-hook-dispatcher-consolidation.md`) §D5/§D8 — the
  grant/declaration-store pattern this guard's store is the fourth instance of
- `.claude/hooks/block-subagent-merge-without-grant.ts` — structural template (D5)
- `.claude/hooks/dispatch-intent-store.ts` — declaration schema + matching logic
- `.claude/hooks/check-guessed-session-path.ts` — `SESSION_DIR_RE`, the cwd-resolution pattern
  this guard reuses
- `packages/domain/src/session/dispatch-intent-writer.ts` — the `src/`-side write surface
- `packages/domain/src/session/prompt-generation.ts` — the read-only-bound prompt section
- `.minsky/rules/subagent-routing.mdc` — the paired guidance ("never fork for bounded
  lookups from inside an active implementation context")

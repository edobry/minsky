# ADR-011: MCP-Bridge Category Discovery Loop

## Status

Accepted

## Context

Minsky's CLI and MCP surfaces are built from the same source of truth: a
`SharedCommandRegistry` of command definitions. Each command is tagged with a
`CommandCategory` enum value (`GIT`, `TASKS`, `SESSION`, `MEMORY`, `FORGE`, …),
and a CLI bridge + MCP bridge adapt the registry to each interface.

Without the discovery loop, **the MCP bridge requires hand-editing five layers in lockstep**
whenever a new category is added:

1. Register commands in `src/adapters/shared/commands/<group>.ts`
2. Invoke the registration from `src/adapters/shared/commands/index.ts`
3. Add the enum value in both `src/adapters/shared/command-registry.ts` and
   `src/schemas/command-registry.ts` (Zod schema mirror)
4. Create `src/adapters/mcp/<group>.ts` — per-category MCP adapter that calls
   `register<Group>CommandsWithMcp`
5. Import and invoke `register<Group>Tools` in `src/commands/mcp/start-command.ts`'s
   `registerAllTools` (the flat list of explicit calls this ADR replaces)

Missing **any** layer broke the surface — but each layer failed differently. The
(4)+(5) layer failed **silently**: CLI commands worked; MCP `tools/list` did not
include them. No error, no warning. Layer (3) failed loudly with a Zod schema
validation crash on startup; layer (1)/(2) failed loudly with a missing CLI
command. So the silent layer recurred while the loud ones self-healed.

### Recurrence history (4 documented)

| #   | Symptom                                                                                                                                                                                                                                                                                      |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1st | `registerGitTools` call commented out; git commands not callable via MCP. Fixed by uncommenting.                                                                                                                                                                                             |
| 2nd | Memory commands not callable via MCP; the `MEMORY` category was added but no `src/adapters/mcp/memory.ts` adapter and no `registerMemoryTools` call. Prompted the structural fix.                                                                                                            |
| 3rd | Shipped 9 forge commands with (1)(2)(3) wired; missed (4)(5). Post-merge live verification caught the gap.                                                                                                                                                                                   |
| 4th | Tactical fix for the 3rd. First attempt added `FORGE` only to `registerAllMainCommandsWithMcp` array (zero production callers — functionally a no-op). PR review caught it and required `src/adapters/mcp/forge.ts` + `start-command.ts` wiring. Within-PR recurrence of the same bug class. |

The structural fix was prescribed after the 2nd recurrence but went unimplemented
while two further recurrences occurred within a 24-hour window. CLAUDE.md
`§Work Completion > Process corrections require structural fixes` explicitly
names "the same feedback given repeatedly" as the structural-fix escalation
trigger.

### What the silent failure actually exposed

An audit of `start-command.ts` against the shared registry's
`CommandCategory` enum, run before the discovery loop existed, revealed that **8 categories with active shared commands
were not being bridged to MCP at all**:

| Category        | Commands                                      | Surfaced to MCP before the discovery loop? |
| --------------- | --------------------------------------------- | ------------------------------------------ |
| `AI`            | 9 (ai.chat, ai.complete, ai.fast-apply, …)    | NO                                         |
| `AUTHORSHIP`    | 2 (authorship.get, authorship.recompute)      | NO                                         |
| `COMPILE`       | 1 (compile)                                   | NO                                         |
| `KNOWLEDGE`     | 4 (knowledge.search/fetch/sources/sync)       | NO                                         |
| `OBSERVABILITY` | 1 (observability.smoke-test)                  | NO                                         |
| `PROVENANCE`    | 2 (provenance.get, provenance.recompute)      | NO                                         |
| `TRANSCRIPTS`   | 7 (transcripts.search/get/index-embeddings/…) | NO                                         |
| `WORKSPACE`     | 1 (workspace.info)                            | NO                                         |

`registerAllMainCommandsWithMcp` (a function in `shared-command-integration.ts`)
listed several of these in its `categories` array — but the function had
**zero production callers**. The "intent" was frozen in a dead function while
the real composition root (`start-command.ts`'s flat list) silently dropped
those categories.

## Decision

Replace `registerAllTools`'s flat list of explicit per-category calls with a
**discovery loop over `Object.values(CommandCategory)`**, dispatched through a
static table of per-category MCP adapters.

### Architecture

`src/commands/mcp/start-command.ts` defines:

1. **`type McpCategoryAdapter`** — the signature every per-category MCP
   adapter satisfies: `(commandMapper, container) => void`.
2. **`MCP_CATEGORY_ADAPTERS`** — a static dispatch table mapping
   `CommandCategory` → ordered list of adapters. Categories listed here have
   intentional per-command overrides (hidden flags, description overrides,
   `argDefaults`); the discovery loop invokes their adapter(s) explicitly to
   preserve those overrides. Multiple adapters per category are supported
   (REPO has both `registerRepoTools` and `registerChangesetTools` — second-call
   override-merge via `addTool`'s Map semantics, by design).
3. **The discovery loop** — `registerAllTools` iterates
   `Object.values(CommandCategory)`. For each category:
   - If it's in the dispatch table, invoke each registered adapter (preserves
     overrides).
   - Otherwise, fall back to `registerSharedCommandsWithMcp(commandMapper, { categories: [category] })`
     with no overrides — the **auto-bridge path**.

### Behavioral guarantee

Adding a new `CommandCategory.X` to the enum + the Zod schema mirror +
registering an `X.*` command in the shared registry is **sufficient to expose
it via MCP**. No edit to `start-command.ts` is required unless the new
category needs per-command overrides.

The previously-silent (4)+(5) failure mode is structurally impossible: any
new category enumerated by `Object.values(CommandCategory)` is reached by the
discovery loop on the next MCP startup.

### What was deleted

- `registerAllMainCommandsWithMcp` in `src/adapters/mcp/shared-command-integration.ts`
  (zero production callers; the silent-overwrite hazard it documented is no
  longer possible because every category is bridged exactly once).
- Two regression-guard tests in `shared-command-integration.test.ts` that
  asserted MEMORY and DETECTORS were NOT in the deleted function's category
  list.

### What was preserved

- Per-category adapter files (`git.ts`, `tasks.ts`, …, `forge.ts`) remain as
  the dispatch targets when overrides are needed.
- Native MCP tools (session-workspace, session-files, session-edit-tools)
  remain as explicit calls — they register directly via
  `commandMapper.addCommand` rather than going through the shared registry,
  so the discovery loop does not cover them.

## Audit

Every `CommandCategory` value has been audited for auto-exposure safety. Verdicts below; categories without
a verdict have no commands registered.

| Category           | Status before discovery loop | Verdict                         | Rationale                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------ | ---------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CORE`             | not bridged                  | auto-skip                       | Empty category; auto-bridge call is idempotent on zero commands.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `GIT`              | bridged (adapter)            | dispatch                        | `registerGitTools` hides `git.clone/checkout/merge/rebase/branch` for main-workspace MCP — overrides preserved via dispatch entry.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `REPO`             | bridged (adapter)            | dispatch                        | Two adapters: `registerRepoTools` + `registerChangesetTools` (changeset descriptions). Both preserved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `TASKS`            | bridged (adapter)            | dispatch                        | `registerTaskTools` overrides preserved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `SESSION`          | bridged (adapter)            | dispatch                        | `registerSessionTools` overrides preserved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `PERSISTENCE`      | bridged (adapter)            | dispatch                        | `registerPersistenceTools` overrides preserved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `RULES`            | bridged (adapter)            | dispatch                        | `registerRulesTools` overrides preserved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `INIT`             | bridged (adapter)            | dispatch                        | `registerInitTools` overrides preserved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `CONFIG`           | bridged (adapter)            | dispatch                        | `registerConfigTools` overrides preserved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `DEBUG`            | bridged (adapter)            | dispatch                        | `registerDebugTools` overrides preserved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `AI`               | not bridged                  | **AUTO-BRIDGE (newly exposed)** | 9 commands (ai.chat, ai.complete, ai.fast-apply, ai.models.{list,available,refresh}, ai.providers.list, ai.cache.clear, ai.validate). An EXCLUDE verdict was considered and rejected: the runaway-cost rationale was post-hoc rationalization — other bridged categories already invoke paid APIs (knowledge.search, transcripts.search, principal_corpus.search use embedding APIs); agents already trigger LLM calls via native completion/subagent dispatch; cost discipline belongs at the API layer (rate limits, budget caps, model-tier controls), not the MCP bridge; and 5 of the 9 AI commands are zero-cost admin/inspection. See bridge memory f4306866. There is no opt-out parameter (see §Retraction + parameter deletion). |
| `TOOLS`            | bridged (adapter)            | dispatch                        | `registerValidateTools` overrides `validate.lint`/`validate.typecheck` descriptions; bridges the entire TOOLS category (asks/attention/deployment/pr-watch/reviewer-watch/validate, etc.).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `MCP`              | bridged (adapter)            | dispatch                        | `registerMcpManagementTools` overrides preserved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `KNOWLEDGE`        | not bridged                  | **AUTO-BRIDGE (newly exposed)** | knowledge.search/fetch/sources/sync — useful agent surface; original intent per dead `registerAllMainCommandsWithMcp`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `PROVENANCE`       | not bridged                  | **AUTO-BRIDGE (newly exposed)** | provenance.get/recompute — agent provenance inspection. Consistent with the deleted bulk-array's original "main MCP" intent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `AUTHORSHIP`       | not bridged                  | **AUTO-BRIDGE (newly exposed)** | authorship.get/recompute — agent identity. Same rationale as PROVENANCE.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `MEMORY`           | bridged (adapter)            | dispatch                        | `registerMemoryTools` overrides preserved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `COMPILE`          | not bridged                  | **AUTO-BRIDGE (newly exposed)** | `compile` — rule compilation, idempotent local operation, safe to expose.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `WORKSPACE`        | not bridged                  | **AUTO-BRIDGE (newly exposed)** | workspace.info — useful agent surface.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `TRANSCRIPTS`      | not bridged                  | **AUTO-BRIDGE (newly exposed)** | transcripts.\* (7 commands) — agent introspection.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `DETECTORS`        | bridged (adapter)            | dispatch                        | `registerDetectorsTools` overrides preserved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `OBSERVABILITY`    | not bridged                  | **AUTO-BRIDGE (newly exposed)** | observability.smoke-test — one-shot Braintrust health check. Low cost.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `PRINCIPAL_CORPUS` | bridged (adapter)            | dispatch                        | `registerPrincipalCorpusTools` overrides preserved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `FORGE`            | bridged (adapter)            | dispatch                        | `registerForgeTools` overrides preserved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

**Net effect:** 7 categories auto-exposed (KNOWLEDGE, PROVENANCE,
AUTHORSHIP, COMPILE, WORKSPACE, TRANSCRIPTS, OBSERVABILITY — total 18 commands,
per the smoke-script live count), plus AI (9 commands). 15 categories continue with their per-category
adapter dispatch unchanged. See the AI row above for why AI is not excluded.

## Consequences

### Positive

- New `CommandCategory` enum values auto-surface in MCP without `start-command.ts`
  edits — closes the recurring silent (4)+(5) failure mode.
- Categories that had active CLI commands but no MCP bridge (the seven above, plus AI) gain MCP
  exposure, realizing the intent the dead `registerAllMainCommandsWithMcp`
  function had documented but never realized.
- The dispatch table makes the override surface explicit — adding a new
  override means adding an entry to one table, not chasing flat lists.
- Tests cover the structural invariants of the dispatch table directly
  (`src/commands/mcp/discovery-loop.test.ts`).

### Negative

- The dispatch-table-vs-fallback distinction is a new implicit contract:
  forgetting to add a dispatch entry for a category that NEEDS overrides
  results in commands surfacing without those overrides (a non-silent
  degradation — overrides are missing but commands work). A regression test
  for this contract is not built yet; it could catch this if needed.

### Retraction + parameter deletion

The AI category is not excluded from auto-bridging. An exclusion list was
considered (bridge memory f4306866) and rejected: it was unprincipled —
post-hoc rationalization rather than a criterion-justified verdict.

The opt-out parameter itself does not exist. An evaluation of whether it
should (published to
https://www.notion.so/367937f03cb4818896c1dc3bf1e752dd) concluded **delete it
entirely**. None of the 7 evaluated narrowing use cases needs the
boot-time function-parameter shape:

- Per-client / per-scope / per-tenant / per-billing-tier / per-security-class
  narrowing all want **per-request** filtering at OAuth scope (the OAuth scope
  infrastructure provides the primitive).
- Per-deployment narrowing belongs at env-var read in `createStartCommand`,
  not a pass-through function parameter.
- Operator/dev narrowing is already covered by `commandOverrides.hidden`
  per-command.
- The reviewer-service "narrowed deployment" motivation is realized at
  the namespace layer (the `authorship.get` projection), not at
  deployment.

The default-exclusion constant, the opt-out parameter, the skip branch in the
discovery loop, and the corresponding re-export do not exist. The discovery loop
iterates `Object.values(CommandCategory)` unconditionally; every category lands
in one of two buckets — {dispatched, fallback}.

## Cross-references

- Opt-out parameter investigation — verdict: delete (see §Retraction + parameter deletion).
- Matcher-coverage fix — structural fix that would have caught the original AI-exclusion error.
- Narrowed-deployment intent — realized at the namespace layer (`authorship.get` projection), not the deployment layer.
- OAuth scope infrastructure — the right layer for any future per-request narrowing (replaces the opt-out parameter shape).
- Dual-name (dotted + underscored) MCP tool registration pattern (adjacent; the discovery loop does not change this).
- Broader RFC on SharedCommandRegistry architecture — this ADR documents an incremental decision compatible with that future work.
- `feedback_chinese_wall_reviewer_directionally_correct_wrong_mechanism_pattern`
  (memory `83237129`) — pattern that let the 3rd recurrence escape with the bug;
  this ADR's structural fix prevents the bug class regardless.
- ADR-005 — ForgeBackend sub-interfaces (FORGE category routes through it).
- ADR-008 — attention-allocation subsystem (uses `CommandCategory.TOOLS`).

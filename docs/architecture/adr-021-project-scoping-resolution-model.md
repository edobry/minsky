# ADR-021: Project-scoping resolution model — explicit scope parameter supplied per consumer

## Status

Proposed

## Context

Phase 1 of "Minsky beyond Minsky" (RFC Notion `37a937f0-3cb4-81ed-9a08-fbdeebd8845d`)
introduces project identity so one Minsky Postgres can hold multiple projects without
interleaving. Reads of `tasks` / `sessions` / `asks` / `memories` must filter by a resolved
"current project."

The datastore is single (one Postgres), but the **client topology is many**: the CLI, a
per-session stdio MCP daemon spawned per Claude Code session, the hosted HTTP MCP server, and
the local cockpit menu-bar daemon — all pointed at the one shared Postgres. These consumers
differ in how "current project" is even knowable: a CLI/stdio process is bound to one repo cwd
(resolvable from git-remote/config); the cockpit daemon is a cross-project dashboard bound to no
single repo (it gets a _filter_); the hosted server has no repo cwd and would need the
project from the request.

A DI/request-flow investigation established the constraints: domain services are
**boot-singletons** (fixed `workspacePath: process.cwd()`); there is **no per-request DI scoping,
no tsyringe child-container-per-request, and no AsyncLocalStorage** anywhere in the codebase; the
MCP `tool.handler(args)` receives only the raw JSON args; the cockpit daemon uses module-level
lazy singletons (no DI container) with Express `req.query` at each route; the hosted HTTP server
shares one container across all sessions and requests.

Alternatives considered and rejected:

- **Per-request DI scoping / child-container-per-request / AsyncLocalStorage** — none exist today;
  adopting one would be net-new infrastructure for no v1 benefit, and the domain singletons +
  args-only handler signature make it a large change.
- **A global process-level "current project" default** consulted by the query layer — silently
  pins the cockpit cross-project dashboard to one project, and a hidden ambient default is unsafe.
- **CLI-only per-process resolution** — leaves no path for the cockpit or hosted consumers.

## Decision

We will make project scope an **explicit parameter on the domain read methods** (`listTasks`,
`listSessions`, memory list/search, ask list), accepting a `project_id` (uuid) or an `allProjects`
sentinel. Each entry point supplies the value from its own context; the scope flows as an ordinary
method parameter from the request boundary through the call stack, independent of the
`workspacePath`/DI-singleton lifecycle.

- **CLI and stdio MCP** resolve the current project per-process via `resolveProjectIdentity`
  (cwd → git-remote / config-slug / env → slug → `projects.id` lookup), default reads to
  it, and expose an explicit `--all-projects` / `allProjects` opt-out.
- **Cockpit daemon** supplies `req.query.project` per request, defaulting to ALL (cross-project
  dashboard); slug→id resolution happens at the route.
- **Hosted HTTP MCP** in v1 resolves to unidentified→ALL (preserving today's single-project
  behavior). The future multi-project supplier injects `projectId` per request via the same
  `_meta` channel that already carries `agentId` (`injectAgentIdMeta`) — an additive third
  supplier, deferred until hosted multi-project demand exists.

**Default rule:** when no scope is supplied, resolve the current project; if **unidentified**
(no repo/remote/config — e.g. the hosted server's `/app` cwd), fall back to **ALL / unscoped**,
preserving current behavior.

### Writes resolve from the entity, not the process (amending the above)

The model above governs **reads**. Writes take the opposite default, and this section records that
as a decision rather than a deviation: a new row's `project_id` comes from **the entity the row is
about** — its parent task, the workspace it names — falling back to the filing context only when no
entity answer exists.

The asymmetry is not an inconsistency. A read asks _"what am I looking at from here?"_, and the
process context is the correct answer to that. A write asks _"what does this row belong to?"_, which
only the row's own subject can answer; the filing context records which server the agent happened to
be connected to, which is a fact about the connection and never about the entity. Stamping a write
from the process context produces one entity with two project identities depending on which page
renders it.

- **Precedence**, where more than one answer exists: an explicit `workspace`/`repo` the caller named
  → the parent entity's project → the filing context. Explicit beats inherited because an argument
  the caller passed is an instruction while a parent's project is an inference; a caller wanting the
  parent's project omits the argument.
- **Every resolver fails open** to the next level and finally to the context. A create must not
  fail, nor silently NULL its project, because a lookup did.
- **Seam choice follows reachability, not layering.** Applied at `session.start`,
  `tasks.create`, `asks.create`, and `DrizzleAskRepository.create`.
  The last is deliberately a repository-layer seam: four of the seven Ask writers live in
  `packages/domain/**` and cannot reach an adapter-layer resolver taking a DI container, while every
  writer passes through the repository. Picking the seam by the widest writer set also covers writers
  not yet written — which seams chosen per call site do not.

The strict-enforcement counterpart (NOT NULL on `project_id`, erroring on unidentified) is
deferred to Phase-1.3b as recorded under `## Consequences`.

## Consequences

Easier:

- Adding a new consumer (or the deferred hosted multi-project supplier) is **additive** — wire one
  more supplier of the same parameter; no refactor of the read layer or DI.
- Scope is **local and explicit** at each call site; there is no hidden ambient current-project to
  misread.
- **Incrementally safe**: unidentified→ALL means existing consumers (the hosted server, any
  unscoped path) keep today's behavior — no flag-day.

Harder / committed:

- Every read site must thread the parameter; a missed site silently leaves an unscoped query —
  mitigated by a grep acceptance test asserting no default-path read is unscoped except
  named ALL views.
- The unidentified→ALL fallback is a deliberate _soft_ default: a misconfigured CLI (no
  remote/config) can see cross-project rows. Strict no-leak enforcement (NOT NULL on `project_id`
  - erroring on unidentified) is deferred to the Phase-1.3b hardening (gated on decoupling auto-migrate).
- The scope parameter is a new contract on the domain read methods; the MCP tool wrappers, cockpit
  routes, and CLI adapters must adopt it.
- Per-request scoping for the hosted server is **not** solved here; it is deliberately deferred
  with a named hook (`_meta` injection), committing the future implementation to the `agentId`
  precedent rather than request-scoped DI.

## User-facing behavior

### Default project scoping on reads

The CLI and per-session stdio MCP daemon scope their list and
search operations to the **current project by default**:

| Operation                                    | Default scope   | Opt-out flag                           |
| -------------------------------------------- | --------------- | -------------------------------------- |
| `minsky tasks list`                          | Current project | `--all-projects`                       |
| `minsky session list`                        | Current project | `--all-projects`                       |
| `minsky memory list` / `memory.list` MCP     | Current project | `--all-projects` / `allProjects: true` |
| `minsky memory search` / `memory.search` MCP | Current project | `--all-projects` / `allProjects: true` |
| `minsky asks list` / `asks.list*`            | Current project | `allProjects: true`                    |

"Current project" is resolved from the process working directory via
`resolveProjectIdentity` (git-remote / config-slug / env lookup) and then
`resolveProjectScope` (slug → `projects` table uuid). When the project is
unidentified (no git remote, no config, or the hosted server's `/app` cwd),
the result falls back to ALL / unscoped — preserving today's behavior for
the hosted server and the cockpit cross-project dashboard.

### `--all-projects` / `allProjects` opt-out

Pass `--all-projects` (CLI) or `allProjects: true` (MCP) to any list or
search command to bypass project scoping and return rows from all projects.
This is useful for cross-project audit queries, the cockpit dashboard, and
migration tooling.

### Write stamping

New **session** and **memory** records are also stamped with the resolved
`project_id` at creation time:

- `session.start` stamps `project_id` on the new session row via the DB
  connection supplied to the session writer (fallback: NULL when unidentified).
- `memory.create` defaults `project_id` to the resolved current scope when
  no explicit `projectId` is provided; an explicitly-provided value is always
  respected.
- `asks.create` stamps `project_id` from the **parent task's** project when the
  Ask has a `parentTaskId`, and from the filing context otherwise.
  The parent wins because an Ask is ABOUT its parent task, while the filing
  context only records which server the agent was connected to; the lookup
  reuses `resolveTaskProjectId` and fails open to the context at
  every step. Stamping the filing context would list a parented Ask under the wrong
  project on `/asks`, while its own activity event — keyed on `relatedTaskId` — renders
  under the right one: one entity, two project identities depending on the page.
  The `Ask` domain type carries a `projectId` field and `toInsert` stamps it; the
  failure mode is a mis-resolved value, not a missing field.

- `tasks.create` does not stamp from the filing context alone.
  It resolves per call, in precedence order: an explicit `workspace`/`repo`
  the caller named → the `parent` task's project → the filing context
  (fallback). Explicit beats inherited because an argument the
  caller passed is an instruction while a parent's project is an inference;
  a caller wanting the parent's project omits the argument. Every lookup
  fails open to the next level — a create must not fail, or silently NULL its
  project, because a lookup did. Resolved in
  `packages/domain/src/project/new-task-project.ts`; the per-call value
  reaches the row through `CreateTaskOptions.projectId`, which overrides the
  backend's construction-time `currentProjectId` (the MCP path injects a boot
  singleton, so nothing per-call could reach the insert without that seam).

- `DrizzleAskRepository.create` resolves `project_id` for **every** Ask writer,
  not only the ones going through `asks.create`. Of seven Ask write paths,
  `asks.create` is one; the other six construct `CreateAskInput` directly and
  never set `projectId`, so a fix at `asks.create` alone leaves them emitting NULL rows
  at a rate that keeps the NULL population growing rather than static. The repository
  is the one seam all seven pass through, and it holds `this.db`, which the resolution's
  task lookup needs; `toInsert` is a pure mapper and cannot do a read.

The entity-resolving write rule these bullets instantiate lives with the decision, in
`### Writes resolve from the entity, not the process`; the bullets above are the per-call-site detail.

## Cross-references

- Related ADRs: ADR-002 (persistence provider architecture), ADR-018 (domain persistence pattern)
- Strategic frame: RFC "Minsky beyond Minsky" (Notion `37a937f0-3cb4-81ed-9a08-fbdeebd8845d`)
- Related work: the Phase 1 umbrella, the project-identity resolver, the schema + backfill,
  the scope parameter + CLI/stdio supplier (which lands this ADR), the embeddings audit, the
  cockpit supplier, the auto-migrate decoupling (which gates Phase-1.3b hardening), the four
  entity-resolving write seams, and the backfill of rows written before them.
- Memory: `5c0a4f78` (auto-migrate prod hazard / Phase-1.3b rationale), `6e5e2631` (per-session
  daemon → shared-Postgres topology), `ae514f10` (the RFC memory)

# ADR-008: Attention-Allocation Subsystem (Ask Entity, Router, Transport Bindings)

## Status

**ACCEPTED**. Companion to the "Attention as the scarce resource" and "Humility as a design property" principles in `docs/theory-of-operation.md` §Companion Principles.

## Context

### The scattered HITL problem

Minsky has several human-in-the-loop mechanisms that grew independently:

- The `BLOCKED` task state and its optional `blocker_reason` field
- PR approval / merge gates (`session_pr_approve`, `session_pr_merge`)
- The 2-strikes escalation rule (CLAUDE.md §Error Investigation)
- The planned Agent Inbox as an async queue
- The planned mesh signal channel for cross-session notifications
- The Layer 2 task executor's provisional AG-UI interrupt interface
- CLAUDE.md's humility principle (scope escalations, architectural decisions)
- Ad-hoc manual interruption (user interjects mid-session)

Each one routes a decision to a human at some point. None of them share a domain type. Transport choices (blocking modal? async queue? subagent dispatch? policy lookup?) are made case by case, which means:

1. **Routing mistakes compound.** A decision that belongs in policy gets asked every session; a decision that belongs to the operator gets resolved silently by the agent.
2. **Attention cost is invisible.** There is no record of how many interruptions a given task cost, so there is no feedback loop for "this kind of ask is too expensive."
3. **New HITL features re-invent plumbing.** Each addition (inbox, mesh, interrupt) ships its own envelope and its own lifecycle.

### The reframe

From the AG-UI investigation: Minsky is, at its core, **an attention-allocation system**. Every mechanism listed above is routing an ask to the cheapest resource that can resolve it, with the operator as the most expensive resource and therefore the one to conserve.

This is not a metaphor. It is the unifying domain concept that the scattered mechanisms are instances of. Without it, AG-UI looks like a protocol decision; with it, AG-UI is a wire format for a subset of sync-client asks, and the rest of the subsystem is unclaimed design space.

The companion principle — **humility as a design property** — is the posture the allocator takes toward the operator: certain classes of decisions (preference-bound direction, architectural precedent, hard-to-reverse authorization) structurally belong to the operator and the system escalates them by construction rather than resolving them under its own authority.

### Related tasks that do not compose without this layer

- **AG-UI evaluation** — findings point to the Ask subsystem as the missing layer
- **Agent Inbox** — the natural persistence home for async asks
- **Mesh signal channel push** — the transport for `coordination.notify`
- **Layer 2 task executor** — emits AG-UI-shaped events and must classify asks before emitting
- **Locus / cockpit** — the rendering surface for attention debt and open asks (the cockpit supersedes the earlier Locus design)
- **Premature-completion guardrails** — adjacent System 3\* detector pattern (different failure mode, same shape; see the System 3\* detector)
- **Agent identity** (ADR-006) — provides the `{kind}:{scope}:{id}` format used as the Ask's `requestor` and `routingTarget`

The specs of the AG-UI evaluation, Inbox, mesh push, Layer 2 executor, and agent identity work reference this ADR at the relevant point, and the cockpit is the rendering surface that consumes it. This ADR is the load-bearing synthesis that lets them be implemented as composable pieces of one subsystem rather than five overlapping ones.

### Why a domain primitive is needed

An in-process tool call, a DB row in the inbox, a mesh signal, and a PR approval request are not the same thing at the transport level. But they are all instances of the same domain question: _this decision needs someone; who, under what deadline, with what context, and at what attention cost?_

Answering that question centrally — before dispatching to any specific transport — is what the Ask entity and router do. Once an ask is classified and routed, the transport layer is an implementation detail.

## Decision

We introduce the **Ask subsystem** as a new domain layer at `packages/domain/src/ask/` composed of four elements:

1. An `Ask` entity (typed + persisted) with a classified `kind`
2. A seven-kind taxonomy with per-kind routing, SLA, and sync/async posture
3. An eight-stage lifecycle (detection → accounting) with per-kind state machines
4. A router that routes by kind to the appropriate transport. As first accepted it consulted policy first and closed what policy covered; that close path is retired (see §Router and the amendment of 2026-12-22 under research question 9)
5. An attention-accounting model that records cost per kind and per task

### The Ask entity

```typescript
// packages/domain/src/ask/types.ts
export interface Ask {
  // Identity
  id: string; // ulid or uuid
  kind: AskKind; // 7-kind taxonomy (below)
  classifierVersion: string; // which classifier labeled this kind; needed to re-classify
  // when taxonomy evolves

  // Participants (agent identity; see ADR-006)
  requestor: AgentId; // who is asking (kind:scope:id)
  routingTarget?: AgentId | "operator" | "policy";
  // who the router selected; "operator" and "policy"
  // are first-class pseudo-agents

  // Context & payload
  parentTaskId?: string; // task id; nullable for non-task-scoped asks
  parentSessionId?: string; // session UUID when applicable
  title: string; // short summary for rendering
  question: string; // the actual ask body
  options?: AskOption[]; // decision frame, if the ask carries one
  contextRefs?: ContextRef[]; // pointers to diffs, files, specs, prior asks

  // Lifecycle
  state: AskState; // below
  deadline?: string; // ISO-8601; optional
  createdAt: string;
  routedAt?: string;
  suspendedAt?: string;
  respondedAt?: string;
  closedAt?: string;

  // Response
  response?: {
    responder: AgentId | "operator" | "policy" | "timeout";
    payload: unknown; // kind-specific; typed via discriminated union in per-kind
    attentionCost?: AttentionCost; // filled on close; see §Attention accounting
  };

  // Extensibility
  metadata: Record<string, unknown>;
}

export type AskKind =
  | "capability.escalate"
  | "information.retrieve"
  | "authorization.approve"
  | "direction.decide"
  | "coordination.notify"
  | "quality.review"
  | "stuck.unblock";

export type AskState =
  | "detected" // classifier produced it, router hasn't run yet
  | "classified" // kind assigned, router picking a target
  | "routed" // target selected; transport dispatch pending
  | "suspended" // waiting for response (sync or async)
  | "responded" // response received, not yet closed (validation/side effects)
  | "closed" // terminal
  | "cancelled" // operator or upstream cancelled before response
  | "expired"; // deadline passed with no response
```

### Supporting types

The following types appear in the `Ask` interface above. `AgentId` is defined in ADR-006; `AskOption` and `ContextRef` are defined here.

```typescript
// AgentId — defined in ADR-006; format is {kind}:{scope}:{id}
// Reference ADR-006 for the authoritative definition; reproduced here for readability.
export type AgentId = string; // format: "{kind}:{scope}:{id}"

export interface AskOption {
  id: string;
  label: string;
  description?: string;
  value: unknown;
}

export interface ContextRef {
  kind: "task" | "session" | "pr" | "diff" | "file" | "ask";
  ref: string;
  lineRange?: [number, number];
}
```

Notes:

- **`classifierVersion`** is carried on each Ask so the taxonomy can evolve without orphaning historical rows. Ask reclassification happens as a background migration, not in the hot path.
- **`routingTarget = "operator"`** and **`"policy"`** are pseudo-agents, not a stringly-typed hack: they represent the two non-agent resolvers and are treated as first-class routing targets with their own SLAs. The router no longer selects `"policy"` (see §Router); the value stays in the type because stored Asks carry it.
- The entity is **generic across transports**. An Ask that ends up routed to AG-UI and one routed to the inbox have the same schema; the difference is a function of `kind` × `routingTarget` × the transport adapter.

### The 7 ask kinds

Naming is `{domain}.{verb}`. The taxonomy is deliberately narrow — each kind is a distinct routing/SLA/posture cluster, not a UX category.

| Kind                    | What it asks                                                            | Sync/Async                   | Default target                                | Cost register                                   |
| ----------------------- | ----------------------------------------------------------------------- | ---------------------------- | --------------------------------------------- | ----------------------------------------------- |
| `capability.escalate`   | Thinker is not smart enough — bigger model, specialist subagent         | Sync, seconds                | Subagent (Opus / specialist)                  | Token; no operator cost unless escalation fails |
| `information.retrieve`  | Missing a fact — docs, search, a prior artifact                         | Mostly sync, seconds–minutes | Retriever (RAG/docs); operator iff uncaptured | Token; operator only on gap                     |
| `authorization.approve` | Can act, shouldn't without permission, and a real downside can be named | Sync, seconds–hours          | Operator                                      | Operator attention (quick)                      |
| `direction.decide`      | Preference-bound choice — architectural, precedent-setting, scope-level | Async, hours–days            | Operator (rarely automatable)                 | Operator attention (deep)                       |
| `coordination.notify`   | Peer might be affected — informational, not blocking                    | Fire-and-forget              | Peer agents, mesh broadcast                   | None on operator                                |
| `quality.review`        | Output needs validation — tests, reviewers, taste                       | Async-OK, minutes–hours      | Reviewer agent → operator for taste           | Mixed; operator only for subjective dimensions  |
| `stuck.unblock`         | Multiple attempts failed, fresh eyes needed                             | Sync if critical-path        | Opus → peer → operator                        | Operator only as last resort                    |

These are **orthogonal routing clusters**, not an exhaustive ontology. A newly discovered ask that doesn't map onto one of the seven is a signal that the taxonomy needs extension, not that the ask has the wrong kind.

### The 8-stage lifecycle

```
Detection → Classification → Routing → Packaging → Suspension → Response → Resumption → Accounting
```

- **Detection** — a callsite emits a raw `AskIntent` (pre-classification). Current detection sites: 2-strikes rule, PR merge attempt, System 3\* detector (future). **A session commit is not one.** A routine commit is inside the standing delegation boundary, so it is not a decision point, and `authorization.approve` means "can act, shouldn't without permission". Commits did file one such Ask each, created before the commit ran and gating nothing; consulting policy first and recording covered commits as `authorization.policy_covered` events only hid them while the policy matcher happened to match. `sessionCommit` therefore files neither: a refused commit returns the refusal to its caller, and its changes stay in the session workspace. Stored Asks and events of both kinds remain readable. `quality.review` Asks whose PR never merges are retired by a recurring reconciliation sweep (`packages/domain/src/ask/stale-suspended-close.ts`, run by the cockpit daemon) once their parent task is terminal. The sweep never closes an `authorization.approve` Ask, because its subject can outlive the parent task.
- **Classification** — the classifier assigns `kind` and sets `classifierVersion`. The policy that holds: **agent self-declaration**. The caller emits its best guess and the router routes by it. The override against policy coverage that this ADR first described went with the policy close path (§Router). Confidence is not modeled numerically at v1. A permission question (an `authorization.approve` Ask, or a `direction.decide` Ask whose options are only a yes and a no) is refused at creation unless it carries options and names what goes wrong if the yes was a mistake: when nothing can go wrong, the agent does the step and reports it, and no Ask is filed.
- **Routing** — the router picks a target by kind and operator preference (see §Router below). It closes nothing by itself: every Ask that reaches it is routed. Stored Asks with `responder = "policy"` date from the retired policy close path.
- **Packaging** — the router materializes the options, deadline, fallback, and context snapshot the responder will need. This is where a kind-specific `AskPayload` is built.
- **Suspension** — the caller's execution stalls waiting for the response. Sync asks block the current turn; async asks return control and resume on response.
- **Response** — the responder produces a payload. The router validates the shape against the kind's `AskResponse` discriminated union.
- **Resumption** — for sync asks, execution resumes with the response in context. For async asks, the scheduler re-enters the suspended task.
- **Accounting** — the Ask's `attentionCost` is computed on close and written. See §Attention accounting.

For sync cases with an attached AG-UI client, stages 5 and 7 are carried by `RUN_FINISHED outcome=interrupt` + `resume`. The Ask subsystem owns the other six stages in every case; AG-UI is one transport among several.

### Router: route by kind, close nothing

```typescript
// packages/domain/src/ask/router.ts
export interface AskRouter {
  route(ask: Ask): Promise<RoutedAsk>;
}

export interface RoutedAsk extends Ask {
  state: "routed";
  routingTarget: AgentId | "operator" | "policy";
  transport: TransportBinding;
  packagedPayload: AskPayload;
}
```

The router makes one decision: **transport dispatch**. It picks a target by kind using the table above, overridable per-Ask via `routingTarget`. An Ask with `severity: "incident"` goes to the operator whatever its kind.

**What the router does not do any more.** As first accepted, the router was a two-phase decision, and phase 1 was policy consultation: it read CLAUDE.md rules, project rules (`.claude/rules/*`) and task-spec constraints, and when a statement there _named the action or its category_ and _named the authority under which it resolves_, it closed the Ask as `responder = "policy"` with the citation in the response payload. Phase 1 is removed, together with its matcher and its file reads. The router reads no policy text, selects `"policy"` for no Ask and closes none. The measurement behind this is in the amendment of 2026-12-22 under research question 9: no stored policy close cited a statement that granted anything.

Policy is still where an agent looks before it asks. It no longer answers in the principal's place. No emit site consults policy at detection time either: `sessionCommit` did until it stopped (see §The 8-stage lifecycle, Detection).

A close path may come back only with a caller that names the action and a statement that names the authority under which it resolves.

### Transport-binding matrix

| Kind                    | Primary transport                                          | Secondary                                           | Persistence                                              |
| ----------------------- | ---------------------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------- |
| `capability.escalate`   | Subagent dispatch (via Task tool)                          | —                                                   | Session metadata only                                    |
| `information.retrieve`  | Retriever API (docs, RAG) → AG-UI interrupt iff uncaptured | —                                                   | Session metadata; operator-escalated entries go to Inbox |
| `authorization.approve` | AG-UI interrupt (sync) / Inbox (async)                     | Mesh notify on resolve                              | Inbox                                                    |
| `direction.decide`      | Inbox                                                      | AG-UI interrupt if operator has an attached session | Inbox                                                    |
| `coordination.notify`   | Mesh signal (LISTEN/NOTIFY + SSE)                          | —                                                   | Signal log                                               |
| `quality.review`        | Reviewer subagent → Inbox for operator taste pass          | AG-UI interrupt for inline review                   | Inbox for operator entries                               |
| `stuck.unblock`         | Opus subagent → peer agent via mesh → Inbox → operator     | Escalates through chain on timeout                  | Inbox for operator entries                               |

Notes on this matrix:

- **AG-UI is a format, not a kind.** It is the sync wire format when an interactive client is attached; its `RUN_FINISHED outcome=interrupt` event carries asks that a sync-capable client can resolve. This matches the AG-UI evaluation's recommendation: adopt the interrupt pattern, not the enum.
- **The Inbox is the async backbone** for anything routed to the operator without an attached sync client. The Inbox schema requires no changes beyond the additions listed in its spec (kind field, classifier version, attention cost).
- **The mesh is exclusively `coordination.notify`** — fire-and-forget peer notification. The mesh decision (Postgres LISTEN/NOTIFY + SSE) stands; no changes.
- **Policy as transport** is retired. It was a formal target: the router recorded a policy-resolved Ask with the citation, preserving the attention-cost ledger (cost = 0 but recorded). No Ask is resolved this way any more (§Router); stored rows keep the shape. It never suited a routine action: per-commit ask rows (~3,300 of them) buried live decisions, which is the evidence that "cost = 0 but recorded" as an Ask row was not actually cost-0.

### Attention accounting

```typescript
export interface AttentionCost {
  // Primary registers
  tokenCost?: number; // agent/subagent cost (measured)
  operatorCost?: {
    // operator cost (estimated)
    kind: "quick" | "medium" | "deep"; // ordinal, not wall-clock, at v1
    wallClockSec?: number; // measured when available
  };
  // Meta
  transport: TransportKind;
  resolvedIn: "policy" | "subagent" | "inbox" | "mesh" | "agui" | "timeout";
}
```

**v1 accounting is intentionally coarse.** We record an ordinal operator-cost bucket rather than trying to measure cognitive load. The measurement that matters at v1 is **frequency per kind per task**, which surfaces high-cost-per-task patterns (e.g., "this task cost 8 `direction.decide` asks — spec needs sharpening") without false precision.

Budgets (open v1 question — flagged for follow-up): whether to enforce per-task or per-session operator-attention budgets. Default position: no enforcement at v1; accounting is observational. If patterns emerge, a System 3\* detector can flag over-budget tasks.

### Task-lifecycle integration

**Proposal (revisable):** introduce `BLOCKED` subtypes driven by the open Ask, not by free-text `blocker_reason`:

- `BLOCKED(direction)` — open `direction.decide` Ask
- `BLOCKED(review)` — open `quality.review` Ask awaiting operator
- `BLOCKED(authorization)` — open `authorization.approve` Ask
- `BLOCKED(other)` — fallback

The task-state machine does not need new transitions; `BLOCKED` already exists. The enrichment is at render time: when a task is `BLOCKED`, the UI (and `tasks_list`) show the open Ask inline. This gives the operator a direct link from "why is this task blocked" to "what decision does it need."

`direction.decide` asks that are not task-scoped (e.g., session-level scope decisions) are not coupled to task state; they live in the Inbox with a session parent but no task parent.

## Answers to the nine research questions

Each question from the original spec, mapped to the decisions above.

**1. Entity model.** Covered in §The Ask entity. Notable refinements against the starting field list: `classifier` split into `classifierVersion` (schema field) and classifier implementation (code); `requestor` and `routingTarget` use the `{kind}:{scope}:{id}` format from ADR-006; `response` holds both payload and accounting.

**2. State machine.** Covered in §The 8-stage lifecycle. Sync vs async does not require structurally different state machines; the distinction is in whether `suspension` blocks the caller or returns control. Per-kind specializations are expressed via `AskPayload` and `AskResponse` discriminated unions, not separate state machines.

**3. Classifier.** **Agent self-declaration.** The caller emits a best-guess kind and the router routes by it. The re-check against policy coverage first described here is gone with the policy close path (§Router). Confidence is not modeled numerically at v1. Future: a supervisor-classifier subagent for unasked-direction detection.

**4. Router.** Covered in §Router. Route by kind; the router closes nothing. The ordered policy sources of the first version (CLAUDE.md → project rules → task spec → memories → `.minsky/policy/*`) are no longer read. Priority/escalation chains are kind-specific (e.g., `stuck.unblock`: Opus → peer → Inbox → operator).

**5. Packaging.** Covered in §The 8-stage lifecycle (Packaging stage) and materialized via per-kind `AskPayload` types. Every packaged Ask carries: options (when the kind is decision-like), deadline, fallback, context snapshot (diffs/files/specs). Kind-specific: `authorization.approve` carries the action's diff; `direction.decide` carries alternatives with tradeoffs; `quality.review` carries the artifact under review.

**6. Transport binding.** Covered in §Transport-binding matrix. The AG-UI evaluation's decision holds: AG-UI for sync-client subset, Inbox for async, mesh for notify, subagent dispatch for escalate/stuck. The policy-resolver, first accepted as a transport of its own, is retired (§Router).

**7. Attention accounting.** Covered in §Attention accounting. Coarse ordinal + frequency-per-kind-per-task at v1. Budgets are observational, not enforced. System 3\* detector consumes this data.

**8. Task-lifecycle integration.** Covered in §Task-lifecycle integration. `BLOCKED` gains rendering-time subtypes tied to the open Ask. Non-task-scoped asks live in Inbox without a task parent.

**9. Policy-coverage semantics.** The starting position was: explicit action-name AND authority-citation required; category-match needs explicit enumeration; name-match alone insufficient. **This was the most contested semantics in the subsystem.** Both consumers of it are retired, in the two steps below, and §Router states what holds now.

**Resolved by retirement.** The false-positive data showed that refinement was not the answer. Measured over the policy-coverage detector's 1,760-record log: **97.7% "covered"** (1,658), with the two largest match groups — 971 records between them — citing CLAUDE.md paragraphs unrelated to the writes they green-lit (the out-of-band-merge override; git's transient-operation markers), and 137 records whose two required signals were the SAME word. The implementation checked only that an authority token appeared _somewhere in the same statement_, never that it governed the action, so §Router's "names the authority **under which it resolves**" was never actually implemented. The detector surface is retired rather than repaired, for reasons that outlive the implementation: the System 3\* detector postulated its target problem from training dynamics and cited zero incidents, and the two failure families that named the detector as their backstop are read-side and justification-side failures a write-time coverage check cannot observe. At that point the policy-first close path was left standing, as the other consumer of these semantics; the amendment below retires it.

**Amendment, 2026-12-22: the policy-first close path is retired too.** The paragraph above left it standing because nobody had measured it. Measured since: every stored policy close of an approval request (1,716 on 2026-09-09, 516 more in December 2026) cited a statement that granted nothing, among them section headings, generated file headers and prohibitions. Nearly all were per-commit records, which are no longer filed; the others were real questions the principal never saw. Of the three options considered (remove the kind; keep phase 1 only for callers that name their action; keep it and accept the risk), the first was taken, and then carried through: the policy phase, its matcher and its file reads are removed from the router, so it routes every ask and closes none. The second option had one caller, the commit path, and that caller is gone. Policy is still where an agent looks before it asks; it no longer answers in the principal's place. A close path may come back only with a caller that names the action and a statement that names the authority under which it resolves. §Router, the lifecycle's Routing stage, the kinds table and the transport-binding matrix above are corrected to match.

## Consequences

### Benefits

- **Scattered HITL unifies.** Inbox, mesh, AG-UI, PR approval, `BLOCKED`, and the 2-strikes rule all become transports for the same Ask entity. Cross-cutting changes (e.g., "add deadline to all HITL asks") become a one-place edit.
- **Routing failures become visible.** The Waste/Usurp failure modes become measurable: Waste = asks that named no real downside and were escalated anyway; Usurp = direction decisions that closed without an operator response (auto-classifier drift).
- **Attention debt is first-class.** A task's operator-attention cost is recoverable from the Ask log, not a metric the operator has to reconstruct mentally.
- **New HITL features reuse plumbing.** Adding a new detector (System 3\*) or a new transport (e.g., Slack notify) is a leaf addition, not a new subsystem.
- **Positioning sharpens.** Minsky is publicly "an attention-allocation system with a first-class Ask taxonomy" rather than "an agent platform with HITL somewhere." Humility becomes an advertised property, not an implicit norm.

### Trade-offs

- **New subsystem surface.** Ask entity + router + transport adapters = a nontrivial addition. The risk is over-engineering for v1 before real usage shapes the taxonomy.
  - Mitigation: v1 was scoped to entity + persistence + router skeleton + two transports (policy-resolver and Inbox). Other transports landed incrementally; the policy-resolver is retired (§Router).
- **Policy-coverage semantics are fuzzy.** "Explicit action-name + authority citation" excludes a lot of sensible implicit coverage and may over-escalate. Too permissive in the other direction and the router will false-green-light. This risk came true in the second direction, which is why the close path is retired (research question 9).
  - Mitigation: start strict; false-positive data from the System 3\* detector tunes the semantics (see question 9 for what that data showed).
- **Classifier quality is the long-pole.** Agent self-declaration relies on the agent recognizing its own ask correctly — exactly the failure mode the noticing corollary warns about.
  - Mitigation: the System 3\* detector exists specifically to detect unasked directions; this ADR depends on that detector for classifier reliability in the `direction.decide` kind.
- **Schema churn risk.** `classifierVersion` helps, but reclassifying a growing Ask log is not free.
  - Mitigation: background migration only; never in the hot path. Old rows stay on their old kind labels.

### Negated alternatives

- **Build each transport independently** — rejected. This is the current state and the problem it produces is the motivation for this ADR. Five transports without a common entity means five places to add deadlines, five places to track attention, five half-typed envelopes.
- **Use AG-UI as the domain primitive** — rejected. AG-UI is a wire format for sync-client runs (AG-UI evaluation finding). It does not carry async semantics, does not have policy as a first-class target, and its `reason` enum is draft and framework-specific. The Ask entity owns the lifecycle; AG-UI transports a subset of it.
- **Treat every Ask as an Inbox row** — rejected. The Inbox is right for async asks but is overkill for sync `capability.escalate` and fire-and-forget `coordination.notify`. Making Inbox the universal store would force every ask to hit Postgres on the hot path.
- **Skip the taxonomy; one flat `Ask`** — rejected. The whole routing argument collapses without kinds; every Ask would need an ad-hoc router-per-callsite, which is what we have today.
- **Wait for more evidence before building this layer** — rejected. The downstream work (Inbox, mesh push, Layer 2 executor, cockpit) is blocked on routing decisions the ADR answers. Building each independently now generates throwaway plumbing.

## Implementation plan (child-task breakdown)

This ADR is research. The implementation decomposes into the child tasks below. Each child is scoped to a single component and has its own success criteria.

1. **Ask entity + persistence** — DB schema, TypeScript types, CRUD, `classifierVersion` migration path. Scope: ~400 lines domain + 1 migration. Depends on nothing.
2. **Router skeleton + policy-resolver transport** — Router interface, policy consultation, `responder = "policy"` close path. No other transports yet. Depends on child #1. (Built as described; the policy consultation and close path were later retired, see §Router.)
3. **Inbox transport binding (Inbox integration)** — adapt the existing Inbox design to be the persistence for `direction.decide` / async `authorization.approve` / async `quality.review`. Owned by the Inbox work; depends on child #1 landing first.
4. **AG-UI transport binding (Layer 2 executor integration)** — sync interrupt emitter for `authorization.approve` and sync `quality.review`. Owned by the Layer 2 executor work; depends on child #1 landing first.
5. **Mesh transport binding (mesh push integration)** — `coordination.notify` routing. Owned by the mesh push work; depends on child #1 landing first.
6. **Subagent dispatch binding** — `capability.escalate` and `stuck.unblock` routing via the Task tool. Depends on child #1.
7. **Attention-accounting schema + reporting** — per-task / per-kind rollups; `tasks_list` / `session_status` surfacing. Depends on child #1.
8. **BLOCKED subtype rendering** — `tasks_list` renders `BLOCKED(direction)` etc. with the linked Ask. Depends on children #1 and #3.

Children #1, #2, #6, #7, and #8 above are covered by separate child tasks. Children #3, #4, and #5 (the transport bindings for Inbox, AG-UI, and Mesh) are owned by the Inbox, Layer 2 executor, and mesh push work respectively — they consume ADR-008 but do not get separate child tasks.

## Relationship to existing tasks

- **AG-UI evaluation** — DONE. This ADR is the reification of the findings. The AG-UI adoption recommendation carries through: sync interrupt pattern yes, `reason` enum no, adopt as one of several transports.
- **Agent Inbox** — spec updated in-place to reflect its role as the async-ask backbone. No schema change required beyond `kind` and `classifierVersion` fields on the request row.
- **Mesh signal channel push** — carries the LISTEN/NOTIFY + SSE decision from the AG-UI evaluation. This ADR confirms `coordination.notify` as the only kind that routes here.
- **Layer 2 task executor** — carries the AG-UI HITL contract. This ADR confirms that contract and names the two kinds that use it.
- **Cockpit** — the cockpit (which subsumes the earlier Locus design) is the rendering surface for open asks and attention debt. This ADR is the load-bearing synthesis it consumes.
- **Agent identity** (ADR-006) — the format (`{kind}:{scope}:{id}`) is used for `requestor` and `routingTarget`. This ADR does not extend ADR-006; it only consumes it.
- **Premature-completion guardrails** — adjacent detector pattern; the System 3\* detector design will evaluate whether it should share infrastructure.

## References

- `docs/theory-of-operation.md` §Companion Principles (attention, humility, noticing)
- `CLAUDE.md` §Design Principle: Humility
- ADR-002 (persistence-provider architecture) — Ask persistence uses the same provider capability model
- ADR-005 (ForgeBackend sub-interfaces) — precedent for sub-capability decomposition; Ask transports follow the same shape
- AG-UI evaluation findings — AG-UI as wire format for sync subset
- Agent Inbox — async backbone
- Mesh signal channel push — `coordination.notify` transport
- Layer 2 task executor — sync interrupt consumer
- Cockpit — renderer
- ADR-006 — agent identity
- System 3\* detector (sibling ADR)
- Notion companion essay: `34a937f0-3cb4-814b-adba-f2e5cee38c08`

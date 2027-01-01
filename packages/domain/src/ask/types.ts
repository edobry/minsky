/**
 * Ask entity TypeScript types — ADR-008 §The Ask entity.
 *
 * The Ask subsystem provides a unified domain type for all human-in-the-loop
 * mechanisms in Minsky: inbox rows, AG-UI interrupts, PR approvals, mesh
 * notifications, and 2-strikes escalations are all instances of Ask.
 *
 * Reference: docs/architecture/adr-008-attention-allocation-subsystem.md
 */

/**
 * Formatted agent identity string: `{kind}:{scope}:{id}[@{parent-agentId}]`
 * as defined in ADR-006 (mt#953).
 *
 * Examples:
 *   com.anthropic.claude-code:proc:a1b2c3d4e5f6g7h8
 *   minsky.native-subagent:task:mt#123@com.anthropic.claude-code:proc:a1b2c3d4
 */
export type AgentId = string;

/**
 * Which way an answer reached Minsky. Set by Minsky, never by the caller.
 *
 * It names the path, not the person. `cockpit-remote` means the owner's sign-in
 * admitted the request, but any program on the operator's machine can use the
 * local Cockpit and can imitate the other local paths too.
 */
export type AnswerPath =
  | "cockpit-local"
  | "cockpit-remote"
  | "principal-channel"
  | "mcp"
  | "cli"
  | "client-dialog"
  | "chat";

/**
 * Proof of an answer the operator typed in a chat (`answeredVia: "chat"`).
 *
 * Written only after Minsky itself found the words in the chat's file, in a
 * message a person sent after the ask and its last change. It proves that he
 * wrote the words, not what he meant by them: the ask as it stood and his words
 * are kept together so a reader can compare them. His answer covers what the
 * question asked and nothing it only mentions beside it.
 */
export interface InChatAnswer {
  /** Id of the chat he typed in. */
  chat: string;
  /** When his message was written. */
  at: string;
  /** Id of the line in the chat's file. */
  lineId: string;
  /** The words the recorder named. */
  quote: string;
  /** His whole message. A long one is cut to the part around the quoted words. */
  message: string;
  /** True when `message` is only a part of what he typed. */
  messageCut?: boolean;
  /**
   * For a reply with numbered parts: the part that answered this ask, and the
   * chat's numbered question it was tied to. `message` then holds the whole
   * reply, and the answer covers this part only.
   */
  part?: { number: number; text: string; question: string };
  /** Who wrote the answer onto the ask. */
  recordedBy: string;
  /** What the recorder added. An agent's text, not his. */
  note?: string;
  /** The ask as it stood when the answer was recorded. */
  title: string;
  question: string;
  options?: { label: string; value: string }[];
  /** The option his words were recorded as picking. */
  option?: string;
  /** False when the chat had not named this ask just before his message. */
  questionShownBefore: boolean;
  /** The end of what the chat had said to him before his message. */
  saidBefore: string;
  /** True when `saidBefore` leaves out the beginning. */
  saidBeforeCut?: boolean;
}

/**
 * Seven-kind taxonomy for Ask routing.
 *
 * Naming convention: `{domain}.{verb}`
 * Each kind is a distinct routing/SLA/posture cluster — not a UX category.
 *
 * | Kind                    | What it asks                                                   | Sync/Async              | Default target                     |
 * |-------------------------|----------------------------------------------------------------|-------------------------|------------------------------------|
 * | capability.escalate     | Thinker not smart enough — bigger model, specialist subagent   | Sync, seconds           | Subagent (Opus / specialist)       |
 * | information.retrieve    | Missing a fact — docs, search, a prior artifact                | Mostly sync, sec–min    | Retriever; operator iff uncaptured |
 * | authorization.approve   | Can act, shouldn't without permission — policy first           | Sync, sec–hours         | Policy → operator                  |
 * | direction.decide        | Preference-bound choice — architectural, scope-level           | Async, hours–days       | Operator (rarely automatable)      |
 * | coordination.notify     | Peer might be affected — informational, not blocking           | Fire-and-forget         | Peer agents, mesh broadcast        |
 * | quality.review          | Output needs validation — tests, reviewers, taste              | Async-OK, min–hours     | Reviewer agent → operator          |
 * | stuck.unblock           | Multiple attempts failed, fresh eyes needed                    | Sync if critical-path   | Opus → peer → operator             |
 */
export type AskKind =
  | "capability.escalate"
  | "information.retrieve"
  | "authorization.approve"
  | "direction.decide"
  | "coordination.notify"
  | "quality.review"
  | "stuck.unblock";

/**
 * Severity classification driving TRANSPORT escalation (mt#3595).
 *
 * A single value at v1, deliberately. The enumerated severity triggers in
 * `communication-contract.mdc §Severity pierces the register` are one class for
 * transport purposes — they either warrant reaching the principal wherever they
 * are, or they do not — so a graded scale would encode a distinction nothing
 * currently consumes. Widening this union later is additive; collapsing an
 * unused scale is not.
 *
 * `"incident"` means: a severity trigger fired AND remediation is operator-only.
 * Both halves are required. A production incident the agent can fix itself does
 * not warrant a page, and an operator-only chore that is not a severity event
 * belongs in the ordinary inbox.
 */
export type AskSeverity = "incident";

/**
 * Eight-stage lifecycle state machine for an Ask.
 *
 * Lifecycle stages (in order):
 *   Detection → Classification → Routing → Packaging →
 *   Suspension → Response → Resumption → Accounting
 *
 * Terminal states: closed, cancelled, expired.
 */
export type AskState =
  /** Classifier produced it; router hasn't run yet. */
  | "detected"
  /** Kind assigned; router picking a target. */
  | "classified"
  /** Target selected; transport dispatch pending. */
  | "routed"
  /** Waiting for response (sync or async). */
  | "suspended"
  /** Response received, not yet closed (validation/side effects). */
  | "responded"
  /** Terminal: successfully resolved. */
  | "closed"
  /** Terminal: operator or upstream cancelled before response. */
  | "cancelled"
  /** Terminal: deadline passed with no response. */
  | "expired";

/**
 * A single option within a decision-framed Ask.
 *
 * Used when the Ask carries a structured decision frame (e.g., for
 * `direction.decide` and `authorization.approve` asks). The `label`
 * is the human-readable name; `value` is what the router stores in
 * the response payload; `description` provides additional context.
 */
export interface AskOption {
  /** Short human-readable label for this option. */
  label: string;
  /**
   * Machine-readable value stored in the response payload.
   *
   * Required here and guaranteed present on any Ask created through the
   * CLI/MCP boundary: `askOptionSchema`
   * (`src/adapters/shared/commands/asks.ts`) normalizes an omitted `value`
   * to `label` (mt#3181). Before that normalization the boundary declared
   * this field as bare `z.unknown()`, which Zod treats as OPTIONAL inside
   * `z.object` — so options could be stored without a value, and the
   * response writers (which record the operator's selection by stringifying
   * `option.value`) persisted an empty selection while the Ask still
   * reported as answered. TypeScript callers constructing an `AskOption`
   * directly must still supply a value; the boundary normalization does not
   * reach them.
   */
  value: unknown;
  /** Optional longer description of this option's tradeoffs. */
  description?: string;
}

/**
 * A pointer to a contextual artifact the responder may need.
 *
 * Examples: a diff, a file, a spec, a prior Ask, a task spec.
 * The `kind` field is open-ended — use well-known values like
 * "diff", "file", "spec", "ask", "task-spec" where applicable.
 */
export interface ContextRef {
  /** Type of the referenced artifact. */
  kind: string;
  /** URI or path identifying the artifact. */
  ref: string;
  /** Optional human-readable description. */
  description?: string;
}

/**
 * Attention cost recorded when an Ask is closed.
 *
 * v1 accounting is intentionally coarse: ordinal operator-cost buckets
 * rather than precise wall-clock measurement. The metric that matters
 * at v1 is frequency-per-kind-per-task, which surfaces high-cost patterns
 * without false precision.
 */
export interface AttentionCost {
  /**
   * Agent/subagent token cost (measured).
   * Only present for asks routed to subagents or retrievers.
   */
  tokenCost?: number;

  /**
   * Operator attention cost (estimated).
   * Present when the ask was escalated to a human.
   *
   * `kind` is an ordinal bucket:
   *   - "quick" — glance / one-click approval
   *   - "medium" — read + decide (minutes)
   *   - "deep"  — read + research + decide (hours)
   */
  operatorCost?: {
    kind: "quick" | "medium" | "deep";
    /** Wall-clock seconds, measured when available. */
    wallClockSec?: number;
  };

  /** Which transport carried this Ask to its resolver. */
  transport: TransportKind;

  /** How the Ask was ultimately resolved. */
  resolvedIn:
    | "policy"
    | "subagent"
    | "retriever"
    | "inbox"
    | "mesh"
    | "agui"
    | "elicitation"
    | "timeout";
}

/**
 * Transport kinds that can carry an Ask to its resolver.
 *
 * Derived from the transport-binding matrix in ADR-008.
 *
 * `"elicitation"` (mt#1457) is the capability-aware transport for sync ask
 * kinds when the active MCP client advertises elicitation support — the
 * router prefers it over the static kind→inbox fallback for sync kinds.
 */
export type TransportKind =
  | "policy"
  | "subagent"
  | "retriever"
  | "inbox"
  | "mesh"
  | "agui"
  | "elicitation"
  | "timeout";

/**
 * The Ask entity — the unified domain type for all HITL mechanisms.
 *
 * An Ask is generic across transports: one routed via AG-UI and one routed
 * to the inbox share the same schema. The difference is a function of
 * `kind` × `routingTarget` × the transport adapter.
 *
 * Identity fields use the `{kind}:{scope}:{id}` AgentId format from mt#953.
 * All timestamps are ISO-8601 strings.
 */
export interface Ask {
  // -------------------------------------------------------------------------
  // Identity
  // -------------------------------------------------------------------------

  /** ULID or UUID uniquely identifying this Ask. */
  id: string;

  /**
   * Numeric `ask#N` short id (mt#2965, ADR-029), added alongside the
   * canonical uuid `id`. Minted sequentially on create via `nextShortId`
   * (monotonic-counter-over-tombstones pattern, generalized from tasks'
   * `mt#NNNN`). Absent (`undefined`) for legacy rows that predate the
   * backfill (`scripts/backfill-ask-short-ids.ts`) until that script runs.
   * The uuid `id` remains the canonical PK and `minsky://ask/<uuid>`
   * deeplink target — this field is a human-readable display/reference
   * alias, never a replacement.
   */
  shortId?: string;

  /** Seven-kind taxonomy label. */
  kind: AskKind;

  /**
   * Version tag of the classifier that assigned `kind`.
   *
   * Carried on each Ask so the taxonomy can evolve without orphaning
   * historical rows. Reclassification runs as a background migration,
   * never on the hot path.
   */
  classifierVersion: string;

  // -------------------------------------------------------------------------
  // Participants (agent identity from mt#953)
  // -------------------------------------------------------------------------

  /**
   * Who is asking, in `{kind}:{scope}:{id}` format.
   * Required — every Ask has a requestor.
   */
  requestor: AgentId;

  /**
   * Who the router selected as the resolver.
   *
   * - An `AgentId` string for agent-to-agent asks.
   * - `"operator"` for human escalation.
   * - `"policy"` when existing policy covers the action (short-circuit close).
   *
   * Absent until the router has run (state = "classified" or earlier).
   */
  routingTarget?: AgentId | "operator" | "policy";

  // -------------------------------------------------------------------------
  // Context & payload
  // -------------------------------------------------------------------------

  /**
   * Parent task ID (e.g., "mt#123").
   * Nullable — some asks are session-scoped without a task parent.
   */
  parentTaskId?: string;

  /**
   * Parent session UUID, when the Ask originated in an active session.
   */
  parentSessionId?: string;

  /**
   * Conversation-grain identity of the caller that FILED this Ask, in ADR-006
   * `{kind}:{scope}:{id}` AgentId form (mt#4476).
   *
   * Server-stamped, never caller-supplied: `asks.create` is on the MCP server's
   * `CALLER_ACTOR_ID_TOOL_NAMES` set, so the resolved caller identity overwrites
   * anything a caller passes. That is what distinguishes this field from
   * {@link requestor}, whose docblock claims the same AgentId format but which is
   * populated straight from caller input (`params.requestor ?? "minsky.agent:unknown"`)
   * and in practice holds free text — a live sample carried a bare model name.
   *
   * Absent when the Ask was filed through a path that resolves no declared identity
   * — a CLI invocation, or an MCP caller whose `_meta` carried no conversation id
   * (ADR-006 Layer 1, a process hash, which is deliberately NOT written here).
   *
   * This is the key an answered-ask wake is addressed to, and the reason delivery
   * needs no `InterfaceBinding` model: a main-workspace conversation has no
   * {@link parentSessionId} to key on, but always has this.
   */
  filedByAgentId?: string;

  /**
   * Project scope (ADR-021, mt#2391 / mt#2563).
   *
   * The uuid of the `projects` row this Ask belongs to. Stamped at create time
   * from the resolved project identity (cwd → slug → `projects.id`), mirroring
   * how `asks.list` resolves the read-side scope filter. Absent (NULL) when the
   * project is unidentified — e.g. the hosted server / cockpit daemon with no
   * single-repo cwd — in which case the Ask is unscoped.
   */
  projectId?: string;

  /** Short summary line used for list rendering and notifications. */
  title: string;

  /** The full ask body — what the requestor needs resolved. */
  question: string;

  /**
   * Structured decision frame.
   *
   * Present for decision-like kinds (`direction.decide`,
   * `authorization.approve`). Absent for informational or notification
   * kinds (`coordination.notify`).
   */
  options?: AskOption[];

  /**
   * Pointers to contextual artifacts the responder may need.
   *
   * Examples: relevant diffs, files, specs, prior asks.
   */
  contextRefs?: ContextRef[];

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /** Current lifecycle state. */
  state: AskState;

  /**
   * Soft deadline in ISO-8601 format.
   * When exceeded with no response, the Ask transitions to "expired".
   */
  deadline?: string;

  /** ISO-8601 timestamp when the Ask was first detected. */
  createdAt: string;

  /** ISO-8601 timestamp when a routing target was selected. */
  routedAt?: string;

  /** ISO-8601 timestamp when the Ask entered "suspended" state. */
  suspendedAt?: string;

  /** ISO-8601 timestamp when a response was received. */
  respondedAt?: string;

  /** ISO-8601 timestamp when the Ask reached a terminal state. */
  closedAt?: string;

  // -------------------------------------------------------------------------
  // Response
  // -------------------------------------------------------------------------

  /**
   * The resolved response, present once state = "responded" or "closed".
   *
   * `payload` is kind-specific; typed via discriminated union in per-kind
   * modules (not in this file — this file is types-only).
   * `attentionCost` is filled on close.
   */
  response?: {
    /** Who resolved the Ask. */
    responder: AgentId | "operator" | "policy" | "timeout";
    /** Which way the answer came in. Absent on older answers and on automatic closes. */
    answeredVia?: AnswerPath;
    /** Set with `answeredVia: "chat"`: where he typed the answer, beside the ask as it stood. */
    inChat?: InChatAnswer;
    /** Context from the person answering. Never part of the choice or approval signal. */
    note?: string;
    /** Kind-specific response payload. */
    payload: unknown;
    /** Attention cost, computed and written when the Ask closes. */
    attentionCost?: AttentionCost;
  };

  // -------------------------------------------------------------------------
  // Service-window fields (mt#1411 spine — mt#1488)
  // -------------------------------------------------------------------------

  /**
   * Routing strategy from the retired service-window primitive (mt#1411).
   *
   * **A record field only since mt#4427 — nothing routes on it.** The router
   * used to suspend a `"scheduled"` ask until its window opened and a
   * `"deadline-bound"` one until its deadline came within the page threshold;
   * both waited on a reaper mt#4410 retired, and mt#4427 removed the branches.
   * Every value now dispatches immediately. The three values stay accepted so
   * existing rows and callers keep validating (migration 0029's CHECK
   * constraint); per-kind defaults in `service-window-defaults` are `"asap"`
   * for every kind.
   */
  serviceStrategy?: "asap" | "scheduled" | "deadline-bound";

  /**
   * Named service window this Ask targeted (e.g. `"ask-hours"`).
   *
   * Stored and ignored since mt#4427; no default sets it (mt#4421). Only ever
   * meaningful alongside `serviceStrategy: "scheduled"`. The create-path
   * validation rejects it with an EXPLICIT non-scheduled strategy and accepts
   * it when the strategy is omitted (a legacy acceptance, kept rather than
   * tightened — see `validateAsksCreateParams`).
   */
  windowKey?: string;

  /**
   * How many scheduled windows this Ask has already missed.
   *
   * Written only by the retired reaper (mt#1490 → mt#4410), so it is `0` on
   * every row created since. Defaults to `0` when absent.
   */
  windowMissedCount?: number;

  /**
   * Formerly "bypass the service-window check and route immediately".
   *
   * A no-op since mt#4427: with no suspend branch left in the router there is
   * nothing to bypass, and every ask already routes immediately. Retained on
   * the record because callers set it and rows carry it; a severity page is
   * `severity: "incident"`'s job, not this field's.
   *
   * Defaults to `false` when absent.
   */
  forceImmediate?: boolean;

  /**
   * Severity marker driving TRANSPORT escalation (mt#3595).
   *
   * `"incident"` marks an operator-only severity event per
   * `communication-contract.mdc §Severity transport binding`: the ask carries
   * the decision, and the substrate sends the principal a page pointing at it
   * so the escalation does not depend on the agent remembering a second tool
   * call. Absent on the overwhelming majority of asks.
   *
   * Distinct from {@link forceImmediate} on purpose. That field is a
   * SCHEDULING decision (bypass the service window) and the service-window
   * reaper sets it autonomously on window-miss escalation, so binding paging to
   * it would page on reaper escalations as an undecided side effect. Extends
   * ADR-008's routing dimensions (`kind` × `routingTarget`) with a severity
   * axis it does not currently model — see mem#268 on matching ADR-008
   * primitives by semantics rather than by nearest-available slot.
   */
  severity?: AskSeverity;

  /**
   * ISO-8601 timestamp of when the principal was paged about this Ask
   * (mt#3595). Absent when no page has been sent.
   *
   * Substrate-owned: set by the page dispatch, never by a caller. It is both
   * the idempotency record (a repeated create or a later edit must not re-page)
   * and the source the rate limiter counts pages from.
   */
  principalPagedAt?: string;

  // -------------------------------------------------------------------------
  // Extensibility
  // -------------------------------------------------------------------------

  /**
   * Arbitrary metadata for transport adapters, future extensions, and
   * tooling that doesn't yet have a first-class field.
   */
  metadata: Record<string, unknown>;
}

/**
 * Compile-time exhaustiveness guard for discriminated unions.
 *
 * Use in the default branch of a switch over `AskKind` or `AskState` to force
 * TypeScript to error if a new variant is added without being handled. This is
 * the mechanical guard the per-kind modules (payload / response / router) rely
 * on — if the taxonomy grows, every consumer that exhaustively switches will
 * break until updated.
 *
 * @example
 *   function handle(kind: AskKind): string {
 *     switch (kind) {
 *       case "quality.review": return "review";
 *       case "direction.decide": return "decide";
 *       // ...all other kinds...
 *       default: return assertNever(kind);
 *     }
 *   }
 */
export function assertNever(value: never): never {
  throw new Error(`Unhandled variant: ${JSON.stringify(value)}`);
}

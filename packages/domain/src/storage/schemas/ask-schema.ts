import {
  pgTable,
  text,
  uuid,
  timestamp,
  jsonb,
  index,
  check,
  integer,
  boolean,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type {
  AnswerPath,
  AskKind,
  AskState,
  AskOption,
  ContextRef,
  InChatAnswer,
} from "../../ask/types";
import { projectsTable } from "./projects-schema";
import { shortIdColumn, shortIdUniqueIndex } from "./short-id-column";

/**
 * Asks table — the unified domain entity for all human-in-the-loop mechanisms.
 *
 * Implements the `asks` table from ADR-008 §The Ask entity.
 * All seven AskKind values and eight AskState values are enforced via CHECK
 * constraints so the DB rejects invalid enum values even if the application
 * layer passes them through.
 *
 * Conventions followed (consistent with task-relationships and provenance):
 * - UUID PK with defaultRandom()
 * - taskId/sessionId are plain text refs (no FK — denormalized cross-table refs)
 * - projectId has a DB-level FK to projects.id (uuid → uuid, mt#2415 R1)
 * - jsonb for structured/array columns (options, contextRefs, response, metadata)
 * - withTimezone on all timestamps
 * - snake_case column names, camelCase TypeScript identifiers
 */

/**
 * Allowed AskKind values — must mirror src/domain/ask/types.ts AskKind.
 * Exported so consumers share this table.
 */
export const ASK_KIND_VALUES = [
  "capability.escalate",
  "information.retrieve",
  "authorization.approve",
  "direction.decide",
  "coordination.notify",
  "quality.review",
  "stuck.unblock",
] as const satisfies readonly AskKind[];

/**
 * Allowed AskState values — must mirror src/domain/ask/types.ts AskState.
 *
 * Exported (mt#4839) so a consumer partitioning the state space can assert its partition
 * against the enum rather than against a hand-copied list — adding a member then fails that
 * consumer's test instead of silently falling on whichever side its `else` happens to be.
 */
export const ASK_STATE_VALUES = [
  "detected",
  "classified",
  "routed",
  "suspended",
  "responded",
  "closed",
  "cancelled",
  "expired",
] as const satisfies readonly AskState[];

/** Allowed service_strategy values — must mirror src/domain/ask/types.ts and migration 0029 */
const ASK_SERVICE_STRATEGY_VALUES = ["asap", "scheduled", "deadline-bound"] as const;

/** SQL expression for the kind CHECK constraint */
const kindCheckSql = sql.raw(`kind IN (${ASK_KIND_VALUES.map((v) => `'${v}'`).join(", ")})`);

/** SQL expression for the state CHECK constraint */
const stateCheckSql = sql.raw(`state IN (${ASK_STATE_VALUES.map((v) => `'${v}'`).join(", ")})`);

/**
 * SQL expression for the service_strategy CHECK constraint.
 * Mirrors migration 0029 `chk_asks_service_strategy`.
 * NULL is allowed (treated as 'asap' by the router).
 */
const serviceStrategyCheckSql = sql.raw(
  `service_strategy IS NULL OR service_strategy IN (${ASK_SERVICE_STRATEGY_VALUES.map((v) => `'${v}'`).join(", ")})`
);

/**
 * SQL expression for the window_key coherence CHECK constraint.
 * Mirrors migration 0029 `chk_asks_window_key_strategy`.
 * window_key is only valid when service_strategy = 'scheduled'.
 */
const windowKeyStrategyCheckSql = sql.raw(`window_key IS NULL OR service_strategy = 'scheduled'`);

/** Only a conditional delivery claim may add this key. Edits must preserve it. */
export const OPERATOR_NOTIFICATION_KEY = "operatorNotificationClaimedAt";

// Share the exact predicate with the scan and claim. Fixed literals let Postgres
// prove that even a generic prepared plan can use the index. The activation time
// stays a separate bound on the first index key.
export const unclaimedOperatorAsk = sql`
  routing_target = 'operator' AND state IN ('routed', 'suspended')
  AND kind <> 'coordination.notify'
  AND severity IS NULL AND principal_paged_at IS NULL
  AND response IS NULL AND responded_at IS NULL AND closed_at IS NULL
  AND NOT (metadata ? ${OPERATOR_NOTIFICATION_KEY})
`.inlineParams();

export const asksTable = pgTable(
  "asks",
  {
    // -------------------------------------------------------------------------
    // Identity
    // -------------------------------------------------------------------------
    id: uuid("id").defaultRandom().primaryKey(),

    /**
     * Numeric `ask#N` short id (mt#2965, ADR-029) — added alongside the
     * canonical uuid PK above, never replacing it. Nullable text with a
     * unique index (see `shortIdUniqueIndex` below); NULL until minted on
     * create (new rows) or backfilled (`scripts/backfill-ask-short-ids.ts`,
     * existing rows). See `../short-id-column.ts` for the full design
     * rationale (nullable-not-backfilled-here, plain unique index safety
     * with nullable columns, concurrency contract).
     */
    shortId: shortIdColumn(),

    /** Seven-kind taxonomy label (CHECK constraint enforced). */
    kind: text("kind").notNull(),

    /** Version tag of the classifier that assigned `kind`. */
    classifierVersion: text("classifier_version").notNull(),

    // -------------------------------------------------------------------------
    // Lifecycle state
    // -------------------------------------------------------------------------

    /** Current lifecycle state (CHECK constraint enforced). */
    state: text("state").notNull(),

    // -------------------------------------------------------------------------
    // Participants
    // -------------------------------------------------------------------------

    /** Who is asking, in `{kind}:{scope}:{id}` AgentId format. */
    requestor: text("requestor").notNull(),

    /** Resolved routing target (AgentId, "operator", or "policy"). */
    routingTarget: text("routing_target"),

    // -------------------------------------------------------------------------
    // Context / payload
    // -------------------------------------------------------------------------

    /** Parent task ID (e.g. "mt#123"). Nullable — some asks are session-scoped. */
    parentTaskId: text("parent_task_id"),

    /** Parent session UUID when the Ask originated in an active session. */
    parentSessionId: text("parent_session_id"),

    /**
     * Conversation-grain identity of the caller that FILED this Ask, in ADR-006
     * `{kind}:{scope}:{id}` AgentId form (mt#4476). SERVER-STAMPED — see the
     * `Ask.filedByAgentId` docblock in `../../ask/types.ts` for why this exists
     * alongside `requestor`, which is caller-supplied despite its own docblock.
     *
     * The addressing key for answered-ask wake delivery: a main-workspace
     * conversation has no `parent_session_id`, but always has this.
     */
    filedByAgentId: text("filed_by_agent_id"),

    /** Short summary line used for list rendering and notifications. */
    title: text("title").notNull(),

    /** The full ask body — what the requestor needs resolved. */
    question: text("question").notNull(),

    /** Structured decision frame (AskOption[]). Present for decision-like kinds. */
    options: jsonb("options").$type<AskOption[]>(),

    /** Pointers to contextual artifacts the responder may need (ContextRef[]). */
    contextRefs: jsonb("context_refs").$type<ContextRef[]>(),

    // -------------------------------------------------------------------------
    // Response
    // -------------------------------------------------------------------------

    /**
     * The resolved response payload.
     * Shape: { responder, answeredVia?, payload, attentionCost? }
     */
    response: jsonb("response").$type<{
      responder: string;
      answeredVia?: AnswerPath;
      inChat?: InChatAnswer;
      payload: unknown;
      attentionCost?: unknown;
    }>(),

    // -------------------------------------------------------------------------
    // Timestamps
    // -------------------------------------------------------------------------

    /** Soft deadline; when exceeded the Ask transitions to "expired". */
    deadline: timestamp("deadline", { withTimezone: true }),

    /** When the Ask was first detected. */
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),

    /** When a routing target was selected. */
    routedAt: timestamp("routed_at", { withTimezone: true }),

    /** When the Ask entered "suspended" state. */
    suspendedAt: timestamp("suspended_at", { withTimezone: true }),

    /** When a response was received. */
    respondedAt: timestamp("responded_at", { withTimezone: true }),

    /** When the Ask reached a terminal state. */
    closedAt: timestamp("closed_at", { withTimezone: true }),

    // -------------------------------------------------------------------------
    // Service-window fields (mt#1411 spine — mt#1488)
    // -------------------------------------------------------------------------

    /**
     * Routing strategy: 'asap' | 'scheduled' | 'deadline-bound'.
     * NULL treated as 'asap' by the router; backfilled to 'asap' on all
     * existing rows by migration 0029.
     */
    serviceStrategy: text("service_strategy"),

    /**
     * Named service window (e.g. 'ask-hours'). Only set when
     * serviceStrategy = 'scheduled'. NULL for asap/deadline-bound.
     */
    windowKey: text("window_key"),

    /**
     * Count of scheduled windows this Ask has missed (reaper increments — mt#1490).
     * Defaults to 0.
     */
    windowMissedCount: integer("window_missed_count").default(0),

    /**
     * When true, bypass the window check and route immediately.
     * Defaults to false.
     */
    forceImmediate: boolean("force_immediate").default(false),

    /**
     * Severity marker driving TRANSPORT escalation (mt#3595). NULL for the
     * overwhelming majority of asks; `'incident'` marks an operator-only
     * severity event per `communication-contract.mdc §Severity transport
     * binding`.
     *
     * Deliberately a NEW column rather than a reuse of `force_immediate`:
     * that field means "bypass the service window" (a SCHEDULING decision) and
     * is set autonomously by the service-window reaper on window-miss
     * escalation. Binding paging to it would page on reaper escalations as a
     * side effect nobody decided on. See mem#268 — match ADR-008 primitives by
     * semantics, not by nearest-available slot.
     */
    severity: text("severity"),

    /**
     * When the principal was paged about this ask (mt#3595). NULL means no page
     * has been sent.
     *
     * Load-bearing for two behaviors, which is why it is a column and not a
     * metadata key: it is the IDEMPOTENCY record (a second create/edit for the
     * same ask must not re-page) and the RATE-LIMIT source (pages in the
     * trailing window are counted off this column).
     */
    principalPagedAt: timestamp("principal_paged_at", { withTimezone: true }),

    // -------------------------------------------------------------------------
    // Extensibility
    // -------------------------------------------------------------------------

    /**
     * Arbitrary metadata for transport adapters and future extensions.
     * Default `{}` ensures the column is never NULL.
     */
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),

    // Project scoping (mt#2415, Phase 1.2). Nullable; backfilled to the Minsky
    // project; NOT NULL deferred to Phase 1.3 (mt#2416).
    // FK to projects.id (uuid → uuid, consistent with agent-transcripts cluster).
    projectId: uuid("project_id").references(() => projectsTable.id),
  },
  (table) => ({
    // Composite index for the most common query pattern: filter by state + kind
    byStateKind: index("idx_asks_state_kind").on(table.state, table.kind),

    // Index for fetching all asks belonging to a task
    byParentTask: index("idx_asks_parent_task_id").on(table.parentTaskId),

    // Index for fetching all asks belonging to a session
    byParentSession: index("idx_asks_parent_session_id").on(table.parentSessionId),

    // A successful claim removes the row, even while the Ask remains pending.
    unclaimedOperator: index("idx_asks_unclaimed_operator")
      .on(table.createdAt, table.id)
      .where(unclaimedOperatorAsk),

    // Migration 0029 owns the partial asks_window_idx. Declaring it again here
    // would make Drizzle propose a second index with the same name.

    // Enum guard: reject unknown kind values at DB level
    kindCheck: check("chk_asks_kind", kindCheckSql),

    // Enum guard: reject unknown state values at DB level
    stateCheck: check("chk_asks_state", stateCheckSql),

    // Enum guard: reject unknown service_strategy values at DB level (migration 0029)
    // NULL is allowed — the router treats NULL as 'asap'.
    serviceStrategyCheck: check("chk_asks_service_strategy", serviceStrategyCheckSql),

    // Coherence guard: window_key only valid when service_strategy = 'scheduled' (migration 0029)
    windowKeyStrategyCheck: check("chk_asks_window_key_strategy", windowKeyStrategyCheckSql),

    // Unique index on the ask#N short id (mt#2965/mt#2963, ADR-029). Plain
    // (non-partial) unique index — safe with NULLs pre-backfill, see
    // short-id-column.ts's design-decisions doc comment.
    shortIdUnique: shortIdUniqueIndex("asks", table.shortId),
  })
);

// ---------------------------------------------------------------------------
// Type helpers
// ---------------------------------------------------------------------------

export type AskRecord = typeof asksTable.$inferSelect;
export type AskInsert = typeof asksTable.$inferInsert;

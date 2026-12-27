/**
 * Session-film routes (mt#3184 — Watchable world Phase 1).
 *
 *   GET /api/cockpit/session-film/events?conversationId=<id>
 *   GET /api/cockpit/session-film/sessions
 *
 * Computed-endpoint pattern (matches `./context-inspector.ts`): no new
 * persistence. The events endpoint fetches a transcript via the
 * `getTranscript()` seam, resolves this transcript's user-turn actor (parent
 * agent if spawned, else principal — RFC Amendment 2), and runs the mt#3157
 * adapter (`adaptTranscriptToEvents`) per-request. The sessions endpoint
 * lists filmable conversations.
 *
 * These endpoints are UNGATED by the credential-scrub gate, by decision
 * (ADR-040, mt#3268): the gate binds where transcript bytes CROSS the
 * operator's trust boundary — a file export, an anonymous share link — not
 * where the operator reads their own stored history behind their own
 * authentication. Until mt#3268 the film applied the gate while
 * `routes/context-inspector.ts` did not, so a pre-cutoff conversation was
 * unwatchable as a film and fully readable in the conversation view one
 * route over. Do not re-add a gate here without revisiting ADR-040.
 *
 * @see packages/domain/src/transcripts/event-adapter.ts
 * @see docs/architecture/adr-040-transcript-scrub-gate-binds-at-trust-boundary-crossings.md
 * @see mt#3157 — Phase 0 (schema + adapter + exporter)
 * @see mt#3184 — this task
 */
import type express from "express";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { TranscriptMessage } from "@minsky/domain/provenance/transcript-service";
import {
  adaptTranscriptToEvents,
  extractLeadingUserTexts,
  type AdapterContext,
} from "@minsky/domain/transcripts/event-adapter";
import { log } from "@minsky/shared/logger";
import type { SemanticEvent } from "@minsky/domain/transcripts/event-schema";
import type { SessionContextSnapshotBlock } from "@minsky/domain/context/types";
import { getLoggableErrorSummary } from "@minsky/domain/schemas/error";
import { agentSpawnsTable } from "@minsky/domain/storage/schemas/agent-spawns-schema";
import { agentTranscriptsTable } from "@minsky/domain/storage/schemas/agent-transcripts-schema";
import { looksLikeConversationId, withBoundedTimeout } from "../conversation-id-space";
import { getContextInspectorDb } from "../db-providers";

// ── Error shape (mirrors context-inspector.ts's discipline) ─────────────────

type SessionFilmErrorCode =
  | "missing_field"
  | "unsupported_provider"
  | "session_not_found"
  | "invalid_id"
  | "internal";

function sessionFilmError(
  res: express.Response,
  status: number,
  code: SessionFilmErrorCode,
  message: string
): void {
  res.status(status).json({ error: { code, message } });
}

function logInternal(route: string, err: unknown): void {
  const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  log.error(`[session-film] ${route} — internal error: ${detail}`);
}

/**
 * Stable-sort events by `tStart` ascending, at the serving boundary (mt#3188).
 *
 * The endpoint's contract documents an ordered `SemanticEvent[]`, but the
 * adapter's emission order is transcript-line order (mt#3157), which can
 * contain small inversions (e.g. an `ask`-verb event carrying a sub-line
 * timestamp from the ask record). `Array.prototype.sort` is spec-guaranteed
 * stable (ES2019+), so events sharing an exact `tStart` — i.e. members of the
 * same parallel batch, see `batchId` — keep their original relative
 * (emission) order; no intra-batch order is invented. This is deliberately
 * the ONLY place ordering is enforced: adapter pairing and batch semantics
 * are untouched.
 */
function stableSortByTStart(events: SemanticEvent[]): SemanticEvent[] {
  return [...events].sort((a, b) => Date.parse(a.tStart) - Date.parse(b.tStart));
}

/** Bound for the events-assembly call (mirrors context-inspector.ts's SNAPSHOT_ASSEMBLY_TIMEOUT_MS). */
const EVENTS_ASSEMBLY_TIMEOUT_MS = 15_000;
/** Reserve most of the assembly deadline for the required reads. */
const SPAWN_LOOKUP_TIMEOUT_MS = EVENTS_ASSEMBLY_TIMEOUT_MS / 3;

// ── Public result/row shapes ──────────────────────────────────────────────

export interface SessionFilmEventsResult {
  events: SemanticEvent[];
  /** The stored `agent_transcripts.ingested_at` value, for the client's own scrub-gate display. */
  ingestedAt: string | null;
}

/**
 * The film-owned content result (mt#3262 SC 5): the transcript's turn lines,
 * converted to `SessionContextSnapshotBlock[]` via the SAME `turnLineToBlock`
 * conversion `assembleSessionContextSnapshot` applies — one whole-transcript
 * fetch per conversation (not per-row). The client indexes this array by
 * `turnIndex` to resolve an event's `sourceRef` to its real content.
 */
export interface SessionFilmContentResult {
  blocks: SessionContextSnapshotBlock[];
  /** The stored `agent_transcripts.ingested_at` value — same field the events result carries. */
  ingestedAt: string | null;
}

export interface SessionFilmPickerRow {
  agentSessionId: string;
  label: string;
  startedAt: string | null;
  cwd: string | null;
  ingestedAt: string | null;
}

// ── Test seams ────────────────────────────────────────────────────────────

export interface SessionFilmRouteOptions {
  /**
   * Test seam: override event fetching entirely (bypasses DB + adapter
   * wiring). Returns `null` for "no such conversation". Production code
   * never sets this — the real implementation is
   * {@link defaultFetchEvents}.
   */
  overrideFetchEvents?: (conversationId: string) => Promise<SessionFilmEventsResult | null>;
  /**
   * Test seam: override the picker's session list. Production code never
   * sets this — the real implementation is {@link defaultListSessions}.
   * `projectId` mirrors `defaultListSessions`'s own param (mt#4727): a
   * resolved project uuid, or `undefined` for ALL_PROJECTS.
   */
  overrideListSessions?: (projectId?: string) => Promise<SessionFilmPickerRow[]>;
  /**
   * Test seam (mt#4727): overrides `resolveCockpitProjectScope`'s own
   * db-fetch for the `/sessions` route's `?project=` resolution. Production
   * callers never set this — `resolveCockpitProjectScope` falls back to its
   * own real `getContextInspectorDb()`-backed default.
   */
  getProjectScopeDb?: () => Promise<
    import("@minsky/domain/project/scope-resolver").ScopeResolverDb | null
  >;
  /**
   * Test seam: override the content fetch entirely (bypasses DB + snapshot
   * conversion). Returns `null` for "no such conversation". Production code
   * never sets this — the real implementation is {@link fetchConversationBlocks}.
   */
  overrideFetchContent?: (conversationId: string) => Promise<SessionFilmContentResult | null>;
}

const MAX_PICKER_SESSIONS = 50;

/**
 * Filters picker rows down to those whose `agentSessionId` is admissible
 * under the SAME `looksLikeConversationId` predicate the events endpoint
 * enforces (mt#3225 SC3/AT3) — the picker and the events endpoint must never
 * again disagree about which ids are valid conversation ids. This is also
 * what drops a non-conversation row (e.g. a diagnostic probe row written
 * directly to `agent_transcripts` outside normal ingest) from the picker —
 * one shared predicate, not a second ad-hoc filter that could drift from it.
 *
 * Exported (rather than inlined in {@link defaultListSessions}) so it can be
 * unit-tested against fixture rows spanning all observed id classes without
 * a live DB connection.
 */
export function filterAdmissiblePickerRows<T extends { agentSessionId: string }>(
  rows: readonly T[]
): T[] {
  return rows.filter((r) => looksLikeConversationId(r.agentSessionId));
}

async function resolveUserTurnActor(
  db: PostgresJsDatabase,
  conversationId: string
): Promise<import("@minsky/domain/transcripts/event-schema").EventActor> {
  const rows = await db
    .select({ parentAgentSessionId: agentSpawnsTable.parentAgentSessionId })
    .from(agentSpawnsTable)
    .where(eq(agentSpawnsTable.childAgentSessionId, conversationId))
    .limit(1);
  const parent = rows[0]?.parentAgentSessionId;
  return parent ? { kind: "agent", agentSessionId: parent } : { kind: "principal" };
}

/** Read link rows when the child and parent share a known project. */
export function filmSpawnLinkQuery(
  db: PostgresJsDatabase,
  parentId: string
): PromiseLike<{ toolUseId: string | null; childId: string }[]> & {
  toSQL(): { sql: string; params: unknown[] };
} {
  const parentTranscript = alias(agentTranscriptsTable, "film_spawn_parent");
  return db
    .select({
      toolUseId: agentSpawnsTable.parentToolUseId,
      childId: agentTranscriptsTable.agentSessionId,
    })
    .from(agentSpawnsTable)
    .innerJoin(
      agentTranscriptsTable,
      eq(agentSpawnsTable.childAgentSessionId, agentTranscriptsTable.agentSessionId)
    )
    .innerJoin(
      parentTranscript,
      eq(agentSpawnsTable.parentAgentSessionId, parentTranscript.agentSessionId)
    )
    .where(
      and(
        eq(agentSpawnsTable.parentAgentSessionId, parentId),
        isNotNull(agentSpawnsTable.parentToolUseId),
        eq(agentTranscriptsTable.projectId, parentTranscript.projectId)
      )
    );
}

async function fetchFilmSpawnChildren(
  db: PostgresJsDatabase,
  parentId: string
): Promise<ReadonlyMap<string, string>> {
  const rows = await filmSpawnLinkQuery(db, parentId);

  const children = new Map<string, string>();
  for (const { toolUseId, childId } of rows) {
    if (toolUseId && childId !== parentId && looksLikeConversationId(childId)) {
      children.set(toolUseId, childId);
    }
  }
  return children;
}

interface FilmEventInputs {
  transcript: readonly TranscriptMessage[];
  context: AdapterContext;
  ingestedAt: string | null;
}

async function loadOptionalSpawnChildren(
  load: () => Promise<ReadonlyMap<string, string>>,
  budgetMs: number
): Promise<ReadonlyMap<string, string> | undefined> {
  if (budgetMs <= 0) return undefined;
  try {
    return await withBoundedTimeout(load(), budgetMs);
  } catch (err) {
    log.warn("[session-film] spawn link lookup failed", {
      error: getLoggableErrorSummary(err),
    });
    return undefined;
  }
}

/** Assemble events with any spawn links available before the enrichment deadline. */
export async function assembleFilmEvents(
  filmInputs: Promise<FilmEventInputs | null>,
  readSpawnChildren: () => Promise<ReadonlyMap<string, string>>,
  spawnLookupBudgetMs: number
): Promise<SessionFilmEventsResult | null> {
  const lookup = loadOptionalSpawnChildren(readSpawnChildren, spawnLookupBudgetMs);
  const inputs = await filmInputs;
  if (!inputs) return null;
  return {
    events: adaptTranscriptToEvents(inputs.transcript, {
      ...inputs.context,
      spawnChildren: await lookup,
    }),
    ingestedAt: inputs.ingestedAt,
  };
}

async function fetchFilmEventInputs(
  db: PostgresJsDatabase,
  conversationId: string
): Promise<FilmEventInputs | null> {
  const { AgentTranscriptService } = await import("@minsky/domain/provenance/transcript-service");
  const { computeConversationLabel, pickSubstantiveUserText } = await import(
    "@minsky/domain/transcripts/conversation-label"
  );

  const service = new AgentTranscriptService(db);
  const transcript = await service.getTranscript(conversationId as never);
  if (!transcript) return null;

  const rows = await db
    .select({
      ingestedAt: agentTranscriptsTable.ingestedAt,
      cwd: agentTranscriptsTable.cwd,
      startedAt: agentTranscriptsTable.startedAt,
    })
    .from(agentTranscriptsTable)
    .where(eq(agentTranscriptsTable.agentSessionId, conversationId as never))
    .limit(1);
  const row = rows[0];

  const agentDisplayLabel = computeConversationLabel({
    agentSessionId: conversationId,
    cwd: row?.cwd ?? null,
    startedAt: row?.startedAt ?? null,
    linkedTaskTitle: null,
    firstUserText: pickSubstantiveUserText(extractLeadingUserTexts(transcript)),
    subagentDescriptor: null,
  });

  return {
    transcript,
    context: {
      agentSessionId: conversationId,
      userTurnActor: await resolveUserTurnActor(db, conversationId),
      agentDisplayLabel,
    },
    ingestedAt: row?.ingestedAt ? new Date(row.ingestedAt).toISOString() : null,
  };
}

async function defaultFetchEvents(conversationId: string): Promise<SessionFilmEventsResult | null> {
  // Start the optional read in parallel with the film's inputs. Its deadline
  // starts before DB initialization, so it cannot consume the outer deadline.
  const spawnDeadline = performance.now() + SPAWN_LOOKUP_TIMEOUT_MS;
  const db = await getContextInspectorDb();
  if (!db) return null;

  return assembleFilmEvents(
    fetchFilmEventInputs(db, conversationId),
    () => fetchFilmSpawnChildren(db, conversationId),
    spawnDeadline - performance.now()
  );
}

/**
 * Film-owned content fetch (mt#3262 SC 2/SC 5): the SAME `getTranscript()`
 * seam `defaultFetchEvents` above uses, converted to
 * `SessionContextSnapshotBlock[]` via `turnLineToBlock` — the SAME per-index
 * conversion `assembleSessionContextSnapshot` applies over the SAME array
 * (session-context-snapshot.ts). One whole-transcript fetch, not a per-row
 * round-trip; the caller indexes the returned `blocks` by `turnIndex`.
 *
 * Deliberately does NOT route through `/api/cockpit/context-inspector/snapshot`
 * (`context-inspector.ts`) — that route applies no scrub gate, so piggybacking
 * it would let film content bypass the credential-scrub cutoff the events
 * endpoint below already enforces. See the module doc comment.
 */
export async function fetchConversationBlocks(
  conversationId: string
): Promise<SessionFilmContentResult | null> {
  const db = await getContextInspectorDb();
  if (!db) return null;

  const { AgentTranscriptService } = await import("@minsky/domain/provenance/transcript-service");
  const { turnLineToBlock } = await import("@minsky/domain/transcripts/session-context-snapshot");

  const service = new AgentTranscriptService(db);
  const transcript = await service.getTranscript(conversationId as never);
  if (!transcript) return null;

  const rows = await db
    .select({ ingestedAt: agentTranscriptsTable.ingestedAt })
    .from(agentTranscriptsTable)
    .where(eq(agentTranscriptsTable.agentSessionId, conversationId as never))
    .limit(1);
  const row = rows[0];

  const blocks: SessionContextSnapshotBlock[] = [];
  transcript.forEach((entry, idx) => {
    const block = turnLineToBlock(conversationId, idx, entry);
    if (block !== null) blocks.push(block);
  });

  return {
    blocks,
    ingestedAt: row?.ingestedAt ? new Date(row.ingestedAt).toISOString() : null,
  };
}

/**
 * Project scope (mt#4727): `projectId` — a resolved project uuid, or
 * `undefined` for ALL_PROJECTS — filters directly on
 * `agentTranscriptsTable.projectId`. That column is a real uuid FK (mt#2417
 * Phase 1.4), resolved and stamped at ingest time from the transcript's own
 * `cwd` via the same resolver the CLI/stdio MCP project supplier uses — it
 * is NOT the `projectDir` text column (a raw path, used only as a
 * JSONL-file-locate optimization elsewhere in this codebase). An earlier
 * revision of this comment claimed this picker was deliberately unscoped by
 * generalizing a docblock about a DIFFERENT, narrower method
 * (`TranscriptListService.listConversations`) to the whole transcripts_*
 * subsystem; that was wrong (caught by `minsky-reviewer[bot]` on this PR's
 * first review round) — `agentTranscriptsTable.projectId` already exists and
 * is exactly what `routes/conversation-search.ts` threads through too.
 */
export function filmPickerQuery(
  db: PostgresJsDatabase | null,
  projectId?: string
): PromiseLike<
  Pick<
    typeof agentTranscriptsTable.$inferSelect,
    "agentSessionId" | "startedAt" | "cwd" | "ingestedAt"
  >[]
> & { toSQL(): { sql: string; params: unknown[] } } {
  if (!db) throw new Error("Film picker database unavailable");

  // getTranscript first appends waiting turns (stored-transcript.ts). Check that
  // marker before inspecting the body. PostgreSQL rejects array_length on a scalar,
  // so guard it with CASE rather than relying on the order of WHERE predicates.
  const { ingestedAt, lastIngestedJsonlTimestamp, transcript } = agentTranscriptsTable;
  const hasTurns = sql<boolean>`CASE
    WHEN coalesce(${ingestedAt} < ${lastIngestedJsonlTimestamp}, false) THEN true
    WHEN jsonb_typeof(${transcript}) = 'array' THEN jsonb_array_length(${transcript}) > 0
    ELSE false
  END`;
  const conditions = [isNotNull(agentTranscriptsTable.agentSessionId), hasTurns];
  if (projectId) {
    conditions.push(eq(agentTranscriptsTable.projectId, projectId));
  }

  return db
    .select({
      agentSessionId: agentTranscriptsTable.agentSessionId,
      startedAt: agentTranscriptsTable.startedAt,
      cwd: agentTranscriptsTable.cwd,
      ingestedAt,
    })
    .from(agentTranscriptsTable)
    .where(and(...conditions))
    .orderBy(sql`${desc(agentTranscriptsTable.startedAt)} NULLS LAST`)
    .limit(MAX_PICKER_SESSIONS);
}

async function defaultListSessions(projectId?: string): Promise<SessionFilmPickerRow[]> {
  const { deriveFallbackLabel } = await import("@minsky/domain/transcripts/conversation-label");
  const rows = await filmPickerQuery(await getContextInspectorDb(), projectId);

  return filterAdmissiblePickerRows(rows).map((r) => {
    const startedAt = r.startedAt ? new Date(r.startedAt) : null;
    const ingestedAt = r.ingestedAt ? new Date(r.ingestedAt) : null;
    return {
      agentSessionId: r.agentSessionId,
      label: deriveFallbackLabel(r.agentSessionId, r.cwd ?? null, startedAt),
      startedAt: startedAt ? startedAt.toISOString() : null,
      cwd: r.cwd ?? null,
      ingestedAt: ingestedAt ? ingestedAt.toISOString() : null,
    };
  });
}

/** Mount /api/cockpit/session-film/* on `app`. */
export function mountSessionFilmRoutes(
  app: express.Express,
  opts: SessionFilmRouteOptions = {}
): void {
  const fetchEvents = opts.overrideFetchEvents ?? defaultFetchEvents;
  const listSessions = opts.overrideListSessions ?? defaultListSessions;
  const fetchContent = opts.overrideFetchContent ?? fetchConversationBlocks;

  /**
   * GET /api/cockpit/session-film/sessions — picker source: filmable
   * conversations, newest first.
   *
   * `?project=<slug>` (mt#4727): resolved via `resolveCockpitProjectScope()`
   * (mt#2418 pattern) into a project uuid, or `undefined` for ALL_PROJECTS —
   * fail-open on any resolution failure, same as every other cockpit
   * project-scoped read.
   */
  app.get("/api/cockpit/session-film/sessions", async (req, res) => {
    try {
      const { resolveCockpitProjectScope } = await import("../project-scope");
      const { isAllProjects } = await import("@minsky/domain/project/scope");
      const projectParam = typeof req.query.project === "string" ? req.query.project : undefined;
      const projectScope = await resolveCockpitProjectScope(projectParam, {
        getDb: opts.getProjectScopeDb,
      });
      const projectId = isAllProjects(projectScope) ? undefined : projectScope;

      const sessions = await withBoundedTimeout(
        listSessions(projectId),
        EVENTS_ASSEMBLY_TIMEOUT_MS
      );
      res.json({ sessions });
    } catch (err) {
      logInternal("GET /api/cockpit/session-film/sessions", err);
      sessionFilmError(res, 500, "internal", "An internal error occurred while listing sessions.");
    }
  });

  /**
   * GET /api/cockpit/session-film/events?conversationId=<id>
   *
   * Returns the ordered `SemanticEvent[]` for a conversation. Ungated by the
   * credential-scrub gate — see the module doc comment and ADR-040.
   */
  app.get("/api/cockpit/session-film/events", async (req, res) => {
    const conversationId = req.query["conversationId"];
    if (typeof conversationId !== "string" || conversationId.length === 0) {
      sessionFilmError(res, 400, "missing_field", "`conversationId` is required.");
      return;
    }
    if (!looksLikeConversationId(conversationId)) {
      sessionFilmError(
        res,
        404,
        "invalid_id",
        `"${conversationId}" is not a valid conversation id.`
      );
      return;
    }

    try {
      const result = await withBoundedTimeout(
        fetchEvents(conversationId),
        EVENTS_ASSEMBLY_TIMEOUT_MS
      );
      if (result === null) {
        sessionFilmError(
          res,
          404,
          "session_not_found",
          "No transcript found for the requested session."
        );
        return;
      }

      res.json({ events: stableSortByTStart(result.events), ingestedAt: result.ingestedAt });
    } catch (err) {
      logInternal("GET /api/cockpit/session-film/events", err);
      sessionFilmError(
        res,
        500,
        "internal",
        "An internal error occurred while assembling the session film."
      );
    }
  });

  /**
   * GET /api/cockpit/session-film/content?conversationId=<id>
   *
   * mt#3262 SC 2/SC 5 — the film-owned content endpoint an expanded ribbon
   * row fetches on first expand: the transcript's turn lines, converted to
   * `SessionContextSnapshotBlock[]`, so the client can resolve an event's
   * `sourceRef.turnIndex` to real content and render it via the shared
   * `ElementView` renderers. Kept separate from
   * `/api/cockpit/context-inspector/snapshot` because the film owns this
   * shape and its fetch granularity, NOT because the two differ on the
   * credential-scrub gate — as of ADR-040 neither is gated.
   */
  app.get("/api/cockpit/session-film/content", async (req, res) => {
    const conversationId = req.query["conversationId"];
    if (typeof conversationId !== "string" || conversationId.length === 0) {
      sessionFilmError(res, 400, "missing_field", "`conversationId` is required.");
      return;
    }
    if (!looksLikeConversationId(conversationId)) {
      sessionFilmError(
        res,
        404,
        "invalid_id",
        `"${conversationId}" is not a valid conversation id.`
      );
      return;
    }

    try {
      const result = await withBoundedTimeout(
        fetchContent(conversationId),
        EVENTS_ASSEMBLY_TIMEOUT_MS
      );
      if (result === null) {
        sessionFilmError(
          res,
          404,
          "session_not_found",
          "No transcript found for the requested session."
        );
        return;
      }

      res.json({ blocks: result.blocks, ingestedAt: result.ingestedAt });
    } catch (err) {
      logInternal("GET /api/cockpit/session-film/content", err);
      sessionFilmError(
        res,
        500,
        "internal",
        "An internal error occurred while assembling the session film content."
      );
    }
  });
}

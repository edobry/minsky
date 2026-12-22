/**
 * AgentSpawnsPipeline
 *
 * Post-pass orchestrator that reads `agent_transcript_turns` rows where
 * `is_spawn_boundary = true`, extracts spawn metadata from `tool_calls` JSON,
 * and upserts rows into `agent_spawns`.
 *
 * Design choice (post-pass over in-line):
 *   - mt#1352's PerTurnEmbeddingPipeline is already in main and tested; modifying
 *     it risks regressions.
 *   - mt#1329 runs in parallel and also wants to extend ingest; two post-pass
 *     orchestrators are cleaner than two contributors editing the same file.
 *   - The spec explicitly allows a "second sweeper pass" for backfill.
 *
 * Extraction logic:
 *   - `agent_kind`: value of `subagent_type` arg on the Agent tool call.
 *   - `spawn_type`: "background" when `run_in_background` arg is truthy, else "foreground".
 *   - `child_agent_session_id`: extracted from tool-call result metadata when present;
 *     otherwise derived from cwd-time-window heuristic (finds agent_transcripts rows
 *     whose cwd matches parent cwd and startedAt falls within the spawn turn's time window).
 *   - `spawned_at`: the turn's `ended_at` timestamp (moment the Agent tool was invoked).
 *
 * Idempotent: upserts on (parent_agent_session_id, parent_tool_use_id) — one row
 * per Agent tool call, so a turn that dispatches several subagents records all of
 * them rather than only the first (mt#3692).
 *
 * Also drives the `subagent_spawn` `minsky_session_links` writer (mt#2756):
 * once `childAgentSessionId` is resolved for a spawn, this pipeline calls
 * `writeSpawnLink` (spawn-link-writer.ts) with the SAME Agent tool call's
 * `input.prompt` text already loaded for extraction above — no extra query.
 * That link is what lets `/agents/:id` (mt#1919, `src/cockpit/routes/agents.ts`)
 * resolve a dispatched subagent's live conversation even though its `cwd`
 * never matches the workspace directory (mt#2749 finding).
 *
 * @see mt#1327 — this file
 * @see mt#1313 §Schema — agent_spawns table
 * @see mt#1352 — PerTurnEmbeddingPipeline writes is_spawn_boundary flag
 * @see agent-spawns-schema.ts — destination table
 * @see mt#2756 / spawn-link-writer.ts — subagent_spawn minsky_session_links writer
 */

import { eq, and, gte, inArray, lte } from "drizzle-orm";
import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import { agentTranscriptTurnsTable } from "../storage/schemas/agent-transcript-turns-schema";
import { agentTranscriptsTable } from "../storage/schemas/agent-transcripts-schema";
import { agentSpawnsTable } from "../storage/schemas/agent-spawns-schema";
import { minskySessionLinksTable } from "../storage/schemas/minsky-session-links-schema";
import { anyExcludedDiffers, setFromExcluded } from "../storage/upsert-guard";
import { writeSpawnLink } from "./spawn-link-writer";
import { CHILD_AGENT_SESSION_ID_KEY } from "./turn-extractor";
import {
  findAgentToolCall,
  findAgentToolCalls,
  type AgentToolCallBlock,
} from "./agent-tool-call-shape";
import { log } from "@minsky/shared/logger";
import { getLoggableErrorSummary } from "../errors/index";

// ── Types ─────────────────────────────────────────────────────────────────────

/** Result returned by AgentSpawnsPipeline.run(). */
export interface SpawnsPipelineRunResult {
  /** Total spawn-boundary turns scanned from agent_transcript_turns. */
  spawnsScanned: number;
  /** Spawns that agent_spawns holds correctly after this run, written now or before. */
  spawnsWritten: number;
  /** Spawn rows where child_agent_session_id was resolved via metadata. */
  childLinkedFromMetadata: number;
  /** Spawn rows where child_agent_session_id was resolved via cwd-time heuristic. */
  childLinkedFromHeuristic: number;
  /** Spawn rows where child_agent_session_id could not be resolved (remains null). */
  childUnresolved: number;
  /**
   * Spawn rows left NULL because the turn dispatched MORE THAN ONE agent and the
   * cwd-time heuristic cannot tell siblings apart (mt#3702).
   *
   * Counted separately from `childUnresolved` because the two mean different
   * things to a reader deciding what to do next: an unresolved row might be
   * reachable by a better heuristic, whereas these are refusals the heuristic can
   * never turn into links — they need the per-call id mt#3962 is about. Folding
   * them together would hide the size of that population behind a number that
   * looks like ordinary miss rate.
   */
  childRefusedSiblingSpawn: number;
  /** Number of turns that errored and were skipped. */
  spawnsErrored: number;
  /**
   * `subagent_spawn` minsky_session_links rows written or already present
   * (mt#2756) — a subset of the resolved-child spawns whose dispatch prompt
   * embedded a Minsky workspace session directory.
   */
  spawnLinksWritten: number;
  /**
   * Spawn had a resolved `childAgentSessionId`, but its dispatch prompt did
   * NOT embed a Minsky workspace session directory (mt#2756 R1). Kept
   * distinct from `childUnresolved` on purpose: a low `spawnLinksWritten`
   * count is ambiguous on its own — it could mean "children rarely resolve"
   * (see `childUnresolved`) OR "children resolve fine but their prompts
   * aren't Minsky-shaped" (this counter). Conflating the two was flagged in
   * review as misleading.
   */
  spawnLinksSkippedNoPromptMatch: number;
  /**
   * The `subagent_spawn` link DB write itself failed for a row that HAD a
   * resolved child and a matching prompt (mt#2756 R1) — distinct from
   * `spawnsErrored`, which covers whole-turn processing failures (upstream
   * of the link write).
   */
  spawnLinksErrored: number;
  /**
   * Agent tool calls skipped because they carry no harness `tool_use` id
   * (mt#3692). That id is the row's identity, so such a call cannot be
   * upserted — writing it anyway would insert a fresh duplicate on every
   * sweep, since NULLs never collide under the unique index. Expected to stay
   * 0: every Agent call in the corpus has an id. A non-zero value means the
   * harness changed its tool-call shape.
   */
  spawnsSkippedNoToolUseId: number;
}

/** One stored agent_spawns row, as far as a run can change it. */
interface StoredSpawn {
  parentTurnIndex: number;
  childAgentSessionId: string | null;
  spawnType: string | null;
  agentKind: string | null;
  spawnedAt: Date | null;
}

/**
 * Columns that are safe to overwrite: each is derived from the tool call itself, so
 * deriving it again yields the same value rather than a weaker one. The turn index is
 * among them, because a re-extraction can move a spawn to a different index, and the
 * row should follow it rather than strand a stale pointer (that orphaned 179 rows).
 */
const SPAWN_DERIVED_COLUMNS = {
  parentTurnIndex: agentSpawnsTable.parentTurnIndex,
  spawnType: agentSpawnsTable.spawnType,
  agentKind: agentSpawnsTable.agentKind,
  spawnedAt: agentSpawnsTable.spawnedAt,
};

/**
 * What the database already holds for one parent session (mt#5941). A run over one
 * session follows every ingest, so it must not send what is there already. The full
 * sweep passes nothing and sends every row; the upsert then skips the unchanged ones.
 */
interface StoredSpawnState {
  /** By `parent_tool_use_id`. */
  spawns: Map<string, StoredSpawn>;
  /** `subagent_spawn` links of the session's children, see {@link linkKey}. */
  links: Set<string>;
}

const linkKey = (childAgentSessionId: string, minskySessionId: string): string =>
  `${childAgentSessionId} ${minskySessionId}`;

/** Time-window margin in milliseconds for cwd-time heuristic (± 30 seconds). */
const CWD_TIME_MARGIN_MS = 30_000;

// ── Pipeline ──────────────────────────────────────────────────────────────────

export class AgentSpawnsPipeline {
  /**
   * @param db Postgres connection.
   * @param sessionsDir Override for the Minsky sessions-workspace root
   *   (`<stateDir>/sessions`) passed through to `writeSpawnLink` (mt#2756).
   *   Defaults to the live `getSessionsDir()` when omitted — a test seam,
   *   not a production knob.
   */
  constructor(
    private readonly db: PostgresJsDatabase,
    private readonly sessionsDir?: string
  ) {}

  /**
   * Run the full spawn-extraction sweep.
   *
   * Reads all agent_transcript_turns rows where is_spawn_boundary = true,
   * joined to agent_transcripts for cwd and timing metadata. For each row:
   *   1. Extract agent_kind and spawn_type from tool_calls JSON.
   *   2. Try to resolve child_agent_session_id from metadata (future: from tool result).
   *   3. Fall back to cwd-time-window heuristic if metadata link is absent.
   *   4. Upsert into agent_spawns.
   */
  async run(): Promise<SpawnsPipelineRunResult> {
    const result: SpawnsPipelineRunResult = {
      spawnsScanned: 0,
      spawnsWritten: 0,
      childLinkedFromMetadata: 0,
      childLinkedFromHeuristic: 0,
      childUnresolved: 0,
      childRefusedSiblingSpawn: 0,
      spawnsErrored: 0,
      spawnLinksWritten: 0,
      spawnLinksSkippedNoPromptMatch: 0,
      spawnLinksErrored: 0,
      spawnsSkippedNoToolUseId: 0,
    };

    // ── 1. Load spawn-boundary turns with parent metadata ─────────────────
    let rows: Array<{
      agentSessionId: string;
      turnIndex: number;
      toolCalls: unknown;
      endedAt: Date | null;
      parentCwd: string | null;
    }>;

    try {
      rows = await this.db
        .select({
          agentSessionId: agentTranscriptTurnsTable.agentSessionId,
          turnIndex: agentTranscriptTurnsTable.turnIndex,
          toolCalls: agentTranscriptTurnsTable.toolCalls,
          endedAt: agentTranscriptTurnsTable.endedAt,
          parentCwd: agentTranscriptsTable.cwd,
        })
        .from(agentTranscriptTurnsTable)
        .innerJoin(
          agentTranscriptsTable,
          eq(agentTranscriptTurnsTable.agentSessionId, agentTranscriptsTable.agentSessionId)
        )
        .where(eq(agentTranscriptTurnsTable.isSpawnBoundary, true));
    } catch (err) {
      log.error("AgentSpawnsPipeline: failed to load spawn-boundary turns", {
        error: getLoggableErrorSummary(err),
      });
      return result;
    }

    result.spawnsScanned = rows.length;

    // ── 2. Process each spawn-boundary turn ──────────────────────────────
    // eslint-disable-next-line custom/no-db-call-in-loop -- full sweep, started by hand
    for (const row of rows) {
      await this.processSpawnTurn(row.agentSessionId, row, result);
    }

    log.info("AgentSpawnsPipeline: run complete", {
      spawnsScanned: result.spawnsScanned,
      spawnsWritten: result.spawnsWritten,
      childLinkedFromMetadata: result.childLinkedFromMetadata,
      childLinkedFromHeuristic: result.childLinkedFromHeuristic,
      childUnresolved: result.childUnresolved,
      childRefusedSiblingSpawn: result.childRefusedSiblingSpawn,
      spawnsErrored: result.spawnsErrored,
      spawnLinksWritten: result.spawnLinksWritten,
      spawnLinksSkippedNoPromptMatch: result.spawnLinksSkippedNoPromptMatch,
      spawnLinksErrored: result.spawnLinksErrored,
      spawnsSkippedNoToolUseId: result.spawnsSkippedNoToolUseId,
    });

    return result;
  }

  /**
   * Run the pipeline for a single parent agent session.
   *
   * Reads only spawn-boundary turns for the given session ID. Useful for
   * targeted re-extraction after a single transcript is ingested.
   */
  async runForSession(agentSessionId: string): Promise<SpawnsPipelineRunResult> {
    const result: SpawnsPipelineRunResult = {
      spawnsScanned: 0,
      spawnsWritten: 0,
      childLinkedFromMetadata: 0,
      childLinkedFromHeuristic: 0,
      childUnresolved: 0,
      childRefusedSiblingSpawn: 0,
      spawnsErrored: 0,
      spawnLinksWritten: 0,
      spawnLinksSkippedNoPromptMatch: 0,
      spawnLinksErrored: 0,
      spawnsSkippedNoToolUseId: 0,
    };

    let rows: Array<{
      turnIndex: number;
      toolCalls: unknown;
      endedAt: Date | null;
      parentCwd: string | null;
    }>;

    try {
      rows = await this.db
        .select({
          turnIndex: agentTranscriptTurnsTable.turnIndex,
          toolCalls: agentTranscriptTurnsTable.toolCalls,
          endedAt: agentTranscriptTurnsTable.endedAt,
          parentCwd: agentTranscriptsTable.cwd,
        })
        .from(agentTranscriptTurnsTable)
        .innerJoin(
          agentTranscriptsTable,
          eq(agentTranscriptTurnsTable.agentSessionId, agentTranscriptsTable.agentSessionId)
        )
        .where(
          and(
            eq(agentTranscriptTurnsTable.agentSessionId, agentSessionId),
            eq(agentTranscriptTurnsTable.isSpawnBoundary, true)
          )
        );
    } catch (err) {
      log.error(
        `AgentSpawnsPipeline: failed to load spawn-boundary turns for session ${agentSessionId}`,
        { error: getLoggableErrorSummary(err) }
      );
      return result;
    }

    result.spawnsScanned = rows.length;
    if (rows.length === 0) return result;

    const stored = await this.loadStoredState(
      agentSessionId,
      rows.flatMap((row) => findAgentToolCalls(row.toolCalls))
    );
    if (stored === null) {
      result.spawnsErrored = rows.length;
      return result;
    }

    // eslint-disable-next-line custom/no-db-call-in-loop -- only a spawn that is new, changed or without a child costs one
    for (const row of rows) {
      await this.processSpawnTurn(agentSessionId, row, result, stored);
    }

    return result;
  }

  /** The session's stored spawns and their links, or `null` when they could not be read. */
  private async loadStoredState(
    agentSessionId: string,
    agentCalls: AgentToolCallBlock[]
  ): Promise<StoredSpawnState | null> {
    try {
      const spawns = await this.db
        .select({
          parentToolUseId: agentSpawnsTable.parentToolUseId,
          parentTurnIndex: agentSpawnsTable.parentTurnIndex,
          childAgentSessionId: agentSpawnsTable.childAgentSessionId,
          spawnType: agentSpawnsTable.spawnType,
          agentKind: agentSpawnsTable.agentKind,
          spawnedAt: agentSpawnsTable.spawnedAt,
        })
        .from(agentSpawnsTable)
        .where(eq(agentSpawnsTable.parentAgentSessionId, agentSessionId));

      const children = [
        ...spawns.map((spawn) => spawn.childAgentSessionId),
        ...agentCalls.map(extractChildSessionIdFromMetadata),
      ].filter((child): child is string => child !== null);
      const links =
        children.length === 0
          ? []
          : await this.db
              .select({
                agentSessionId: minskySessionLinksTable.agentSessionId,
                minskySessionId: minskySessionLinksTable.minskySessionId,
              })
              .from(minskySessionLinksTable)
              .where(inArray(minskySessionLinksTable.agentSessionId, [...new Set(children)]));

      return {
        spawns: new Map(
          spawns.flatMap((spawn) =>
            spawn.parentToolUseId === null ? [] : [[spawn.parentToolUseId, spawn] as const]
          )
        ),
        links: new Set(links.map((link) => linkKey(link.agentSessionId, link.minskySessionId))),
      };
    } catch (err) {
      log.error(`AgentSpawnsPipeline: failed to load stored spawns for session ${agentSessionId}`, {
        error: getLoggableErrorSummary(err),
      });
      return null;
    }
  }

  /**
   * Record every spawn on ONE spawn-boundary turn, accumulating into `result`.
   *
   * Shared by {@link run} and {@link runForSession}, which previously carried
   * byte-identical copies of this logic (one even said "see the identical
   * comment in run() above").
   *
   * **One row per Agent tool call, not per turn (mt#3692).** A turn can dispatch
   * several subagents at once, and the table's former turn-granular key could
   * record only the first — 85 turns in the corpus carry 2+ calls. Each call is
   * keyed by its own harness-assigned `tool_use` id.
   *
   * A failure on one call is contained to that call: the remaining calls on the
   * same turn are still processed.
   */
  private async processSpawnTurn(
    agentSessionId: string,
    row: {
      turnIndex: number;
      toolCalls: unknown;
      endedAt: Date | null;
      parentCwd: string | null;
    },
    result: SpawnsPipelineRunResult,
    stored?: StoredSpawnState
  ): Promise<void> {
    const { turnIndex, toolCalls, endedAt, parentCwd } = row;

    const agentCalls = findAgentToolCalls(toolCalls);
    if (agentCalls.length === 0) {
      // is_spawn_boundary was true but no Agent tool call found — shouldn't happen,
      // but guard gracefully.
      log.warn(
        `AgentSpawnsPipeline: is_spawn_boundary=true but no Agent tool call found for ${agentSessionId}[${turnIndex}]`
      );
      return;
    }

    // eslint-disable-next-line custom/no-db-call-in-loop -- only a spawn that is new, changed or without a child costs one
    for (const agentCall of agentCalls) {
      try {
        // The tool_use id IS the row's identity (see agent-spawns-schema.ts). A
        // call without one cannot be upserted: NULLs never collide under the
        // unique index, so every sweep would insert another copy rather than
        // updating the existing row. Skip it and say so, rather than growing the
        // table without bound. Every Agent call in the corpus carries an id, so
        // this is a defensive branch, not an expected one.
        const parentToolUseId = agentCall.id;
        if (typeof parentToolUseId !== "string" || parentToolUseId.length === 0) {
          result.spawnsSkippedNoToolUseId++;
          log.warn(
            `AgentSpawnsPipeline: Agent tool call without a tool_use id at ${agentSessionId}[${turnIndex}] — skipped (cannot key the row)`
          );
          continue;
        }

        const agentKind = extractAgentKind(agentCall);
        const spawnType = extractSpawnType(agentCall);
        const spawnedAt = endedAt;

        // Attempt to resolve child session ID.
        let childAgentSessionId: string | null = null;
        // "refused-sibling" is a FOURTH outcome, not a flavour of "unresolved"
        // (PR #2842 R1). Without it the refusal below falls through to the
        // `else result.childUnresolved++` at the end of this block and every
        // refused call is counted twice — which is precisely what
        // `childRefusedSiblingSpawn`'s own doc comment says the separate counter
        // exists to prevent, and it would make the counters sum to more than
        // `spawnsWritten`.
        let linkSource: "metadata" | "heuristic" | "refused-sibling" | "unresolved" = "unresolved";

        // Primary: the per-call child id the Agent tool's RESULT reported, which
        // the turn extractor projects onto the tool_calls entry (mt#3962).
        //
        // Ordering is load-bearing, not incidental: this runs BEFORE the
        // multi-spawn refusal below, so a turn that dispatched several agents
        // now resolves each call to its OWN child instead of being refused. The
        // refusal is what happens when this signal is absent — a pre-mt#3962 row,
        // or a call whose result never landed — not a blanket rule about
        // multi-spawn turns.
        const metadataSessionId = extractChildSessionIdFromMetadata(agentCall);
        if (metadataSessionId) {
          childAgentSessionId = metadataSessionId;
          linkSource = "metadata";
        } else if (agentCalls.length > 1) {
          // mt#3702: the cwd-time heuristic's inputs do not vary per Agent call —
          // it takes the parent session, the parent cwd, and the TURN's endedAt.
          // So on a turn that dispatched N agents it runs N identical lookups and
          // hands the same answer to every one of them. Each lookup is
          // individually "unambiguous" (exactly one candidate in the window)
          // while the true mapping is N-to-1, which is how 27 turns came to serve
          // the cockpit two badges pointing at one child, at least one of them
          // wrong.
          //
          // The existing ambiguity guard inside `resolveChildByCwdTimeWindow` is
          // real but scoped to a single lookup; this is the same check at the
          // scope the ambiguity actually lives in. A wrong link is worse than no
          // link — it is indistinguishable from a right one at every consumer.
          //
          // Deliberately NOT a margin or scoring change: no value of
          // CWD_TIME_MARGIN_MS separates two agents dispatched from one cwd at
          // one instant. Resolving these needs a per-call signal, which is
          // mt#3962's job (the Agent result's `agentId`, dropped at ingest today).
          linkSource = "refused-sibling";
        } else if (parentCwd && spawnedAt) {
          // Fallback: cwd-time-window heuristic.
          const heuristicId = await this.resolveChildByCwdTimeWindow(
            agentSessionId,
            parentCwd,
            spawnedAt
          );
          if (heuristicId) {
            childAgentSessionId = heuristicId;
            linkSource = "heuristic";
          }
        }

        const spawn: StoredSpawn = {
          parentTurnIndex: turnIndex,
          childAgentSessionId,
          spawnType,
          agentKind,
          spawnedAt,
        };
        if (!isStoredAlready(spawn, stored?.spawns.get(parentToolUseId))) {
          await this.upsertSpawn(agentSessionId, parentToolUseId, spawn);
        }

        result.spawnsWritten++;
        if (linkSource === "metadata") result.childLinkedFromMetadata++;
        else if (linkSource === "heuristic") result.childLinkedFromHeuristic++;
        else if (linkSource === "refused-sibling") result.childRefusedSiblingSpawn++;
        else result.childUnresolved++;

        // mt#2756: write the subagent_spawn minsky_session_links row using
        // the SAME Agent tool call's prompt text already loaded above — no
        // extra query. The discriminated outcome (mt#2756 R1) lets us count
        // "no-prompt-match" separately from "no-child" (already reflected
        // above via childUnresolved) and from a genuine DB-write failure —
        // collapsing those into one boolean was flagged in review as
        // misleading (a low written-count is ambiguous without this split).
        const spawnLinkOutcome = await writeSpawnLink(
          this.db,
          childAgentSessionId,
          agentCall.input?.prompt,
          this.sessionsDir,
          (child, workspace) => stored?.links.has(linkKey(child, workspace)) ?? false
        );
        if (spawnLinkOutcome === "written") result.spawnLinksWritten++;
        else if (spawnLinkOutcome === "no-prompt-match") result.spawnLinksSkippedNoPromptMatch++;
        else if (spawnLinkOutcome === "error") result.spawnLinksErrored++;
        // "no-child" needs no separate counter — childUnresolved above already
        // captures it from the same childAgentSessionId resolution state.
      } catch (err) {
        result.spawnsErrored++;
        log.warn(
          `AgentSpawnsPipeline: failed to process spawn for ${agentSessionId}[${turnIndex}]`,
          { error: getLoggableErrorSummary(err) }
        );
      }
    }
  }

  /** Upsert into agent_spawns, keyed by the Agent call's tool_use id. */
  private async upsertSpawn(
    parentAgentSessionId: string,
    parentToolUseId: string,
    spawn: StoredSpawn
  ): Promise<void> {
    // A resolved child is never downgraded back to NULL (PR #2634 R1).
    // The cwd-time-window fallback is time-and-corpus dependent: the
    // same spawn can resolve on one sweep and come back ambiguous on
    // the next, once another transcript lands in its ±30s window. A
    // bare EXCLUDED here would erase a good link on that later sweep,
    // and the erasure is invisible — an unresolved spawn renders as
    // the ordinary static badge. Resolution is monotonic instead: a
    // link, once found, survives; mt#3702 only ever adds to it.
    const child = agentSpawnsTable.childAgentSessionId;
    const keptChild = sql`COALESCE(EXCLUDED.child_agent_session_id, ${child})`;
    await this.db
      .insert(agentSpawnsTable)
      .values({ parentAgentSessionId, parentToolUseId, ...spawn })
      .onConflictDoUpdate({
        target: [agentSpawnsTable.parentAgentSessionId, agentSpawnsTable.parentToolUseId],
        set: { ...setFromExcluded(SPAWN_DERIVED_COLUMNS), childAgentSessionId: keptChild },
        setWhere: sql`${anyExcludedDiffers(SPAWN_DERIVED_COLUMNS)} OR ${child} IS DISTINCT FROM ${keptChild}`,
      });
  }

  /**
   * CWD-time-window heuristic for child session resolution.
   *
   * Searches agent_transcripts for rows whose cwd matches the parent's cwd
   * AND started_at falls within [spawnedAt - margin, spawnedAt + margin].
   * Excludes the parent session itself.
   *
   * Returns the matching session ID if exactly one candidate is found, or null
   * if zero or multiple candidates are found (ambiguous).
   */
  private async resolveChildByCwdTimeWindow(
    parentAgentSessionId: string,
    parentCwd: string,
    spawnedAt: Date
  ): Promise<string | null> {
    const windowStart = new Date(spawnedAt.getTime() - CWD_TIME_MARGIN_MS);
    const windowEnd = new Date(spawnedAt.getTime() + CWD_TIME_MARGIN_MS);

    let candidates: Array<{ agentSessionId: string }>;
    try {
      candidates = await this.db
        .select({ agentSessionId: agentTranscriptsTable.agentSessionId })
        .from(agentTranscriptsTable)
        .where(
          and(
            eq(agentTranscriptsTable.cwd, parentCwd),
            gte(agentTranscriptsTable.startedAt, windowStart),
            lte(agentTranscriptsTable.startedAt, windowEnd)
          )
        );
    } catch (err) {
      log.warn("AgentSpawnsPipeline: cwd-time heuristic query failed", {
        error: getLoggableErrorSummary(err),
      });
      return null;
    }

    // Exclude the parent session from candidates.
    const withoutParent = candidates.filter((c) => c.agentSessionId !== parentAgentSessionId);

    if (withoutParent.length === 1) {
      const candidate = withoutParent[0];
      return candidate ? candidate.agentSessionId : null;
    }

    // Zero or multiple candidates — cannot resolve unambiguously.
    if (withoutParent.length > 1) {
      log.debug(
        `AgentSpawnsPipeline: cwd-time heuristic found ${withoutParent.length} candidates for ` +
          `parent ${parentAgentSessionId} — cannot resolve unambiguously`
      );
    }

    return null;
  }
}

/**
 * True when the upsert would change nothing. An unresolved child counts as
 * unchanged, because the upsert keeps a child that was found before.
 */
function isStoredAlready(spawn: StoredSpawn, stored: StoredSpawn | undefined): boolean {
  return (
    stored !== undefined &&
    spawn.parentTurnIndex === stored.parentTurnIndex &&
    (spawn.childAgentSessionId === null ||
      spawn.childAgentSessionId === stored.childAgentSessionId) &&
    spawn.spawnType === stored.spawnType &&
    spawn.agentKind === stored.agentKind &&
    spawn.spawnedAt?.getTime() === stored.spawnedAt?.getTime()
  );
}

// ── Extraction helpers ─────────────────────────────────────────────────────────

/**
 * Re-exported for backward compatibility (this module's own test file and
 * external callers import `findAgentToolCall` from here). The actual
 * implementation lives in `agent-tool-call-shape.ts` (mt#2756 R1) — the
 * shared finder both this pipeline and the `subagent_spawn` backfill sweep
 * (spawn-link-writer.ts) use, so the two `tool_calls`-JSONB parsers can't
 * drift apart.
 */
export { findAgentToolCall };

/**
 * Extract agent_kind from an Agent tool call's input.
 *
 * Claude Code passes the subagent type (e.g. "general-purpose", "Explore", "refactorer")
 * as the `subagent_type` field in the Agent tool call's `input` object.
 */
export function extractAgentKind(agentCall: AgentToolCallBlock): string | null {
  const input = agentCall.input;
  if (!input || typeof input !== "object") return null;
  const subagentType = (input as Record<string, unknown>)["subagent_type"];
  if (typeof subagentType === "string" && subagentType.length > 0) return subagentType;
  return null;
}

/**
 * Extract spawn_type from an Agent tool call's input.
 *
 * Returns "background" when `run_in_background` is truthy in the input.
 * Defaults to "foreground" when absent or false.
 */
export function extractSpawnType(agentCall: AgentToolCallBlock): "foreground" | "background" {
  const input = agentCall.input;
  if (!input || typeof input !== "object") return "foreground";
  const runInBackground = (input as Record<string, unknown>)["run_in_background"];
  return runInBackground === true ? "background" : "foreground";
}

/**
 * Extract child_agent_session_id from the tool call's metadata when present.
 *
 * Reads the projected `child_agent_session_id` the turn extractor attaches from
 * the Agent call's RESULT (mt#3962). This is the only per-call child signal that
 * exists, so it is the only thing that can tell sibling spawns apart; the
 * cwd-time heuristic cannot, and refuses to try (mt#3702).
 *
 * It replaces a read of `input["session_id"]`, whose doc-comment claimed "some
 * harness versions include a `session_id` field in the Agent tool call's input."
 * That was false for every call in the corpus, not merely for some versions:
 * across all 2,583 Agent calls the input keys are `description` (2583), `prompt`
 * (2583), `subagent_type` (2354), `model` (1994), `run_in_background` (777) and
 * `isolation` (3) — `session_id` appears zero times. So this path could never
 * fire, and `linkedFromMetadata = 0` was by construction (measured 2026-08-12).
 */
export function extractChildSessionIdFromMetadata(agentCall: AgentToolCallBlock): string | null {
  const childId = (agentCall as Record<string, unknown>)[CHILD_AGENT_SESSION_ID_KEY];
  if (typeof childId === "string" && childId.length > 0) return childId;
  return null;
}

/**
 * AgentTranscriptIngestService
 *
 * Orchestration layer that wires a TranscriptSource adapter to the
 * `agent_transcripts` DB table.  Per-session ingest is incremental: only JSONL
 * lines behind the last captured one are ingested (see `transcript-line-capture.ts`).
 * Re-running over an unchanged JSONL is a no-op.
 *
 * ## Two ways to store new lines (mt#5974)
 *
 * With the end of a chat in memory (`ChatTails`), an ingest writes only the lines, the
 * last turns, and their spawns and tool calls; `stored-transcript.ts` appends the lines
 * to the stored transcript later. After a restart, the file scan checks the captured end
 * against the database so the same writer can resume. If the ending is uncertain, ingest
 * appends at once and goes through all turns of the chat.
 *
 * ## Credential scrubbing (mt#2763)
 *
 * Every raw line is passed through `scrubValueDeep` (see
 * `./credential-scrubber.ts`) BEFORE it reaches either durable-copy
 * destination this service writes to — `agent_transcripts.transcript` JSONB
 * and `agent_transcript_attachments.content`. This is the chosen enforcement
 * point: investigation (documented in `credential-scrubber.ts`'s header)
 * found that a Claude Code PostToolUse hook cannot rewrite/redact a tool
 * result before it is stored or displayed, so the scrub cannot happen at the
 * hook layer — it has to happen here, at ingest, the first point a raw line
 * is about to become a DB-backed durable copy. Per-turn extraction
 * (`turn-writer.ts`) re-reads the already-scrubbed stored transcript, so one
 * interception point covers every DB-backed read path. This does NOT scrub
 * the harness's own on-disk JSONL copy or the live model context — see
 * `credential-scrubber.ts`'s "What this does NOT cover" section.
 *
 * @see mt#1313 §Ingestion semantics
 * @see mt#1351 — this file
 * @see mt#1350 — TranscriptSource interface + ClaudeCodeTranscriptSource
 * @see mt#1324 — agent_transcripts schema
 * @see mt#2763 — credential scrubbing at this layer
 *
 * ## Inline agent-spawns extraction (mt#3109)
 *
 * `AgentSpawnsPipeline.runForSession(agentSessionId)` is called inline from
 * `ingestSession()` (step "4d", right after the `writeCwdMatchLink` step) instead
 * of via a registered `createIntervalSweeper` sweep. This is deliberate, not an
 * oversight: spawn extraction is inherently per-parent-transcript work, which is
 * exactly the grain `ingestSession()` already operates at, and the early return
 * for an idempotent no-op re-ingest (see step 2 below) already gives the call the
 * incremental behavior a bespoke watermark would otherwise need to provide — see
 * mt#3109's spec `## Amendment 2026-07-23` for the full rationale. The pipeline
 * dependency is injected via the constructor's optional `spawnsExtractor`
 * parameter (defaulting to a real `AgentSpawnsPipeline`) so none of the four
 * production call sites that construct this service need to change.
 */

import { isDeepStrictEqual } from "node:util";

import { and, eq, ne, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import { agentTranscriptsTable } from "../storage/schemas/agent-transcripts-schema";
import { agentTranscriptAttachmentsTable } from "../storage/schemas/agent-transcript-attachments-schema";
import { type NewTranscriptLineRecord } from "../storage/schemas/transcript-lines-schema";
import {
  endsWith,
  loadCapturedEnds,
  readCapturedOrdinalHighWater,
  writeCapturedLines,
  type CapturedEnd,
} from "./transcript-line-capture";
import { log } from "@minsky/shared/logger";
import { safeTruncate } from "@minsky/shared/safe-truncate";
import { getLoggableErrorSummary } from "../errors/index";
import {
  classifyConnectionFailure,
  databaseConditionSqlStateClass,
  sqlStateClass,
  type ConnectionFailureKind,
} from "../persistence/connection-failure";
import type { DiscoveredSession, RawTurnLine, TranscriptSource } from "./transcript-source";
import { CODEX_HARNESS, ConversationHarnessConflict, isSidecarLineType } from "./transcript-source";
import { type AttachmentRow, buildAttachmentRow } from "./attachment-row-builder";
import { classifyWriteOutcome, writeStoredTurnsForIngest, writeTailTurns } from "./turn-writer";
import {
  appendAllWaitingLines,
  appendWaitingLines,
  appendWaitingLinesLocked,
  lockChat,
  referencesForAppend,
  timesWithoutAppend,
} from "./stored-transcript";
import { CapturedSuffix, type ChatTails, type FileReading, type KeptChat } from "./chat-tails";
import { FilePositionLostError, type FilePosition } from "./jsonl-lines";
import { extractTailTurns } from "./turn-tail";
import { belongsInTranscript } from "./queued-message";
import { findWorkerLaunch } from "./worker-launch";
import { writeCwdMatchLink } from "./session-link-writer";
import { WriterDivergenceScanner } from "./writer-divergence";
import { AgentSpawnsPipeline } from "./agent-spawns-pipeline";
import type { SpawnsPipelineRunResult } from "./agent-spawns-pipeline";
import {
  ToolCallProjectionPipeline,
  type ToolCallProjectionRunResult,
} from "./tool-call-projection-pipeline";
import { scrubValueDeep, type RedactionHit } from "./credential-scrubber";
import { sanitizeForPostgres, sanitizeForPostgresDeep } from "../storage/postgres-text-safety";
import type { ConversationId } from "../ids";
import { recordCredentialScrub, realCredentialScrubLogDeps } from "./credential-scrub-log";
import { sharedCwdProjectCache, type CwdProjectCache } from "../project/cwd-project-cache";
import { SYNTHETIC_MODEL_SENTINEL } from "../ai/dispatch-models";

/**
 * Consecutive failed ingest attempts before a session is quarantined (mt#3278).
 *
 * Grounded in the sweep's own cadence rather than a round number: the backstop
 * runs every 30 minutes, so three consecutive failures is roughly 1.5 hours —
 * long enough that a transient DB blip or a brief outage resolves on its own
 * without burning the budget, short enough that a genuinely permanent failure
 * stops re-serializing multi-megabyte payloads well inside a day. A single
 * success resets the counter, so the threshold only ever measures an
 * uninterrupted run of failures.
 */
export const INGEST_QUARANTINE_THRESHOLD = 3;

/**
 * Consecutive INFRASTRUCTURE failures after which `ingestAll` abandons the pass
 * (mt#4480).
 *
 * A sweep pass holds one database handle across every discovered session. When
 * that handle dies mid-pass — the cockpit's own pool recycler tearing it down
 * is the measured cause — every remaining session fails its first query in
 * microseconds, and the pass runs to completion reporting
 * `sessionsProcessed: 1502, sessionsErrored: 1502, totalIngested: 0`. Five such
 * passes ran back to back on 2026-08-24 before this existed. The waste is not
 * the point; the point is that a pass shaped like that is indistinguishable
 * from a healthy one in every counter a caller reads.
 *
 * Why an infrastructure-CLASSIFIED count rather than a plain failure count: a
 * single session cannot cause a `CONNECTION_ENDED`. The classification is what
 * makes a low threshold sound — these errors are properties of the connection,
 * so consecutive ones are evidence about the connection and never about the
 * sessions they happened to land on. `classifyConnectionFailure` returns
 * `"unknown"` rather than guessing, and `"unknown"` deliberately does NOT count
 * here, so an unrecognized per-session error can never trip this.
 *
 * Ten, not three: three is the QUARANTINE threshold, where the cost of being
 * wrong is a conversation permanently given up on. Here a wrong abort costs one
 * skipped pass on a 30-minute cadence, and the next pass re-collects everything
 * — so the threshold is set for headroom over a brief flap rather than for
 * caution. Against a 1,502-session pass it still salvages 99.3% of the work.
 */
export const INGEST_ABORT_AFTER_CONSECUTIVE_INFRA_FAILURES = 10;

/**
 * True when an error is about the CONNECTION rather than about the session.
 *
 * `"unknown"` is excluded on purpose. `connection-failure.ts` documents it as
 * "no information, never a synonym for transient", and treating it as
 * infrastructure here would let an ordinary unrecognized per-session error
 * abort a pass that should have continued.
 */
function isInfrastructureFailure(err: unknown): ConnectionFailureKind | null {
  const { kind } = classifyConnectionFailure(err);
  return kind === "unknown" ? null : kind;
}

/**
 * Cap on the stored `ingest_last_error` text. The whole point of the column is
 * a human-readable diagnosis; a Postgres error carrying a megabyte-scale
 * parameter dump (the mt#2903 log-bloat shape) is not more diagnostic for being
 * complete, and storing it would reproduce the bloat in the database.
 */
const INGEST_ERROR_TEXT_LIMIT = 2000;

/**
 * `harness` is NOT NULL, but a placeholder row created purely to record a
 * failure may have no harness known yet — the failure can precede any
 * successful read of the session. This sentinel is only ever written on that
 * insert path; the real value lands on the first successful upsert, which sets
 * `harness` on insert.
 */
const UNKNOWN_HARNESS = "unknown";

/** A supplied rollout may have arrived since the high-water read. Check after
 * acquiring the lock so the query sees the preceding writer's commit. */
async function lockFileChat(tx: PostgresJsDatabase, id: ConversationId) {
  await lockChat(tx, id);
  await checkFileOwner(tx, id);
}

async function checkFileOwner(db: PostgresJsDatabase, id: ConversationId) {
  const [owner] = await db
    .select({ harness: agentTranscriptsTable.harness })
    .from(agentTranscriptsTable)
    .where(eq(agentTranscriptsTable.agentSessionId, id))
    .limit(1);
  if (owner?.harness === CODEX_HARNESS) throw new ConversationHarnessConflict();
}

/**
 * The mt#3342 fill-if-null SET entries for the ingest upsert's
 * `onConflictDoUpdate`.
 *
 * EXPORTED so the integration test can exercise THIS fragment rather than a
 * hand-copied duplicate of it. That distinction is the whole point: a test that
 * re-types the SQL asserts only that the test's own SQL works, and would stay
 * green while the production statement regressed. The reviewer's finding on
 * PR #2412 was exactly this — the SQL change was unguarded by CI.
 *
 * `harness` needs NULLIF rather than a bare COALESCE: the column is NOT NULL,
 * so `recordIngestFailure`'s placeholder row cannot use NULL as its "no value
 * yet" marker and writes the string `'unknown'` instead. COALESCE would see a
 * non-null value and preserve the placeholder forever.
 *
 * Fill-if-null, NOT overwrite-always: an incremental ingest's
 * `extractStartedAt` only sees lines since the high-water-mark, so its
 * `startedAt` is LATER than the true session start and must never win over a
 * stored value.
 */
export function fillIfNullMetadataSet() {
  return {
    harness: sql`COALESCE(NULLIF(${agentTranscriptsTable.harness}, ${UNKNOWN_HARNESS}), EXCLUDED.harness)`,
    startedAt: sql`COALESCE(${agentTranscriptsTable.startedAt}, EXCLUDED.started_at)`,
    cwd: sql`COALESCE(${agentTranscriptsTable.cwd}, EXCLUDED.cwd)`,
    projectDir: sql`COALESCE(${agentTranscriptsTable.projectDir}, EXCLUDED.project_dir)`,
  };
}

/**
 * Pull the actual Postgres failure fields off a driver error (mt#3342).
 *
 * Drizzle wraps a failed statement in an Error whose `message` is
 * `"Failed query: <the entire SQL> params: <every bound value>"` — for this
 * upsert that is the whole transcript batch, tens of KB, and it does NOT
 * include the reason Postgres rejected it. `getLoggableErrorSummary` walks the
 * cause chain, but the chain terminates at Drizzle's own message, so the
 * SQLSTATE never reached the log OR `ingest_last_error`. 57 corrupted rows
 * existed with no recoverable explanation of what the original write error was.
 *
 * postgres.js attaches the PG error fields directly to the thrown object;
 * depending on the wrapping they may sit on the error or on its `cause`. Both
 * are checked. Returns `undefined` when nothing PG-shaped is found, so callers
 * can omit the field entirely rather than logging a bag of nulls.
 */
export function describeDriverError(
  err: unknown
):
  | { code?: string; detail?: string; constraint?: string; table?: string; routine?: string }
  | undefined {
  const candidates: unknown[] = [err];
  if (err !== null && typeof err === "object" && "cause" in err) {
    candidates.push((err as { cause: unknown }).cause);
  }
  for (const candidate of candidates) {
    if (candidate === null || typeof candidate !== "object") continue;
    const c = candidate as Record<string, unknown>;
    const pick = (key: string): string | undefined =>
      typeof c[key] === "string" && (c[key] as string).length > 0 ? (c[key] as string) : undefined;
    const code = pick("code");
    const detail = pick("detail");
    const constraint = pick("constraint");
    const table = pick("table");
    const routine = pick("routine");
    if (code || detail || constraint || table || routine) {
      return { code, detail, constraint, table, routine };
    }
  }
  return undefined;
}

/**
 * Narrow seam for the per-session spawn-extraction call `ingestSession` makes
 * inline (mt#3109). Deliberately narrower than `AgentSpawnsPipeline` itself —
 * a test double only needs to implement this one method, without modeling the
 * pipeline's full drizzle select+innerJoin+insert+onConflictDoUpdate query
 * surface across three tables, which the ingest-service test suite's
 * hand-rolled fake DB does not support.
 */
export interface SpawnsExtractor {
  runForSession(agentSessionId: string, fromTurn?: number): Promise<SpawnsPipelineRunResult>;
}

/**
 * Narrow seam for the per-session tool-call projection call `ingestSession`
 * makes inline (mt#3329) — same rationale as `SpawnsExtractor` above: a test
 * double only needs this one method, not `ToolCallProjectionPipeline`'s full
 * drizzle select+insert+onConflictDoUpdate query surface.
 */
export interface ToolCallProjector {
  runForSession(agentSessionId: string, fromTurn?: number): Promise<ToolCallProjectionRunResult>;
}

/** Hold the same lock as a standalone rebuild from the first turn read
 * through the last projection write. Use the transaction's connection so a
 * single-connection pool can make progress. File ingestion has already
 * committed its turns and can retry a failed projection independently. */
function fileProjector(db: PostgresJsDatabase): ToolCallProjector {
  return {
    runForSession: (id, fromTurn) =>
      db.transaction(async (tx) => {
        await lockChat(tx, id);
        const result = await new ToolCallProjectionPipeline(tx).runForSession(id, fromTurn);
        if (result.turnsErrored || result.orphanDeleteFailed) {
          throw new Error("some tool calls could not be stored", { cause: result.firstError });
        }
        return result;
      }),
  };
}

/**
 * Resolve a project uuid for a transcript from its recovered `cwd`, using the
 * same slug resolver the CLI/stdio MCP supplier uses for tasks/sessions/memories/
 * asks (ADR-021, mt#2416). Returns null (never throws) when `cwd` is absent, the
 * identity can't be resolved (e.g. no git remote), or no matching `projects` row
 * exists — mirroring the "unidentified -> ALL_PROJECTS" fail-open posture, since
 * ingestion must never block on project resolution (mt#2417, Phase 1.4). The
 * answer is remembered per folder (mt#5954): see `project/cwd-project-cache.ts`.
 */
export async function resolveIngestProjectId(
  cwd: string | null | undefined,
  db: PostgresJsDatabase,
  projects: CwdProjectCache = sharedCwdProjectCache
): Promise<string | null> {
  if (!cwd) return null;
  try {
    return await projects.projectIdFor(cwd, db, "transcripts.ingest");
  } catch (err) {
    log.debug("[transcripts] Project id resolution failed for ingest; leaving unscoped", {
      cwd,
      error: getLoggableErrorSummary(err),
    });
    return null;
  }
}

/**
 * Stands in `ingest_last_error` from the moment on at which lines are stored until the turns,
 * spawns and tool calls that belong to them are too (mt#6018). A later ingest that finds an
 * error there writes those of the whole chat again, also when no line is new. So neither a
 * lost connection nor a stopped process leaves a chat without them.
 */
const UNFINISHED = "the turns of this chat are not written yet";

/**
 * The divergence last warned about, by chat: once per change in a process, not per ingest.
 * By database handle, which the Cockpit keeps across the service it builds for every ingest.
 */
const warnedDivergence = new WeakMap<PostgresJsDatabase, Map<string, string>>();

/** How many of the divergent line ids the warning names. */
const DIVERGENCE_SAMPLE_SIZE = 3;

/**
 * Failed attempts in a row to write a chat's turns, spawns and tool calls, by database handle
 * and chat. In memory, and not in `ingest_failure_count`: that column belongs to quarantine,
 * which stops storing a chat's lines. A new process tries three times again.
 */
const failedAttempts = new WeakMap<PostgresJsDatabase, Map<string, number>>();

/** SQLSTATE classes that are about the written values: cardinality, data, constraint, size. */
const CONTENT_SQLSTATE_CLASSES = new Set(["21", "22", "23", "54"]);

/**
 * True only when the failure is certainly not the database's: it refused the values
 * themselves. Anything else, also an unknown cause, is not held against the chat.
 */
function failedOnContent(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth++) {
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === "string") {
      return CONTENT_SQLSTATE_CLASSES.has(sqlStateClass(code) ?? "");
    }
    current = cause;
  }
  return false;
}

/** The stored transcript with those inserted lines whose `uuid` it does not hold yet. */
const appendNewByUuid = sql`COALESCE(${agentTranscriptsTable.transcript}, '[]'::jsonb) || (
  SELECT COALESCE(jsonb_agg(new_elem ORDER BY ord), '[]'::jsonb)
  FROM jsonb_array_elements(EXCLUDED.transcript) WITH ORDINALITY AS t(new_elem, ord)
  WHERE (new_elem->>'uuid') IS NULL
    OR NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(COALESCE(${agentTranscriptsTable.transcript}, '[]'::jsonb)) AS existing_elem
      WHERE existing_elem->>'uuid' = new_elem->>'uuid'
    )
)`;

const NEEDS_WHOLE_CHAT: IngestSessionResult = { ingested: 0, needsWholeChat: true };

/** What one ingest found new in a chat's file. */
interface NewLines {
  row: typeof agentTranscriptsTable.$inferInsert;
  /** What to change in a row that exists, apart from the transcript and its times. */
  rowUpdate: PgUpdateSetSource<typeof agentTranscriptsTable>;
  /** The lines that the stored transcript holds, in file order. */
  turnLines: RawTurnLine[];
  /** All lines, including those of types that nothing else stores. */
  captured: NewTranscriptLineRecord[];
  attachments: AttachmentRow[];
  latest: Date | null;
  reading: FileReading | undefined;
}

async function writeAttachments(tx: PostgresJsDatabase, rows: AttachmentRow[]): Promise<void> {
  if (rows.length === 0) return;
  await tx.insert(agentTranscriptAttachmentsTable).values(rows).onConflictDoNothing();
}

export class AgentTranscriptIngestService {
  constructor(
    private readonly db: PostgresJsDatabase,
    private readonly source: TranscriptSource,
    /**
     * Spawn-extraction dependency (mt#3109), defaulting to a real
     * `AgentSpawnsPipeline` bound to `db`. Override only from tests — see this
     * class's docblock's "Inline agent-spawns extraction" section.
     */
    private readonly spawnsExtractor: SpawnsExtractor = new AgentSpawnsPipeline(db),
    /**
     * Tool-call projection dependency (mt#3329), defaulting to a real
     * `ToolCallProjectionPipeline` bound to `db`. Override only from tests —
     * mirrors `spawnsExtractor` immediately above.
     */
    private readonly toolCallProjector: ToolCallProjector = fileProjector(db),
    /**
     * Injectable warn sink (mt#3628), defaulting to the real shared logger's
     * `warn`. Exists so tests can observe an emission (the missing-genuine-model,
     * writer-divergence and key-collision warnings) via a plain injected function
     * instead of `spyOn(log)`.
     */
    private readonly logWarn: (message: string, meta?: Record<string, unknown>) => void = log.warn,
    /**
     * The ends of the chats that this process has stored (mt#5974). With them, a new line
     * is stored without touching the whole chat, and it waits to be appended to the stored
     * transcript: the caller of `ingestSession` then has to call `appendWaitingLines`.
     * Without them, every ingest goes through the whole chat.
     */
    private readonly tails?: ChatTails
  ) {}

  /**
   * Ingest a single session identified by its agent session ID.
   *
   * Returns a typed result so the caller can distinguish success from a caught
   * failure. Three paths — HWM read, stream, upsert — ABORT immediately on
   * failure (mt#2789: HWM-read failure moved from "swallow and proceed" to
   * "abort" so it can no longer append a whole-file re-collect onto a stored
   * transcript, see the comment at the HWM read site). Two further paths —
   * turn-row materialization, attachment insert — are best-effort: they log
   * and continue, surfacing their error on an otherwise-successful return.
   * Either way, a non-undefined `error` means `ingestAll` counts the session
   * in `sessionsErrored` honestly (mt#1444).
   *
   * @param session - The discovered session metadata (from discoverSessions() or a direct lookup).
   * @param opts.sessionEnded - mt#3131 (D2): true ONLY when this ingest call
   *   corresponds to genuine positive evidence the session has terminated —
   *   the harness's own SessionEnd lifecycle event, not a routine incremental
   *   poll/sweep. Every other caller (the boot sweep, the filesystem watcher,
   *   the cadence sweep, a manual `--all`/`--conversationId` ingest) MUST omit
   *   this or pass `false`. See `endedAt` derivation below for why.
   * @param opts.onlyNewLines - Write nothing when this takes going through the whole chat, and
   *   say so with `needsWholeChat` (mt#6018). A caller that bounds how many whole chats are in
   *   memory then calls again without it.
   * @returns `{ ingested: number; error?: Error }` — `ingested` is the number of new
   *   lines written (0 on idempotent re-run or on an abort path); `error` is set
   *   when any of the five internal paths above hit a failure.
   */
  async ingestSession(
    session: DiscoveredSession,
    opts?: { sessionEnded?: boolean; onlyNewLines?: boolean }
  ): Promise<IngestSessionResult> {
    const sessionEnded = opts?.sessionEnded ?? false;
    const { agentSessionId, harness, jsonlPath, mtime } = session;

    // ── 1. Read the current high-water-mark (and quarantine state) ───────────
    let highWaterMark: Date | null = null;
    let capturedOrdinalHighWater: number;
    let hadOwner: boolean;
    // The lines are stored, but their turns may not be. See `UNFINISHED`.
    let isUnfinished = false;
    // An error stands on the row. `isUnfinished` is false all the same once this process has
    // tried often enough (`failedAttempts`): then nothing is redone without new lines.
    let hasError = false;
    try {
      const rows = await this.db
        .select({
          harness: agentTranscriptsTable.harness,
          lastIngestedJsonlTimestamp: agentTranscriptsTable.lastIngestedJsonlTimestamp,
          ingestQuarantinedAt: agentTranscriptsTable.ingestQuarantinedAt,
          ingestLastError: agentTranscriptsTable.ingestLastError,
        })
        .from(agentTranscriptsTable)
        .where(eq(agentTranscriptsTable.agentSessionId, agentSessionId))
        .limit(1);

      hadOwner = rows.length > 0;
      if (rows[0]?.harness === CODEX_HARNESS || harness === CODEX_HARNESS) {
        return { ingested: 0, error: new ConversationHarnessConflict() };
      }

      // mt#3278: a quarantined session has failed to ingest
      // INGEST_QUARANTINE_THRESHOLD times running. Retrying it costs a
      // multi-megabyte serialize plus a doomed DB round-trip on every sweep,
      // forever, and produces no new information — the same content fails the
      // same way. Skip it, and report it as quarantined rather than errored so
      // the sweep can distinguish "keeps failing, still trying" from "given up
      // on, needs a human". A successful ingest clears the flag, so fixing the
      // underlying cause (e.g. shipping a sanitizer) un-quarantines on the
      // first pass that gets through.
      if (rows[0]?.ingestQuarantinedAt) {
        log.debug(`Skipping quarantined session ${agentSessionId}`, {
          quarantinedAt: rows[0].ingestQuarantinedAt.toISOString(),
        });
        return { ingested: 0, quarantined: true };
      }

      highWaterMark = rows[0]?.lastIngestedJsonlTimestamp ?? null;
      hasError = typeof rows[0]?.ingestLastError === "string";
      isUnfinished =
        hasError &&
        (failedAttempts.get(this.db)?.get(agentSessionId) ?? 0) < INGEST_QUARANTINE_THRESHOLD;
      capturedOrdinalHighWater = await readCapturedOrdinalHighWater(this.db, agentSessionId);
    } catch (err) {
      const hwmReadError = err instanceof Error ? err : new Error(String(err));
      log.warn(`Failed to read high-water-mark for session ${agentSessionId}`, {
        error: getLoggableErrorSummary(err),
      });
      // mt#2789: abort this session's ingest rather than proceeding with
      // highWaterMark=null. Proceeding used to mean "treat as no prior
      // ingest" — re-collecting and re-appending the ENTIRE transcript onto
      // whatever is already stored. That was one of the two concrete
      // duplication mechanisms found in the mt#2789 diagnosis (the other
      // being the plain concurrent-actor race, which the uuid-dedup UPDATE
      // below now closes). We picked abort over "proceed, uuid-dedup makes
      // it safe" for two reasons even though the dedup WOULD in fact make a
      // full re-collect safe: (a) it avoids the O(whole-transcript) resend
      // and the O(new*existing) dedup-subquery cost on every transient HWM
      // read failure, and (b) it keeps the failure legible — the sweep
      // already counts `result.error` (mt#1444) and will retry this session
      // on the next pass once the read succeeds, so nothing is lost by not
      // pushing through on a degraded read.
      return { ingested: 0, error: hwmReadError };
    }

    // ── 2. Stream new lines ──────────────────────────────────────────────────
    // Source yields all retained types (user/assistant/attachment/system per
    // `RETAINED_TYPES` in claude-code-transcript-source). The ingest routes
    // them to two destinations:
    //   - user/assistant turn content, and the messages the principal typed while the
    //     chat worked (mt#5947, `belongsInTranscript`) → `agent_transcripts.transcript` jsonb
    //     (backwards-compat for existing turn-extractor / FTS / summary etc.)
    //   - attachment/system side material → `agent_transcript_attachments`
    //     (mt#2022 — new sibling table for context-inspector use case)
    //
    // `lineIndex` increments on every retained line yielded — including those
    // filtered out by the HWM gate — so the counter is stable across re-ingest
    // for an append-only JSONL file. Attachments use it as part of their PK.
    const newLines: RawTurnLine[] = [];
    // mt#3656: accumulates the `last-prompt` leaves and `parentUuid` edges from
    // the raw pass below, so a two-writer fork is detected where the raw bytes
    // are read — the only place the signal exists.
    const kept = this.tails?.take(agentSessionId, capturedOrdinalHighWater) ?? null;
    if (opts?.onlyNewLines && (!kept || hasError)) return NEEDS_WHOLE_CHAT;
    const suffix =
      this.tails && !kept && !hasError && capturedOrdinalHighWater >= 0
        ? new CapturedSuffix(capturedOrdinalHighWater)
        : null;
    const reading = kept?.reading;
    const divergenceScanner = reading ? reading.scanner : new WriterDivergenceScanner();
    const newAttachmentRows: AttachmentRow[] = [];
    let latestTs: Date | null = null;
    let lineIndex = reading?.lineIndex ?? -1;
    // mt#2763: credential-shaped strings redacted out of raw lines this
    // call, aggregated across the whole stream and logged once below (the
    // counted signal — see credential-scrub-log.ts).
    const allRedactions: RedactionHit[] = [];
    // mt#3278: counts of Postgres-unrepresentable codepoints replaced across
    // this batch, logged once below rather than per line.
    let unsafeCodepointsReplaced = 0;
    let sanitizeKeyCollisions = 0;
    // mt#4573: full-fidelity capture into `transcript_lines`. This is a further
    // destination alongside the two below, and it is deliberately upstream of
    // every gate in the loop — the retention filter and the sidecar check drop
    // lines that the reconstruction path needs. `rawOrdinal` counts EVERY parsed line, so it
    // is a different counter from `lineIndex` (which counts only retained
    // non-sidecar lines and must keep its exact meaning — it is half of the
    // attachments primary key).
    const newCaptureRows: NewTranscriptLineRecord[] = [];
    let rawOrdinal = reading?.rawOrdinal ?? -1;
    let fileWasCut = false;
    let end: FilePosition | undefined;

    try {
      // mt#3288: pass the path this session was discovered at. Without it a
      // discovery-backed source re-scans every transcript in the corpus to
      // resolve the id, which made `ingestAll` quadratic.
      const { source } = this;
      const lines = (async function* () {
        end = yield* source.readSessionRaw(agentSessionId, jsonlPath, reading?.position);
      })();
      for await (const line of lines) {
        rawOrdinal++;

        // mt#4573: every destination below takes the line from `storable()`, never
        // `line` itself. Both transforms are mandatory before any Postgres write —
        // mt#2763 for credentials, mt#3278 for U+0000, which `jsonb` cannot represent
        // and which permanently freezes a session's ingest if it reaches the insert
        // (mem#750). They run once per line, and only for a line that is stored now
        // (mt#5909): on a re-read nearly every line is stored already, and copying
        // those again was most of the work and the garbage of every sweep.
        let safeLine: RawTurnLine | undefined;
        const storable = (): RawTurnLine => {
          if (safeLine === undefined) {
            const { value: scrubbedLine, redactions } = scrubValueDeep(line);
            const { value, replaced, keyCollisions } = sanitizeForPostgresDeep(scrubbedLine);
            if (redactions.length > 0) allRedactions.push(...redactions);
            unsafeCodepointsReplaced += replaced;
            sanitizeKeyCollisions += keyCollisions;
            safeLine = value;
          }
          return safeLine;
        };

        // mt#4573: capture EVERY line, upstream of every filter below. The
        // ordinal high-water makes this incremental over an append-only file;
        // the PK is the backstop against a concurrent writer.
        const isBehindCaptured = rawOrdinal > capturedOrdinalHighWater;
        suffix?.observe(rawOrdinal, line, divergenceScanner.hasSeen(line.uuid));
        if (isBehindCaptured) {
          newCaptureRows.push({
            agentSessionId,
            lineOrdinal: rawOrdinal,
            line: storable() as Record<string, unknown>,
            lineType: typeof line.type === "string" ? line.type : "",
          });
        }

        // mt#4573: this restores exactly the filter `readSession` used to apply
        // upstream, so everything below sees the same population it always has.
        // The switch to `readSessionRaw` widens what CAPTURE sees, and nothing
        // else — in particular the divergence scanner's input is unchanged.
        if (!this.source.isRetainedLine(line)) continue;

        // mt#3656: feed EVERY line to the divergence scanner before any gate
        // below can drop it. This must precede the timestamp check: a
        // `last-prompt` row — the only writer-identity trace the format offers
        // — carries no `timestamp` at all, so `if (!tsStr) continue` discards
        // it, and it is retained by neither the transcript jsonb nor the
        // attachments table. The verdict is a whole-file property, so the
        // scanner also wants the lines the high-water-mark gate skips.
        const isRepeated = divergenceScanner.hasSeen(line.uuid);
        divergenceScanner.observe(line);

        // mt#3836: a sidecar row is yielded for the scanner's benefit only —
        // it is never stored, and it must NOT consume a `lineIndex`.
        //
        // `lineIndex` is not a loop counter: it is half of
        // `agent_transcript_attachments`' primary key
        // (`primaryKey({ columns: [agentSessionId, lineIndex] })`). Counting a
        // newly-retained type here would renumber every attachment after the
        // first sidecar row in every transcript already ingested, changing
        // their keys and duplicating rows on re-ingest. So the `continue`
        // deliberately sits ABOVE the increment, and
        // `scripts/backfill-agent-transcript-attachments.ts` — the other
        // writer of that key — applies the identical rule.
        if (isSidecarLineType(line)) continue;

        lineIndex++;

        // Claude Code has written blocks of old lines into a file a second time, 671 lines in
        // 6 of 2,753 files (2026-12-22). The first one counts. `transcript_lines` keeps both.
        if (isRepeated) continue;

        const tsStr = this.source.getJsonlTimestamp(line);
        if (!tsStr) continue;

        const tsDate = new Date(tsStr);
        if (isNaN(tsDate.getTime())) continue;

        // Incremental gate: skip lines already ingested. The place in the file decides
        // (mt#5974). Results of parallel calls are written out of order, and going by time
        // dropped every line that is not later than the last one.
        //
        // The time still decides where the place says nothing: in a chat without captured
        // lines, and in a file that was cut and written on, where new lines stand at places
        // that are taken.
        const placeDecides = isBehindCaptured && capturedOrdinalHighWater >= 0;
        if (!placeDecides && highWaterMark !== null && tsDate <= highWaterMark) continue;
        if (!isBehindCaptured) fileWasCut = true;

        const lineType = typeof line.type === "string" ? line.type : "";
        if (lineType === "user" || lineType === "assistant") {
          // agent_transcripts.transcript JSONB.
          newLines.push(storable());
        } else if (lineType === "attachment" || lineType === "system") {
          // agent_transcript_attachments.content, captured verbatim by
          // buildAttachmentRow (attachment-row-builder.ts).
          const row = buildAttachmentRow(agentSessionId, lineIndex, storable(), tsDate);
          if (row !== null) newAttachmentRows.push(row);
          // A message the principal typed while the chat worked is part of a turn as
          // well (mt#5947), so it also goes where the turns are read from.
          if (belongsInTranscript(storable())) newLines.push(storable());
        }

        if (latestTs === null || tsDate > latestTs) {
          latestTs = tsDate;
        }
      }
      // An empty file reaches neither locked writer. Only an initially unowned
      // id can have been claimed by Codex while the source was being read.
      if (!hadOwner && newCaptureRows.length === 0) await checkFileOwner(this.db, agentSessionId);
    } catch (err) {
      // Nothing is kept of the chat now, so this reads the whole file.
      if (err instanceof FilePositionLostError) {
        return opts?.onlyNewLines ? NEEDS_WHOLE_CHAT : this.ingestSession(session, opts);
      }
      log.warn(`Failed to stream lines for session ${agentSessionId}`, {
        error: getLoggableErrorSummary(err),
      });
      // Return 0 — don't partially-commit a broken read.
      // Surface the error so the sweep can count it (mt#1444).
      return { ingested: 0, error: err instanceof Error ? err : new Error(String(err)) };
    }

    // mt#2763: emit the counted signal before the "no new lines" idempotent
    // return below, so a redaction is logged even in the edge case where the
    // ONLY retained line that scrubbed was an attachment/system line whose
    // (already-scrubbed) content buildAttachmentRow then rejected as
    // malformed (returns null) — the redaction still happened even though
    // nothing ended up persisted for that line. NOTE: a line that is stored
    // already is never scrubbed again (see `storable` in the loop above), so
    // allRedactions only ever contains hits from lines new to this batch.
    // Best-effort logging; see credential-scrub-log.ts's own error-swallowing
    // posture.
    if (allRedactions.length > 0) {
      recordCredentialScrub(agentSessionId, allRedactions, realCredentialScrubLogDeps);
    }

    // mt#3278: the sanitization is lossy, so say so once per batch rather than
    // silently. Rare in practice (7 of 982 local conversations carried one), and
    // when it does fire it is the difference between this transcript ingesting
    // and it being frozen forever.
    if (unsafeCodepointsReplaced > 0) {
      log.info(
        `Replaced ${unsafeCodepointsReplaced} Postgres-unrepresentable codepoint(s) for session ${agentSessionId}`,
        { agentSessionId, replaced: unsafeCodepointsReplaced }
      );
    }

    // A key collision means a value was dropped, not merely rewritten — a
    // strictly worse outcome than the substitution above, so it gets its own
    // line at `warn`. Expected to be permanently zero (PR #2373 R1).
    if (sanitizeKeyCollisions > 0) {
      this.logWarn(
        `Sanitization collapsed ${sanitizeKeyCollisions} duplicate object key(s) for session ${agentSessionId}, dropping the later value`,
        { agentSessionId, keyCollisions: sanitizeKeyCollisions }
      );
    }

    // mt#3656: resolve the writer-divergence verdict over the WHOLE file the
    // scan just walked. Computed HERE, above the no-new-lines early return,
    // because the verdict is a property of the file rather than of this batch:
    // a conversation ingested before this detector shipped never receives new
    // lines again, so a verdict computed below the return would be discarded
    // for the entire existing corpus (PR #2656 R1).
    //
    // Logged at WARN when it fires because a fork means a branch is being
    // silently orphaned — the failure mode has no other error surface anywhere
    // in the system, which is the whole reason this exists.
    const divergenceVerdict = divergenceScanner.verdict();
    const { divergentTips } = divergenceVerdict;
    const verdictKey = [...divergentTips].sort().join();
    const warned = warnedDivergence.get(this.db) ?? new Map<string, string>();
    warnedDivergence.set(this.db, warned);
    if (divergentTips.length > 0 && warned.get(agentSessionId) !== verdictKey) {
      warned.set(agentSessionId, verdictKey);
      this.logWarn(
        `[transcripts] Writer divergence in session ${agentSessionId}: ${divergentTips.length} last-prompt records name leaves on different branches — two writers each held the tip`,
        { agentSessionId, sampleTips: divergentTips.slice(0, DIVERGENCE_SAMPLE_SIZE) }
      );
    }
    if (divergenceVerdict.unresolvedLeaves.length > 0) {
      // Not a divergence claim — the opposite. These leaves could not be placed
      // in the tree, so the verdict is silent about them rather than guessing.
      log.debug(
        `[transcripts] ${divergenceVerdict.unresolvedLeaves.length} unplaceable last-prompt leaf/leaves for session ${agentSessionId}`,
        { agentSessionId }
      );
    }

    const nextReading = end && { position: end, rawOrdinal, lineIndex, scanner: divergenceScanner };

    // mt#4573 (PR #3346 R1, BLOCKING): capture rows join the early-return
    // condition, so a batch carrying ONLY un-timestamped lines falls through to
    // the main path instead of returning here.
    //
    // The reviewer was right that the previous shape lost them permanently. A
    // brand-new conversation's first lines can be `bridge-session` / `mode` /
    // `permission-mode` — all un-timestamped — so both timestamped paths are
    // empty and there is no parent row yet. Guarding the capture write on
    // `parentRowExists`, as this branch used to, therefore skipped it; and
    // because the ordinal high-water only advances when rows land, every later
    // sweep rebuilt the same batch and re-reached the same guard. The old
    // comment claimed "the next sweep loses nothing", which assumed a parent
    // row that only a timestamped line can create.
    //
    // Falling through fixes it: the upsert creates the parent row. Steady state
    // is unaffected — a fully-captured session has no new capture rows, so it
    // still returns here and writes nothing.
    const hasNewLines = newLines.length + newAttachmentRows.length + newCaptureRows.length > 0;
    if (!hasNewLines && !isUnfinished) {
      // The transcript upsert below is skipped, so the verdict has to be
      // written on its own here or it is lost for every already-ingested
      // conversation. Conditional in SQL rather than unconditional: the WHERE
      // clause makes a steady-state sweep write NOTHING, so this does not
      // reintroduce the per-tick write amplification the early return exists
      // to avoid.
      //
      // The other early returns between the scan and the upsert (attachment
      // write failure, upsert failure) deliberately do NOT write the verdict.
      // They differ in kind: those abort a FAILED ingest that will be retried,
      // and the scan is re-run from scratch on every pass, so the verdict is
      // re-derived rather than lost. This path is the only one where "the next
      // pass" never comes.
      await this.persistDivergenceVerdict(agentSessionId, divergenceVerdict.divergentTips);
      if (kept) this.tails?.put(agentSessionId, { ...kept, reading: nextReading });

      log.debug(
        `No new lines for session ${agentSessionId} (high-water-mark: ${highWaterMark?.toISOString() ?? "none"})`
      );
      // Idempotent re-run. (mt#2789: a HWM-read failure aborts above, before
      // this point is reached, so there is no swallowed HWM error to surface
      // here anymore.)
      return { ingested: 0, error: undefined };
    }

    // ── 3. Derive metadata from the source's DiscoveredSession ───────────────
    const startedAt = extractStartedAt(newLines, this.source);
    // mt#3131 (D2): `endedAt` asserts TERMINATION, not "last observed". Every
    // ingest call used to set it to `latestTs ?? mtime` unconditionally — since
    // ingest runs on every incremental poll/sweep for a conversation, this made
    // `endedAt` advance on every call, including for a conversation that is
    // still actively running. A consumer reading `endedAt` non-null had no way
    // to tell "this finished" from "this is the last line we happened to see."
    // Only set it when THIS call carries positive termination evidence
    // (`opts.sessionEnded`, wired from the harness's own SessionEnd hook —
    // see transcripts.ts's `ended` param and
    // .minsky/hooks/transcript-ingest-on-session-end.ts). Routine polls never
    // touch it (see the onConflictDoUpdate SET clause below); `lastIngestedJsonlTimestamp`
    // already carries the "last observed" signal for every caller (exposed to
    // the frontend as `lastActivityAt`, routes/conversations.ts).
    const endedAt = sessionEnded ? (latestTs ?? mtime) : null;

    // ── 4. Store in the database ─────────────────────────────────────────────
    // Project scoping (mt#2417, Phase 1.4): resolve from the recovered cwd.
    // Unlike `cwd` (strictly insert-only), `project_id` IS refreshed on
    // conflict via COALESCE-forward below — a session first ingested before
    // its cwd was recoverable can still get scoped once a later ingest
    // resolves it, without ever downgrading an already-resolved project back
    // to null (mirrors the `writeCwdMatchLink` precedence note above).
    const resolvedProjectId = await resolveIngestProjectId(session.cwd, this.db);

    // mt#3089: extract the model id from THIS batch's new assistant lines.
    // See extractModelFromNewLines's doc comment for why a later batch that
    // doesn't re-include the model-bearing turn must not regress an
    // already-stored value — handled below via COALESCE on conflict, mirroring
    // projectId's precedence pattern.
    const extractedModel = extractModelFromNewLines(newLines);

    // mt#3089 R1 review — extractor observability: a null result is
    // unremarkable when the batch has no assistant lines at all (nothing to
    // extract from), but a GENUINE miss when assistant lines ARE present and
    // none carried a usable model — either every one was a synthetic retry,
    // or the harness's transcript shape has drifted out from under the
    // extractor. Logging only the latter case keeps the common path quiet
    // while making a future format drift visible instead of silently
    // reproducing the 0/1,729 state this task exists to fix.
    {
      const assistantLineCount = countAssistantLines(newLines);
      const { shouldWarn } = decideMissingModelWarn(extractedModel, assistantLineCount);
      if (shouldWarn) {
        this.logWarn(
          `[transcripts] No genuine model id found in ${assistantLineCount} assistant line(s) for session ${agentSessionId} — possible transcript-shape drift`,
          { agentSessionId, assistantLineCount }
        );
      }
    }

    // mt#3342: `harness`, `cwd`, `project_dir`, and `started_at` used to be
    // INSERT-ONLY here — absent from the SET clause below, so whatever the
    // FIRST write for a conversation id put there was permanent. That made a
    // failure stub unrepairable: `recordIngestFailure` creates a placeholder
    // row with `harness: 'unknown'` and no `started_at`, so any conversation
    // whose first-ever write was a failure carried those placeholders forever,
    // even after every later ingest succeeded — and mt#3278's self-healing
    // reset cleared the failure columns, leaving no trace of why. 57 rows were
    // in that state when this was found, and the count was still growing.
    //
    // They are FILL-IF-NULL now, not overwrite-always: an incremental ingest's
    // `extractStartedAt` sees only the NEW lines, so its `startedAt` is LATER
    // than the true session start and must never win over a stored value.
    const row = {
      agentSessionId,
      harness,
      startedAt: startedAt ?? undefined,
      endedAt: endedAt ?? undefined,
      model: extractedModel ?? undefined,
      // mt#1445: use the session's recovered working directory if the
      // source could provide one; otherwise leave the column NULL rather
      // than substituting the JSONL path. Downstream consumers querying
      // `cwd` expect a working directory, not a transcript path.
      cwd: session.cwd ?? undefined,
      projectDir: deriveProjectDir(jsonlPath),
      projectId: resolvedProjectId ?? undefined,
      // mt#3656: an empty array is a real verdict ("the writers agreed"),
      // distinct from NULL ("never checked") — hence the paired timestamp.
      divergentTipLeaves: divergenceVerdict.divergentTips,
      divergenceCheckedAt: new Date(),
    };
    const rowUpdate = {
      // mt#3342 fill-if-null group — see fillIfNullMetadataSet's docblock
      // for why `harness` needs NULLIF and why this is fill-if-null
      // rather than overwrite-always. Shared with the integration test so
      // CI guards this exact fragment.
      ...fillIfNullMetadataSet(),
      // mt#3131 (D2): only overwrite the stored `endedAt` when THIS call
      // carries genuine termination evidence. A routine poll
      // (`sessionEnded` false) must leave whatever is already stored
      // untouched — it must never REGRESS an already-recorded end time
      // back toward "unknown" (a stale/duplicate SessionEnd delivery is
      // not evidence the conversation is live again), and it must not
      // advance a not-yet-ended conversation's endedAt just because a
      // sweep happened to observe new lines.
      endedAt: sessionEnded ? sql`EXCLUDED.ended_at` : sql`${agentTranscriptsTable.endedAt}`,
      projectId: sql`COALESCE(${agentTranscriptsTable.projectId}, EXCLUDED.project_id)`,
      // mt#3656: OVERWRITE-ALWAYS, unlike the fill-if-null columns above.
      // Those are fill-if-null because an incremental batch may simply
      // lack the data (a later batch without the model-bearing turn must
      // not regress a resolved model). The divergence verdict is the
      // opposite: it always covers the file from its beginning, because the
      // scanner is kept together with the reading place — so the newest
      // computation always saw at least as much as the stored one.
      // Overwriting is also what lets a fork that is later resolved stop
      // being reported.
      divergentTipLeaves: sql`EXCLUDED.divergent_tip_leaves`,
      divergenceCheckedAt: sql`EXCLUDED.divergence_checked_at`,
      // mt#3089: never regress an already-resolved model with a later
      // batch that didn't happen to include the model-bearing turn.
      model: sql`COALESCE(${agentTranscriptsTable.model}, EXCLUDED.model)`,
      // mt#3278: a successful upsert clears the failure record ENTIRELY.
      // This is what makes quarantine self-healing — once the cause is
      // fixed, the first pass that gets through un-quarantines the session
      // with no manual step.
      //
      // All four columns reset together, deliberately: leaving
      // `ingestLastFailedAt` set while the count is 0 and the error is
      // NULL produces a row that reads as "currently failing" to anyone
      // scanning for recent failures, which is exactly the misleading
      // signal this task exists to remove. The failure history lives in
      // the logs; these columns describe CURRENT state (PR #2373 R1).
      ingestFailureCount: sql`0`,
      ingestLastError: sql`NULL`,
      ingestLastFailedAt: sql`NULL`,
      ingestQuarantinedAt: sql`NULL`,
    };

    // ── 4a. Store the new lines, all or nothing (mt#5974) ────────────────────
    // Lines, attachments and both high-water marks change together. After a failure the
    // next pass finds the same lines new again, so a mark can never pass a line that was
    // not stored, and an attachment always finds the row it refers to.
    const batch: NewLines = {
      row,
      rowUpdate,
      turnLines: newLines,
      captured: newCaptureRows,
      attachments: newAttachmentRows,
      latest: latestTs,
      reading: nextReading,
    };
    const tail = fileWasCut || hasError ? null : kept;
    let changedFromTurn: number | null = null;
    // Whether the row says `UNFINISHED` now, so that it has to be taken back at the end.
    let hasNote = true;
    try {
      const recovered =
        !fileWasCut && suffix ? await suffix.restore(this.db, agentSessionId) : null;
      const ending = tail ?? recovered;
      if (ending) {
        const stored = await this.storeAtTail(ending, batch);
        if (stored) ({ changedFromTurn, hasNote } = stored);
      }
      if (changedFromTurn === null && opts?.onlyNewLines) return NEEDS_WHOLE_CHAT;
      if (changedFromTurn === null) await this.storeInWholeChat(batch);
    } catch (err) {
      if (err instanceof ConversationHarnessConflict) return { ingested: 0, error: err };
      const upsertError = err instanceof Error ? err : new Error(String(err));
      // mt#3342: log the DRIVER's reason (SQLSTATE / detail / constraint), not
      // only Drizzle's "Failed query: <sql> params: <whole transcript>" blob.
      // The blob is tens of KB and says nothing about why Postgres refused the
      // write; without the fields below the failure is not diagnosable after
      // the fact, which is how this bug's root cause stayed unknown.
      log.error(`Transcript upsert FAILED for session ${agentSessionId}`, {
        error: getLoggableErrorSummary(err),
        driver: describeDriverError(err),
      });
      await this.recordIngestFailure(agentSessionId, upsertError);
      return { ingested: 0, error: upsertError };
    }

    // ── 4b. Materialize the turns of the whole chat (ADR-019, mt#2381) ───────
    // Reads the merged transcript back and upserts text-only turn rows. This makes the
    // chat FTS-searchable with no embedding API call: `fts_text` is a GENERATED column,
    // and the embedding is filled later by the vector-only backfill.
    // After `storeAtTail` the turns are stored already.
    let turnExtractError: Error | undefined;
    let persistedCwd: string | null = null;
    let unfinished: Error | undefined;
    if (changedFromTurn === null) {
      try {
        const stored = await writeStoredTurnsForIngest(this.db, agentSessionId);
        const writeResult = stored.result;
        persistedCwd = stored.cwd;
        // mt#3514: derive the degraded/ok verdict from classifyWriteOutcome
        // rather than restating its conditions. This site is the THIRD copy of
        // that logic (the sweep and index-embeddings-command were the others),
        // and restating it is exactly how it fell out of date: it enumerated
        // nonEmptyYieldedZero and erroredChunks, so a failed orphan-DELETE — a
        // new error condition the sweep honors — was silently ingested as a
        // success. Call the shared classifier; name the cause in the message.
        const classification = classifyWriteOutcome(writeResult);
        if (classification.countNonEmptyYieldedZero) {
          // mt#2457 SC3: a non-empty transcript that yields zero turns is an
          // extraction failure, not a "nothing new to write" no-op — the throw-only
          // catch below can't see this case (writeTurnsForTranscript already logs a
          // WARN; this makes it count as a degraded ingest too, same as a throw).
          turnExtractError = new Error(
            `Non-empty transcript yielded zero turns for session ${agentSessionId}`
          );
        } else if (classification.bucket === "errored") {
          // A failed bulk-upsert chunk is a partial write, and a failed orphan
          // delete leaves stale rows the upsert cannot reach — neither is a
          // success. Surface either as a degraded ingest so ingestAll counts this
          // session in sessionsErrored, matching the sweep and single-session
          // classifications.
          const causes: string[] = [];
          if (writeResult.erroredChunks > 0) {
            causes.push(`${writeResult.erroredChunks} turn-upsert chunk(s) failed`);
          }
          if (writeResult.orphanDeleteFailed) {
            causes.push("orphaned-turn-row cleanup failed");
          }
          turnExtractError = new Error(`${causes.join("; ")} for session ${agentSessionId}`, {
            cause: writeResult.firstError,
          });
          unfinished = turnExtractError;
        } else {
          this.tails?.keep(
            agentSessionId,
            { ...stored, reading: nextReading },
            stored.lines,
            writeResult.extracted
          );
        }
      } catch (err) {
        turnExtractError = err instanceof Error ? err : new Error(String(err));
        unfinished = turnExtractError;
        log.warn(`Failed to materialize turn rows for session ${agentSessionId}`, {
          error: getLoggableErrorSummary(err),
        });
        // Don't fail the whole ingest — the transcript upsert already succeeded.
        // Surface the error so the sweep can count degraded ingests.
      }
    }

    // ── 4c. Write cwd_match link into minsky_session_links (mt#2441) ────────
    // Runs from THIS shared ingest core so every ingest path — transcripts_ingest,
    // the MCP boot sweep, the SessionEnd hook, and the cadence sweep — writes
    // the same link with no per-consumer duplication (all four funnel through
    // ingestSession). No-ops (no DB call) when the resolved cwd doesn't
    // resolve to a session workspace path — the expected common case per the
    // mt#2749 finding (subagents don't chdir), not an error. Never allowed to
    // fail the ingest: writeCwdMatchLink swallows its own DB errors, and this
    // try/catch is a defensive backstop only.
    //
    // Prefer `session.cwd` (the freshest value from THIS discovery) over
    // `persistedCwd` (the stored column, which the upsert above never updates
    // on conflict — `cwd` is insert-only, mt#1445). Without this precedence a
    // session first ingested before its cwd was recoverable, then re-ingested
    // once the source CAN report it, would silently never get a link: the
    // persisted column stays NULL forever while `session.cwd` carries the
    // real value on every subsequent call (PR #1899 R1).
    try {
      await writeCwdMatchLink(this.db, agentSessionId, session.cwd ?? persistedCwd);
    } catch (err) {
      log.warn(`Failed to write cwd_match link for session ${agentSessionId}`, {
        error: getLoggableErrorSummary(err),
      });
    }

    // ── 4d. Extract agent spawns for this parent transcript inline (mt#3109) ──
    // AgentSpawnsPipeline.runForSession() scans ONLY this session's
    // is_spawn_boundary turns (already materialized by writeTurnsForTranscript
    // at step 4b above) and upserts into agent_spawns, plus writes the
    // subagent_spawn minsky_session_links row (mt#2756) when the spawn's child
    // conversation resolves. Reached only on THIS path — never on the
    // idempotent-no-op early return at step 2 — so a long-lived session with
    // many spawns is re-scanned only when it actually receives new content,
    // not on every unattended sweep tick; this per-session grain IS the
    // incremental behavior a bespoke watermark mode would otherwise need to
    // provide (see mt#3109's spec `## Amendment 2026-07-23`). Idempotent
    // (upserts on (parent_agent_session_id, parent_turn_index)) and already
    // defensive internally — `runForSession` catches its own query failures,
    // logs, and returns a zeroed result rather than throwing — so this
    // try/catch is a last-resort backstop only, matching the
    // `writeCwdMatchLink` posture immediately above.
    try {
      // On restart look again for children stored after their parent's last pass.
      const spawned = await this.spawnsExtractor.runForSession(
        agentSessionId,
        kept ? (changedFromTurn ?? 0) : 0
      );
      // Only the whole chat covers a turn that failed here.
      if (spawned.spawnsErrored > 0 || spawned.spawnLinksErrored > 0) {
        unfinished ??= new Error("some spawns could not be stored", { cause: spawned.firstError });
      }
    } catch (err) {
      unfinished ??= err instanceof Error ? err : new Error(String(err));
      log.warn(`Failed to extract agent spawns for session ${agentSessionId}`, {
        error: getLoggableErrorSummary(err),
      });
    }

    // ── 4e. Project tool calls for this session inline (mt#3329) ────────────
    // ToolCallProjectionPipeline.runForSession() scans ONLY this session's
    // non-null tool_calls turns (already materialized by writeTurnsForTranscript
    // at step 4b above) and upserts one row per tool_use block into
    // agent_tool_call_projection — the cheap, ordered read surface the EngProd
    // miner (mt#3330) and mt#1120's supervision analysis both need, so neither
    // consumer has to scan the raw tool_calls jsonb. Reached only on THIS path
    // (never the idempotent-no-op early return at step 2), matching step 4d's
    // incremental-by-construction rationale. Idempotent (upserts on
    // (agent_session_id, turn_index, ordinal)) and already defensive
    // internally. The default projector rejects its own transaction on failure.
    // Keep either a thrown error or a reported failure for the next ingest.
    try {
      const projected = await this.toolCallProjector.runForSession(
        agentSessionId,
        changedFromTurn ?? 0
      );
      if (projected.turnsErrored > 0 || projected.orphanDeleteFailed) {
        unfinished ??= new Error("some tool calls could not be stored", {
          cause: projected.firstError,
        });
      }
    } catch (err) {
      unfinished ??= err instanceof Error ? err : new Error(String(err));
      log.warn(`Failed to project tool calls for session ${agentSessionId}`, {
        error: getLoggableErrorSummary(err),
      });
    }

    if (unfinished) this.tails?.forget(agentSessionId);
    let noteError: Error | undefined;
    if (unfinished || hasNote) noteError = await this.setUnfinished(agentSessionId, unfinished);

    log.debug(
      `Ingested ${newLines.length} turn lines + ${newAttachmentRows.length} attachment rows for session ${agentSessionId}`,
      {
        highWaterMark: highWaterMark?.toISOString() ?? "none",
        newHighWaterMark: latestTs?.toISOString(),
      }
    );

    // Surface a turn-extract failure on success — the caller may want to know
    // turn rows weren't materialized (FTS lag). (mt#2789: HWM-read failure can
    // no longer reach this point — it aborts above. mt#3278: neither can an
    // attachment failure, which takes the whole step 4a back.) The `ingested` count counts
    // turn lines only, matching the pre-mt#2022 semantics; attachments live in
    // their own table and don't roll into this number.
    return {
      ingested: newLines.length,
      error: turnExtractError ?? unfinished ?? noteError,
    };
  }

  /**
   * Stores new lines whose turns are all at the end of the chat, without reading or writing
   * the rest of it. The stored transcript gets the lines later, see `stored-transcript.ts`.
   *
   * @returns the first turn that may have changed, and whether the row says `UNFINISHED` until
   *   its spawns and tool calls are written. Null, with nothing written, when only a
   *   pass over the whole chat is safe. That is also so when another process stored lines in
   *   the meantime: the stored turns are not the expected ones then.
   */
  private async storeAtTail(
    tail: KeptChat,
    { row, rowUpdate, turnLines, captured, attachments, latest, reading }: NewLines
  ): Promise<{ changedFromTurn: number; hasNote: boolean } | null> {
    const { agentSessionId } = row;
    // Lines without an id could not be told apart when they are appended later.
    if (turnLines.some((line) => typeof line.uuid !== "string")) return null;
    const turns = extractTailTurns(tail, turnLines);
    if (turns === null) return null;
    // Now the first turn can be told from operator speech, so all turns are written again.
    if (!tail.launchKnown && (await findWorkerLaunch(this.db, agentSessionId))) return null;
    // Only then something is written after this transaction.
    const hasNewCalls = turns.after.some(
      ({ toolCalls }, i) => toolCalls && !isDeepStrictEqual(toolCalls, turns.before[i]?.toolCalls)
    );

    const stored = await this.db.transaction(async (tx) => {
      await lockFileChat(tx, agentSessionId);
      if (!(await writeTailTurns(tx, agentSessionId, tail.firstTurnIndex, turns))) return false;
      await tx
        .insert(agentTranscriptsTable)
        .values(row)
        .onConflictDoUpdate({
          target: agentTranscriptsTable.agentSessionId,
          set: {
            ...rowUpdate,
            ...timesWithoutAppend(latest, turnLines.length > 0),
            ...(hasNewCalls ? { ingestLastError: UNFINISHED } : {}),
          },
        });
      await writeAttachments(tx, attachments);
      await writeCapturedLines(tx, captured);
      return true;
    });
    if (!stored) return null;

    this.tails?.keep(
      agentSessionId,
      { launchKnown: tail.launchKnown, lastOrdinal: tail.lastOrdinal + captured.length, reading },
      [...tail.lines, ...turnLines],
      tail.firstTurnIndex + turns.after.length,
      tail.queuedBefore
    );
    return { changedFromTurn: tail.firstTurnIndex, hasNote: hasNewCalls };
  }

  /**
   * Stores new lines and appends them to the stored transcript. The turns are written after it.
   *
   * Only lines whose `uuid` is not stored yet are appended (mt#2789): two processes may have
   * read the same new lines from the file. Lines without one are always appended. The mark
   * for the time takes the greater value, because the later writer may have read less.
   */
  private async storeInWholeChat({
    row,
    rowUpdate,
    turnLines,
    captured,
    attachments,
    latest,
  }: NewLines): Promise<void> {
    const references = referencesForAppend(turnLines);
    await this.db.transaction(async (tx) => {
      await lockFileChat(tx, row.agentSessionId);
      await appendWaitingLinesLocked(tx, row.agentSessionId);
      await tx
        .insert(agentTranscriptsTable)
        .values({
          ...row,
          ...references.insert,
          transcript: turnLines,
          lastIngestedJsonlTimestamp: latest ?? undefined,
          ingestedAt: new Date(),
          ingestLastError: UNFINISHED,
        })
        .onConflictDoUpdate({
          target: agentTranscriptsTable.agentSessionId,
          set: {
            ...rowUpdate,
            ...references.update,
            // Without new lines the column stays as it is: writing it stores all of it again.
            ...(turnLines.length > 0 ? { transcript: appendNewByUuid } : {}),
            // NULL-safety: Postgres GREATEST *ignores* NULL arguments (result
            // is NULL only when ALL args are NULL) — unlike MySQL, where any
            // NULL poisons the result. GREATEST(NULL, ts) = ts here, so a
            // NULL existing watermark advances and a NULL incoming one cannot
            // regress a stored value. Verified empirically on PG17.
            lastIngestedJsonlTimestamp: sql`GREATEST(${agentTranscriptsTable.lastIngestedJsonlTimestamp}, EXCLUDED.last_ingested_jsonl_timestamp)`,
            ingestedAt: sql`EXCLUDED.ingested_at`,
            ingestLastError: sql`EXCLUDED.ingest_last_error`,
          },
        });
      await writeAttachments(tx, attachments);
      await writeCapturedLines(tx, captured);
    });
  }

  /**
   * Notes what an ingest could not write besides the lines, or that nothing is missing.
   * Returns the error when the database does not take the note.
   */
  private async setUnfinished(
    agentSessionId: ConversationId,
    reason?: Error
  ): Promise<Error | undefined> {
    this.countAttempt(agentSessionId, reason);
    const summary = reason && getLoggableErrorSummary(reason);
    const text = safeTruncate(sanitizeForPostgres(String(summary ?? "")), INGEST_ERROR_TEXT_LIMIT);
    const note = reason ? text || UNFINISHED : null;
    try {
      await this.db
        .update(agentTranscriptsTable)
        .set({ ingestLastError: note })
        .where(eq(agentTranscriptsTable.agentSessionId, agentSessionId));
      return undefined;
    } catch (err) {
      log.warn(`Could not note whether session ${agentSessionId} is stored completely`, {
        error: getLoggableErrorSummary(err),
      });
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  /** Counts towards leaving a chat alone, see `failedAttempts`. */
  private countAttempt(agentSessionId: ConversationId, reason?: Error): void {
    const attempts = failedAttempts.get(this.db) ?? new Map<string, number>();
    failedAttempts.set(this.db, attempts);
    if (!reason) {
      attempts.delete(agentSessionId);
      return;
    }
    if (!failedOnContent(reason)) return;
    const count = (attempts.get(agentSessionId) ?? 0) + 1;
    attempts.set(agentSessionId, count);
    if (count === INGEST_QUARANTINE_THRESHOLD) {
      log.error(
        `Giving up on the turns, spawns and tool calls of session ${agentSessionId} until it has new lines`,
        { error: getLoggableErrorSummary(reason) }
      );
    }
  }

  /**
   * Whether the end of a chat's file is captured already (mt#6018). Then the rest is too, and
   * the sweep need not read it: 7 GB of files at every start (2026-12-22).
   */
  private async isStoredCompletely(
    { agentSessionId, jsonlPath }: DiscoveredSession,
    capturedEnds: Map<string, CapturedEnd>
  ): Promise<boolean> {
    const end = capturedEnds.get(agentSessionId);
    if (!end || !this.source.readLastLines) return false;
    try {
      return endsWith(await this.source.readLastLines(jsonlPath), end);
    } catch {
      // intentional-swallow: the ingest reads the file again and reports what is wrong
      return false;
    }
  }

  /**
   * Record a failed ingest attempt against the session's row, quarantining it
   * once {@link INGEST_QUARANTINE_THRESHOLD} consecutive failures have
   * accumulated (mt#3278).
   *
   * Written as an upsert rather than an update because a session whose very
   * FIRST ingest fails has no row yet — an UPDATE would silently match nothing
   * and the failure would never be counted, which is precisely the
   * "indistinguishable from normal" shape this task removes. The insert carries
   * only the identity columns plus the failure record; it deliberately does NOT
   * set `last_ingested_jsonl_timestamp`, so a placeholder row created this way
   * still has a null watermark and re-collects everything on the next attempt.
   *
   * Best-effort: a failure to record a failure is logged and swallowed. The
   * caller is already returning an error for the original problem, and throwing
   * from here would replace a specific diagnosis with a bookkeeping error.
   */
  /**
   * Write the writer-divergence verdict on the no-new-lines path, where the
   * transcript upsert never runs (mt#3656, PR #2656 R1).
   *
   * The WHERE clause is what makes this affordable. An ingest that finds
   * nothing new is common, so an unconditional UPDATE here would add a write
   * to each of them — exactly the cost the early return exists to avoid. Writing only when the verdict is new (`divergence_checked_at
   * IS NULL`) or has actually CHANGED means a steady state writes nothing, and
   * it needs no extra SELECT to decide.
   *
   * `IS DISTINCT FROM` rather than `<>`: the stored value is NULL for every row
   * predating this column, and `NULL <> '{}'` is NULL, not true — a plain
   * inequality would never match the rows that most need writing.
   *
   * Best-effort: this path's whole point is that there was nothing to ingest,
   * so a bookkeeping failure must not turn an idempotent no-op into an error.
   */
  private async persistDivergenceVerdict(
    agentSessionId: string,
    divergentTips: string[]
  ): Promise<void> {
    try {
      await this.db
        .update(agentTranscriptsTable)
        .set({ divergentTipLeaves: divergentTips, divergenceCheckedAt: new Date() })
        .where(
          and(
            eq(agentTranscriptsTable.agentSessionId, agentSessionId as ConversationId),
            ne(agentTranscriptsTable.harness, CODEX_HARNESS),
            // mt#3836: compare a canonical STRING, not the array itself.
            //
            // Interpolating a JS array into a `sql` template does NOT bind a
            // `text[]` — drizzle expands it into a comma-separated parameter
            // list, so this rendered `IS DISTINCT FROM ($4, $5)`, a row
            // constructor. Postgres rejects `text[] IS DISTINCT FROM record`,
            // the whole UPDATE threw, and the `catch` below swallowed it into a
            // warn — so this write never once succeeded from the day it
            // shipped. Joining to a string binds a single ordinary parameter
            // and sidesteps array binding entirely.
            //
            // NULL-safe by construction: `array_to_string(NULL, ',')` is NULL
            // and `NULL IS DISTINCT FROM '<anything>'` is TRUE, so a row that
            // has never been checked still matches. An empty verdict renders
            // `''` on BOTH sides — `array_to_string('{}', ',')` is the empty
            // string, not NULL — and correctly does not re-write. That case is
            // the one that would have hurt: a clean conversation re-writing on
            // every sweep tick is precisely the amplification this guard exists
            // to prevent, so it is asserted rather than assumed (PR #2708 R1,
            // integration test + a live re-ingest that left the timestamp
            // unchanged).
            //
            // Two couplings this comparison accepts, both safe for THIS data
            // and both worth knowing before reusing the shape (PR #2708 R1):
            // it is ORDER-sensitive, and the leaves are emitted in file order,
            // which is deterministic for an append-only transcript — a
            // reordering would cost one redundant write, never a wrong verdict;
            // and it is DELIMITER-coupled, which is sound only because the
            // values are uuids and cannot contain a comma.
            sql`(${agentTranscriptsTable.divergenceCheckedAt} IS NULL
              OR array_to_string(${agentTranscriptsTable.divergentTipLeaves}, ',')
                 IS DISTINCT FROM ${divergentTips.join(",")})`
          )
        );
    } catch (err) {
      log.warn(`Failed to record writer-divergence verdict for session ${agentSessionId}`, {
        error: getLoggableErrorSummary(err),
      });
    }
  }

  private async recordIngestFailure(agentSessionId: string, cause: Error): Promise<void> {
    // mt#4480: a connection failure is a property of the CONNECTION, not of
    // this session, so it must not advance a counter whose only effect is to
    // give up on this session permanently. INGEST_QUARANTINE_THRESHOLD is 3, a
    // sweep touches every session on every pass, and the cockpit's pool can be
    // recycled mid-pass — so three unlucky passes would quarantine an
    // arbitrary set of healthy conversations for an outage none of them caused.
    // That is precisely the silent never-ingest condition SC4 exists to
    // prevent, arriving through the mechanism built to prevent it.
    //
    // The row write is skipped ENTIRELY rather than kept-but-not-counted: it
    // goes through the same dead connection, so during the outage that makes
    // this branch fire it would fail anyway. Nothing is lost by not attempting
    // it — the sweep-level abort is what reports this class, at `error`, with
    // the failure kind, and this line covers the case where the connection
    // recovers before the counter would have been written.
    const infraKind = isInfrastructureFailure(cause);
    if (infraKind !== null) {
      log.debug(
        `Not counting ${infraKind} failure toward quarantine for session ${agentSessionId}`,
        { agentSessionId, infraKind }
      );
      return;
    }

    // mt#4519: the check above only sees postgres-js CLIENT-SIDE codes. A
    // SERVER-side SQLSTATE matches none of them, so `classifyConnectionFailure`
    // returns "unknown" — and mapping "unknown" to "the session's content is
    // bad" is precisely what that module's docblock forbids ("no information,
    // never a synonym for transient").
    //
    // Measured (mt#4500): three conversations were quarantined on
    // `57014 query_canceled` — a statement timeout during a degraded-database
    // window — and all three ingested cleanly on release with no code change.
    // The counter had recorded a fact about the DATABASE as a verdict about
    // them. `08006 connection_failure` reaches here identically, so this is not
    // specific to timeouts.
    //
    // Class-level, not a literal list (mt#4100 SC3): a sibling code is covered
    // without another incident.
    //
    // Deliberately NOT folded into `isInfrastructureFailure`, whose OTHER
    // caller is `ingestAll`'s consecutive-infra abort. That threshold is sound
    // only because a single session cannot cause a connection failure — but a
    // single oversized transcript CAN cause a statement timeout, so counting
    // these there would let one bad session abandon a whole pass. Two
    // questions, two predicates.
    const dbConditionClass = databaseConditionSqlStateClass(cause);
    if (dbConditionClass !== null) {
      log.debug(
        `Not counting SQLSTATE class ${dbConditionClass} database-condition failure toward quarantine for session ${agentSessionId}`,
        { agentSessionId, sqlStateClass: dbConditionClass }
      );
      return;
    }

    try {
      const summary = getLoggableErrorSummary(cause);
      // safeTruncate, not `.slice`: a plain slice can cut a UTF-16 surrogate
      // pair in half, and a lone surrogate is invalid UTF-8 — which Postgres
      // rejects. Truncating the error text unsafely could therefore fail the
      // very insert whose job is to record that something failed.
      const message = safeTruncate(
        sanitizeForPostgres(typeof summary === "string" ? summary : String(cause.message)),
        INGEST_ERROR_TEXT_LIMIT
      );

      await this.db
        .insert(agentTranscriptsTable)
        .values({
          agentSessionId: agentSessionId as ConversationId,
          harness: UNKNOWN_HARNESS,
          ingestFailureCount: 1,
          ingestLastError: message,
          ingestLastFailedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: agentTranscriptsTable.agentSessionId,
          // A competing writer's conversation cannot inherit this file's failure.
          setWhere: ne(agentTranscriptsTable.harness, CODEX_HARNESS),
          set: {
            ingestFailureCount: sql`${agentTranscriptsTable.ingestFailureCount} + 1`,
            ingestLastError: message,
            ingestLastFailedAt: new Date(),
            // Quarantine on the threshold-th consecutive failure. Compares
            // against the PRE-increment stored value, hence `+ 1 >=`. Already
            // -quarantined rows keep their original timestamp (COALESCE) so the
            // record shows when the session was first given up on, not when it
            // was last looked at.
            ingestQuarantinedAt: sql`CASE WHEN ${agentTranscriptsTable.ingestFailureCount} + 1 >= ${INGEST_QUARANTINE_THRESHOLD} THEN COALESCE(${agentTranscriptsTable.ingestQuarantinedAt}, now()) ELSE ${agentTranscriptsTable.ingestQuarantinedAt} END`,
          },
        });
    } catch (err) {
      log.warn(`Failed to record ingest failure for session ${agentSessionId}`, {
        error: getLoggableErrorSummary(err),
      });
    }
  }

  /**
   * Sweep all sessions discoverable by the source adapter and ingest each one.
   *
   * A failure on any individual session is logged and skipped so the sweep
   * continues over the remaining ~245 sessions.
   *
   * @returns Total number of new lines ingested across all sessions.
   */
  async ingestAll(options?: IngestAllOptions): Promise<IngestAllResult> {
    let totalIngested = 0;
    let sessionsProcessed = 0;
    let sessionsErrored = 0;
    let sessionsQuarantined = 0;

    const abortThreshold =
      options?.abortAfterConsecutiveInfraFailures ?? INGEST_ABORT_AFTER_CONSECUTIVE_INFRA_FAILURES;
    let consecutiveInfraFailures = 0;
    let lastInfraKind: ConnectionFailureKind | null = null;
    let aborted: IngestAllResult["aborted"];

    let capturedEnds = new Map<string, CapturedEnd>();
    try {
      if (this.source.readLastLines) capturedEnds = await loadCapturedEnds(this.db);
    } catch (err) {
      log.warn("Could not read what is stored of all chats; every file is read whole", {
        error: getLoggableErrorSummary(err),
      });
    }

    // Rewriting one large JSONB transcript can take longer than capturing all of the
    // other changes. Drain cold appends last, under the same error and abort handling.
    const pending: DiscoveredSession[] = [];
    async function* work(source: TranscriptSource) {
      for await (const session of source.discoverSessions()) yield { session, appendOnly: false };
      for (const session of pending) yield { session, appendOnly: true };
    }
    // eslint-disable-next-line custom/no-db-call-in-loop -- a full sweep takes one chat at a time to bound memory
    for await (const { session, appendOnly } of work(this.source)) {
      try {
        if (appendOnly) {
          await appendWaitingLines(this.db, session.agentSessionId);
          consecutiveInfraFailures = 0;
          continue;
        }
        sessionsProcessed++;
        if (await this.isStoredCompletely(session, capturedEnds)) continue;
        const cold = this.tails && !this.tails.has(session.agentSessionId);
        const result = await this.ingestSession(session);
        totalIngested += result.ingested;
        if (result.ingested > 0) {
          if (cold) pending.push(session);
          else await appendWaitingLines(this.db, session.agentSessionId);
        }

        // mt#4480: track connection-level failures separately from
        // session-level ones. Any outcome that is not an infrastructure
        // failure — including a success, a quarantine skip, and an ordinary
        // per-session error — is evidence the connection is alive, so it
        // resets the run.
        const infraKind = result.error !== undefined ? isInfrastructureFailure(result.error) : null;
        if (infraKind === null) {
          consecutiveInfraFailures = 0;
        } else {
          consecutiveInfraFailures++;
          lastInfraKind = infraKind;
        }

        if (result.quarantined === true) {
          // Not an error THIS pass — nothing was attempted. Counted separately
          // so an operator can tell "N sessions are failing right now" from
          // "N sessions have been given up on" (mt#3278).
          sessionsQuarantined++;
        } else if (result.error !== undefined) {
          // mt#3278 (SC3): this used to log at `warn` as a "degraded ingest",
          // which read like a partial success. An ingest that wrote nothing and
          // returned an error is a FAILED ingest — for a permanently-failing
          // session it means that conversation has silently stopped being
          // captured — so it is logged as one, at `error`, saying so.
          sessionsErrored++;
          log.error(`Ingest FAILED for session ${session.agentSessionId}`, {
            error: getLoggableErrorSummary(result.error),
            ingested: result.ingested,
          });
        }
      } catch (err) {
        // Defensive — ingestSession is documented as never throwing, but if
        // an unexpected throw escapes (e.g., an iterator boundary), still count it.
        sessionsErrored++;
        const infraKind = isInfrastructureFailure(err);
        if (infraKind === null) {
          consecutiveInfraFailures = 0;
        } else {
          consecutiveInfraFailures++;
          lastInfraKind = infraKind;
        }
        log.warn(`Session ${session.agentSessionId} failed during sweep`, {
          error: getLoggableErrorSummary(err),
        });
      }

      // mt#4480: the connection is gone, so every remaining session would fail
      // its first query too. Stop here and let the next pass start from a
      // freshly-resolved handle — an ingest sweep is idempotent and
      // high-water-mark gated, so nothing is lost by abandoning a pass.
      if (consecutiveInfraFailures >= abortThreshold) {
        aborted = {
          afterSessionsProcessed: sessionsProcessed,
          consecutiveInfraFailures,
          failureKind: lastInfraKind ?? "unknown",
        };
        log.error(
          `Ingest sweep ABORTED after ${consecutiveInfraFailures} consecutive connection failures ` +
            `(${aborted.failureKind}) — abandoning the pass at session ${sessionsProcessed}`,
          aborted
        );
        break;
      }
    }

    // A stopped process can leave many large chats waiting, even ones absent
    // from discovery. Recover them after new captures, once the DB is healthy.
    if (!aborted) {
      try {
        await appendAllWaitingLines(this.db);
      } catch (err) {
        log.warn("Could not recover waiting transcript lines", {
          error: getLoggableErrorSummary(err),
        });
      }
    }

    // mt#4480: an abandoned pass must not log as a completed one. It shares
    // every counter with a healthy pass except the ones nobody reads, which is
    // exactly how five consecutive zero-ingest passes went unnoticed.
    log.info(aborted ? `Ingest sweep ABORTED (partial)` : `Ingest sweep complete`, {
      totalIngested,
      sessionsProcessed,
      sessionsErrored,
      sessionsQuarantined,
      ...(aborted ? { aborted } : {}),
    });
    // mt#3278: a standing quarantine is an operator-visible condition, not a
    // per-sweep event, so it is surfaced every sweep rather than only on the
    // pass that created it — otherwise the one line announcing it scrolls away
    // and the sessions stay silently uncaptured.
    if (sessionsQuarantined > 0) {
      log.warn(
        `${sessionsQuarantined} session(s) are quarantined and were not attempted — see agent_transcripts.ingest_last_error`,
        { sessionsQuarantined }
      );
    }
    return { totalIngested, sessionsProcessed, sessionsErrored, sessionsQuarantined, aborted };
  }
}

export interface IngestSessionResult {
  /** Set when `onlyNewLines` was asked for and is not enough. Nothing was written then. */
  needsWholeChat?: true;
  /** Number of new lines written to agent_transcripts for this session. */
  ingested: number;
  /**
   * Set when ingestSession hit a failure along one of its internal paths.
   * HWM read / stream / upsert failures ABORT the ingest (mt#2789) and
   * return `{ ingested: 0, error }`; turn-extract / attachment-insert
   * failures are best-effort — the function continues and surfaces the
   * error on an otherwise-successful return. Either way, callers can count
   * it. mt#1444.
   */
  error?: Error;
  /**
   * True when this session was SKIPPED because it is quarantined (mt#3278) —
   * it failed to ingest {@link INGEST_QUARANTINE_THRESHOLD} times running, so
   * no attempt was made this pass.
   *
   * Deliberately distinct from `error`: a quarantined session is not an error
   * THIS pass, it is a standing condition an operator needs to see. Counting
   * it as an error would make the sweep's error count grow forever on a
   * session nobody is retrying, which is the same "indistinguishable from
   * normal" failure shape this task exists to remove.
   */
  quarantined?: boolean;
}

export interface IngestAllResult {
  totalIngested: number;
  sessionsProcessed: number;
  sessionsErrored: number;
  /**
   * Sessions SKIPPED this pass because they are quarantined (mt#3278). Disjoint
   * from `sessionsErrored` — a quarantined session was not attempted, so it
   * cannot also have failed. Both are counted within `sessionsProcessed`.
   */
  sessionsQuarantined: number;
  /**
   * Set when the pass was ABANDONED rather than finished (mt#4480) — the
   * connection died and every remaining session would have failed identically.
   *
   * Absent on a normal pass. A caller that records sweep health MUST branch on
   * this: the other counters cannot distinguish an abandoned pass from a
   * completed one, because both report a processed count and an errored count
   * and neither carries an outcome.
   */
  aborted?: {
    /** How far into discovery the pass got before giving up. */
    afterSessionsProcessed: number;
    consecutiveInfraFailures: number;
    failureKind: ConnectionFailureKind;
  };
}

export interface IngestAllOptions {
  /**
   * Override {@link INGEST_ABORT_AFTER_CONSECUTIVE_INFRA_FAILURES}. Tests set
   * this low; production should not set it at all.
   */
  abortAfterConsecutiveInfraFailures?: number;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Extracts the earliest ISO timestamp from the provided lines; returns null if
 * none of the lines carry a valid timestamp.
 */
function extractStartedAt(lines: RawTurnLine[], source: TranscriptSource): Date | null {
  let earliest: Date | null = null;
  for (const line of lines) {
    const tsStr = source.getJsonlTimestamp(line);
    if (!tsStr) continue;
    const d = new Date(tsStr);
    if (isNaN(d.getTime())) continue;
    if (earliest === null || d < earliest) {
      earliest = d;
    }
  }
  return earliest;
}

/**
 * Extract the first genuine (non-synthetic) model id from a batch of newly
 * ingested turn lines (mt#3089).
 *
 * Every REAL Claude Code transcript assistant line carries `message.model`
 * (e.g. `{"type":"assistant","message":{"model":"claude-sonnet-5",...}}`) —
 * the data has always been present in the JSONL; `agent_transcripts.model`
 * was simply never extracted from it (the ingest path never referenced the
 * `model` field at all prior to this fix, unlike the sibling `actual_model`
 * writer in `packages/domain/src/subagent/transcript-metrics.ts`'s
 * `extractActualModel`, mt#2796, which this mirrors). The harness also
 * injects `{@link SYNTHETIC_MODEL_SENTINEL}` on locally-manufactured retry
 * turns (rate-limit/API-error recovery) — never a genuine model response —
 * so those are skipped the same way `extractActualModel` skips them.
 *
 * Operates on the already-parsed `newLines` batch (not a re-read from disk):
 * `ingestSession` scans every retained line since the high-water-mark in one
 * pass, so for a session's FIRST ingest this batch includes its earliest
 * assistant turn and the model is found immediately. A later incremental
 * ingest's `newLines` may not re-include that early turn — the caller
 * (`ingestSession`) is responsible for not regressing an already-stored
 * value (COALESCE on conflict), not this pure extractor.
 *
 * Never throws — returns null on any unexpected shape.
 */
export function extractModelFromNewLines(lines: readonly RawTurnLine[]): string | null {
  for (const line of lines) {
    if (line.type !== "assistant") continue;
    try {
      const message = line.message as { model?: unknown } | undefined;
      const model = message?.model;
      if (typeof model === "string" && model.length > 0 && model !== SYNTHETIC_MODEL_SENTINEL) {
        return model;
      }
    } catch {
      // Defensive — line.message could theoretically be a getter that throws
      // on a malformed source adapter; never let extraction abort ingest.
      continue;
    }
  }
  return null;
}

/**
 * Count assistant-type lines in a batch (mt#3089 R1 review — extractor
 * observability).
 *
 * Used alongside {@link extractModelFromNewLines} to distinguish the two
 * shapes that both produce a `null` model result, which are NOT the same
 * situation:
 *
 *   - **0 assistant lines in the batch** — the common, unremarkable case (a
 *     batch of pure user/tool_result turns, or an incremental ingest whose
 *     new lines happen to be entirely non-assistant). Nothing to warn about.
 *   - **1+ assistant lines, but none carried a genuine (non-synthetic)
 *     `message.model`** — a genuine miss: either every assistant line in the
 *     batch was a synthetic retry, or the harness's transcript shape has
 *     drifted (e.g. `message.model` renamed/moved) and the extractor is
 *     silently failing to find data that should be there. Callers log this
 *     case — see `ingestSession`'s call site — so a future format drift
 *     reproduces as a visible, diagnosable log line instead of silently
 *     regressing back to the 0/1,729 state this task exists to fix.
 *
 * Exported (not just called inline) so both `ingestSession` and
 * `scripts/backfill-agent-transcripts-model.ts` share one definition instead
 * of duplicating the `type === "assistant"` filter.
 */
export function countAssistantLines(lines: readonly RawTurnLine[]): number {
  let count = 0;
  for (const line of lines) {
    if (line.type === "assistant") count++;
  }
  return count;
}

/** Result of the missing-genuine-model warn decision (mt#3628, mt#3089 R1). */
export interface MissingModelWarnDecision {
  /** True when this batch should surface a "possible transcript-shape drift" warning. */
  shouldWarn: boolean;
}

/**
 * Pure decision core for the warn/no-warn split documented on
 * {@link countAssistantLines}: warn only when a batch has 1+ assistant lines
 * but NONE carried a genuine (non-synthetic) model — never when there are
 * simply no assistant lines to extract from. Extracted (mt#3628) so the
 * split is testable by return value alone, independent of `ingestSession`'s
 * DB/source orchestration.
 */
export function decideMissingModelWarn(
  extractedModel: string | null,
  assistantLineCount: number
): MissingModelWarnDecision {
  return { shouldWarn: extractedModel === null && assistantLineCount > 0 };
}

/**
 * Best-effort derivation of a project_dir from a JSONL path.
 *
 * Claude Code stores transcripts under `~/.claude/projects/<project-dir>/<session-uuid>.jsonl`.
 * The `project-dir` segment is the absolute project path with `/` replaced by `-`.
 * We return the parent directory of the JSONL file as a portable proxy.
 */
function deriveProjectDir(jsonlPath: string): string {
  const lastSlash = jsonlPath.lastIndexOf("/");
  return lastSlash > 0 ? jsonlPath.slice(0, lastSlash) : jsonlPath;
}

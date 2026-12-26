/**
 * SummaryPipeline
 *
 * Orchestrates session-level summary generation and summary embedding for
 * agent_transcripts rows. For each transcript:
 *
 *   1. Extract turns via `extractTurns` (pure, from turn-extractor.ts).
 *   2. Generate summary text via `SummaryGenerator` (CognitionProvider.perform()).
 *   3. Embed the summary text via `EmbeddingService.generateEmbedding()`.
 *   4. Write `summary` and `summary_embedding` back to the `agent_transcripts` row.
 *
 * Idempotent: rows where `summary` is already non-null are skipped by default.
 * Pass `force: true` to re-generate even for already-summarized rows.
 *
 * Scoped to a single session via `runForSession()` or all sessions via `run()`.
 *
 * @see mt#1353 — this file
 * @see mt#1313 §Cognition scope
 * @see summary-generator.ts — CognitionProvider-based summary generation
 * @see per-turn-embedding-pipeline.ts — per-turn extraction (mt#1352)
 */

import { and, eq, isNull, isNotNull, sql, type SQLWrapper } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import { agentTranscriptsTable } from "../storage/schemas/agent-transcripts-schema";
import { log } from "@minsky/shared/logger";
import { getErrorMessage, getLoggableErrorSummary } from "../errors/index";
import type { EmbeddingService } from "../ai/embeddings/types";
import { extractTurns } from "./turn-extractor";
import type { AgentSessionId, RawTurnLine } from "./transcript-source";
import { SummaryGenerator } from "./summary-generator";
import type { CognitionProvider } from "../cognition/types";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface SummaryPipelineRunResult {
  /** Total transcript rows scanned. */
  transcriptsScanned: number;
  /** Transcripts skipped because summary already exists (and force=false). */
  transcriptsSkipped: number;
  /** Transcripts for which a new summary was generated and written. */
  transcriptsProcessed: number;
  /** Transcripts that encountered an error and were skipped. */
  transcriptsErrored: number;
  /** Total embedding API calls made (1 per processed transcript). */
  embeddingCallsMade: number;
}

/**
 * Rows per {@link SummaryPipeline.run} call.
 *
 * Matches {@link DEFAULT_TITLE_BATCH_SIZE} in title-pipeline.ts — the same
 * sweeper cadence drives both, and one summary costs a completion PLUS an
 * embedding call, so there is no reason to be more permissive here.
 */
export const DEFAULT_SUMMARY_BATCH_SIZE = 25;

/** `batchSize` value meaning "no limit" — a deliberate, visible opt-out (mt#3441). */
export const SUMMARY_BATCH_UNBOUNDED = 0;

export interface SummaryPipelineOptions {
  /**
   * When true, re-generate summaries even for rows that already have a
   * non-null `summary`. Default: false (idempotent skip).
   */
  force?: boolean;
  /**
   * Rows per run. Default: {@link DEFAULT_SUMMARY_BATCH_SIZE}. Pass
   * {@link SUMMARY_BATCH_UNBOUNDED} for a full pass.
   *
   * Bounded BY DEFAULT (mt#3441). Before this, `run()` selected every row in
   * `agent_transcripts` — including the `transcript` blob — with no WHERE and no
   * LIMIT, then discarded the already-summarized ~99.5% in JS. That is merely
   * wasteful for a one-shot operator command, but it is what made the pipeline
   * unsafe to put on a timer, which is why it had no automatic caller at all and
   * why summary coverage sat at 11 of 2,108 rows. The default is bounded so the
   * next caller inherits the safe shape; the full pass is opt-in at the one call
   * site that wants it.
   */
  batchSize?: number;
}

// ── Pipeline ──────────────────────────────────────────────────────────────────

export class SummaryPipeline {
  private readonly generator: SummaryGenerator;

  constructor(
    private readonly db: PostgresJsDatabase,
    private readonly cognitionProvider: CognitionProvider,
    private readonly embeddingService: EmbeddingService,
    private readonly options: SummaryPipelineOptions = {}
  ) {
    this.generator = new SummaryGenerator(cognitionProvider);
  }

  /**
   * WHERE conditions selecting summarization candidates.
   *
   * Mirrors `TitlePipeline.candidateConditions()` — an explicit array rather
   * than a conditional `undefined` passed into `and(...)`, so the force branch's
   * SQL states its intent directly instead of relying on drizzle dropping
   * undefined arguments.
   */
  private candidateConditions(): SQLWrapper[] {
    const conditions: SQLWrapper[] = [
      // A transcript with no content can never yield a summary; excluding it in
      // SQL keeps those rows from consuming the batch budget on every tick.
      isNotNull(agentTranscriptsTable.transcript),
    ];
    // force re-summarizes rows that already have a summary, so the
    // unsummarized filter is omitted rather than negated.
    if (!this.options.force) conditions.push(isNull(agentTranscriptsTable.summary));
    return conditions;
  }

  /**
   * Number of WHERE conditions the current options produce — 2 normally
   * (has-transcript AND unsummarized), 1 under `force` (has-transcript only).
   * Exposed for tests so the force branch's query shape is asserted against the
   * real builder rather than inferred from a fake DB.
   */
  candidateConditionCount(): number {
    return this.candidateConditions().length;
  }

  /**
   * Run the summary pipeline over a bounded batch of candidate rows.
   *
   * Filters and limits in SQL (mt#3441), so a run costs one bounded query plus
   * at most `batchSize` completion + embedding calls regardless of table size.
   * Each run re-queries for rows still needing a summary, which is what makes
   * repeated runs resumable without tracking a cursor.
   */
  async run(): Promise<SummaryPipelineRunResult> {
    const result: SummaryPipelineRunResult = {
      transcriptsScanned: 0,
      transcriptsSkipped: 0,
      transcriptsProcessed: 0,
      transcriptsErrored: 0,
      embeddingCallsMade: 0,
    };

    const batchSize = this.options.batchSize ?? DEFAULT_SUMMARY_BATCH_SIZE;

    let rows: Array<{
      agentSessionId: AgentSessionId;
      transcript: unknown;
    }>;
    try {
      // `summary` is no longer selected: it is a WHERE condition now, not a
      // value to re-check in JS. The transcript blob is only fetched for rows
      // that will actually be processed.
      const query = this.db
        .select({
          agentSessionId: agentTranscriptsTable.agentSessionId,
          transcript: agentTranscriptsTable.transcript,
        })
        .from(agentTranscriptsTable)
        .where(and(...this.candidateConditions()))
        // Newest first, matching TitlePipeline: the conversation an operator is
        // most likely trying to re-find is the one that most needs a summary.
        .orderBy(sql`${agentTranscriptsTable.startedAt} DESC NULLS LAST`);

      rows = batchSize === SUMMARY_BATCH_UNBOUNDED ? await query : await query.limit(batchSize);
    } catch (err) {
      log.error("SummaryPipeline: failed to load candidate transcripts", {
        error: getLoggableErrorSummary(err),
      });
      return result;
    }

    result.transcriptsScanned = rows.length;

    // eslint-disable-next-line custom/no-db-call-in-loop -- each chat waits for a model's summary
    for (const row of rows) {
      const { agentSessionId, transcript } = row;

      try {
        const processed = await this.processTranscript(agentSessionId, transcript, result);
        if (processed) {
          result.transcriptsProcessed++;
        } else {
          result.transcriptsSkipped++;
        }
      } catch (err) {
        result.transcriptsErrored++;
        log.warn(`SummaryPipeline: failed to process transcript ${agentSessionId}`, {
          error: getLoggableErrorSummary(err),
        });
      }
    }

    log.info("SummaryPipeline: run complete", {
      transcriptsScanned: result.transcriptsScanned,
      transcriptsSkipped: result.transcriptsSkipped,
      transcriptsProcessed: result.transcriptsProcessed,
      transcriptsErrored: result.transcriptsErrored,
      embeddingCallsMade: result.embeddingCallsMade,
    });

    return result;
  }

  /**
   * Run the summary pipeline for a single session by agentSessionId.
   *
   * @returns true if the summary was generated and written; false if skipped.
   */
  async runForSession(agentSessionId: AgentSessionId): Promise<boolean> {
    let rows: Array<{
      agentSessionId: AgentSessionId;
      transcript: unknown;
      summary: string | null;
    }>;
    try {
      rows = await this.db
        .select({
          agentSessionId: agentTranscriptsTable.agentSessionId,
          transcript: agentTranscriptsTable.transcript,
          summary: agentTranscriptsTable.summary,
        })
        .from(agentTranscriptsTable)
        .where(eq(agentTranscriptsTable.agentSessionId, agentSessionId));
    } catch (err) {
      throw new Error(
        `SummaryPipeline: failed to load transcript for session ${agentSessionId}: ${getErrorMessage(err)}`,
        { cause: err }
      );
    }

    if (rows.length === 0) {
      throw new Error(
        `SummaryPipeline: no transcript row found for session ${agentSessionId}. ` +
          "Run transcripts.ingest first."
      );
    }

    const row = rows[0];
    if (!row) {
      throw new Error(`SummaryPipeline: unexpected null row for session ${agentSessionId}`);
    }

    // Skip if already summarized and force=false.
    if (row.summary && !this.options.force) {
      log.debug(`SummaryPipeline: skipping ${agentSessionId} (already summarized)`);
      return false;
    }

    const fakeResult: SummaryPipelineRunResult = {
      transcriptsScanned: 1,
      transcriptsSkipped: 0,
      transcriptsProcessed: 0,
      transcriptsErrored: 0,
      embeddingCallsMade: 0,
    };

    const processed = await this.processTranscript(agentSessionId, row.transcript, fakeResult);
    return processed;
  }

  // ── Private helpers ──────────────────────────────────────────────────────────

  /**
   * Generate and write summary + summary_embedding for one transcript row.
   *
   * @returns true if summary was generated and written; false if skipped (empty transcript).
   */
  private async processTranscript(
    agentSessionId: AgentSessionId,
    transcript: unknown,
    result: SummaryPipelineRunResult
  ): Promise<boolean> {
    // Guard: transcript must be an array of raw turn lines.
    if (!Array.isArray(transcript) || transcript.length === 0) {
      log.debug(`SummaryPipeline: skipping empty/null transcript for ${agentSessionId}`);
      return false;
    }

    const rawLines = transcript as RawTurnLine[];
    const turns = extractTurns(rawLines);

    if (turns.length === 0) {
      log.debug(`SummaryPipeline: no turns extracted from ${agentSessionId}`);
      return false;
    }

    // Generate summary text via CognitionProvider.
    const summaryText = await this.generator.generateSummary(agentSessionId, turns);

    if (!summaryText) {
      log.debug(`SummaryPipeline: generator returned null for ${agentSessionId}`);
      return false;
    }

    // Generate summary embedding.
    let summaryEmbedding: number[] | null = null;
    try {
      summaryEmbedding = await this.embeddingService.generateEmbedding(
        summaryText,
        "transcript-summary"
      );
      result.embeddingCallsMade++;
    } catch (err) {
      log.warn(`SummaryPipeline: embedding failed for ${agentSessionId}`, {
        error: getLoggableErrorSummary(err),
      });
      // Still write the summary text even if embedding fails.
    }

    // Write summary and summary_embedding back to agent_transcripts.
    await this.db
      .update(agentTranscriptsTable)
      .set({
        summary: summaryText,
        summaryEmbedding: summaryEmbedding ?? undefined,
      })
      .where(eq(agentTranscriptsTable.agentSessionId, agentSessionId));

    log.debug(`SummaryPipeline: wrote summary for ${agentSessionId}`, {
      summaryLength: summaryText.length,
      hasEmbedding: summaryEmbedding !== null,
    });

    return true;
  }
}

#!/usr/bin/env bun
/**
 * mt#2022 backfill: populate `agent_transcript_attachments` for transcripts
 * already ingested before this task shipped.
 *
 * The normal ingest pipeline (`AgentTranscriptIngestService.ingestSession`)
 * uses a timestamp-based high-water-mark to skip already-seen lines. After
 * mt#2022 ships, attachments are written alongside turn rows on each new
 * ingest — but lines *before* the HWM never get re-streamed. This script
 * bypasses the HWM for attachment writes only, walking every session's JSONL
 * end-to-end and inserting any missing attachment rows. PK collisions
 * (`ON CONFLICT DO NOTHING`) make re-runs idempotent.
 *
 * Preview missing rows (read only):
 *   bun scripts/backfill-agent-transcript-attachments.ts
 * Insert them after checking the preview:
 *   bun scripts/backfill-agent-transcript-attachments.ts --execute
 *
 * Env-gated: requires the standard Minsky Postgres config to be available
 * (the script loads the canonical DB connection). Exits with a clear SKIP
 * message if the DB connection cannot be established.
 *
 * @see mt#2022 — substrate extension; this script
 */

// tsyringe reflect polyfill. MUST be static and first — the domain imports
// below reach tsyringe-decorated code, and without this the first decorator
// throws "tsyringe requires a reflect polyfill". The failure was MASKED here:
// the error surfaced only after this script's own "SKIP: failed to initialize
// DB connection — Postgres not available in this environment" message, so a
// reader would conclude the environment lacked a DB rather than that the
// script was broken outright (mt#3178; same class as mt#3019 / mt#3176).
import "reflect-metadata";

import { eq, inArray } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";

import { ClaudeCodeTranscriptSource } from "@minsky/domain/transcripts/claude-code-transcript-source";
import type {
  AgentSessionId,
  RawTurnLine,
  TranscriptSource,
} from "@minsky/domain/transcripts/transcript-source";
import { readJsonlObjects, type JsonlOpenOptions } from "@minsky/domain/transcripts/jsonl-lines";
import { isSidecarLineType } from "@minsky/domain/transcripts/transcript-source";
import {
  type AttachmentRow,
  buildAttachmentRow,
} from "@minsky/domain/transcripts/attachment-row-builder";
import { agentTranscriptsTable } from "@minsky/domain/storage/schemas/agent-transcripts-schema";
import { agentTranscriptAttachmentsTable } from "@minsky/domain/storage/schemas/agent-transcript-attachments-schema";
import { log } from "../src/utils/logger";
import { getLoggableErrorSummary } from "@minsky/domain/errors";
import { bootstrapDb } from "./lib/backfill-common";

const EXECUTE = "--execute";
// Match the transcript turn backfill's page size and bound each JSONB insert.
const BATCH_SIZE = 100;

interface BackfillDeps {
  connect: () => Promise<PostgresJsDatabase>;
  source: Pick<TranscriptSource, "discoverSessions" | "isRetainedLine" | "getJsonlTimestamp">;
  readLines: (path: string) => AsyncIterable<Record<string, unknown>>;
}

export function readAttachmentLines(path: string, open?: JsonlOpenOptions["open"]) {
  // A vanished file must make the preview incomplete. The default reader
  // treats open failures as empty files to let a later ingest retry them.
  return readJsonlObjects(path, undefined, { open, throwOnOpenError: true });
}

async function loadExistingKeys(db: PostgresJsDatabase, ids: AgentSessionId[]) {
  // A parent without attachments produces a null index. A missing parent produces
  // no entry at all, so we can skip its files without risking a foreign-key error.
  const keys = await db
    .select({
      agentSessionId: agentTranscriptsTable.agentSessionId,
      lineIndex: agentTranscriptAttachmentsTable.lineIndex,
    })
    .from(agentTranscriptsTable)
    .leftJoin(
      agentTranscriptAttachmentsTable,
      eq(agentTranscriptsTable.agentSessionId, agentTranscriptAttachmentsTable.agentSessionId)
    )
    .where(inArray(agentTranscriptsTable.agentSessionId, ids));

  const existing = new Map<string, Set<number>>();
  for (const { agentSessionId, lineIndex } of keys) {
    const indices = existing.get(agentSessionId) ?? new Set<number>();
    if (lineIndex !== null) indices.add(lineIndex);
    existing.set(agentSessionId, indices);
  }
  return existing;
}

async function scanFile(
  { source, readLines }: BackfillDeps,
  agentSessionId: AgentSessionId,
  jsonlPath: string,
  existing: Set<number>
) {
  const rows: AttachmentRow[] = [];
  let scanned = 0;
  for await (const object of readLines(jsonlPath)) {
    const line = object as RawTurnLine;
    // Match ingestSession's line indices, including non-attachment content.
    if (!source.isRetainedLine(line) || isSidecarLineType(line)) continue;
    const lineIndex = scanned++;
    if (existing.has(lineIndex)) continue;

    const tsStr = source.getJsonlTimestamp(line);
    const tsDate = tsStr ? new Date(tsStr) : null;
    const timestamp = tsDate && !isNaN(tsDate.getTime()) ? tsDate : null;

    const row = buildAttachmentRow(agentSessionId, lineIndex, line, timestamp);
    if (row !== null) rows.push(row);
  }
  return { rows, scanned };
}

async function insertRows(db: PostgresJsDatabase, rows: AttachmentRow[]) {
  // Another writer can fill a gap after the preview query. Count only our writes.
  const inserted = await db
    .insert(agentTranscriptAttachmentsTable)
    .values(rows)
    .onConflictDoNothing()
    .returning({ lineIndex: agentTranscriptAttachmentsTable.lineIndex });
  return inserted.length;
}

interface ScanCounts {
  sessionsScanned: number;
  sessionsErrored: number;
  linesScanned: number;
}

async function* missingRows(db: PostgresJsDatabase, deps: BackfillDeps, counts: ScanCounts) {
  // Match the original ID lookup: only the first path owns its line indices.
  // Another copy can contain unrelated content at the same index.
  const paths = new Map<AgentSessionId, string>();
  for await (const { agentSessionId, jsonlPath } of deps.source.discoverSessions()) {
    if (!paths.has(agentSessionId)) paths.set(agentSessionId, jsonlPath);
  }

  const files = [...paths];
  for (let start = 0; start < files.length; start += BATCH_SIZE) {
    const page = files.slice(start, start + BATCH_SIZE);
    const existing = await loadExistingKeys(
      db,
      page.map(([id]) => id)
    );
    for (const [id, path] of page) {
      const indices = existing.get(id);
      if (!indices) continue;
      let result;
      try {
        result = await scanFile(deps, id, path, indices);
      } catch (err) {
        counts.sessionsErrored++;
        log.warn(`Backfill failed for conversation ${id}`, {
          error: getLoggableErrorSummary(err),
        });
        continue;
      }

      counts.sessionsScanned++;
      counts.linesScanned += result.scanned;
      yield* result.rows;
    }
  }
}

export async function runAttachmentBackfill(argv: readonly string[], deps: BackfillDeps) {
  const execute = argv.length === 1 && argv[0] === EXECUTE;
  let db: PostgresJsDatabase;
  try {
    db = await deps.connect();
  } catch (err) {
    return { mode: "skip", exitCode: 0, error: getLoggableErrorSummary(err) } as const;
  }

  const counts = { sessionsScanned: 0, sessionsErrored: 0, linesScanned: 0 };
  const pending: AttachmentRow[] = [];
  let rows = 0;
  for await (const row of missingRows(db, deps, counts)) {
    if (!execute) {
      rows++;
      continue;
    }
    pending.push(row);
    if (pending.length === BATCH_SIZE) rows += await insertRows(db, pending.splice(0));
  }
  if (pending.length) rows += await insertRows(db, pending);

  return {
    mode: execute ? "execute" : "preview",
    ...counts,
    rows,
    exitCode: counts.sessionsErrored > 0 ? 1 : 0,
  } as const;
}

export async function main(argv: readonly string[], deps: BackfillDeps) {
  const result = await runAttachmentBackfill(argv, deps);
  if (result.mode === "skip") {
    console.error(
      "SKIP: failed to initialize DB connection — Postgres not available in this environment."
    );
    console.error(result.error);
    return result.exitCode;
  }

  const preview = result.mode === "preview";
  console.log(preview ? "Backfill preview:" : "Backfill complete:");
  console.log(`  sessions scanned: ${result.sessionsScanned}`);
  console.log(`  sessions errored: ${result.sessionsErrored}`);
  console.log(`  lines scanned: ${result.linesScanned}`);
  console.log(`  rows ${preview ? "that would be inserted" : "inserted"}: ${result.rows}`);
  if (preview && result.exitCode === 0)
    console.log(`To insert, run: bun scripts/backfill-agent-transcript-attachments.ts ${EXECUTE}`);
  return result.exitCode;
}

if (import.meta.main) {
  main(process.argv.slice(2), {
    connect: bootstrapDb,
    source: new ClaudeCodeTranscriptSource(),
    readLines: readAttachmentLines,
  })
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error("Backfill crashed:", getLoggableErrorSummary(err));
      process.exit(1);
    });
}

#!/usr/bin/env bun
/**
 * Fills the messages the principal typed while a chat was working into chats that
 * were stored before the ingest read them (mt#5947).
 *
 * Such a message is an `attachment` line of type `queued_command`. Every line of a
 * chat is kept in `transcript_lines` with its place in the file, so the readable
 * transcript (`agent_transcripts.transcript`) can be given the line at its place:
 * after the nearest stored line that stands before it in the file. The turns are then
 * written again from the transcript. No turn changes its number: a chat where one
 * would is left alone and counted.
 *
 * A dry run by default: it reads and reports numbers, nothing else. It prints no
 * text of any message and no chat id.
 *
 * The database is never taken from the configuration. It has to be named:
 *
 *   bun scripts/fill-in-queued-messages.ts --database-url <url>
 *   bun scripts/fill-in-queued-messages.ts --database-url <url> --chat <id>
 *   bun scripts/fill-in-queued-messages.ts --database-url <url> --execute --expect-lines <n>
 *
 * `--execute` needs `--expect-lines` with the number of lines the dry run reported.
 * If the plan has changed since, nothing is written.
 *
 * What it costs to run with `--execute`: one transaction per chat, which rewrites
 * that chat's stored transcript once. Each turn that gains text loses its embedding
 * and is embedded again by the regular pass. Inserting a line in the middle shifts
 * the line numbers the Cockpit's context view uses for that chat.
 *
 * Not filled in: a queued line that is stored only in `agent_transcript_attachments`
 * (a chat whose lines were never captured) has no place among the others. Those are
 * counted.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import type { ConversationId } from "@minsky/domain/ids";
import { agentTranscriptAttachmentsTable } from "@minsky/domain/storage/schemas/agent-transcript-attachments-schema";
import { agentTranscriptsTable } from "@minsky/domain/storage/schemas/agent-transcripts-schema";
import { transcriptLinesTable } from "@minsky/domain/storage/schemas/transcript-lines-schema";
import {
  QUEUED_COMMAND_ATTACHMENT_TYPE,
  queuedPrincipalText,
} from "@minsky/domain/transcripts/queued-message";
import { appendWaitingLinesLocked, lockChat } from "@minsky/domain/transcripts/stored-transcript";
import type { RawTurnLine } from "@minsky/domain/transcripts/transcript-source";
import { extractTurns } from "@minsky/domain/transcripts/turn-extractor";
import { classifyWriteOutcome, writeStoredTurns } from "@minsky/domain/transcripts/turn-writer";

const lines = transcriptLinesTable;
const ATTACHMENT = "attachment";
const isQueuedLine = sql`${lines.line} -> 'attachment' ->> 'type' = ${QUEUED_COMMAND_ATTACHMENT_TYPE}`;

/** A captured line with its place in the chat's file. */
export interface PlacedLine {
  place: number;
  line: RawTurnLine;
}

export interface ChatPlan {
  /** The transcript with the missing lines at their places. */
  transcript: RawTurnLine[];
  linesToInsert: number;
  /** Turns whose user text is another one afterwards. */
  turnsThatChange: number;
  /** False when a turn would change its number or its assistant side. Such a chat is left alone. */
  keepsItsTurns: boolean;
  /** His queued lines without a `uuid`: they cannot be told from a line that is stored. */
  linesWithoutId: number;
}

const uuidOf = (line: RawTurnLine): string | null =>
  typeof line.uuid === "string" ? line.uuid : null;

/**
 * Where his queued lines go in a stored transcript.
 *
 * @param stored - `agent_transcripts.transcript` as it is.
 * @param places - For the stored kinds of line: `uuid` to its first place in the file.
 * @param queued - The captured `queued_command` lines of the chat, by anyone.
 */
export function planChat(
  stored: RawTurnLine[],
  places: ReadonlyMap<string, number>,
  queued: PlacedLine[]
): ChatPlan {
  const held = new Set(stored.map(uuidOf));
  const his = queued.filter(({ line }) => queuedPrincipalText(line) !== null);
  const linesWithoutId = his.filter(({ line }) => uuidOf(line) === null).length;
  const missing = new Map<string, PlacedLine>();
  for (const entry of [...his].sort((a, b) => a.place - b.place)) {
    const uuid = uuidOf(entry.line);
    if (uuid !== null && !held.has(uuid) && !missing.has(uuid)) missing.set(uuid, entry);
  }

  // Each missing line goes after the last stored line that stands before it in the file.
  const after = new Map<number, RawTurnLine[]>();
  for (const { place, line } of missing.values()) {
    let anchor = -1;
    stored.forEach((other, i) => {
      const at = places.get(uuidOf(other) ?? "");
      if (at !== undefined && at < place) anchor = i;
    });
    after.set(anchor, [...(after.get(anchor) ?? []), line]);
  }
  const transcript = [
    ...(after.get(-1) ?? []),
    ...stored.flatMap((line, i) => [line, ...(after.get(i) ?? [])]),
  ];

  const before = extractTurns(stored);
  const turns = extractTurns(transcript);
  const sameSide = (i: number): boolean =>
    turns[i]?.assistantText === before[i]?.assistantText &&
    Bun.deepEquals(turns[i]?.toolCalls, before[i]?.toolCalls);
  return {
    transcript,
    linesToInsert: missing.size,
    turnsThatChange: turns.filter((turn, i) => turn.userText !== before[i]?.userText).length,
    keepsItsTurns: turns.length === before.length && turns.every((_, i) => sameSide(i)),
    linesWithoutId,
  };
}

/** The plan is not the one the caller expected. Its message holds numbers only. */
export class PlanChangedError extends Error {}

export interface FillInOptions {
  execute: boolean;
  /** Only these chats. */
  chats?: string[];
  /** With `execute`: the number of lines a dry run reported. Another number stops the run. */
  expectLines?: number;
}

export interface FillInReport {
  /** Chats that hold a captured queued message of his. */
  chatsWithHisQueuedLines: number;
  chatsToChange: number;
  linesToInsert: number;
  turnsThatGainText: number;
  /** Chats left alone because a turn would change its number. */
  chatsLeftAlone: number;
  linesWithoutId: number;
  /** His queued lines that only `agent_transcript_attachments` holds. Not filled in. */
  linesOnlyInAttachments: number;
  chatsChanged: number;
  chatsFailed: number;
}

async function loadChat(
  db: PostgresJsDatabase,
  chat: string
): Promise<{ stored: RawTurnLine[]; places: Map<string, number> }> {
  const [row] = await db
    .select({ transcript: agentTranscriptsTable.transcript })
    .from(agentTranscriptsTable)
    .where(eq(agentTranscriptsTable.agentSessionId, chat as ConversationId))
    .limit(1);
  const placed = await db
    .select({
      uuid: sql<string | null>`${lines.line} ->> 'uuid'`,
      place: sql<number>`min(${lines.lineOrdinal})`,
    })
    .from(lines)
    .where(and(eq(lines.agentSessionId, chat), inArray(lines.lineType, ["user", "assistant"])))
    .groupBy(sql`1`);
  const places = new Map<string, number>();
  for (const { uuid, place } of placed) if (uuid !== null) places.set(uuid, Number(place));
  return {
    stored: Array.isArray(row?.transcript) ? (row.transcript as RawTurnLine[]) : [],
    places,
  };
}

/** Plans the fill-in for the chats of a database and, with `execute`, carries it out. */
export async function fillInChats(
  db: PostgresJsDatabase,
  { execute, chats, expectLines }: FillInOptions
): Promise<FillInReport> {
  const captured = await db
    .select({ chat: lines.agentSessionId, place: lines.lineOrdinal, line: lines.line })
    .from(lines)
    .where(
      and(
        eq(lines.lineType, ATTACHMENT),
        isQueuedLine,
        chats ? inArray(lines.agentSessionId, chats) : undefined
      )
    )
    .orderBy(asc(lines.agentSessionId), asc(lines.lineOrdinal));
  const byChat = new Map<string, PlacedLine[]>();
  const capturedIds = new Set<string>();
  for (const { chat, place, line } of captured) {
    const entry = { place, line: line as RawTurnLine };
    if (queuedPrincipalText(entry.line) === null) continue;
    byChat.set(chat, [...(byChat.get(chat) ?? []), entry]);
    capturedIds.add(`${chat}\n${uuidOf(entry.line)}`);
  }

  const a = agentTranscriptAttachmentsTable;
  const onlyAttached = await db
    .select({ chat: a.agentSessionId, content: a.content })
    .from(a)
    .where(
      and(
        eq(a.attachmentType, QUEUED_COMMAND_ATTACHMENT_TYPE),
        chats ? inArray(a.agentSessionId, chats as ConversationId[]) : undefined
      )
    );

  const report: FillInReport = {
    chatsWithHisQueuedLines: byChat.size,
    chatsToChange: 0,
    linesToInsert: 0,
    turnsThatGainText: 0,
    chatsLeftAlone: 0,
    linesWithoutId: 0,
    linesOnlyInAttachments: onlyAttached.filter(
      ({ chat, content }) =>
        queuedPrincipalText(content) !== null &&
        !capturedIds.has(`${chat}\n${uuidOf(content as RawTurnLine)}`)
    ).length,
    chatsChanged: 0,
    chatsFailed: 0,
  };

  // One chat at a time, on purpose: a plan needs the chat's whole transcript, and a
  // change holds the chat's lock. Chats that hold no queued message of his are not read.
  const toChange: string[] = [];
  for (const [chat, queued] of byChat) {
    const { stored, places } = await loadChat(db, chat);
    const plan = planChat(stored, places, queued);
    report.linesWithoutId += plan.linesWithoutId;
    if (plan.linesToInsert === 0) continue;
    if (!plan.keepsItsTurns) {
      report.chatsLeftAlone++;
      continue;
    }
    report.chatsToChange++;
    report.linesToInsert += plan.linesToInsert;
    report.turnsThatGainText += plan.turnsThatChange;
    toChange.push(chat);
  }

  if (!execute) return report;
  if (expectLines !== undefined && expectLines !== report.linesToInsert) {
    throw new PlanChangedError(
      `The plan inserts ${report.linesToInsert} line(s), not the ${expectLines} given with ` +
        `--expect-lines. Nothing was written. Run without --execute and compare.`
    );
  }

  for (const chat of toChange) {
    try {
      await db.transaction(async (tx) => {
        await lockChat(tx, chat);
        await appendWaitingLinesLocked(tx, chat);
        // Planned again under the lock: an ingest may have stored lines in the meantime.
        const { stored, places } = await loadChat(tx, chat);
        const plan = planChat(stored, places, byChat.get(chat) ?? []);
        if (plan.linesToInsert === 0 || !plan.keepsItsTurns) return;
        await tx
          .update(agentTranscriptsTable)
          .set({ transcript: plan.transcript })
          .where(eq(agentTranscriptsTable.agentSessionId, chat as ConversationId));
        const { result } = await writeStoredTurns(tx, chat);
        if (classifyWriteOutcome(result).bucket === "errored") {
          throw new Error("the turns could not be written", { cause: result.firstError });
        }
        report.chatsChanged++;
      });
    } catch (err) {
      report.chatsFailed++;
      // The chat's id stays out of the output: its place in the run is enough to find it.
      console.error(
        `chat ${toChange.indexOf(chat) + 1} of ${toChange.length} was left as it was: ` +
          `${err instanceof Error ? err.name : "error"}`
      );
    }
  }
  return report;
}

function argument(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
}

async function main(argv: string[]): Promise<number> {
  const url = argument(argv, "--database-url");
  const execute = argv.includes("--execute");
  const chat = argument(argv, "--chat");
  const expected = argument(argv, "--expect-lines");
  if (!url) {
    console.error(
      "Name the database: --database-url <url>. It is never taken from the configuration."
    );
    return 2;
  }
  if (execute && (expected === undefined || !/^\d+$/.test(expected))) {
    console.error("--execute needs --expect-lines <n>: the number of lines the dry run reported.");
    return 2;
  }
  const { hostname, port, pathname } = new URL(url);
  console.log(`Database: ${hostname}:${port || "5432"}${pathname}`);
  console.log(execute ? "Mode: EXECUTE" : "Mode: dry run (nothing is written)");

  const client = postgres(url, { max: 2, onnotice: () => {} });
  try {
    const report = await fillInChats(drizzle(client), {
      execute,
      chats: chat ? [chat] : undefined,
      expectLines: expected === undefined ? undefined : Number(expected),
    });
    console.log(JSON.stringify(report, null, 2));
    if (!execute && report.linesToInsert > 0) {
      console.log(
        `To write: add --execute --expect-lines ${report.linesToInsert} (needs the owner's yes).`
      );
    }
    return report.chatsFailed > 0 ? 1 : 0;
  } catch (err) {
    // A database error carries the statement and its values, which are chat contents:
    // only its kind is printed. intentional-swallow: reported by the exit code
    console.error(
      err instanceof PlanChangedError ? err.message : `Stopped: ${(err as Error)?.name}`
    );
    return 1;
  } finally {
    await client.end({ timeout: 5 });
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}

#!/usr/bin/env bun
/**
 * Fills the messages the principal typed while a chat was working into chats that
 * were stored before the ingest read them (mt#5947).
 *
 * Such a message is an `attachment` line of type `queued_command`. The readable
 * transcript (`agent_transcripts.transcript`) is given the line at its place, and the
 * turns are written again from the transcript. The place comes from one of two stores:
 *
 * - `transcript_lines` keeps every line with its place in the file: the line goes
 *   after the nearest stored line that stands before it there.
 * - A chat from before lines were captured has the line only in
 *   `agent_transcript_attachments`, with the id of the line it follows (`parent_uuid`).
 *   That chain is followed, through other attachment rows, to a line the transcript
 *   holds, and the line goes after that one. Measured on 84 such lines in 15 chat
 *   files: the chain led to the same line as the place in the file, every time.
 *   A line whose chain reaches no stored line is counted and left out.
 *
 * No turn changes its number: a chat where one would is left alone and counted. A
 * message sent after the chat's last answer becomes a new last turn.
 *
 * A dry run by default: it reads and reports numbers, nothing else. It prints no
 * text of any message and no chat id.
 *
 * Use Minsky's configured connection. Reserve --database-url for disposable test databases.
 *
 *   bun scripts/fill-in-queued-messages.ts --configured
 *   bun scripts/fill-in-queued-messages.ts --configured --chat <id>
 *   bun scripts/fill-in-queued-messages.ts --configured --execute --expect-lines <n>
 *
 * `--execute` needs `--expect-lines` with the number of lines the dry run reported.
 * If the plan has changed since, nothing is written.
 *
 * What it costs to run with `--execute`: one transaction per chat, which rewrites
 * that chat's stored transcript once. Each turn that gains text loses its embedding
 * and is embedded again by the regular pass. Inserting a line in the middle shifts
 * the line numbers the Cockpit's context view uses for that chat.
 */
import "reflect-metadata";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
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
import { createPostgresClientWithOptionalTls } from "@minsky/domain/persistence/postgres-tls";
import type { DispatchStamp } from "@minsky/shared/dispatch-stamp";
import {
  DISPATCH_BRIEF_ORIGIN,
  withWorkerLaunch,
} from "@minsky/domain/transcripts/user-line-origin";
import {
  extractTurns,
  WORKER_CONVERSATION_PREFIX,
} from "@minsky/domain/transcripts/turn-extractor";
import { classifyWriteOutcome, writeStoredTurns } from "@minsky/domain/transcripts/turn-writer";

const lines = transcriptLinesTable;
const attachments = agentTranscriptAttachmentsTable;
const ATTACHMENT = "attachment";
const isQueuedLine = sql`${lines.line} -> 'attachment' ->> 'type' = ${QUEUED_COMMAND_ATTACHMENT_TYPE}`;

/** A captured line with its place in the chat's file. */
export interface PlacedLine {
  place: number;
  line: RawTurnLine;
}

/** A queued line as `agent_transcript_attachments` holds it. */
export interface AttachedLine {
  lineIndex: number;
  /** The id of the line it follows in the chat. */
  parentUuid: string | null;
  line: RawTurnLine;
}

/** What `agent_transcript_attachments` holds of a chat, as far as placing needs it. */
export interface AttachedLines {
  /** The chat's `queued_command` rows, by anyone. */
  queued: AttachedLine[];
  /** For every attachment row of the chat: the line's id to the id of the line it follows. */
  parents: ReadonlyMap<string, string | null>;
}

export interface ChatPlan {
  /** The transcript with the missing lines at their places. */
  transcript: RawTurnLine[];
  linesToInsert: number;
  /** Inserted messages whose turn keeps the dispatch brief's origin. */
  linesJoinedToBrief: number;
  /** Of those, the lines placed by the line they follow, for want of a place in the file. */
  linesPlacedByParent: number;
  /** His queued lines that neither store can place. Left out. */
  linesWithoutPlace: number;
  /** Turns whose user text is another one afterwards, a new last turn included. */
  turnsThatChange: number;
  /** False when a turn would change its number or its assistant side. Such a chat is left alone. */
  keepsItsTurns: boolean;
  /** His queued lines without a `uuid`: they cannot be told from a line that is stored. */
  linesWithoutId: number;
}

const uuidOf = (line: RawTurnLine): string | null =>
  typeof line.uuid === "string" ? line.uuid : null;

const isHis = ({ line }: { line: RawTurnLine }): boolean => queuedPrincipalText(line) !== null;

/** The stored line that a chain of parents leads to, as its index in `stored`, or null. */
function anchorByParent(
  parentUuid: string | null,
  indexOf: ReadonlyMap<string, number>,
  parents: ReadonlyMap<string, string | null>
): number | null {
  const visited = new Set<string>();
  let uuid = parentUuid;
  while (uuid !== null && !visited.has(uuid)) {
    const index = indexOf.get(uuid);
    if (index !== undefined) return index;
    visited.add(uuid);
    uuid = parents.get(uuid) ?? null;
  }
  return null;
}

/**
 * Where his queued lines go in a stored transcript.
 *
 * @param stored - `agent_transcripts.transcript` as it is.
 * @param places - For the kinds of line the transcript holds: `uuid` to its first place in the file.
 * @param queued - The captured `queued_command` lines of the chat, by anyone.
 * @param attached - What the attachments hold of the chat. A line that is also captured goes by its place.
 */
export function planChat(
  stored: RawTurnLine[],
  places: ReadonlyMap<string, number>,
  queued: PlacedLine[],
  attached: AttachedLines = { queued: [], parents: new Map() },
  launch: DispatchStamp | null = null
): ChatPlan {
  const indexOf = new Map<string, number>();
  stored.forEach((line, i) => {
    const uuid = uuidOf(line);
    if (uuid !== null && !indexOf.has(uuid)) indexOf.set(uuid, i);
  });
  const captured = queued.filter(isHis);
  const onlyAttached = attached.queued.filter(isHis);
  const linesWithoutId = [...captured, ...onlyAttached].filter(
    ({ line }) => uuidOf(line) === null
  ).length;

  // Lines to insert, by the index of the stored line each one follows (-1: before all).
  const after = new Map<number, RawTurnLine[]>();
  const taken = new Set<string>();
  const insertAfter = (anchor: number, line: RawTurnLine, uuid: string) => {
    after.set(anchor, [...(after.get(anchor) ?? []), line]);
    taken.add(uuid);
  };

  for (const { place, line } of [...captured].sort((a, b) => a.place - b.place)) {
    const uuid = uuidOf(line);
    if (uuid === null || indexOf.has(uuid) || taken.has(uuid)) continue;
    let anchor = -1;
    stored.forEach((other, i) => {
      const at = places.get(uuidOf(other) ?? "");
      if (at !== undefined && at < place) anchor = i;
    });
    insertAfter(anchor, line, uuid);
  }
  const placedByFile = taken.size;

  let linesWithoutPlace = 0;
  for (const { parentUuid, line } of [...onlyAttached].sort((a, b) => a.lineIndex - b.lineIndex)) {
    const uuid = uuidOf(line);
    if (uuid === null || indexOf.has(uuid) || taken.has(uuid)) continue;
    const anchor = anchorByParent(parentUuid, indexOf, attached.parents);
    if (anchor === null) linesWithoutPlace++;
    else insertAfter(anchor, line, uuid);
  }

  const transcript = [
    ...(after.get(-1) ?? []),
    ...stored.flatMap((line, i) => [line, ...(after.get(i) ?? [])]),
  ];

  // Match writeStoredTurns, but keep its launch stamp out of the persisted transcript.
  const before = extractTurns(withWorkerLaunch(stored, launch));
  const forExtraction = withWorkerLaunch(transcript, launch);
  const turns = extractTurns(forExtraction);
  const sameSide = (i: number): boolean =>
    turns[i]?.assistantText === before[i]?.assistantText &&
    Bun.deepEquals(turns[i]?.toolCalls, before[i]?.toolCalls);
  // A message sent after the last answer is a new last turn: it has no assistant side.
  const added = turns.slice(before.length);
  return {
    transcript,
    linesToInsert: taken.size,
    linesJoinedToBrief:
      taken.size && turns.some((turn) => turn.userOrigin === DISPATCH_BRIEF_ORIGIN)
        ? countJoinedToBrief(forExtraction, taken)
        : 0,
    linesPlacedByParent: taken.size - placedByFile,
    linesWithoutPlace,
    turnsThatChange: turns.filter((turn, i) => turn.userText !== before[i]?.userText).length,
    keepsItsTurns:
      turns.length >= before.length &&
      before.every((_, i) => sameSide(i)) &&
      added.every((turn) => turn.assistantText === null && turn.toolCalls === null),
    linesWithoutId,
  };
}

/**
 * Replay the same pairing with a marker on each inserted prompt. Counting changed
 * turns would undercount multiple messages, and matching their text would also
 * count identical older prompts. JSONB cannot contain NUL, so the marker is unique.
 */
function countJoinedToBrief(transcript: RawTurnLine[], inserted: Set<string>): number {
  const marker = "\u0000";
  const marked = transcript.map((line) => {
    const uuid = uuidOf(line);
    if (uuid === null || !inserted.has(uuid)) return line;
    const attachment = line.attachment as Record<string, unknown>;
    return { ...line, attachment: { ...attachment, prompt: marker } };
  });
  return extractTurns(marked).reduce((count, turn) => {
    if (turn.userOrigin !== DISPATCH_BRIEF_ORIGIN || !turn.userText) return count;
    return count + turn.userText.split(marker).length - 1;
  }, 0);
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
  /** Chats that hold a queued message of his, in either store. */
  chatsWithHisQueuedLines: number;
  chatsToChange: number;
  linesToInsert: number;
  /** Inserted messages whose turn keeps the dispatch brief's origin. */
  linesJoinedToBrief: number;
  /** Of `linesToInsert`: placed by the line they follow, in chats whose lines were not captured. */
  linesPlacedByParent: number;
  turnsThatGainText: number;
  /** Chats left alone because a turn would change its number. */
  chatsLeftAlone: number;
  linesWithoutId: number;
  /** His queued lines that only the attachments hold and whose parents lead to no stored line. */
  linesWithoutPlace: number;
  chatsChanged: number;
  chatsFailed: number;
}

/** What is stored of one chat: its transcript, the places of its lines, and its attachment rows' parents. */
async function loadChat(
  db: PostgresJsDatabase,
  chat: string,
  withParents: boolean
): Promise<{
  stored: RawTurnLine[];
  places: Map<string, number>;
  parents: Map<string, string | null>;
}> {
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
    .where(
      and(
        eq(lines.agentSessionId, chat),
        or(
          inArray(lines.lineType, ["user", "assistant"]),
          and(eq(lines.lineType, ATTACHMENT), isQueuedLine)
        )
      )
    )
    .groupBy(sql`1`);
  const places = new Map<string, number>();
  for (const { uuid, place } of placed) if (uuid !== null) places.set(uuid, Number(place));

  const parents = new Map<string, string | null>();
  if (withParents) {
    const rows = await db
      .select({
        uuid: sql<string | null>`${attachments.content} ->> 'uuid'`,
        parentUuid: attachments.parentUuid,
      })
      .from(attachments)
      .where(eq(attachments.agentSessionId, chat as ConversationId));
    for (const { uuid, parentUuid } of rows) if (uuid !== null) parents.set(uuid, parentUuid);
  }
  return {
    stored: Array.isArray(row?.transcript) ? (row.transcript as RawTurnLine[]) : [],
    places,
    parents,
  };
}

type LaunchRow = {
  chat: string;
  spawnParent: string | null;
  spawnTool: string | null;
  hookParent: string | null;
  hookTool: string | null;
};

/**
 * Match findWorkerLaunch's precedence, but fetch all workers in one statement.
 * A preview cannot use the writer's best-effort fallback on query failure.
 */
export async function loadWorkerLaunches(
  chats: string[],
  query: (statement: ReturnType<typeof sql>) => Promise<LaunchRow[]>
): Promise<Map<string, DispatchStamp>> {
  const launches = new Map<string, DispatchStamp>();
  const workers = chats.filter((chat) => chat.startsWith(WORKER_CONVERSATION_PREFIX));
  if (!workers.length) return launches;
  const rows = await query(sql`
    SELECT w.chat, s.parent_agent_session_id AS "spawnParent", s.parent_tool_use_id AS "spawnTool",
           h.parent_agent_session_id AS "hookParent", h.parent_tool_use_id AS "hookTool"
    FROM jsonb_array_elements_text(${JSON.stringify(workers)}::jsonb) AS w(chat)
    LEFT JOIN LATERAL (
      SELECT parent_agent_session_id, parent_tool_use_id FROM agent_spawns
      WHERE child_agent_session_id = w.chat AND parent_tool_use_id IS NOT NULL
      ORDER BY spawned_at DESC NULLS LAST LIMIT 1
    ) s ON true
    LEFT JOIN LATERAL (
      SELECT parent_agent_session_id, parent_tool_use_id FROM subagent_invocations
      WHERE agent_session_id IN (w.chat, substr(w.chat, ${WORKER_CONVERSATION_PREFIX.length + 1}::int))
        AND parent_tool_use_id IS NOT NULL
        AND (coalesce(s.parent_agent_session_id, '') = '' OR coalesce(s.parent_tool_use_id, '') = '')
      ORDER BY started_at DESC LIMIT 1
    ) h ON true
  `);
  for (const { chat, spawnParent, spawnTool, hookParent, hookTool } of rows) {
    if (spawnParent && spawnTool) {
      launches.set(chat, { parentAgentSessionId: spawnParent, parentToolUseId: spawnTool });
    } else if (hookParent && hookTool) {
      launches.set(chat, { parentAgentSessionId: hookParent, parentToolUseId: hookTool });
    }
  }
  return launches;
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
  const attachedRows = await db
    .select({
      chat: attachments.agentSessionId,
      lineIndex: attachments.lineIndex,
      parentUuid: attachments.parentUuid,
      content: attachments.content,
    })
    .from(attachments)
    .where(
      and(
        eq(attachments.attachmentType, QUEUED_COMMAND_ATTACHMENT_TYPE),
        chats ? inArray(attachments.agentSessionId, chats as ConversationId[]) : undefined
      )
    );

  const byChat = new Map<string, { queued: PlacedLine[]; attached: AttachedLine[] }>();
  const ofChat = (chat: string) => {
    const entry = byChat.get(chat) ?? { queued: [], attached: [] };
    byChat.set(chat, entry);
    return entry;
  };
  for (const { chat, place, line } of captured) {
    const entry = { place, line: line as RawTurnLine };
    if (isHis(entry)) ofChat(chat).queued.push(entry);
  }
  for (const { chat, lineIndex, parentUuid, content } of attachedRows) {
    const entry = { lineIndex, parentUuid, line: content as RawTurnLine };
    if (isHis(entry)) ofChat(chat).attached.push(entry);
  }

  const report: FillInReport = {
    chatsWithHisQueuedLines: byChat.size,
    chatsToChange: 0,
    linesToInsert: 0,
    linesJoinedToBrief: 0,
    linesPlacedByParent: 0,
    turnsThatGainText: 0,
    chatsLeftAlone: 0,
    linesWithoutId: 0,
    linesWithoutPlace: 0,
    chatsChanged: 0,
    chatsFailed: 0,
  };

  const launches = await loadWorkerLaunches([...byChat.keys()], (statement) =>
    db.execute<LaunchRow>(statement)
  );
  const planOf = async (database: PostgresJsDatabase, chat: string): Promise<ChatPlan> => {
    const { queued, attached } = ofChat(chat);
    const { stored, places, parents } = await loadChat(database, chat, attached.length > 0);
    const launch = launches.get(chat) ?? null;
    return planChat(stored, places, queued, { queued: attached, parents }, launch);
  };

  // One chat at a time, on purpose: a plan needs the chat's whole transcript, and a
  // change holds the chat's lock. Chats that hold no queued message of his are not read.
  const toChange: string[] = [];
  for (const chat of byChat.keys()) {
    const plan = await planOf(db, chat);
    report.linesWithoutId += plan.linesWithoutId;
    report.linesWithoutPlace += plan.linesWithoutPlace;
    if (plan.linesToInsert === 0) continue;
    if (!plan.keepsItsTurns) {
      report.chatsLeftAlone++;
      continue;
    }
    report.chatsToChange++;
    report.linesJoinedToBrief += plan.linesJoinedToBrief;
    report.linesToInsert += plan.linesToInsert;
    report.linesPlacedByParent += plan.linesPlacedByParent;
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
        const plan = await planOf(tx, chat);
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
      // intentional-swallow: counted and reported by the exit code. The chat's id and the
      // error's text stay out of the output: a database error carries chat contents.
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

// Resolve the same target as the CLI without booting a provider that may run migrations.
async function configuredUrl(): Promise<string | undefined> {
  const { initializeConfiguration, CustomConfigFactory, getConfiguration } = await import(
    "@minsky/domain/configuration"
  );
  await initializeConfiguration(new CustomConfigFactory(), { workingDirectory: process.cwd() });
  const { buildPersistenceConfigFrom } = await import("@minsky/domain/persistence/service");
  const config = buildPersistenceConfigFrom(getConfiguration());
  return config.backend === "postgres" ? config.postgres?.connectionString : undefined;
}

export async function runFillIn(
  argv: string[],
  resolveUrl: () => Promise<string | undefined>,
  output: (line: string) => void,
  run: typeof runConnected = runConnected
): Promise<number> {
  const configured = argv.includes("--configured");
  const explicitUrl = argument(argv, "--database-url");
  const execute = argv.includes("--execute");
  const chat = argument(argv, "--chat");
  const expected = argument(argv, "--expect-lines");
  if (configured === argv.includes("--database-url") || (!configured && !explicitUrl)) {
    output("Choose --configured or --database-url <url> (throwaway databases only).");
    return 2;
  }
  if (execute && (expected === undefined || !/^\d+$/.test(expected))) {
    output("--execute needs --expect-lines <n>: the number of lines the dry run reported.");
    return 2;
  }

  try {
    const url = configured ? await resolveUrl() : explicitUrl;
    if (!url) {
      output("No Postgres connection configured.");
      return 2;
    }
    const { hostname, port, pathname, protocol } = new URL(url);
    if (
      !["postgres:", "postgresql:"].includes(protocol) ||
      !hostname ||
      !/^\/[^/]+$/.test(pathname)
    ) {
      output("Expected a Postgres address with a host and database name.");
      return 2;
    }
    output(`Database: ${hostname}:${port || "5432"}${pathname}`);
    output(execute ? "Mode: EXECUTE" : "Mode: dry run (nothing is written)");
    const report = await run(url, {
      configured,
      execute,
      chats: chat ? [chat] : undefined,
      expectLines: expected === undefined ? undefined : Number(expected),
    });
    output(JSON.stringify(report, null, 2));
    if (!execute && report.linesToInsert > 0) {
      output(
        `To write: add --execute --expect-lines ${report.linesToInsert} (needs the owner's yes).`
      );
    }
    return report.chatsFailed > 0 ? 1 : 0;
  } catch (err) {
    // Errors from configuration, URL parsing and Postgres can all contain credentials.
    output(err instanceof PlanChangedError ? err.message : "Stopped: database operation failed.");
    return 1;
  }
}

export async function runConnected(
  url: string,
  options: FillInOptions & { configured?: boolean },
  fill: typeof fillInChats = fillInChats
): Promise<FillInReport> {
  const settings = { max: 2, onnotice: () => {} };
  const client = options.configured
    ? createPostgresClientWithOptionalTls(postgres, url, settings)
    : postgres(url, settings);
  try {
    const db = drizzle(client);
    return options.execute
      ? await fill(db, options)
      : await db.transaction((tx) => fill(tx, options), { accessMode: "read only" });
  } finally {
    await client.end({ timeout: 5 });
  }
}

if (import.meta.main) {
  process.exitCode = await runFillIn(process.argv.slice(2), configuredUrl, console.log);
}

/**
 * Storing a new line of a chat without going through the whole chat again (mt#5974),
 * against a real Postgres: rollback, locks and the bytes written are what this is about.
 *
 * Skips without a database:
 *
 *   RUN_INTEGRATION_TESTS=1
 *   INTEGRATION_POSTGRES_URL=<connection string of a throwaway database with all migrations>
 */
/* eslint-disable custom/no-real-fs-in-tests -- one test writes real files in pieces, which is what it is about */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import type { ConversationId } from "@minsky/domain/ids";
import { AgentTranscriptService } from "@minsky/domain/provenance/transcript-service";
import { subagentInvocationsTable } from "@minsky/domain/storage/schemas/subagent-invocations-schema";
import { previewTranscriptRestore } from "@minsky/domain/transcripts/transcript-restore-preview";
import { totalRestoreCounts } from "@minsky/domain/transcripts/transcript-restore-plan";
import { agentSpawnsTable } from "@minsky/domain/storage/schemas/agent-spawns-schema";
import { agentToolCallProjectionTable } from "@minsky/domain/storage/schemas/agent-tool-call-projection-schema";
import { agentTranscriptAttachmentsTable } from "@minsky/domain/storage/schemas/agent-transcript-attachments-schema";
import { agentTranscriptTurnsTable } from "@minsky/domain/storage/schemas/agent-transcript-turns-schema";
import { agentTranscriptsTable } from "@minsky/domain/storage/schemas/agent-transcripts-schema";
import { minskySessionLinksTable } from "@minsky/domain/storage/schemas/minsky-session-links-schema";
import { transcriptLinesTable } from "@minsky/domain/storage/schemas/transcript-lines-schema";
import { AgentTranscriptIngestService } from "@minsky/domain/transcripts/agent-transcript-ingest-service";
import { FilePositionLostError, type FilePosition } from "@minsky/domain/transcripts/jsonl-lines";
import { SingleFileTranscriptSource } from "@minsky/domain/transcripts/single-file-transcript-source";
import { appendWaitingLines, lockChat } from "@minsky/domain/transcripts/stored-transcript";
import type {
  DiscoveredSession,
  RawTurnLine,
  TranscriptSource,
} from "@minsky/domain/transcripts/transcript-source";
import { detectToolCallProjectionDrift } from "@minsky/domain/transcripts/tool-call-projection-drift";
import { computeArgFingerprint } from "@minsky/domain/transcripts/tool-call-projection-fields";
import {
  DEFAULT_PROJECT_ALL_BATCH_SIZE,
  PROJECTION_INSERT_CHUNK_SIZE,
  ToolCallProjectionPipeline,
} from "@minsky/domain/transcripts/tool-call-projection-pipeline";
import { ingestCodexConversation } from "@minsky/domain/transcripts/codex-ingest";
import { QUESTION_TOOL } from "@minsky/domain/transcripts/codex-rollout";
import { ChatTails } from "@minsky/domain/transcripts/chat-tails";
import {
  DEFAULT_EXTRACT_ALL_BATCH_SIZE,
  extractTurnsForAllTranscripts,
  fetchTranscriptPage,
  writeStoredTurns,
  writeTurnsForTranscript,
} from "@minsky/domain/transcripts/turn-writer";
import { getSessionsDir } from "@minsky/shared/paths";

const DATABASE_URL = process.env.INTEGRATION_POSTGRES_URL;

/** Chats whose "files" the tests hold as arrays. A place in one is a number of lines. */
class ChatFiles implements TranscriptSource {
  readonly harness = "claude_code";
  readonly lines = new Map<ConversationId, RawTurnLine[]>();
  /** How many lines were read, the ends of files not counted. */
  linesRead = 0;
  readonly folders = new Map<ConversationId, string>();

  discovered(agentSessionId: ConversationId): DiscoveredSession {
    const jsonlPath = `/tmp/-tmp-project/${agentSessionId}.jsonl`;
    const cwd = this.folders.get(agentSessionId);
    return {
      agentSessionId,
      jsonlPath,
      harness: "claude_code",
      isSubagent: false,
      mtime: START,
      cwd,
    };
  }
  async *discoverSessions(): AsyncIterable<DiscoveredSession> {
    for (const id of this.lines.keys()) yield this.discovered(id);
  }
  readSession(id: ConversationId): AsyncIterable<RawTurnLine> {
    return this.readSessionRaw(id);
  }
  async *readSessionRaw(
    id: ConversationId,
    _path?: string,
    from?: FilePosition
  ): AsyncGenerator<RawTurnLine, FilePosition> {
    const lines = structuredClone(this.lines.get(id) ?? []);
    const before = (count: number) => new TextEncoder().encode(JSON.stringify(lines[count - 1]));
    const isSame = !from || Bun.deepEquals(from.before, before(from.offset));
    if (!isSame) throw new FilePositionLostError(id);
    for (const line of lines.slice(from?.offset ?? 0)) {
      this.linesRead++;
      yield line;
    }
    return { offset: lines.length, ino: 1, before: before(lines.length) };
  }
  async readLastLines(path: string): Promise<RawTurnLine[]> {
    const id = basename(path, ".jsonl") as ConversationId;
    return structuredClone((this.lines.get(id) ?? []).slice(-20));
  }
  isRetainedLine(line: RawTurnLine): boolean {
    return ["user", "assistant", "attachment", "system", "last-prompt"].includes(line.type);
  }
  getJsonlTimestamp(line: RawTurnLine): string | undefined {
    return line.timestamp;
  }
}

const START = new Date("2026-01-01T00:00:00.000Z");
const at = (seconds: number): string => new Date(START.getTime() + seconds * 1_000).toISOString();

let ids = 0;
const nextId = (what: string): string => `mt5974-${process.pid}-${what}-${ids++}`;

const user = (text: string, seconds: number): RawTurnLine => ({
  type: "user",
  uuid: nextId("line"),
  timestamp: at(seconds),
  message: { role: "user", content: text },
});
const answer = (text: string, seconds: number, ...calls: unknown[]): RawTurnLine => ({
  type: "assistant",
  uuid: nextId("line"),
  timestamp: at(seconds),
  message: { id: nextId("message"), content: [{ type: "text", text }, ...calls] },
});
const result = (callId: string, seconds: number, childAgent?: string): RawTurnLine => ({
  type: "user",
  uuid: nextId("line"),
  timestamp: at(seconds),
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: "ok" }] },
  ...(childAgent === undefined ? {} : { toolUseResult: { agentId: childAgent } }),
});
const attachment = (seconds: number): RawTurnLine => ({
  type: "attachment",
  uuid: nextId("line"),
  timestamp: at(seconds),
  attachment: { type: "note", content: "text" },
});
const call = (name: string, input: Record<string, unknown> = { a: 1 }) => ({
  type: "tool_use",
  id: nextId("call"),
  name,
  input,
});

/** Exchanges with about 1 KB of text each. */
const talk = (count: number): RawTurnLine[] =>
  Array.from({ length: count }, (_, i) => [
    user(`question ${i} ${"q".repeat(500)}`, i * 2),
    answer(`answer ${i} ${"a".repeat(500)}`, i * 2 + 1, call("Read")),
  ]).flat();

function randomNumbers(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
}

/** A chat with calls, late results, interrupts, and times that repeat or go back. */
function randomChat(length: number, random: () => number): RawTurnLine[] {
  const waiting: Array<{ id: string; name: string }> = [];
  let model = answer("", 0);
  return Array.from({ length }, (_, i): RawTurnLine => {
    const seconds = i + Math.floor(random() * 12) - 10;
    const kind = random();
    if (kind < 0.08) return attachment(seconds);
    if (kind < 0.13) return { type: "mode", mode: `mode ${i}` };
    if (kind < 0.35) return user(`say ${i}`, seconds);
    if (kind < 0.55 && waiting.length > 0) {
      const next = waiting.splice(Math.floor(random() * waiting.length), 1)[0];
      return result(next?.id ?? "none", seconds, next?.name === "Agent" ? next.id : undefined);
    }
    const calls = random() < 0.6 ? [call(random() < 0.4 ? "Agent" : "Read")] : [];
    waiting.push(...calls);
    const line = answer(`answer ${i}`, seconds, ...calls);
    // The harness writes one line per block, all with the id of the same answer.
    const message = line.message as { id: string };
    if (random() < 0.4) message.id = (model.message as { id: string }).id;
    model = line;
    return line;
  });
}

if (process.env.RUN_INTEGRATION_TESTS && DATABASE_URL) {
  const traffic = { statements: 0, received: 0, projectionReads: 0 };
  const client = postgres(DATABASE_URL, {
    max: 6,
    onnotice: () => {},
    debug: (_connection, query) => {
      traffic.statements++;
      if (/^select .* from "agent_tool_call_projection"/i.test(query)) traffic.projectionReads++;
    },
    transform: {
      value: {
        from: (value: unknown) => {
          traffic.received += JSON.stringify(value)?.length ?? 0;
          return value;
        },
      },
    },
  });
  const db = drizzle(client);
  const files = new ChatFiles();

  /** Starts a chat, or continues it, and returns what the ingest reports. */
  async function ingest(id: ConversationId, lines: RawTurnLine[], tails?: ChatTails) {
    files.lines.set(id, [...(files.lines.get(id) ?? []), ...lines]);
    return ingestFile(id, tails);
  }
  const serviceWith = (tails?: ChatTails): AgentTranscriptIngestService =>
    new AgentTranscriptIngestService(db, files, undefined, undefined, undefined, tails);
  async function ingestFile(id: ConversationId, tails?: ChatTails): Promise<number> {
    const { ingested, error } = await serviceWith(tails).ingestSession(files.discovered(id));
    if (error) throw error;
    return ingested;
  }
  const newChat = (): ConversationId => nextId("chat") as ConversationId;

  const transcriptOf = async (id: ConversationId): Promise<RawTurnLine[]> => {
    const [row] = await db
      .select({ transcript: agentTranscriptsTable.transcript })
      .from(agentTranscriptsTable)
      .where(eq(agentTranscriptsTable.agentSessionId, id));
    return (row?.transcript ?? []) as RawTurnLine[];
  };
  const turnsOf = (id: ConversationId) =>
    db
      .select({
        turnIndex: agentTranscriptTurnsTable.turnIndex,
        userText: agentTranscriptTurnsTable.userText,
        userOrigin: agentTranscriptTurnsTable.userOrigin,
        assistantText: agentTranscriptTurnsTable.assistantText,
        toolCalls: agentTranscriptTurnsTable.toolCalls,
        startedAt: agentTranscriptTurnsTable.startedAt,
        endedAt: agentTranscriptTurnsTable.endedAt,
        isSpawnBoundary: agentTranscriptTurnsTable.isSpawnBoundary,
      })
      .from(agentTranscriptTurnsTable)
      .where(eq(agentTranscriptTurnsTable.agentSessionId, id))
      .orderBy(asc(agentTranscriptTurnsTable.turnIndex));

  /** Everything that is stored for a chat, without its id. */
  async function storedOf(id: ConversationId) {
    const calls = await db
      .select()
      .from(agentToolCallProjectionTable)
      .where(eq(agentToolCallProjectionTable.agentSessionId, id))
      .orderBy(
        asc(agentToolCallProjectionTable.turnIndex),
        asc(agentToolCallProjectionTable.ordinal)
      );
    const spawns = await db
      .select()
      .from(agentSpawnsTable)
      .where(eq(agentSpawnsTable.parentAgentSessionId, id))
      .orderBy(asc(agentSpawnsTable.parentTurnIndex), asc(agentSpawnsTable.parentToolUseId));
    const links = await db
      .select({ child: minskySessionLinksTable.agentSessionId })
      .from(minskySessionLinksTable)
      .innerJoin(
        agentSpawnsTable,
        eq(minskySessionLinksTable.agentSessionId, agentSpawnsTable.childAgentSessionId)
      )
      .where(eq(agentSpawnsTable.parentAgentSessionId, id))
      .orderBy(asc(minskySessionLinksTable.agentSessionId));
    const attachments = await db
      .select()
      .from(agentTranscriptAttachmentsTable)
      .where(eq(agentTranscriptAttachmentsTable.agentSessionId, id))
      .orderBy(asc(agentTranscriptAttachmentsTable.lineIndex));
    const lines = await db
      .select({ line: transcriptLinesTable.line })
      .from(transcriptLinesTable)
      .where(eq(transcriptLinesTable.agentSessionId, id))
      .orderBy(asc(transcriptLinesTable.lineOrdinal));
    const [row] = await db
      .select({
        lastActivity: agentTranscriptsTable.lastIngestedJsonlTimestamp,
        tasks: agentTranscriptsTable.relatedTaskIds,
        prs: agentTranscriptsTable.relatedPrNumbers,
        leaves: agentTranscriptsTable.divergentTipLeaves,
      })
      .from(agentTranscriptsTable)
      .where(eq(agentTranscriptsTable.agentSessionId, id));
    return {
      transcript: await transcriptOf(id),
      turns: await turnsOf(id),
      calls: calls.map((c) => [c.turnIndex, c.ordinal, c.toolName, c.argFingerprint, c.timestamp]),
      spawns: spawns.map((s) => [s.parentTurnIndex, s.parentToolUseId, s.childAgentSessionId]),
      links: links.map(({ child }) => child),
      attachments: attachments.map((a) => [a.lineIndex, a.content]),
      lines: lines.map(({ line }) => line),
      lastActivity: row?.lastActivity,
      tasks: row?.tasks,
      prs: row?.prs,
      leaves: row?.leaves,
    };
  }

  /** What a single pass over the whole file stores. */
  async function storedInOnePass(lines: RawTurnLine[]) {
    const id = newChat();
    await ingest(id, lines);
    return storedOf(id);
  }

  // Some of the tests write to every chat of the database.
  beforeAll(async () => {
    const [row] = await client`SELECT current_setting('cluster_name') AS name`;
    if (row?.["name"] !== "minsky-throwaway") throw new Error("not a throwaway database");
  });

  /** Runs `work` while the database refuses one kind of write to one table. */
  async function whileRefusing(
    write: string,
    table: string,
    work: () => Promise<void>,
    condition = ""
  ) {
    await client.unsafe(`
      CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
      CREATE TRIGGER refuse BEFORE ${write} ON ${table}
        FOR EACH ROW ${condition} EXECUTE FUNCTION refuse();`);
    try {
      await work();
    } finally {
      await client.unsafe("DROP FUNCTION refuse CASCADE");
    }
  }

  afterAll(async () => {
    await client.end({ timeout: 5 });
  });

  describe("offline transcript restore preview", () => {
    const previewFailure = "Transcript preview failed";
    const preview = (ids: ConversationId[]) =>
      previewTranscriptRestore(db, ids, (text) => text.length);
    const harness = "claude_code";
    const lines = (id: ConversationId, captured: RawTurnLine[]) =>
      captured.map((line, lineOrdinal) => ({
        agentSessionId: id,
        line,
        lineType: line.type,
        lineOrdinal,
      }));

    test("reads a mixed batch once and returns only aggregate counts without writes", async () => {
      const id = newChat();
      const worker = `agent-${nextId("worker")}` as ConversationId;
      const unchanged = newChat();
      const unsafe = newChat();
      const pending = newChat();
      const unsupported = newChat();
      const missing = newChat();
      const early = [user("ask", 8), answer("response", 8, call("Read", { path: "private" }))];
      const later = [user("later", 2), answer("ok", 2)];
      const complete = [...early, ...later];
      await db.insert(agentTranscriptsTable).values([
        { agentSessionId: id, harness, transcript: later },
        { agentSessionId: worker, harness, transcript: [early[0]] },
        { agentSessionId: unchanged, harness, transcript: complete },
        { agentSessionId: unsafe, harness, transcript: complete.toReversed() },
        {
          agentSessionId: pending,
          harness,
          transcript: later,
          ingestedAt: START,
          lastIngestedJsonlTimestamp: new Date(at(8)),
        },
        { agentSessionId: unsupported, harness: "codex", transcript: [] },
        { agentSessionId: missing, harness, transcript: [] },
      ]);
      await db
        .insert(transcriptLinesTable)
        .values([
          ...lines(id, complete).reverse(),
          ...lines(worker, early),
          ...lines(unchanged, complete),
          ...lines(unsafe, complete),
          ...lines(pending, complete),
        ]);
      await db.insert(agentSpawnsTable).values({
        parentAgentSessionId: id,
        parentTurnIndex: 0,
        childAgentSessionId: worker,
        parentToolUseId: nextId("tool"),
      });
      const batch = [id, worker, unchanged, unsafe, pending, unsupported, missing];
      const contents = () =>
        Promise.all([
          db
            .select()
            .from(agentTranscriptsTable)
            .where(inArray(agentTranscriptsTable.agentSessionId, batch))
            .orderBy(agentTranscriptsTable.agentSessionId),
          db
            .select()
            .from(transcriptLinesTable)
            .where(inArray(transcriptLinesTable.agentSessionId, batch))
            .orderBy(transcriptLinesTable.agentSessionId, transcriptLinesTable.lineOrdinal),
          db
            .select()
            .from(agentSpawnsTable)
            .where(inArray(agentSpawnsTable.parentAgentSessionId, batch))
            .orderBy(agentSpawnsTable.parentAgentSessionId, agentSpawnsTable.parentTurnIndex),
          db
            .select()
            .from(subagentInvocationsTable)
            .where(inArray(subagentInvocationsTable.parentAgentSessionId, batch))
            .orderBy(subagentInvocationsTable.id),
        ]);
      const before = await contents();
      const reads = traffic.statements;
      const report = await preview([id, ...batch, newChat()]);
      expect(traffic.statements - reads).toBeLessThanOrEqual(6);
      expect(report).toEqual({
        counts: {
          affectedChats: 2,
          missingLines: 3,
          addedTurns: 1,
          renumberedTurns: 1,
          textChanges: 1,
          ambiguousTurns: 0,
          embeddings: 3,
          tokens: 2 * "ask\n\nresponse".length + "later\n\nok".length,
        },
        excluded: { unsupportedHarness: 1, missingData: 2, unsafe: 2 },
      });
      expect(await contents()).toEqual(before);
    });

    test("a concurrent append cannot change the capture seen after the readable row", async () => {
      const id = newChat();
      const first = user("first", 5);
      const last = answer("last", 4);
      await db
        .insert(agentTranscriptsTable)
        .values({ agentSessionId: id, harness, transcript: [first] });
      await db.insert(transcriptLinesTable).values(lines(id, [first]));
      const reading = Promise.withResolvers<void>();
      const observed = drizzle(client, {
        logger: {
          logQuery(query) {
            if (/from "transcript_lines"/i.test(query)) reading.resolve();
          },
        },
      });
      let running: ReturnType<typeof preview> | undefined;
      await db.transaction(async (writer) => {
        await writer.execute(sql`LOCK TABLE transcript_lines IN ACCESS EXCLUSIVE MODE`);
        running = previewTranscriptRestore(observed, [id], (text) => text.length);
        await Promise.race([reading.promise, running]);
        await writer.insert(transcriptLinesTable).values(lines(id, [first, last]).slice(1));
        await writer
          .update(agentTranscriptsTable)
          .set({ transcript: [first, last] })
          .where(eq(agentTranscriptsTable.agentSessionId, id));
      });
      expect(await running).toEqual({
        counts: totalRestoreCounts([]),
        excluded: { unsupportedHarness: 0, missingData: 0, unsafe: 0 },
      });
      expect(await running).toEqual(await preview([id]));
    });

    test("masks a failing local tokenizer instead of counting a data exclusion", async () => {
      const id = newChat();
      const first = user("sensitive", 0);
      await db
        .insert(agentTranscriptsTable)
        .values({ agentSessionId: id, harness, transcript: [] });
      await db.insert(transcriptLinesTable).values(lines(id, [first]));
      await expect(
        previewTranscriptRestore(db, [id], (text) => {
          throw new Error(text);
        })
      ).rejects.toEqual(new Error(previewFailure));
      await expect(previewTranscriptRestore(db, [id], () => NaN)).rejects.toEqual(
        new Error(previewFailure)
      );
    });

    test("refuses a writable outer transaction, oversize input and masks database errors", async () => {
      const id = newChat();
      await db.transaction(async (tx) => {
        await expect(previewTranscriptRestore(tx, [id], () => 0)).rejects.toThrow(previewFailure);
      });
      await expect(
        preview(Array.from({ length: DEFAULT_EXTRACT_ALL_BATCH_SIZE + 1 }, newChat))
      ).rejects.toThrow("Invalid preview");
      const broken = {
        transaction: async () => {
          throw new Error(id);
        },
      };
      await expect(previewTranscriptRestore(broken, [id], () => 0)).rejects.toEqual(
        new Error(previewFailure)
      );
    });
  });

  describe("tool call projection drift", () => {
    const send = "SendMessage";
    const read = "Read";
    const one = { path: "a" };
    const two = { path: "b" };
    const clean = (conversationId: ConversationId) => ({
      conversationId,
      skippedNonArray: 0,
      differences: [],
    });
    test("shows both directions after early insertion and checks the sequence after normal re-ingest", async () => {
      const id = newChat();
      const other = newChat();
      const original = [
        user("one", 2),
        answer("work", 3, call(send, one), call(send, one)),
        user("two", 4),
        answer("end", 5, call(read, two)),
      ];
      await ingest(id, original);
      await ingest(other, original);
      expect(await detectToolCallProjectionDrift(db, [])).toEqual([]);
      expect(await detectToolCallProjectionDrift(db, [id])).toEqual([clean(id)]);

      // Rebuild with an earlier exchange, then deliberately restore the stale
      // projection. A normal rebuild now keeps the two in sync.
      const previous = await db
        .select()
        .from(agentToolCallProjectionTable)
        .where(eq(agentToolCallProjectionTable.agentSessionId, id));
      await db
        .update(agentTranscriptsTable)
        .set({ transcript: [user("early", 0), answer("early reply", 1), ...original] })
        .where(eq(agentTranscriptsTable.agentSessionId, id));
      await writeStoredTurns(db, id);
      expect(await detectToolCallProjectionDrift(db, [id])).toEqual([clean(id)]);
      await db
        .delete(agentToolCallProjectionTable)
        .where(eq(agentToolCallProjectionTable.agentSessionId, id));
      await db.insert(agentToolCallProjectionTable).values(previous);
      const before = (await storedOf(id)).calls;
      const reports = await detectToolCallProjectionDrift(db, [other, id, other]);
      expect(reports).toEqual([
        clean(other),
        {
          ...clean(id),
          differences: [
            {
              toolName: send,
              server: null,
              sourceOnly: [
                { turnIndex: 1, ordinal: 0 },
                { turnIndex: 1, ordinal: 1 },
              ],
              projectionOnly: [
                { turnIndex: 0, ordinal: 0 },
                { turnIndex: 0, ordinal: 1 },
              ],
              missingTurns: [],
            },
            {
              toolName: read,
              server: null,
              sourceOnly: [{ turnIndex: 2, ordinal: 0 }],
              projectionOnly: [{ turnIndex: 1, ordinal: 0 }],
              missingTurns: [],
            },
          ],
        },
      ]);
      expect((await storedOf(id)).calls).toEqual(before);
      await ingest(id, [user("next", 6)]);
      expect((await storedOf(id)).calls.map((row) => row.slice(0, 4))).toEqual([
        [1, 0, send, computeArgFingerprint(one)],
        [1, 1, send, computeArgFingerprint(one)],
        [2, 0, read, computeArgFingerprint(two)],
      ]);
      expect(await detectToolCallProjectionDrift(db, [id, other])).toEqual([
        clean(id),
        clean(other),
      ]);
    });
    test("rejects batches larger than one projection page", async () => {
      const ids = Array.from({ length: DEFAULT_PROJECT_ALL_BATCH_SIZE + 1 }, newChat);
      await expect(detectToolCallProjectionDrift(db, ids)).rejects.toThrow(RangeError);
    });

    test("counts an unreadable JSON null separately from a SQL null with a stale call", async () => {
      const id = newChat();
      await ingest(id, [
        user("one", 0),
        answer("work", 1, call(read)),
        user("two", 2),
        answer("more", 3, call(read)),
      ]);
      await client`UPDATE agent_transcript_turns SET tool_calls = CASE WHEN turn_index = 0 THEN 'null'::jsonb ELSE NULL END WHERE agent_session_id = ${id}`;
      expect(await detectToolCallProjectionDrift(db, [id])).toEqual([
        {
          conversationId: id,
          skippedNonArray: 1,
          differences: [
            {
              toolName: read,
              server: null,
              sourceOnly: [],
              projectionOnly: [{ turnIndex: 1, ordinal: 0 }],
              missingTurns: [],
            },
          ],
        },
      ]);
    });

    const question = (id: ConversationId) => [
      {
        records: [
          { type: "session_meta", payload: { id, source: "vscode" } },
          {
            type: "response_item",
            timestamp: at(1),
            payload: {
              type: "function_call",
              name: "request_user_input_async",
              arguments: JSON.stringify({ questions: [{ title: "Which sample?" }] }),
            },
          },
        ],
      },
    ];
    const projectionTable = "agent_tool_call_projection";
    const sweep = (id: ConversationId) =>
      extractTurnsForAllTranscripts(db, {
        fetchPage: async (_db, cursor) => (cursor === null ? [{ agentSessionId: id }] : []),
      });
    test("projects a Codex question on save, replay and append and still detects a missing row", async () => {
      const id = newChat();
      const parts = question(id);
      await ingestCodexConversation(db, parts);
      expect(await detectToolCallProjectionDrift(db, [id])).toEqual([clean(id)]);
      expect((await storedOf(id)).calls).toHaveLength(1);
      await whileRefusing("INSERT OR UPDATE", projectionTable, async () => {
        await ingestCodexConversation(db, parts);
        expect(await detectToolCallProjectionDrift(db, [id])).toEqual([clean(id)]);
        await ingestCodexConversation(db, [
          ...parts,
          {
            records: [
              { type: "session_meta", payload: { id } },
              {
                type: "response_item",
                timestamp: at(2),
                payload: { type: "message", role: "user", content: "blue" },
              },
            ],
          },
        ]);
        expect(await detectToolCallProjectionDrift(db, [id])).toEqual([clean(id)]);
      });
      // Keep the detector's negative control by removing only the fixture row.
      await db
        .delete(agentToolCallProjectionTable)
        .where(eq(agentToolCallProjectionTable.agentSessionId, id));
      expect(await detectToolCallProjectionDrift(db, [id])).toEqual([
        {
          ...clean(id),
          differences: [
            {
              toolName: QUESTION_TOOL,
              server: null,
              sourceOnly: [{ turnIndex: 0, ordinal: 0 }],
              projectionOnly: [],
              missingTurns: [],
            },
          ],
        },
      ]);
    });

    test("a refused question projection rolls back the entire nested Codex save", async () => {
      const id = newChat();
      await whileRefusing("INSERT", projectionTable, async () => {
        await expect(ingestCodexConversation(db, question(id))).rejects.toThrow("projection");
      });
      expect(await storedOf(id)).toMatchObject({ lines: [], calls: [], turns: [], transcript: [] });
      expect(
        await db
          .select()
          .from(agentTranscriptsTable)
          .where(eq(agentTranscriptsTable.agentSessionId, id))
      ).toHaveLength(0);
    });

    test("paged rebuild shifts calls, removes obsolete slots and repairs drift even with unchanged turns", async () => {
      const id = newChat();
      const original = [user("one", 2), answer("work", 3, call(send, one), call(read, two))];
      await ingest(id, original);
      const change = async (transcript: RawTurnLine[]) =>
        db
          .update(agentTranscriptsTable)
          .set({ transcript })
          .where(eq(agentTranscriptsTable.agentSessionId, id));
      await change([user("early", 0), answer("start", 1), ...original]);
      expect((await sweep(id)).transcriptsErrored).toBe(0);
      const calls = async () => (await storedOf(id)).calls.map((row) => row.slice(0, 4));
      const shifted = [
        [1, 0, send, computeArgFingerprint(one)],
        [1, 1, read, computeArgFingerprint(two)],
      ];
      expect(await calls()).toEqual(shifted);
      await db
        .delete(agentToolCallProjectionTable)
        .where(eq(agentToolCallProjectionTable.agentSessionId, id));
      expect((await sweep(id)).transcriptsErrored).toBe(0);
      expect(await calls()).toEqual(shifted);
      await change([user("end", 4)]);
      await whileRefusing("DELETE", projectionTable, async () => {
        expect((await sweep(id)).transcriptsErrored).toBe(1);
      });
      expect(await turnsOf(id)).toHaveLength(2);
      expect(await calls()).toEqual(shifted);
      expect((await sweep(id)).transcriptsErrored).toBe(0);
      expect(await calls()).toEqual([]);
    });

    test("an in-flight ingest cannot restore an old argument after a rebuild", async () => {
      const id = newChat();
      files.lines.set(id, [user("one", 0), answer("work", 1, call(read, one))]);
      const insert = Promise.withResolvers<void>();
      const observed = drizzle(client, {
        logger: {
          logQuery(query) {
            if (/^insert into "agent_tool_call_projection"/i.test(query)) insert.resolve();
          },
        },
      });
      const writer = new AgentTranscriptIngestService(observed, files);
      let ingesting: Promise<unknown> | undefined;
      let rebuilding: Promise<unknown> | undefined;
      const held = await db.transaction(async (blocker) => {
        // Allow reads but pause the actual projection INSERT after derivation.
        await blocker.execute(sql`LOCK TABLE agent_tool_call_projection IN SHARE MODE`);
        ingesting = writer.ingestSession(files.discovered(id)).then(({ error }) => {
          if (error) throw error;
        });
        await Promise.race([insert.promise, ingesting]);
        const [lock] = await blocker.execute(sql`SELECT EXISTS (
          SELECT 1 FROM pg_locks WHERE locktype='advisory' AND granted AND objid=hashtext(${id})::oid
        ) AS held`);
        await db
          .update(agentTranscriptsTable)
          .set({ transcript: [user("one", 0), answer("work", 1, call(read, two))] })
          .where(eq(agentTranscriptsTable.agentSessionId, id));
        rebuilding = writeStoredTurns(db, id);
        return lock?.["held"];
      });
      await Promise.all([ingesting, rebuilding]);
      expect(held).toBe(true);
      expect((await storedOf(id)).calls[0]?.[3]).toBe(computeArgFingerprint(two));
      expect(await detectToolCallProjectionDrift(db, [id])).toEqual([clean(id)]);
    });

    test("file ingest keeps the projection chunks around a refused chunk and retries", async () => {
      const id = newChat();
      const chunk = PROJECTION_INSERT_CHUNK_SIZE;
      const calls = Array.from({ length: 2 * chunk + 1 }, () => call(read));
      files.lines.set(id, [user("many", 0), answer("work", 1, ...calls)]);
      await whileRefusing(
        "INSERT",
        projectionTable,
        async () => {
          const { error } = await serviceWith().ingestSession(files.discovered(id));
          expect(error?.message).toContain("could not be stored");
        },
        `WHEN (NEW.ordinal = ${chunk})`
      );
      const kept = (await storedOf(id)).calls;
      expect(kept).toHaveLength(chunk + 1);
      expect(kept[0]?.[1]).toBe(0);
      expect(kept.at(-1)?.[1]).toBe(2 * chunk);
      await ingestFile(id);
      expect((await storedOf(id)).calls).toHaveLength(calls.length);
      expect(await detectToolCallProjectionDrift(db, [id])).toEqual([clean(id)]);
    });

    test("ordinary whole and tail ingestion each read the stored projection once", async () => {
      const id = newChat();
      const tails = new ChatTails();
      traffic.projectionReads = 0;
      await ingest(id, talk(3), tails);
      expect(traffic.projectionReads).toBe(1);
      await ingest(id, [user("extra", 10), answer("reply", 11, call(read))], tails);
      expect(traffic.projectionReads).toBe(2);
      expect(await detectToolCallProjectionDrift(db, [id])).toEqual([clean(id)]);
    });

    test("separates missing turns and respects the writer's zero-turn safeguard", async () => {
      const id = newChat();
      await ingest(id, [user("one", 0), answer("work", 1, call(read))]);
      await db
        .delete(agentTranscriptTurnsTable)
        .where(eq(agentTranscriptTurnsTable.agentSessionId, id));
      const pipeline = new ToolCallProjectionPipeline(db);
      expect((await pipeline.runForSession(id)).orphansDeleted).toBe(0);
      const position = { turnIndex: 0, ordinal: 0 };
      expect(await detectToolCallProjectionDrift(db, [id])).toEqual([
        {
          ...clean(id),
          differences: [
            {
              toolName: read,
              server: null,
              sourceOnly: [],
              projectionOnly: [position],
              missingTurns: [position],
            },
          ],
        },
      ]);
      await db
        .update(agentTranscriptsTable)
        .set({ transcript: [user("no calls", 0)] })
        .where(eq(agentTranscriptsTable.agentSessionId, id));
      // The low-level turn fixture leaves deletion to the projector under test.
      await writeTurnsForTranscript(db, id, await transcriptOf(id));
      expect((await pipeline.runForSession(id)).orphansDeleted).toBe(1);
      expect(await detectToolCallProjectionDrift(db, [id])).toEqual([clean(id)]);
    });
  });

  describe("ingest at the end of a chat (mt#5974)", () => {
    test("one more line costs the same in a chat of 20 and of 2,000 exchanges", async () => {
      await client`CREATE EXTENSION IF NOT EXISTS pg_walinspect`;
      const allowance = 100_000;
      const position = async (): Promise<string> =>
        (await client`SELECT pg_current_wal_insert_lsn()::text AS lsn`)[0]?.["lsn"];
      let withRewrite = 0;
      const costs: Array<{ statements: number; received: number; written: number }> = [];
      for (const exchanges of [20, 2_000]) {
        const id = newChat();
        const tails = new ChatTails();
        await ingest(id, talk(exchanges), tails);
        await client`CHECKPOINT`;

        const before = await position();
        Object.assign(traffic, { statements: 0, received: 0 });
        files.linesRead = 0;
        expect(await ingest(id, [answer("one more", 10_000, call("Read"))], tails)).toBe(1);
        expect(files.linesRead).toBe(1);
        const { statements, received } = traffic;
        if (exchanges === 2_000) {
          // Maintenance can write the same GIN index as an append. Include a message
          // in its transaction so the control exceeds the limit even on a clean index.
          const noiseStart = await position();
          const [noise] = await client`
            SELECT pg_logical_emit_message(true, 'noise', repeat('x', ${2 * allowance}::int))
              - ${noiseStart}::pg_lsn AS bytes,
              gin_clean_pending_list('idx_agent_transcript_turns_fts')`;
          expect(Number(noise?.["bytes"])).toBeGreaterThan(allowance);
        }
        const written = await writtenSince(before);
        expect(written).toBeGreaterThan(0);
        costs.push({ statements, received, written });

        if (exchanges === 2_000) {
          // Re-serialize the entire stored array, forcing a new TOAST value.
          await client`UPDATE agent_transcripts SET transcript = transcript || '[]'::jsonb
            WHERE agent_session_id = ${id}`;
          withRewrite = await writtenSince(before);
        }
      }

      async function writtenSince(before: string): Promise<number> {
        // The insert position is cluster-wide. Find transactions writing this fixture's
        // heap tables. Index maintenance alone can have an XID of its own. Count all
        // records of the selected transactions, including indexes, TOAST and commits,
        // once even when a record references several blocks.
        const after = await position();
        const [wal] = await client`
          WITH writes AS (
            SELECT DISTINCT xid
            FROM pg_get_wal_block_info(${before}, ${after}, false)
            WHERE xid <> '0'::xid
              AND reldatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
              AND relfilenode IN (
                SELECT pg_relation_filenode(oid) FROM pg_class
                WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
              )
          )
          SELECT sum(end_lsn - start_lsn) AS bytes
          FROM pg_get_wal_records_info(${before}, ${after})
          JOIN writes USING (xid)`;
        return Number(wal?.["bytes"]);
      }

      const [short, long] = costs;
      expect(long?.statements).toBe(short?.statements ?? 0);
      expect(long?.received).toBeLessThan((short?.received ?? 0) + 100);
      // Postgres logs a whole page of 8 KB at its first change after a checkpoint.
      const limit = (short?.written ?? 0) + allowance;
      expect(long?.written).toBeLessThan(limit);
      expect(withRewrite).toBeGreaterThanOrEqual(limit);
    }, 60_000);

    test.each([
      ["with", () => new ChatTails()],
      ["without", () => undefined],
    ])("keeps lines whose time is not later than the last one, %s kept ends", async (_, make) => {
      const id = newChat();
      const tails = make();
      const lines = [user("go", 10), answer("yes", 20), user("equal", 20), answer("earlier", 5)];
      await ingest(id, lines.slice(0, 2), tails);
      expect(await ingest(id, lines.slice(2), tails)).toBe(2);
      await appendWaitingLines(db, id);

      expect(await transcriptOf(id)).toEqual(lines);
      expect((await turnsOf(id)).map((turn) => turn.assistantText)).toEqual(["yes", "earlier"]);
    });

    test("a restart saves at the end but still finds a fork in the earlier file", async () => {
      const id = newChat();
      const root = { ...user("root", 0), parentUuid: null };
      const left = { ...answer("left", 1), uuid: nextId("left"), parentUuid: root.uuid };
      const right = { ...answer("right", 90), uuid: nextId("right"), parentUuid: root.uuid };
      const previous = [root, left, { type: "last-prompt", leafUuid: left.uuid }, ...talk(40)];
      const next = [right, { type: "last-prompt", leafUuid: right.uuid }];
      await ingest(id, previous);
      files.linesRead = 0;

      await ingest(id, next, new ChatTails());

      expect(files.linesRead).toBe(previous.length + next.length);
      expect(await appendWaitingLines(db, id)).toBe(1);
      const saved = await storedOf(id);
      expect(saved.leaves?.sort()).toEqual([left.uuid, right.uuid].sort());
      expect(saved).toEqual(await storedInOnePass([...previous, ...next]));
    });

    test("a delivered queue earlier in the chat does not require a full rewrite", async () => {
      const id = newChat();
      const prompt = "check mt#60 and #7";
      const queued = {
        ...attachment(1),
        attachment: { type: "queued_command", origin: { kind: "human" }, prompt },
      };
      const previous = [user("start", 0), queued, user(prompt, 2), ...talk(20)];
      const next = answer("done", 55);
      await ingest(id, previous);

      await ingest(id, [next], new ChatTails());

      expect(await appendWaitingLines(db, id)).toBe(1);
      expect(await storedOf(id)).toEqual(await storedInOnePass([...previous, next]));
    });

    test("a changed captured ending forces a full pass despite matching turn text", async () => {
      const id = newChat();
      const lines = [...talk(20), attachment(50)];
      await ingest(id, lines);
      files.lines.set(id, [...lines.slice(0, -1), attachment(50)]);
      const more = user("more", 51);
      await ingest(id, [more], new ChatTails());
      expect((await transcriptOf(id)).at(-1)).toEqual(more);
    });

    test("restarting after every line agrees with one pass including queued references", async () => {
      const random = randomNumbers(6075);
      const id = newChat();
      const previous = talk(20);
      const next = [
        ...randomChat(20, random),
        {
          ...attachment(70),
          attachment: { type: "queued_command", origin: { kind: "human" }, prompt: "mt#60 PR #41" },
        },
        answer("mt#80 PR #15", 75, call("Read")),
      ];
      await ingest(id, previous);
      for (const line of next) await ingest(id, [line], new ChatTails());
      await appendWaitingLines(db, id);
      expect(await storedOf(id)).toEqual(await storedInOnePass([...previous, ...next]));
    });

    test("the startup sweep captures other chats before appending large transcripts", async () => {
      const [first, second] = [newChat(), newChat()];
      const history = talk(20);
      await ingest(first, history);
      await ingest(second, history);
      const added = user("more", 100);
      let beforeSecond: RawTurnLine[] = [];
      class Restart extends ChatFiles {
        override async *discoverSessions() {
          yield this.discovered(first);
          beforeSecond = await transcriptOf(first);
          yield this.discovered(second);
        }
      }
      const source = new Restart();
      const expected = [...history, added];
      source.lines.set(first, expected);
      source.lines.set(second, expected);
      const service = new AgentTranscriptIngestService(
        db,
        source,
        undefined,
        undefined,
        undefined,
        new ChatTails()
      );

      const outcome = await service.ingestAll();

      expect(outcome).toMatchObject({ totalIngested: 2, sessionsProcessed: 2, sessionsErrored: 0 });
      expect(beforeSecond).toHaveLength(history.length);
      expect(await transcriptOf(first)).toEqual(expected);
      expect(await transcriptOf(second)).toEqual(expected);
    });

    test.each(["interrupted", "overlapping"])(
      "a pending startup append survives an %s sweep",
      async (mode) => {
        const id = newChat();
        const previous = talk(20);
        const next = user("read mt#42 and PR #31", 100);
        await ingest(id, previous);
        class Restart extends ChatFiles {
          override async *discoverSessions() {
            yield this.discovered(id);
            if (mode === "interrupted") throw new Error("discovery stopped");
            await appendWaitingLines(db, id);
          }
        }
        const source = new Restart();
        const expected = [...previous, next];
        source.lines.set(id, expected);
        const start = (input: ChatFiles) =>
          new AgentTranscriptIngestService(
            db,
            input,
            undefined,
            undefined,
            undefined,
            new ChatTails()
          ).ingestAll();

        if (mode === "interrupted") {
          await expect(start(source)).rejects.toThrow("discovery stopped");
          expect(await transcriptOf(id)).toEqual(previous);
          const other = newChat();
          await ingest(other, previous);
          let beforeDrain: RawTurnLine[] = [];
          class Recovery extends ChatFiles {
            override async *discoverSessions() {
              yield this.discovered(other);
              beforeDrain = await transcriptOf(id);
            }
          }
          const recovery = new Recovery();
          recovery.lines.set(other, expected);
          expect((await start(recovery)).totalIngested).toBe(1);
          expect(beforeDrain).toEqual(previous);
          expect(await storedOf(other)).toEqual(await storedInOnePass(expected));
        } else {
          expect((await start(source)).sessionsErrored).toBe(0);
        }

        expect(await storedOf(id)).toEqual(await storedInOnePass(expected));
      }
    );

    test("random chats in random batches are stored as in one pass", async () => {
      const random = randomNumbers(5_974);
      let appendedLater = 0;
      for (let chat = 0; chat < 25; chat++) {
        const id = newChat();
        const lines = randomChat(10 + Math.floor(random() * 60), random);
        let tails = new ChatTails();
        for (let done = 0; done < lines.length; ) {
          const batch = lines.slice(done, done + 1 + Math.floor(random() * 5));
          done += batch.length;
          const event = random();
          if (event < 0.1) tails = new ChatTails();
          if (event > 0.9) {
            // Another process, or two passes at once.
            files.lines.set(id, lines.slice(0, done));
            await Promise.all([ingestFile(id), ingestFile(id, tails)]);
          } else {
            await ingest(id, batch, tails);
          }
          if (random() < 0.2) appendedLater += await appendWaitingLines(db, id);
        }
        appendedLater += await appendWaitingLines(db, id);

        expect(await storedOf(id)).toEqual(await storedInOnePass(lines));
      }
      expect(appendedLater).toBeGreaterThan(200);
    }, 120_000);

    test("files written in random pieces, cut and replaced, are stored as if read whole", async () => {
      const random = randomNumbers(6_018);
      const dir = await mkdtemp(join(tmpdir(), "transcript-pieces-"));
      /** The same, without places: every ingest reads the whole file. */
      class ReadWhole extends SingleFileTranscriptSource {
        override async *readSessionRaw(id: ConversationId): AsyncGenerator<RawTurnLine, undefined> {
          for await (const line of super.readSessionRaw(id)) yield line;
          return undefined;
        }
      }
      try {
        for (let chat = 0; chat < 15; chat++) {
          const lines = randomChat(20 + Math.floor(random() * 60), random);
          const bytes = new TextEncoder().encode(
            `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`
          );
          const readers = [SingleFileTranscriptSource, ReadWhole].map((Source) => {
            const id = newChat();
            return { id, file: join(dir, `${id}.jsonl`), Source, tails: new ChatTails() };
          });
          for (let written = 0; written < bytes.length; ) {
            const piece = bytes.subarray(written, written + 1 + Math.floor(random() * 900));
            written += piece.length;
            const event = random();
            for (const { file, Source, tails } of readers) {
              await appendFile(file, piece);
              if (event < 0.12) {
                // The last two lines are taken back, as after a rewound prompt.
                const text = await Bun.file(file).text();
                await writeFile(file, `${text.split("\n").slice(0, -3).join("\n")}\n`);
              } else if (event < 0.2) {
                await writeFile(`${file}.new`, await Bun.file(file).bytes());
                await rename(`${file}.new`, file);
              }
              const source = new Source(file);
              const service = new AgentTranscriptIngestService(
                db,
                source,
                undefined,
                undefined,
                undefined,
                tails
              );
              const { error } = await service.ingestSession(await source.discovered());
              expect(error).toBeUndefined();
            }
          }
          const stored: Array<Awaited<ReturnType<typeof storedOf>>> = [];
          for (const { id } of readers) {
            await appendWaitingLines(db, id);
            stored.push(await storedOf(id));
          }
          expect<unknown>(stored[0]).toEqual(stored[1]);
          expect(stored[0]?.transcript.length).toBeGreaterThan(5);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 120_000);

    test("a sweep reads the files that have grown, and of the others only the end", async () => {
      const known = new ChatFiles();
      const sweep = async () => {
        known.linesRead = 0;
        const { totalIngested } = await new AgentTranscriptIngestService(db, known).ingestAll();
        return { totalIngested, linesRead: known.linesRead };
      };
      const [quiet, grown, mode] = [newChat(), newChat(), { type: "mode", mode: "plan" }];
      known.lines.set(quiet, [...talk(5), mode]);
      known.lines.set(grown, [...talk(5), mode]);
      expect(await sweep()).toEqual({ totalIngested: 20, linesRead: 22 });
      expect(await sweep()).toEqual({ totalIngested: 0, linesRead: 0 });

      // Also when the last line looks like the one that is stored.
      known.lines.set(grown, [...talk(5), mode, user("more", 50), mode]);
      known.lines.get(grown)?.splice(0, 11, ...(known.lines.get(quiet) ?? []));
      expect((await sweep()).linesRead).toBe(13);
      known.lines.get(quiet)?.push(mode);
      expect(await sweep()).toEqual({ totalIngested: 0, linesRead: 12 });
      expect(await sweep()).toEqual({ totalIngested: 0, linesRead: 0 });
    });

    test("a sweep goes on from what the watcher keeps, and leaves no line waiting", async () => {
      const known = new ChatFiles();
      const tails = new ChatTails();
      const [id, lines] = [newChat(), talk(4)];
      const ingestWith = () =>
        new AgentTranscriptIngestService(db, known, undefined, undefined, undefined, tails);
      known.lines.set(id, lines.slice(0, 4));
      await ingestWith().ingestSession(known.discovered(id));

      known.lines.set(id, lines.slice(0, 6));
      known.linesRead = 0;
      expect((await ingestWith().ingestAll()).totalIngested).toBe(2);
      expect(known.linesRead).toBe(2);
      expect(await transcriptOf(id)).toEqual(lines.slice(0, 6));

      known.lines.set(id, lines);
      expect((await ingestWith().ingestSession(known.discovered(id))).ingested).toBe(2);
      expect(known.linesRead).toBe(4);
      await appendWaitingLines(db, id);
      expect(await storedOf(id)).toEqual(await storedInOnePass(lines));
    });

    test("shows activity at once, and appends later what a stopped process left", async () => {
      const id = newChat();
      const tails = new ChatTails();
      const lines = talk(4);
      await ingest(id, lines.slice(0, 5), tails);
      await ingest(id, lines.slice(5), tails);

      const waiting = await storedOf(id);
      expect(waiting.transcript).toEqual(lines.slice(0, 5));
      expect(waiting.turns).toHaveLength(4);
      expect(waiting.lastActivity).toEqual(new Date(at(7)));

      // The next start sweeps all chats, twice to see that nothing is doubled.
      const sweep = new AgentTranscriptIngestService(db, new ChatFiles());
      await sweep.ingestAll();
      await sweep.ingestAll();
      expect(await storedOf(id)).toEqual(await storedInOnePass(lines));
    });

    /** The start of a subagent, and a result that names the child or does not. */
    const spawn = (seconds: number, namesChild: boolean): RawTurnLine[] => {
      const agent = call("Agent");
      const named = namesChild ? agent.id : undefined;
      return [
        user("go", seconds),
        answer("on it", seconds + 1, agent),
        result(agent.id, seconds + 2, named),
      ];
    };
    /** The same lines, written in the last minutes. */
    const recently = (lines: RawTurnLine[]): RawTurnLine[] => {
      const later = new Date().getTime() - 600_000 - START.getTime();
      return lines.map((line) => ({
        ...line,
        timestamp: new Date(Date.parse(line.timestamp ?? "") + later).toISOString(),
      }));
    };

    test.each([
      ["long ago", (lines: RawTurnLine[]) => lines],
      ["just now", recently],
    ])("one more line costs the same after 2 and after 50 spawns %s", async (_, when) => {
      const statements: number[] = [];
      for (const spawns of [2, 50]) {
        const id = newChat();
        files.folders.set(id, `/tmp/${id}`);
        const tails = new ChatTails();
        const lines = Array.from({ length: spawns }, (__, i) => spawn(i * 3, i % 2 === 0)).flat();
        await ingest(id, when([...lines, ...talk(2)]), tails);
        traffic.statements = 0;
        await ingest(id, when([answer("one more", 500)]), tails);
        statements.push(traffic.statements);
      }
      expect(statements[1]).toBe(statements[0] ?? 0);
    });

    test("links a child chat that is stored after the turn that started it", async () => {
      const [parent, child] = [newChat(), newChat()];
      const tails = new ChatTails();
      for (const id of [parent, child]) files.folders.set(id, `/tmp/${parent}`);
      await ingest(parent, recently([...spawn(0, false), ...talk(3)]), tails);
      const [[turn, callId = null, noChild] = []] = (await storedOf(parent)).spawns;
      expect([turn, noChild]).toEqual([0, null]);

      await ingest(child, recently([user("work", 3), answer("done", 4)]));
      await ingest(parent, recently([user("next", 100)]), tails);
      expect((await storedOf(parent)).spawns).toEqual([[0, callId, child]]);

      // A second chat in the same time makes the search ambiguous. The child stays.
      const other = newChat();
      files.folders.set(other, `/tmp/${parent}`);
      await ingest(other, recently([user("else", 5)]));
      await ingest(parent, recently([answer("last", 101)]));
      expect((await storedOf(parent)).spawns).toEqual([[0, callId, child]]);
    });

    /** An Agent call for work in a Minsky workspace, and its result, which names the child. */
    const dispatch = (raw: string, seconds: number): RawTurnLine[] => {
      const agent = call("Agent", { prompt: `Work in ${getSessionsDir()}/workspace-of-${raw}` });
      return [
        user("go", seconds),
        answer("on it", seconds + 1, agent),
        result(agent.id, seconds + 2, raw),
      ];
    };

    test("links each child as soon as its chat is stored", async () => {
      const [first, second] = [nextId("worker"), nextId("worker")];
      const [parent, tails] = [newChat(), new ChatTails()];
      await ingest(`agent-${first}` as ConversationId, [user("work", 0)]);
      const lines = [...dispatch(first, 0), ...dispatch(second, 3), ...talk(2)];
      await ingest(parent, recently(lines), tails);
      expect((await storedOf(parent)).links).toEqual([`agent-${first}`]);

      await ingest(`agent-${second}` as ConversationId, [user("work", 0)]);
      await ingest(parent, recently([user("next", 100)]), tails);
      expect((await storedOf(parent)).links).toEqual([`agent-${first}`, `agent-${second}`]);
    });

    test.each(["agent_spawns", "minsky_session_links", "agent_tool_call_projection"])(
      "stores with the next turn what %s refused",
      async (table) => {
        const [parent, tails, raw] = [newChat(), new ChatTails(), nextId("worker")];
        await ingest(`agent-${raw}` as ConversationId, [user("work", 0)]);
        const lines = [...talk(2), ...dispatch(raw, 10), ...talk(3)];
        await ingest(parent, lines.slice(0, 4), tails);
        await whileRefusing("INSERT", table, async () => {
          files.lines.set(parent, lines.slice(0, 7));
          const { ingested, error } = await serviceWith(tails).ingestSession(
            files.discovered(parent)
          );
          expect(ingested).toBe(3);
          expect(error?.message).toContain("could not be stored");
        });
        await ingest(parent, lines.slice(7), tails);
        await appendWaitingLines(db, parent);

        const stored = await storedOf(parent);
        expect(stored.links).toEqual([`agent-${raw}`]);
        expect(stored).toEqual(await storedInOnePass(lines));
      }
    );

    test("writes turns that failed once, without a new line and also in the sweep", async () => {
      for (const again of ["the next ingest", "the sweep of the next start"]) {
        // Files of its own: the sweeps below read every chat of the files they are given, and
        // the shared `files` hold chats that other tests left with lines still to read.
        const known = new ChatFiles();
        const over = (tails?: ChatTails): AgentTranscriptIngestService =>
          new AgentTranscriptIngestService(db, known, undefined, undefined, undefined, tails);
        const [id, lines] = [newChat(), [...talk(3), user("last", 10), answer("words", 11)]];
        known.lines.set(id, lines);
        await whileRefusing("INSERT", "agent_transcript_turns", async () => {
          const { error } = await over(new ChatTails()).ingestSession(known.discovered(id));
          // The cause has to be there, because it decides whether the watcher tries again.
          expect(String((error?.cause as Error | undefined)?.cause)).toContain("refused");
        });
        expect(await turnsOf(id)).toEqual([]);
        expect(await transcriptOf(id)).toHaveLength(8);

        if (again === "the next ingest") {
          const next = await over(new ChatTails()).ingestSession(known.discovered(id));
          expect([next.error, next.ingested]).toEqual([undefined, 0]);
        } else await over().ingestAll();
        expect(await storedOf(id)).toEqual(await storedInOnePass(lines));
        known.linesRead = 0;
        await over().ingestAll();
        expect(known.linesRead).toBe(0);
      }
    });

    test("writes tool calls that a lost connection or a stop kept from a new line", async () => {
      const [id, tails] = [newChat(), new ChatTails()];
      const lines = [...talk(2), user("do", 10), answer("yes", 11, call("Read"))];
      await ingest(id, lines.slice(0, 5), tails);

      // The line is stored. Then the database is gone, for the tool call and for the note on it.
      const lost = new Error("connection lost");
      const gone = () => {
        throw lost;
      };
      const failing = new AgentTranscriptIngestService(
        Object.create(db, { update: { value: gone } }),
        files,
        undefined,
        { runForSession: gone },
        undefined,
        tails
      );
      files.lines.set(id, lines);
      expect(await failing.ingestSession(files.discovered(id))).toEqual({
        ingested: 1,
        error: lost,
      });
      expect((await storedOf(id)).calls).toHaveLength(2);

      await serviceWith().ingestAll();
      expect(await storedOf(id)).toEqual(await storedInOnePass(lines));
    });

    test("writes nothing when only new lines may be written and that is not enough", async () => {
      const lines = talk(4);
      const asked = async (id: ConversationId, tails: ChatTails, lineCount = 8) => {
        files.lines.set(id, lines.slice(0, lineCount));
        const before = await storedOf(id);
        const result = await serviceWith(tails).ingestSession(files.discovered(id), {
          onlyNewLines: true,
        });
        if (result.needsWholeChat) expect(await storedOf(id)).toEqual(before);
        return result;
      };
      const known = async (count: number) => {
        const [id, tails] = [newChat(), new ChatTails()];
        await ingest(id, lines.slice(0, count), tails);
        return { id, tails };
      };
      const needsWholeChat = { ingested: 0, needsWholeChat: true } as const;

      const enough = await known(6);
      expect((await asked(enough.id, enough.tails)).ingested).toBe(2);

      const nothingKept = await known(6);
      expect(await asked(nothingKept.id, new ChatTails())).toEqual(needsWholeChat);

      const storedElsewhere = await known(4);
      await ingest(storedElsewhere.id, lines.slice(4, 6));
      expect(await asked(storedElsewhere.id, storedElsewhere.tails)).toEqual(needsWholeChat);

      const cut = await known(6);
      expect(await asked(cut.id, cut.tails, 5)).toEqual(needsWholeChat);

      const otherTurns = await known(6);
      await db
        .update(agentTranscriptTurnsTable)
        .set({ assistantText: "something else" })
        .where(eq(agentTranscriptTurnsTable.agentSessionId, otherTurns.id));
      expect(await asked(otherTurns.id, otherTurns.tails)).toEqual(needsWholeChat);
      expect(await ingestFile(otherTurns.id, otherTurns.tails)).toBe(2);
    });

    test("marks a worker's first line once its launch is stored", async () => {
      const raw = nextId("worker");
      const [worker, parent, tails] = [
        `agent-${raw}` as ConversationId,
        newChat(),
        new ChatTails(),
      ];
      const lines = [user("do this", 0), answer("yes", 1), user("and this", 2), answer("done", 3)];
      await ingest(worker, lines.slice(0, 2), tails);
      await ingest(parent, dispatch(raw, 0));
      await ingest(worker, lines.slice(2, 3), tails);
      const origins = async () => (await turnsOf(worker)).map((turn) => turn.userOrigin);
      expect(await origins()).toEqual(["dispatch_brief", "human"]);

      // From then on a line takes the short way again.
      await ingest(worker, lines.slice(3), tails);
      expect(await transcriptOf(worker)).toHaveLength(3);
      expect(await origins()).toEqual(["dispatch_brief", "human"]);
    });

    test("finds a child that was stored much later after the next start", async () => {
      const [parent, child] = [newChat(), newChat()];
      const tails = new ChatTails();
      for (const id of [parent, child]) files.folders.set(id, `/tmp/${parent}`);
      await ingest(parent, [...spawn(0, false), ...talk(3)], tails);
      await ingest(child, [user("work", 3), answer("done", 4)]);

      // The spawn is long ago, so new lines do not look for its child any more.
      await ingest(parent, [user("next", 100)], tails);
      expect((await storedOf(parent)).spawns).toEqual([[0, expect.any(String), null]]);
      await ingest(parent, [answer("last", 101)], new ChatTails());
      expect((await storedOf(parent)).spawns).toEqual([[0, expect.any(String), child]]);
    });

    test("counts lines once that were written into the file a second time", async () => {
      const lines = [...talk(3), attachment(6), user("last", 7), answer("words", 8)];
      const next = [user("new", 20), answer("newer", 21)];
      const written = [...lines, ...lines.slice(2), ...next, ...lines.slice(4), user("end", 30)];
      const expected = await storedInOnePass([...lines, ...next, user("end", 30)]);
      const withoutPlaces = ({
        lines: _,
        attachments,
        transcript,
        turns,
        ...rest
      }: typeof expected) => ({
        ...rest,
        turns,
        count: transcript.length,
        notes: attachments.map(([, note]) => note),
      });

      const inOnePass = await storedInOnePass(written);
      expect(inOnePass.lines).toEqual(written);
      const id = newChat();
      const tails = new ChatTails();
      for (let done = 0; done < written.length; done += 3) {
        await ingest(id, written.slice(done, done + 3), tails);
      }
      expect(await transcriptOf(id)).toHaveLength(3);
      await appendWaitingLines(db, id);

      expect(await storedOf(id)).toEqual(inOnePass);
      expect(withoutPlaces(inOnePass)).toEqual(withoutPlaces(expected));
    });

    test("goes on after a file was cut whose last lines took places that were taken", async () => {
      const id = newChat();
      const tails = new ChatTails();
      const [first, dropped, ...rest] = [user("first", 0), answer("dropped", 0), ...talk(4)];
      await ingest(id, [first, dropped, ...rest], tails);
      await db
        .update(agentTranscriptsTable)
        .set({ transcript: [first, ...rest] })
        .where(eq(agentTranscriptsTable.agentSessionId, id));

      // Ten lines were captured. The two new ones stand at the places of the last two.
      const after = [user("again", 100), answer("sure", 101)];
      files.lines.set(id, [first, dropped, ...rest.slice(0, 6), ...after]);
      expect(await ingestFile(id, tails)).toBe(2);
      const next = [user("more", 102), answer("done", 103)];
      await ingest(id, next.slice(0, 1), tails);
      await ingest(id, next.slice(1), tails);
      await appendWaitingLines(db, id);

      expect(await transcriptOf(id)).toEqual([first, ...rest, ...after, ...next]);
      expect((await turnsOf(id)).at(-1)?.assistantText).toBe("done");
    });

    test("a failure in the middle stores nothing, and the next pass everything", async () => {
      const id = newChat();
      const tails = new ChatTails();
      const lines = [...talk(2), attachment(10), user("last", 11)];
      await ingest(id, lines.slice(0, 4), tails);
      const before = await storedOf(id);

      files.lines.set(id, lines);
      await whileRefusing("INSERT", "agent_transcript_attachments", async () => {
        for (const kept of [tails, undefined]) {
          expect((await serviceWith(kept).ingestSession(files.discovered(id))).error).toBeDefined();
          expect(await storedOf(id)).toEqual(before);
        }
      });

      expect(await ingestFile(id, tails)).toBe(1);
      await appendWaitingLines(db, id);
      expect(await storedOf(id)).toEqual(await storedInOnePass(lines));
    });

    test("puts stored turns right that are not the expected ones", async () => {
      const id = newChat();
      const tails = new ChatTails();
      const lines = talk(4);
      await ingest(id, lines.slice(0, 6), tails);
      await db
        .update(agentTranscriptTurnsTable)
        .set({ assistantText: "something else" })
        .where(eq(agentTranscriptTurnsTable.agentSessionId, id));
      await ingest(id, lines.slice(6, 7), tails);
      await db.insert(agentTranscriptTurnsTable).values({ agentSessionId: id, turnIndex: 9 });
      await ingest(id, lines.slice(7), tails);

      expect(await storedOf(id)).toEqual(await storedInOnePass(lines));
    });

    test("one chat is written by one process at a time", async () => {
      const id = newChat();
      const tails = new ChatTails();
      const lines = talk(3);
      await ingest(id, lines.slice(0, 3), tails);
      await ingest(id, lines.slice(3, 4), tails);

      files.lines.set(id, lines);
      let finished = 0;
      let writers: Array<Promise<unknown>> = [];
      await db.transaction(async (other) => {
        await lockChat(other, id);
        writers = [
          appendWaitingLines(db, id),
          writeStoredTurns(db, id),
          ingestFile(id),
          ingestFile(id, tails),
        ].map((writer) => writer.then(() => finished++));
        await Bun.sleep(500);
        expect(finished).toBe(0);
      });
      await Promise.all(writers);
      await appendWaitingLines(db, id);
      expect(await storedOf(id)).toEqual(await storedInOnePass(lines));
    });

    test("does not write lines that were dropped before", async () => {
      const id = newChat();
      const tails = new ChatTails();
      const [first, dropped, second, droppedAtEnd] = [
        user("first", 10),
        answer("dropped", 9),
        answer("second", 20),
        user("dropped at the end", 19),
      ];
      await ingest(id, [first, dropped, second, droppedAtEnd]);
      await db
        .update(agentTranscriptsTable)
        .set({ transcript: [first, second] })
        .where(eq(agentTranscriptsTable.agentSessionId, id));

      const next = [user("third", 30), answer("fourth", 31), user("fifth", 32)];
      await ingest(id, next.slice(0, 1), tails);
      await ingest(id, next.slice(1), tails);
      await appendWaitingLines(db, id);

      expect(await transcriptOf(id)).toEqual([first, second, ...next]);
    });

    test("those who read the whole transcript get the waiting lines", async () => {
      const lines = talk(3);
      const waitingChat = async (): Promise<ConversationId> => {
        const id = newChat();
        const tails = new ChatTails();
        await ingest(id, lines.slice(0, 3), tails);
        await ingest(id, lines.slice(3), tails);
        expect(await transcriptOf(id)).toHaveLength(3);
        return id;
      };

      const read = await new AgentTranscriptService(db).getTranscript(await waitingChat());
      expect(read as unknown).toEqual(lines);

      // Both write the turns anew. From an older transcript they would delete the last ones.
      const one = await waitingChat();
      await writeStoredTurns(db, one);
      expect(await turnsOf(one)).toHaveLength(3);

      const all = await waitingChat();
      await extractTurnsForAllTranscripts(db);
      expect(await turnsOf(all)).toHaveLength(3);
    });

    test("a sweep over all chats keeps the turns that are stored meanwhile", async () => {
      const id = newChat();
      const tails = new ChatTails();
      const lines = talk(4);
      await ingest(id, lines.slice(0, 4), tails);
      await ingest(id, lines.slice(4, 6), tails);

      // Lines that cannot be appended: their turns stay, and the sweep reports the chat.
      await whileRefusing("UPDATE", "agent_transcripts", async () => {
        const { transcriptsErrored } = await extractTurnsForAllTranscripts(db);
        expect(transcriptsErrored).toBeGreaterThan(0);
      });
      expect(await turnsOf(id)).toHaveLength(3);

      // Lines that arrive after the sweep has listed the chats.
      await extractTurnsForAllTranscripts(db, {
        fetchPage: async (...page) => {
          const chats = await fetchTranscriptPage(...page);
          if (
            chats.some((chat) => chat.agentSessionId === id) &&
            files.lines.get(id)?.length === 6
          ) {
            await ingest(id, lines.slice(6), tails);
          }
          return chats;
        },
      });
      expect(await turnsOf(id)).toHaveLength(4);
      expect(await storedOf(id)).toEqual(await storedInOnePass(lines));
    });
  });
}

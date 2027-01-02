/**
 * Messages typed while a chat was working, through a real ingest (mt#5947): where the
 * line is stored, which turn gains its text, and that a chat stored before keeps the
 * numbers of its turns. All texts are made up.
 *
 * Skips without a database:
 *
 *   RUN_INTEGRATION_TESTS=1
 *   INTEGRATION_POSTGRES_URL=<connection string of a throwaway database with all migrations>
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { basename } from "node:path";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import type { ConversationId } from "@minsky/domain/ids";
import { AgentTranscriptService } from "@minsky/domain/provenance/transcript-service";
import { transcriptLinesTable } from "@minsky/domain/storage/schemas/transcript-lines-schema";
import { agentTranscriptTurnsTable } from "@minsky/domain/storage/schemas/agent-transcript-turns-schema";
import { agentTranscriptsTable } from "@minsky/domain/storage/schemas/agent-transcripts-schema";
import { AgentTranscriptIngestService } from "@minsky/domain/transcripts/agent-transcript-ingest-service";
import { asksTable } from "@minsky/domain/storage/schemas/ask-schema";
import { desktopExchange } from "@minsky/domain/transcripts/__fixtures__/codex-desktop";
import { respondFromStoredCodex } from "../../src/adapters/shared/commands/asks-respond";
import { DrizzleAskRepository } from "@minsky/domain/ask/repository";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { registerAsksCommands } from "../../src/adapters/shared/commands/asks";
import { sharedCommandRegistry } from "../../src/adapters/shared/command-registry";
import {
  CLAUDE_CODE_HARNESS,
  upsertAgentTranscriptLinkStub,
} from "@minsky/domain/transcripts/agent-transcript-link-stub";
import { ingestCodexConversation } from "@minsky/domain/transcripts/codex-ingest";
import { ingestAntigravityConversation } from "@minsky/domain/transcripts/antigravity-ingest";
import { readAntigravitySteps } from "@minsky/domain/transcripts/antigravity-steps";
import { TranscriptFtsService } from "@minsky/domain/transcripts/transcript-fts-service";
import { ChatTails } from "@minsky/domain/transcripts/chat-tails";
import { FilePositionLostError, type FilePosition } from "@minsky/domain/transcripts/jsonl-lines";
import { belongsInTranscript } from "@minsky/domain/transcripts/queued-message";
import { appendWaitingLines } from "@minsky/domain/transcripts/stored-transcript";
import {
  CODEX_HARNESS,
  ConversationHarnessConflict,
  type DiscoveredSession,
  type RawTurnLine,
  type TranscriptSource,
} from "@minsky/domain/transcripts/transcript-source";
import { writeStoredTurns } from "@minsky/domain/transcripts/turn-writer";

import { fillInChats } from "../../scripts/fill-in-queued-messages";

const DATABASE_URL = process.env.INTEGRATION_POSTGRES_URL;

const START = new Date("2026-01-01T00:00:00.000Z");
const at = (seconds: number): string => new Date(START.getTime() + seconds * 1_000).toISOString();

/** Chats whose "files" the tests hold as arrays. A place in one is a number of lines. */
class ChatFiles implements TranscriptSource {
  readonly harness = "claude_code";
  readonly lines = new Map<ConversationId, RawTurnLine[]>();

  discovered(agentSessionId: ConversationId): DiscoveredSession {
    const jsonlPath = `/tmp/-tmp-project/${agentSessionId}.jsonl`;
    return { agentSessionId, jsonlPath, harness: "claude_code", isSubagent: false, mtime: START };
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
    for (const line of lines.slice(from?.offset ?? 0)) yield line;
    return { offset: lines.length, ino: 1, before: before(lines.length) };
  }
  async readLastLines(path: string): Promise<RawTurnLine[]> {
    const id = basename(path, ".jsonl") as ConversationId;
    return structuredClone((this.lines.get(id) ?? []).slice(-20));
  }
  isRetainedLine(line: RawTurnLine): boolean {
    return ["user", "assistant", "attachment", "system"].includes(line.type);
  }
  getJsonlTimestamp(line: RawTurnLine): string | undefined {
    return line.timestamp;
  }
}

let ids = 0;
const nextId = (what: string): string => `mt5947-${process.pid}-${what}-${ids++}`;

const typed = (text: string, seconds: number): RawTurnLine => ({
  type: "user",
  uuid: nextId("line"),
  timestamp: at(seconds),
  origin: { kind: "human" },
  message: { role: "user", content: text },
});
const answer = (text: string, seconds: number, callId?: string): RawTurnLine => ({
  type: "assistant",
  uuid: nextId("line"),
  timestamp: at(seconds),
  message: {
    id: nextId("message"),
    content: [
      ...(text ? [{ type: "text", text }] : []),
      ...(callId ? [{ type: "tool_use", id: callId, name: "Read", input: { file: "a.ts" } }] : []),
    ],
  },
});
const result = (callId: string, seconds: number): RawTurnLine => ({
  type: "user",
  uuid: nextId("line"),
  timestamp: at(seconds),
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: "ok" }] },
});
const queued = (prompt: string, seconds: number, kind = "human"): RawTurnLine => ({
  type: "attachment",
  uuid: nextId("line"),
  timestamp: at(seconds),
  attachment: { type: "queued_command", prompt, origin: { kind }, commandMode: "prompt" },
});
const note = (seconds: number): RawTurnLine => ({
  type: "attachment",
  uuid: nextId("line"),
  timestamp: at(seconds),
  attachment: { type: "note", content: "text" },
});

const QUEUED_BY_HIM = "use the blue one instead";

/** A typed prompt, work during which three things arrive in the queue, and one more exchange. */
function chat(): RawTurnLine[] {
  const [first, second] = [nextId("call"), nextId("call")];
  return [
    typed("paint the fence", 0),
    answer("", 1, first),
    result(first, 3),
    queued(QUEUED_BY_HIM, 2),
    queued("the build of the other chat is done", 2, "peer"),
    note(2),
    answer("blue it is", 4),
    typed("now the gate", 5),
    answer("", 6, second),
    result(second, 8),
  ];
}

if (process.env.RUN_INTEGRATION_TESTS && DATABASE_URL) {
  const client = postgres(DATABASE_URL, { max: 4, onnotice: () => {} });
  const db = drizzle(client);
  const files = new ChatFiles();

  async function ingest(id: ConversationId, lines: RawTurnLine[], tails?: ChatTails) {
    files.lines.set(id, [...(files.lines.get(id) ?? []), ...lines]);
    const service = new AgentTranscriptIngestService(
      db,
      files,
      undefined,
      undefined,
      undefined,
      tails
    );
    const { ingested, error } = await service.ingestSession(files.discovered(id));
    if (error) throw error;
    return ingested;
  }
  const newChat = (): ConversationId => nextId("chat") as ConversationId;

  const transcriptOf = async (id: ConversationId): Promise<RawTurnLine[]> => {
    await appendWaitingLines(db, id);
    const [row] = await db
      .select({ transcript: agentTranscriptsTable.transcript })
      .from(agentTranscriptsTable)
      .where(eq(agentTranscriptsTable.agentSessionId, id));
    return (row?.transcript ?? []) as RawTurnLine[];
  };
  async function referencesOf(id: ConversationId) {
    const [row] = await db
      .select({
        tasks: agentTranscriptsTable.relatedTaskIds,
        prs: agentTranscriptsTable.relatedPrNumbers,
      })
      .from(agentTranscriptsTable)
      .where(eq(agentTranscriptsTable.agentSessionId, id));
    return row;
  }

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
      })
      .from(agentTranscriptTurnsTable)
      .where(eq(agentTranscriptTurnsTable.agentSessionId, id))
      .orderBy(asc(agentTranscriptTurnsTable.turnIndex));
  const uuids = (lines: RawTurnLine[]) => lines.map((line) => line.uuid);

  /**
   * Stores a chat the way it was stored before queued messages were read: all lines are
   * captured, the readable transcript and the turns are without the queued ones.
   */
  async function storedTheOldWay(lines: RawTurnLine[]): Promise<ConversationId> {
    const id = newChat();
    await ingest(id, lines);
    await appendWaitingLines(db, id);
    await db
      .update(agentTranscriptsTable)
      .set({
        transcript: sql`(
          SELECT COALESCE(jsonb_agg(elem ORDER BY ord), '[]'::jsonb)
          FROM jsonb_array_elements(${agentTranscriptsTable.transcript}) WITH ORDINALITY AS t(elem, ord)
          WHERE elem->>'type' <> 'attachment')`,
      })
      .where(eq(agentTranscriptsTable.agentSessionId, id));
    await writeStoredTurns(db, id);
    return id;
  }

  beforeAll(async () => {
    const [row] = await client`SELECT current_setting('cluster_name') AS name`;
    if (row?.["name"] !== "minsky-throwaway") throw new Error("not a throwaway database");
  });
  afterAll(async () => {
    await client.end({ timeout: 5 });
  });

  describe("supplied Antigravity full steps", () => {
    const prompt = (content: string, source = "USER_EXPLICIT") => ({
      created_at: at(1),
      step_index: 1,
      type: "USER_INPUT",
      source,
      content,
    });
    const human = { ...prompt("confirmed violet plum"), origin: { kind: "human" } };
    const firstId = "first";
    const secondId = "second";
    const lookup = "lookupInventory";
    const plan = {
      type: "PLANNER_RESPONSE",
      step_index: 2,
      created_at: at(2),
      content: "blue orchard",
      tool_calls: [
        { id: firstId, name: lookup, args: { word: "fruit" } },
        { id: secondId, name: lookup, args: { word: "color" } },
      ],
    };
    const generic = { type: "GENERIC", created_at: at(3), step_index: 3 };
    const steps = [
      prompt("unconfirmed silver"),
      { ...human, content: "self designated" },
      prompt("peer violet", "PEER"),
      prompt("worker violet", "WORKER"),
      prompt("hook violet", "HOOK"),
      { type: "SYSTEM_MESSAGE", created_at: at(1), content: "system violet" },
      human,
      plan,
      { ...generic, tool_call_id: secondId, content: "blue result", outcome: false },
      { ...generic, content: "orphan result", status: "DONE" },
      { ...generic, tool_call_id: firstId, content: "plum result" },
    ];
    const trusted = (id: ConversationId) =>
      new Set(readAntigravitySteps(id, [human]).steps.map((step) => step.key));
    const versions = (id: ConversationId) => client`
      SELECT xmin::text AS version,'chat' AS kind,0 AS n,0 AS ordinal FROM agent_transcripts WHERE agent_session_id=${id}
      UNION ALL SELECT xmin::text,'line',line_ordinal,0 FROM transcript_lines WHERE agent_session_id=${id}
      UNION ALL SELECT xmin::text,'turn',turn_index,0 FROM agent_transcript_turns WHERE agent_session_id=${id}
      UNION ALL SELECT xmin::text,'call',turn_index,ordinal FROM agent_tool_call_projection WHERE agent_session_id=${id}
      ORDER BY kind,n,ordinal`;
    test.each(["app", "CLI"])(
      "preserves %s origins, times and repeated indices across append, replay and rebuild",
      async (source) => {
        const id = newChat();
        const input = source === "app" ? steps : steps.map((step) => JSON.stringify(step));
        const save = (records: unknown[]) =>
          ingestAntigravityConversation(db, id, records, trusted(id));
        const prefix = input.filter((_, i) => i < 4);
        expect((await save(prefix)).appended).toBe(prefix.length);
        expect((await save([...input, ...input])).appended).toBe(steps.length - prefix.length);
        const before = await versions(id);
        expect((await save(input)).appended).toBe(0);
        const replay = await db.transaction(
          (tx) => ingestAntigravityConversation(tx, id, input, trusted(id)),
          { accessMode: "read only" }
        );
        expect(replay.appended).toBe(0);
        expect(await versions(id)).toEqual(before);
        const [session] =
          await client`select harness, started_at, last_ingested_jsonl_timestamp from agent_transcripts where agent_session_id=${id}`;
        expect(session?.harness).toBe("antigravity");
        expect(new Date(session?.started_at).toISOString()).toBe(at(1));
        expect(new Date(session?.last_ingested_jsonl_timestamp).toISOString()).toBe(at(3));
        const captured =
          await client`select line from transcript_lines where agent_session_id=${id} order by line_ordinal`;
        expect(captured.map((r) => r.line)).toEqual(await transcriptOf(id));
        const turns = await turnsOf(id);
        expect(turns.map((t) => t.userOrigin)).toEqual([
          "unknown",
          "unknown",
          "peer",
          "worker",
          "hook",
          "human",
        ]);
        expect(turns.at(-1)?.endedAt?.toISOString()).toBe(at(2));
        await writeStoredTurns(db, id);
        expect(await turnsOf(id)).toEqual(turns);
        const search = new TranscriptFtsService(db);
        const find = (query: string) =>
          search.searchText(query, { sessionId: id, mode: "exact", originKind: "human" });
        expect(await find("confirmed violet plum")).toHaveLength(1);
        expect(await find("self designated")).toHaveLength(0);
        expect(await find("system violet")).toHaveLength(0);
        expect(
          await search.searchText("blue orchard", {
            sessionId: id,
            mode: "exact",
            role: "assistant",
          })
        ).toHaveLength(1);
      }
    );

    test("queries tool names independently of prose and matches only explicit results", async () => {
      const id = newChat();
      await ingestAntigravityConversation(db, id, steps);
      const index =
        await client`select ordinal, turn_index, timestamp from agent_tool_call_projection
        where agent_session_id=${id} and tool_name=${lookup} order by ordinal`;
      expect(
        index.map((r) => [r.ordinal, r.turn_index, new Date(r.timestamp).toISOString()])
      ).toEqual([
        [0, 5, at(2)],
        [1, 5, at(2)],
      ]);
      const calls = (await turnsOf(id)).at(-1)?.toolCalls;
      expect(calls).toEqual(
        plan.tool_calls.map(({ id: callId, name, args }) => ({
          type: "tool_use",
          id: callId,
          name,
          input: args,
        }))
      );
      const lines = await transcriptOf(id);
      expect(lines[8]?.antigravity).toMatchObject({
        outcome: false,
        result: { linked: true, callId: secondId, callIndex: 1 },
      });
      expect(lines[9]?.antigravity).toMatchObject({ result: { linked: false } });
      expect(lines[9]?.message).toBeUndefined();
      expect(lines[10]?.antigravity).toMatchObject({
        result: { linked: true, callId: firstId, callIndex: 0 },
      });
      expect(lines[10]?.antigravity).not.toHaveProperty("outcome");
    });

    test("scrubs nested inputs and results before writing every representation", async () => {
      const id = newChat();
      const token = `ghp_${"d".repeat(36)}`;
      const uuid = ["1".repeat(8), "2".repeat(4), "4aaa", "8bbb", "c".repeat(12)].join("-");
      const headers = { "Project-Access-Token": uuid };
      await ingestAntigravityConversation(db, id, [
        prompt(token),
        {
          ...plan,
          tool_calls: [
            {
              name: lookup,
              args: { inner: [token, headers] },
              outcome: { text: token, RAILWAY_TOKEN: [uuid] },
            },
          ],
        },
        { ...generic, content: { text: token, RAILWAY_API_TOKEN: uuid } },
      ]);
      const rows = await client`select line from transcript_lines where agent_session_id=${id}`;
      const data = JSON.stringify([rows, await turnsOf(id), await transcriptOf(id)]);
      expect(data.includes(uuid)).toBe(false);
      expect(data.includes(token)).toBe(false);
      expect(data.includes("REDACTED")).toBe(true);
    });

    test("rolls back the append when a concurrent writer claims the capture ordinal", async () => {
      const id = newChat();
      await ingestAntigravityConversation(db, id, [prompt("start")]);
      const prior = await transcriptOf(id);
      const turns = await turnsOf(id);
      const child = typed("competing child", 5);
      const writing = Promise.withResolvers<void>();
      const observed = drizzle(client, {
        logger: {
          logQuery(query) {
            if (/^insert into "transcript_lines"/i.test(query)) writing.resolve();
          },
        },
      });
      let saving: Promise<unknown> | undefined;
      await db.transaction(async (tx) => {
        await tx.insert(transcriptLinesTable).values({
          agentSessionId: id,
          lineOrdinal: 1,
          lineType: "user",
          line: child,
        });
        saving = ingestAntigravityConversation(observed, id, [prompt("start"), plan]);
        await Promise.race([writing.promise, saving]);
      });
      if (!saving) throw new Error("No competing capture");
      await expect(saving).rejects.toThrow("Concurrent transcript capture");
      expect(await transcriptOf(id)).toEqual(prior);
      expect(await turnsOf(id)).toEqual(turns);
      expect(
        await client`select ordinal from agent_tool_call_projection where agent_session_id=${id}`
      ).toHaveLength(0);
      const rows =
        await client`select line from transcript_lines where agent_session_id=${id} order by line_ordinal`;
      expect(rows.map((row) => row.line)).toEqual([...prior, child]);
    });

    test("rejects harness collisions in both directions and changed or shortened prefixes", async () => {
      const id = newChat();
      const other = newChat();
      await ingest(other, [typed("prior", 1)]);
      await expect(ingestAntigravityConversation(db, other, steps)).rejects.toThrow("harness");
      await ingestAntigravityConversation(db, id, steps);
      const before = await versions(id);
      await expect(ingest(id, [typed("overwrite", 1)])).rejects.toThrow("harness");
      await expect(ingestAntigravityConversation(db, id, [prompt("alternative")])).rejects.toThrow(
        "prefix"
      );
      await expect(ingestAntigravityConversation(db, id, steps.slice(0, 3))).rejects.toThrow(
        "prefix"
      );
      // Until 31 December 2026 a proof that came later was refused as a changed prefix, and the
      // chat could then never be saved again. Now it counts for new lines only.
      const later = await ingestAntigravityConversation(db, id, steps, trusted(id));
      expect(later.appended).toBe(0);
      expect(await versions(id)).toEqual(before);
      await client`delete from transcript_lines where agent_session_id=${id} and line_ordinal=0`;
      await expect(ingestAntigravityConversation(db, id, [...steps, plan])).rejects.toThrow(
        "capture prefix"
      );
    });

    test.each([false, true])(
      "rejects a file read racing the first supplied insert (empty=%s)",
      async (empty) => {
        const id = newChat();
        let before: Awaited<ReturnType<typeof versions>> | undefined;
        class RacingFiles extends ChatFiles {
          override async *readSessionRaw() {
            await ingestAntigravityConversation(db, id, steps);
            before = await versions(id);
            if (!empty) this.lines.set(id, [typed("concurrent file", 5)]);
            return yield* super.readSessionRaw(id);
          }
        }
        const source = new RacingFiles();
        const { error } = await new AgentTranscriptIngestService(db, source).ingestSession(
          source.discovered(id)
        );
        expect(error?.message).toContain("harness");
        if (!before) throw new Error("Concurrent insert did not run");
        expect(await versions(id)).toEqual(before);
      }
    );

    test.each([false, true])(
      "cannot overwrite a competing commit outside the advisory lock (existing=%s)",
      async (existing) => {
        const id = newChat();
        if (existing) await ingestAntigravityConversation(db, id, [prompt("start")]);
        const writing = Promise.withResolvers<void>();
        const observed = drizzle(client, {
          logger: {
            logQuery(query) {
              if (/^(insert into|update) "agent_transcripts"/i.test(query)) writing.resolve();
            },
          },
        });
        let saving: Promise<unknown> | undefined;
        await db.transaction(async (tx) => {
          // Hold the conflicting change uncommitted until the supplied writer has read
          // the old state and attempts to write. The row or unique key blocks it.
          if (existing)
            await tx
              .update(agentTranscriptsTable)
              .set({ cwd: "competing" })
              .where(eq(agentTranscriptsTable.agentSessionId, id));
          else
            await tx
              .insert(agentTranscriptsTable)
              .values({ agentSessionId: id, harness: "claude_code", transcript: [] });
          saving = ingestAntigravityConversation(observed, id, [prompt("start"), plan]);
          await Promise.race([writing.promise, saving]);
        });
        if (!saving) throw new Error("No competing write");
        if (existing)
          await expect(saving).rejects.toThrow("Concurrent Antigravity transcript change");
        else await expect(saving).rejects.toThrow(ConversationHarnessConflict);
        const [chat] =
          await client`SELECT harness,cwd FROM agent_transcripts WHERE agent_session_id=${id}`;
        expect(chat?.harness).toBe(existing ? "antigravity" : "claude_code");
        if (existing) expect(chat?.cwd).toBe("competing");
        expect(await transcriptOf(id)).toHaveLength(existing ? 1 : 0);
      }
    );
    test("keeps supplied conversations separate from Codex in both directions", async () => {
      const id = newChat();
      const other = newChat();
      const codex = (chat: ConversationId) =>
        ingestCodexConversation(db, [
          {
            records: [
              { type: "session_meta", payload: { id: chat, source: "vscode" } },
              {
                type: "response_item",
                timestamp: at(1),
                payload: {
                  type: "message",
                  role: "assistant",
                  phase: "final_answer",
                  content: "other",
                },
              },
            ],
          },
        ]);
      await codex(other);
      await expect(ingestAntigravityConversation(db, other, steps)).rejects.toThrow("harness");
      await ingestAntigravityConversation(db, id, steps);
      await expect(codex(id)).rejects.toThrow("harness");
    });
    test("a refused tool projection rolls back captures, turns and the transcript together", async () => {
      const id = newChat();
      await db.transaction(async (tx) => {
        await tx.execute(
          sql`ALTER TABLE agent_tool_call_projection ADD CONSTRAINT refuse_supplied_test CHECK (false) NOT VALID`
        );
        try {
          await expect(ingestAntigravityConversation(tx, id, steps)).rejects.toThrow("projection");
          const rows = await tx.execute(
            sql`select count(*)::int as n from agent_transcripts where agent_session_id=${id}`
          );
          expect(rows[0]?.["n"]).toBe(0);
        } finally {
          await tx.execute(
            sql`ALTER TABLE agent_tool_call_projection DROP CONSTRAINT refuse_supplied_test`
          );
        }
      });
      expect(await versions(id)).toHaveLength(0);
    });
  });

  describe("supplied Codex rollout parts", () => {
    const header = (id: string) => ({ type: "session_meta", payload: { id, source: "vscode" } });
    const FUNCTION_RESULT = "function_call_output";
    const FUNCTION_CALL = "function_call";
    const item = (payload: unknown, time = 1) => ({
      type: "response_item",
      timestamp: at(time),
      payload,
    });
    const prompt = (text: string) =>
      item({
        type: "message",
        role: "user",
        content: text,
        internal_chat_message_metadata_passthrough: {
          content_item_metadata: [{ provenance: { type: "user" } }],
        },
      });
    const reply = item(
      { type: "message", role: "assistant", phase: "final_answer", content: "finished" },
      3
    );
    const repeated = "choose cobalt";
    const peer = "other chat";
    const first = (id: ConversationId) => ({
      records: [
        header(id),
        prompt(repeated),
        prompt(repeated),
        item({ type: FUNCTION_RESULT, name: "send_message_to_thread", output: peer }),
      ],
    });
    const continuation = (id: ConversationId) => ({
      overlap: 1,
      records: [
        header(id),
        first(id).records.at(-1),
        prompt("queued mt#60"),
        item(
          {
            type: FUNCTION_CALL,
            name: "request_user_input_async",
            arguments: JSON.stringify({ questions: [{ title: "Which color?" }] }),
          },
          2
        ),
        prompt("blue"),
        reply,
      ],
    });
    const versions = (id: ConversationId) => client`
      SELECT xmin::text AS version, 'chat' AS kind, 0 AS n FROM agent_transcripts WHERE agent_session_id=${id}
      UNION ALL SELECT xmin::text, 'line', line_ordinal FROM transcript_lines WHERE agent_session_id=${id}
      UNION ALL SELECT xmin::text, 'turn', turn_index FROM agent_transcript_turns WHERE agent_session_id=${id}
      ORDER BY kind,n`;

    describe("Desktop approval evidence", () => {
      const rollback = "thread_rolled_back";
      const author = "verifier-test";
      const prompt = "Open the door?";
      const selected = "approve";
      const record = async () => {
        const [ask] = await db
          .insert(asksTable)
          .values({
            kind: "authorization.approve",
            classifierVersion: "fixture",
            state: "suspended",
            requestor: author,
            filedByAgentId: author,
            title: "Open the door",
            question: prompt,
            createdAt: START,
            shortId: `ask#${process.pid}${ids++}`,
            options: [
              { label: "Open", value: selected },
              { label: "Keep closed", value: "decline" },
            ],
          })
          .returning();
        if (!ask?.shortId) throw Error("missing fixture Ask");
        const chat = newChat();
        const example = desktopExchange(
          chat,
          `${prompt} [${ask.shortId}](minsky://ask/${ask.id})`,
          "yes",
          START.getTime()
        );
        const save = () => ingestCodexConversation(db, [{ records: example.records }]);
        const params = { chat, id: ask.id, quote: "yes", option: selected, recordedBy: author };
        const capture = async () => {
          const snapshot = structuredClone(example.records);
          return {
            ...(await save()),
            // A synthetic source that can exclude all writes while deciding.
            async runIfCurrent<T>(commit: () => Promise<T>) {
              if (!Bun.deepEquals(snapshot, example.records)) return null;
              return commit();
            },
          };
        };
        const answer = () => respondFromStoredCodex(db, params, capture);
        return { chat, ask, save, capture, answer, params, ...example };
      };
      test("a matching client id cannot complete an unrelated source message", async () => {
        const { save, answer, completed, input } = await record();
        completed.payload.item = {
          ...(completed.payload.item as object),
          id: "reply-item",
          client_id: input.payload.id,
        };
        await save();
        expect(await answer()).toMatchObject({ recorded: false, ask: { state: "suspended" } });
      });
      test("the decision is visible to another reader before releasing the source", async () => {
        const { save, capture, params, ask } = await record();
        await save();
        let atRelease;
        const result = await respondFromStoredCodex(db, params, async () => {
          const tip = await capture();
          return {
            ...tip,
            async runIfCurrent<T>(commit: () => Promise<T>) {
              const decision = await tip.runIfCurrent(commit);
              atRelease = await new DrizzleAskRepository(db).getById(ask.id);
              return decision;
            },
          };
        });
        expect(result?.ask.state).toBe("closed");
        expect(atRelease).toMatchObject({ state: "closed", response: { responder: "operator" } });
      });
      test("a withdrawal between ingestion and the decision prevents the close", async () => {
        const { save, capture, params, records, event } = await record();
        await save();
        const result = await respondFromStoredCodex(db, params, async () => {
          const position = await capture();
          records.push(event(4150, rollback));
          return position;
        });
        expect(result).toMatchObject({ recorded: false, ask: { state: "suspended" } });
      });
      test("even a matching position is insufficient without control of the source through commit", async () => {
        const { save, params } = await record();
        await save();
        expect(await respondFromStoredCodex(db, params, save)).toMatchObject({
          recorded: false,
          ask: { state: "suspended" },
        });
      });
      test("a caller cannot trigger a new import by naming an unknown conversation", async () => {
        const { save, params } = await record();
        const lookedUp: string[] = [];
        const response = await respondFromStoredCodex(db, params, async (id) => {
          lookedUp.push(id);
          return save();
        });
        expect(lookedUp).toEqual([]);
        expect(response).toBeNull();
      });
      test("a prior receipt cannot answer while capture is absent, stale or unable to check", async () => {
        const { save, capture, params, chat } = await record();
        expect(await respondFromStoredCodex(db, params)).toBeNull();
        await save();
        expect(await respondFromStoredCodex(db, params)).toMatchObject({
          recorded: false,
          ask: { state: "suspended" },
        });
        const tip = await capture();
        for (const wrong of [
          { ...tip, conversationId: `${chat}2` },
          { ...tip, through: 0 },
          { ...tip, lastReplyOrdinal: -1 },
        ]) {
          expect(await respondFromStoredCodex(db, params, async () => wrong)).toMatchObject({
            recorded: false,
            ask: { state: "suspended" },
          });
        }
        expect(
          await respondFromStoredCodex(db, params, async () => {
            throw new Error("unavailable");
          })
        ).toMatchObject({ recorded: false, ask: { state: "suspended" } });
      });
      test("a retraction that was not in Postgres reaches the reader before the decision", async () => {
        const { save, answer, records, event } = await record();
        await save();
        records.push(event(4100, rollback));
        expect(await answer()).toMatchObject({ recorded: false, ask: { state: "suspended" } });
        expect((await save()).appended).toBe(0);
      });
      test("the shared command trusts server capture only and notifies the filer once after closing", async () => {
        const { save, capture, ask, params, chat } = await record();
        const tip = await save();
        const container = {
          has: (key: string) => key === "persistence",
          get: () => ({ getDatabaseConnection: async () => db }),
        } as unknown as AppContainerInterface;
        const events: unknown[] = [];
        const wakes: unknown[] = [];
        const registered = () =>
          sharedCommandRegistry.getAllCommands().filter(({ id }) => id.startsWith("asks."));
        const saved = registered();
        for (const { id } of saved) sharedCommandRegistry.unregisterCommand(id);
        try {
          let connected = false;
          registerAsksCommands(
            container,
            {
              repo: new DrizzleAskRepository(db),
              answerSinks: {
                emitEvent: async (event) => {
                  events.push(event);
                },
                buildWakeSink: async () => ({
                  emit(signal) {
                    wakes.push(signal);
                  },
                }),
              },
            },
            async (id) => (connected && id === chat ? capture() : null)
          );
          const cmd = sharedCommandRegistry.getCommand("asks.respond");
          if (!cmd) throw new Error("missing answer command");
          const submit = () =>
            cmd.execute(
              {
                ...params,
                id: ask.shortId,
                callerActorId: "recorder",
                responder: "operator",
                ...tip,
              },
              { interface: "mcp" }
            );
          expect(await submit()).toMatchObject({ recorded: false, ask: { state: "suspended" } });
          expect(events).toEqual([]);
          expect(wakes).toEqual([]);
          connected = true;
          expect(await submit()).toMatchObject({
            ask: { state: "closed", response: { inChat: { recordedBy: "recorder" } } },
          });
          expect(events).toMatchObject([
            {
              eventType: "ask.answered",
              payload: { askId: ask.id, responder: "operator", answeredVia: "chat" },
            },
          ]);
          expect(wakes).toMatchObject([{ kind: "ask.answered", askId: ask.id, agentId: author }]);
        } finally {
          for (const { id } of registered()) sharedCommandRegistry.unregisterCommand(id);
          for (const command of saved) sharedCommandRegistry.registerCommand(command);
        }
      });
      test("only the stored native pair closes the exact question once, with replay idempotence", async () => {
        const { answer, save, chat } = await record();
        await save();
        const prefix = await versions(chat);
        expect((await save()).appended).toBe(0);
        expect(await versions(chat)).toEqual(prefix);
        const turns = await turnsOf(chat);
        expect(turns.map((t) => t.userText)).toEqual(["Which change?", "yes"]);
        const attempts = await Promise.allSettled([answer(), answer()]);
        const closed = attempts.filter(
          (a) =>
            a.status === "fulfilled" &&
            a.value?.ask.response?.responder === "operator" &&
            a.value.recorded !== false
        );
        expect(closed).toHaveLength(1);
        expect(closed[0]).toMatchObject({
          value: {
            ask: {
              response: {
                answeredVia: "chat",
                payload: { option: selected },
                inChat: { lineId: "msg_reply-1", chat, recordedBy: author, message: "yes" },
              },
            },
          },
        });
      });
      test("a rollback after storage invalidates the earlier decision even without another search hit", async () => {
        const { save, answer, records, event, chat } = await record();
        await save();
        const turns = await turnsOf(chat);
        records.push(event(4100, rollback));
        await save();
        expect(await turnsOf(chat)).toEqual(turns);
        expect(await answer()).toMatchObject({ recorded: false, ask: { state: "suspended" } });
      });
      test("a changed prefix cannot leave an actionable earlier yes", async () => {
        const { save, answer, input } = await record();
        await save();
        const original = input.payload.content[0];
        if (!original) throw new Error("missing synthetic message");
        original.text = "no";
        await expect(save()).rejects.toThrow("prefix");
        original.text = "yes";
        expect(await answer()).toMatchObject({ recorded: false, ask: { state: "suspended" } });
      });
    });

    test("keeps repeated prompts and peer boundaries searchable across overlap, replay and turn rebuild", async () => {
      const id = newChat();
      const all = [first(id), continuation(id)];
      await ingestCodexConversation(db, [first(id)]);
      const prefix = await versions(id);
      await ingestCodexConversation(db, all);
      const stored = await versions(id);
      expect(stored.filter((row) => row.kind === "line").slice(0, 3)).toEqual(
        prefix.filter((row) => row.kind === "line")
      );
      expect(stored.filter((row) => row.kind === "turn").slice(0, 3)).toEqual(
        prefix.filter((row) => row.kind === "turn")
      );
      await ingestCodexConversation(db, all);
      expect(await versions(id)).toEqual(stored);
      const [chat] =
        await client`SELECT harness, started_at, last_ingested_jsonl_timestamp FROM agent_transcripts WHERE agent_session_id=${id}`;
      expect(chat?.harness).toBe("codex");
      expect(new Date(chat?.started_at).toISOString()).toBe(at(1));
      expect(new Date(chat?.last_ingested_jsonl_timestamp).toISOString()).toBe(at(3));
      expect((await referencesOf(id))?.tasks).toEqual(["mt#60"]);
      const lines = await transcriptOf(id);
      expect(lines).toHaveLength(7);
      const readable = await new AgentTranscriptService(db).getTranscript(id);
      expect(readable?.map((message) => message.uuid)).toEqual(uuids(lines));
      expect(readable?.[2]).toMatchObject({
        type: "user",
        origin: { kind: "peer" },
        message: { content: peer },
      });
      expect(readable?.[3]).toMatchObject({
        type: "user",
        timestamp: at(1),
        message: { content: [{ type: "text", text: "queued mt#60" }] },
      });
      const captured =
        await client`SELECT line FROM transcript_lines WHERE agent_session_id=${id} ORDER BY line_ordinal`;
      expect(captured.map((row) => row.line)).toEqual(lines);
      const full = newChat();
      await ingestCodexConversation(db, [first(full), continuation(full)]);
      const withoutId = (rows: RawTurnLine[]) => rows.map(({ uuid: _uuid, ...line }) => line);
      expect(withoutId(lines)).toEqual(withoutId(await transcriptOf(full)));
      const turns = await turnsOf(id);
      expect(turns).toEqual(await turnsOf(full));
      expect(turns.map((t) => [t.userText, t.userOrigin])).toEqual([
        [repeated, "human"],
        [repeated, "human"],
        [peer, "peer"],
        ["queued mt#60", "human"],
        ["blue", "human"],
      ]);
      expect(turns[3]?.toolCalls).toMatchObject([
        { name: "AskUserQuestion", input: { questions: [{ title: "Which color?" }] } },
      ]);
      expect(turns[4]?.assistantText).toBe("finished");
      await writeStoredTurns(db, id);
      expect(await turnsOf(id)).toEqual(turns);
      const search = new TranscriptFtsService(db);
      const exact = (query: string, originKind: string) =>
        search.searchText(query, { sessionId: id, mode: "exact", role: "user", originKind });
      expect(await exact(repeated, "human")).toHaveLength(2);
      expect(await exact(peer, "human")).toHaveLength(0);
      expect(await exact(peer, "peer")).toHaveLength(1);
    });

    test("supplied Codex tools retain their own IDs, outcomes and scrubbed payloads on replay", async () => {
      const id = newChat();
      const a = "lookup-1";
      const b = "edit-2";
      const file = "cobaltsample";
      const output = "ochresample";
      const question = "find lilac";
      const token = `ghp_${"a".repeat(36)}`;
      const call = item({
        type: FUNCTION_CALL,
        id: "record-a",
        name: "mcp__example__lookup",
        call_id: a,
        arguments: JSON.stringify({
          file,
          password: "syntheticunsafe",
          body: JSON.stringify({ password: "nestedunsafe" }),
          token,
        }),
      });
      const edit = item({
        type: "custom_tool_call",
        id: "record-b",
        name: "patch",
        call_id: b,
        input: "  raw patch\n",
      });
      const earlier = { records: [header(id), prompt(question), call, edit] };
      const later = {
        records: [
          header(id),
          item(
            { type: "custom_tool_call_output", call_id: b, output: "edited", status: "success" },
            2
          ),
          item(
            {
              type: FUNCTION_RESULT,
              call_id: a,
              output: `${output} ${token}`,
              is_error: true,
            },
            2
          ),
          reply,
          item({ type: FUNCTION_RESULT, name: "send_message_to_thread", output: peer }, 4),
        ],
      };
      await ingestCodexConversation(db, [earlier]);
      expect((await ingestCodexConversation(db, [earlier, later])).appended).toBe(4);
      const saved = await versions(id);
      expect((await ingestCodexConversation(db, [earlier, later])).appended).toBe(0);
      expect(await versions(id)).toEqual(saved);
      const lines = await transcriptOf(id);
      const captured =
        await client`SELECT line FROM transcript_lines WHERE agent_session_id=${id} ORDER BY line_ordinal`;
      expect(captured.map((row) => row.line)).toEqual(lines);
      expect(lines[3]?.message).toMatchObject({
        content: [{ type: "tool_result", tool_use_id: b, is_error: false, content: "edited" }],
      });
      expect(lines[4]?.message).toMatchObject({
        content: [
          {
            type: "tool_result",
            tool_use_id: a,
            is_error: true,
            content: expect.stringContaining(output),
          },
        ],
      });
      const turns = await turnsOf(id);
      expect(turns[0]?.toolCalls).toMatchObject([
        { id: a, input: { file } },
        { id: b, input: "  raw patch\n" },
      ]);
      expect(turns.filter((turn) => turn.userText !== null).map((turn) => turn.userOrigin)).toEqual(
        ["human", "peer"]
      );
      expect(turns).toMatchObject([
        { turnIndex: 0, userText: question, assistantText: "finished" },
        { turnIndex: 1, userText: peer, assistantText: null },
      ]);
      const byName =
        await client`SELECT p.turn_index,p.ordinal,p.tool_name,p.server,t.tool_calls->p.ordinal->>'id' AS original
        FROM agent_tool_call_projection p JOIN agent_transcript_turns t
        USING(agent_session_id,turn_index)
        WHERE p.agent_session_id=${id} AND p.tool_name IN ('lookup','patch')
        ORDER BY p.turn_index,p.ordinal`;
      expect([...byName]).toEqual([
        { turn_index: 0, ordinal: 0, tool_name: "lookup", server: "example", original: a },
        { turn_index: 0, ordinal: 1, tool_name: "patch", server: null, original: b },
      ]);
      const byId = await client`SELECT line->'message'->'content'->0->>'outcome' AS outcome
        FROM transcript_lines WHERE agent_session_id=${id}
        AND line->'message'->'content'->0->>'tool_use_id'=${a}`;
      expect([...byId]).toEqual([{ outcome: "error" }]);
      for (const copy of [lines, turns]) {
        expect(JSON.stringify(copy).includes("nestedunsafe")).toBe(false);
        expect(JSON.stringify(copy).includes(token)).toBe(false);
        expect(JSON.stringify(copy).includes("syntheticunsafe")).toBe(false);
      }
      const search = new TranscriptFtsService(db);
      const exact = (query: string) => search.searchText(query, { mode: "exact", sessionId: id });
      expect(await exact(question)).toHaveLength(1);
      expect(await exact(peer)).toHaveLength(1);
      expect(await exact(file)).toHaveLength(0);
      expect(await exact(output)).toHaveLength(0);
      const duplicate = {
        records: [
          header(id),
          item({ type: FUNCTION_RESULT, call_id: a, output: "another", success: true }, 3),
        ],
      };
      await expect(ingestCodexConversation(db, [earlier, later, duplicate])).rejects.toThrow(
        "prefix"
      );
      expect(await versions(id)).toEqual(saved);
    });

    test("omits hidden records and scrubs before writing any representation", async () => {
      const id = newChat();
      const token = `ghp_${"a".repeat(36)}`;
      const hidden = "private example";
      await ingestCodexConversation(db, [
        {
          records: [
            header(id),
            prompt(`visible ${token}`),
            item({ type: "reasoning", text: hidden }),
            { type: "unsupported", payload: hidden, timestamp: at(1) },
            { ...prompt(hidden), timestamp: undefined },
            { ...prompt(hidden), timestamp: "unparseable" },
            item({ type: FUNCTION_CALL, name: "shell", arguments: hidden }),
            item({ type: "message", role: "developer", content: hidden }),
            reply,
          ],
        },
      ]);
      const [row] =
        await client`SELECT (SELECT jsonb_agg(t) FROM agent_transcripts t WHERE agent_session_id=${id}) AS chat,
       (SELECT jsonb_agg(l) FROM transcript_lines l WHERE agent_session_id=${id}) AS lines,
       (SELECT jsonb_agg(u) FROM agent_transcript_turns u WHERE agent_session_id=${id}) AS turns`;
      for (const copy of [row?.chat, row?.lines, row?.turns]) {
        const serialized = JSON.stringify(copy);
        expect(serialized.includes(token)).toBe(false);
        expect(serialized.includes(hidden)).toBe(false);
        expect(serialized.includes("visible")).toBe(true);
      }
    });

    test("rejects metadata carrying payloads and reserved worker identities", async () => {
      const id = newChat();
      const badTime = { ...reply, timestamp: "2026-01-01 (control)" };
      await expect(
        ingestCodexConversation(db, [{ records: [header(id), badTime] }])
      ).rejects.toThrow("timestamp");
      expect(await versions(id)).toHaveLength(0);
      const worker = `agent-${id}` as ConversationId;
      await expect(ingestCodexConversation(db, [first(worker)])).rejects.toThrow("identity");
      expect(await versions(worker)).toHaveLength(0);
    });

    test("rejects Claude writes to an existing Codex conversation even with new ordinals", async () => {
      const id = newChat();
      await ingestCodexConversation(db, [first(id)]);
      const prior = await versions(id);
      await expect(ingest(id, chat())).rejects.toThrow("harness");
      expect(await versions(id)).toEqual(prior);
    });

    test.each([false, true])(
      "rechecks ownership when a Codex writer lands during the Claude read (empty=%s)",
      async (empty) => {
        const id = newChat();
        let prior: Awaited<ReturnType<typeof versions>> | undefined;
        class RacingFiles extends ChatFiles {
          override async *readSessionRaw() {
            await ingestCodexConversation(db, [first(id)]);
            prior = await versions(id);
            if (!empty) this.lines.set(id, [typed("racing writer", 5)]);
            return yield* super.readSessionRaw(id);
          }
        }
        const source = new RacingFiles();
        const writer = new AgentTranscriptIngestService(db, source);
        const result = await writer.ingestSession(source.discovered(id));
        expect(result.error?.message).toContain("harness");
        if (!prior) throw new Error("Concurrent insert did not run");
        expect(await versions(id)).toEqual(prior);
      }
    );

    test("keeps unattributed prompts searchable without assigning them to a person", async () => {
      const id = newChat();
      const text = "indigo unknown";
      await ingestCodexConversation(db, [
        { records: [header(id), item({ type: "message", role: "user", content: text }), reply] },
      ]);
      const search = new TranscriptFtsService(db);
      const options = { sessionId: id, mode: "exact", role: "user" } as const;
      expect(await search.searchText(text, { ...options, originKind: "unknown" })).toHaveLength(1);
      expect(await search.searchText(text, { ...options, originKind: "human" })).toHaveLength(0);
    });

    test("checks captured lines independently before appending", async () => {
      const id = newChat();
      await ingestCodexConversation(db, [first(id)]);
      await client`UPDATE transcript_lines SET line = '{}'::jsonb WHERE agent_session_id = ${id} AND line_ordinal=1`;
      const prior = await versions(id);
      await expect(ingestCodexConversation(db, [first(id), continuation(id)])).rejects.toThrow(
        "capture prefix"
      );
      expect(await versions(id)).toEqual(prior);
    });

    test("upgrades empty claude_code link-writer stubs before first Codex ingest", async () => {
      const id = newChat();
      await db.insert(agentTranscriptsTable).values({
        agentSessionId: id,
        harness: "claude_code",
        cwd: "/Users/edobry/Projects/minsky",
      });
      await ingestCodexConversation(db, [first(id)]);
      const [chat] =
        await client`SELECT harness, transcript FROM agent_transcripts WHERE agent_session_id=${id}`;
      expect(chat?.harness).toBe("codex");
      expect(
        Array.isArray(chat?.transcript) && (chat.transcript as unknown[]).length
      ).toBeGreaterThan(0);
      expect(await transcriptOf(id)).toHaveLength(3);
      expect(await turnsOf(id)).toHaveLength(3);
      const saved = await versions(id);
      await ingestCodexConversation(db, [first(id)]);
      expect(await versions(id)).toEqual(saved);
    });

    test("ingests into a codex link-writer stub with a NULL transcript", async () => {
      const id = newChat();
      await db.insert(agentTranscriptsTable).values({
        agentSessionId: id,
        harness: "codex",
        cwd: "/Users/edobry/Projects/minsky",
      });
      await ingestCodexConversation(db, [first(id)]);
      expect((await transcriptOf(id)).length).toBeGreaterThan(0);
    });

    test("rejects mismatched parts, changed or shorter prefixes and Claude collisions without writes", async () => {
      const id = newChat();
      const claude = newChat();
      await ingest(claude, [typed("original", 0)]);
      const existing = await versions(claude);
      await expect(ingestCodexConversation(db, [first(claude)])).rejects.toThrow("harness");
      expect(await versions(claude)).toEqual(existing);
      await ingestCodexConversation(db, [first(id)]);
      const prior = await versions(id);
      await expect(ingestCodexConversation(db, [first(id), first(claude)])).rejects.toThrow(
        "identity"
      );
      await expect(
        ingestCodexConversation(db, [{ records: [header(id), prompt(repeated)] }])
      ).rejects.toThrow("prefix");
      await expect(
        ingestCodexConversation(db, [
          { records: [header(id), prompt("rewrite"), reply, reply, reply] },
        ])
      ).rejects.toThrow("prefix");
      expect(await versions(id)).toEqual(prior);
    });
  });

  describe("link-writer stub upsert (mt#6098)", () => {
    const row = async (id: ConversationId) => {
      const [chat] =
        await client`SELECT harness, cwd, started_at, transcript FROM agent_transcripts WHERE agent_session_id=${id}`;
      return chat;
    };

    test("upgrades an empty claude_code placeholder to codex", async () => {
      const id = newChat();
      await upsertAgentTranscriptLinkStub(db, {
        agentSessionId: id,
        harness: CLAUDE_CODE_HARNESS,
        cwd: "/stub",
      });
      await upsertAgentTranscriptLinkStub(db, { agentSessionId: id, harness: CODEX_HARNESS });
      expect((await row(id))?.harness).toBe(CODEX_HARNESS);
    });

    test("keeps harness when transcript content exists", async () => {
      const id = newChat();
      await db.insert(agentTranscriptsTable).values({
        agentSessionId: id,
        harness: CLAUDE_CODE_HARNESS,
        transcript: [{ type: "user" }],
      });
      await upsertAgentTranscriptLinkStub(db, { agentSessionId: id, harness: CODEX_HARNESS });
      expect((await row(id))?.harness).toBe(CLAUDE_CODE_HARNESS);
    });

    test("does not downgrade a codex stub on a default claude_code write", async () => {
      const id = newChat();
      await upsertAgentTranscriptLinkStub(db, {
        agentSessionId: id,
        harness: CODEX_HARNESS,
        cwd: "/codex-home",
      });
      await upsertAgentTranscriptLinkStub(db, {
        agentSessionId: id,
        harness: CLAUDE_CODE_HARNESS,
        cwd: "/later",
      });
      const chat = await row(id);
      expect(chat?.harness).toBe(CODEX_HARNESS);
      expect(chat?.cwd).toBe("/codex-home");
    });

    test("preserves cwd and started_at when already set", async () => {
      const id = newChat();
      const started = new Date("2026-01-01T12:00:00.000Z");
      await upsertAgentTranscriptLinkStub(db, {
        agentSessionId: id,
        harness: CLAUDE_CODE_HARNESS,
        cwd: "/keep",
        startedAt: started,
      });
      await upsertAgentTranscriptLinkStub(db, {
        agentSessionId: id,
        harness: CODEX_HARNESS,
        cwd: "/replace",
        startedAt: new Date("2027-01-01T00:00:00.000Z"),
      });
      const chat = await row(id);
      expect(chat?.cwd).toBe("/keep");
      expect(new Date(chat?.started_at).toISOString()).toBe(started.toISOString());
    });
  });

  describe("messages typed while a chat worked (mt#5947)", () => {
    test.each([false, true])(
      "keeps unique references across saves and replay (tail %p)",
      async (tail) => {
        const id = newChat();
        const tails = tail ? new ChatTails() : undefined;
        await ingest(id, [typed("work on mt#60", 1), answer("see PR #20", 2)], tails);
        expect(await referencesOf(id)).toEqual({ tasks: ["mt#60"], prs: ["20"] });

        const batch = [
          queued("also mt#50 and PR #3, besides mt#60 and #20", 3),
          queued("mt#80 and PR #81", 4, "peer"),
          { ...typed("mt#90 and PR #91", 5), origin: { kind: "peer" } },
          {
            ...typed("mt#92 and PR #93", 5),
            origin: { kind: "peer" },
            isCompactSummary: true,
          },
        ];
        await ingest(id, batch, tails);
        await appendWaitingLines(db, id);
        const expected = { tasks: ["mt#50", "mt#60"], prs: ["3", "20"] };
        expect(await referencesOf(id)).toEqual(expected);

        await ingest(id, batch, tails);
        await appendWaitingLines(db, id);
        expect(await referencesOf(id)).toEqual(expected);
        await ingest(id, [answer("done", 6)], tails);
        await appendWaitingLines(db, id);
        expect(await referencesOf(id)).toEqual(expected);
      }
    );

    test("appending many waiting lines uses the same statement count as one", async () => {
      async function measure(count: number) {
        const id = newChat();
        const tails = new ChatTails();
        await ingest(id, [typed("start", 1), answer("ok", 2)], tails);
        await ingest(
          id,
          Array.from({ length: count }, (_, i) => answer(`mt#${i} PR #${i + 1}`, i + 3)),
          tails
        );
        let statements = 0;
        const measured = drizzle(client, { logger: { logQuery: () => statements++ } });
        expect(await appendWaitingLines(measured, id)).toBe(count);
        const refs = await referencesOf(id);
        expect(refs?.tasks).toHaveLength(count);
        expect(refs?.prs).toHaveLength(count);
        return statements;
      }
      const one = await measure(1);
      // Two checks for waiting lines, the lock, three reads of captured/stored lines and one update.
      expect(one).toBe(7);
      expect(await measure(32)).toBe(one);
    });

    test("his queued message is stored with the turn that was open, read whole or line by line", async () => {
      const lines = chat();
      const whole = newChat();
      await ingest(whole, lines);
      const piecewise = newChat();
      const tails = new ChatTails();

      for (const line of lines) await ingest(piecewise, [line], tails);

      const turns = await turnsOf(whole);
      expect(turns.map((turn) => [turn.userText, turn.userOrigin])).toEqual([
        ["paint the fence", "human"],
        [QUEUED_BY_HIM, "human"],
        ["now the gate", "human"],
        [null, null],
      ]);
      expect(turns[1]?.startedAt).toEqual(new Date(at(2)));
      expect(await turnsOf(piecewise)).toEqual(turns);

      const kept = uuids(lines.filter(belongsInTranscript));
      expect(kept).toHaveLength(lines.length - 2);
      expect(uuids(await transcriptOf(whole))).toEqual(kept);
      expect(uuids(await transcriptOf(piecewise))).toEqual(kept);
    });

    test("waiting lines: his new queued message is appended, one written a second time is not", async () => {
      const lines = chat();
      const id = await storedTheOldWay(lines);
      const storedBefore = uuids(await transcriptOf(id));
      const [last] = await db
        .select({ place: sql<number>`max(${transcriptLinesTable.lineOrdinal})` })
        .from(transcriptLinesTable)
        .where(eq(transcriptLinesTable.agentSessionId, id));
      const after = Number(last?.place);
      // The old queued message once more, as Claude Code has written lines twice, then news.
      const added = [lines[3], answer("the gate is done", 9), queued("and the shed", 10)];
      await db.insert(transcriptLinesTable).values(
        added.map((line, i) => ({
          agentSessionId: id,
          lineOrdinal: after + 1 + i,
          line,
          lineType: String(line?.type),
        }))
      );
      await db
        .update(agentTranscriptsTable)
        .set({
          ingestedAt: sql`${agentTranscriptsTable.lastIngestedJsonlTimestamp} - interval '1 second'`,
        })
        .where(eq(agentTranscriptsTable.agentSessionId, id));

      expect(uuids(await transcriptOf(id))).toEqual([
        ...storedBefore,
        added[1]?.uuid,
        added[2]?.uuid,
      ]);
    });

    test("readers of the stored transcript get his queued message as a line he typed", async () => {
      const lines = chat();
      const id = newChat();
      await ingest(id, lines);
      const service = new AgentTranscriptService(db);

      const messages = (await service.getTranscript(id)) ?? [];

      // The same places as in the stored transcript: other readers address lines by them.
      expect(messages.map((message) => message.uuid)).toEqual(uuids(await transcriptOf(id)));
      expect(messages.map((message) => message.type)).toEqual([
        "user",
        "assistant",
        "user",
        "user",
        "assistant",
        "user",
        "assistant",
        "user",
      ]);
      expect(messages[3]).toMatchObject({
        type: "user",
        uuid: lines[3]?.uuid,
        timestamp: at(2),
        origin: { kind: "human" },
        message: { role: "user", content: QUEUED_BY_HIM },
      });
      expect(await service.computeMessageStats(id)).toMatchObject({
        // Two prompts, the two result lines that this count has always included, and his
        // queued message.
        humanMessages: 5,
        assistantMessages: 3,
        totalMessages: 8,
      });
    });

    test("a chat stored before keeps its turns when it is ingested again", async () => {
      const lines = chat();
      const id = await storedTheOldWay(lines);
      const before = await turnsOf(id);
      const storedLines = uuids(await transcriptOf(id));
      expect(before.map((turn) => turn.userText)).toEqual([
        "paint the fence",
        null,
        "now the gate",
        null,
      ]);

      // Nothing new in the file.
      await ingest(id, []);
      expect(await turnsOf(id)).toEqual(before);
      expect(uuids(await transcriptOf(id))).toEqual(storedLines);

      // New lines: only what stands after the last stored line is added, in the last turn.
      const tails = new ChatTails();
      const more = [queued("green, not blue", 7), answer("green then", 9)];
      await ingest(id, more, tails);
      const after = await turnsOf(id);
      expect(after.slice(0, 3)).toEqual(before.slice(0, 3));
      expect(after.map((turn) => turn.userText)).toEqual([
        "paint the fence",
        null,
        "now the gate",
        "green, not blue",
      ]);
      expect(uuids(await transcriptOf(id))).toEqual([...storedLines, ...uuids(more)]);

      // And once more through the kept end of the chat.
      const last = [typed("thanks", 10), queued("and the gate too", 11), answer("yes", 12)];

      for (const line of last) await ingest(id, [line], tails);
      const end = await turnsOf(id);
      expect(end.slice(0, 4)).toEqual(after);
      expect(end[4]?.userText).toBe("thanks\n\nand the gate too");
      expect(uuids(await transcriptOf(id))).toEqual([
        ...storedLines,
        ...uuids(more),
        ...uuids(last),
      ]);
    });

    test("the fill-in gives a chat stored before what a fresh ingest stores, and a dry run nothing", async () => {
      const lines = chat();
      const fresh = newChat();
      await ingest(fresh, lines);
      const id = await storedTheOldWay(lines);
      const before = await turnsOf(id);

      const planned = await fillInChats(db, { execute: false, chats: [id] });
      expect(planned).toMatchObject({ chatsToChange: 1, linesToInsert: 1, turnsThatGainText: 1 });
      expect(planned.chatsChanged).toBe(0);
      expect(await turnsOf(id)).toEqual(before);

      const done = await fillInChats(db, { execute: true, chats: [id] });
      expect(done).toMatchObject({ chatsChanged: 1, linesToInsert: 1, turnsThatGainText: 1 });
      expect(await turnsOf(id)).toEqual(await turnsOf(fresh));
      expect((await transcriptOf(id)).map((line) => line.type)).toEqual(
        (await transcriptOf(fresh)).map((line) => line.type)
      );
      const filled = await turnsOf(id);
      expect(filled.map(({ turnIndex, assistantText }) => [turnIndex, assistantText])).toEqual(
        before.map(({ turnIndex, assistantText }) => [turnIndex, assistantText])
      );

      // A second run finds nothing left.
      const again = await fillInChats(db, { execute: true, chats: [id] });
      expect(again).toMatchObject({ chatsToChange: 0, linesToInsert: 0, chatsChanged: 0 });
    });

    test("the fill-in places a message that only the attachments hold by its parent line", async () => {
      const lines = chat().map((line, i, all) => ({
        ...line,
        parentUuid: all[i - 1]?.uuid ?? null,
      }));
      const fresh = newChat();
      await ingest(fresh, lines);
      // A chat from before every line was captured: its queued lines are attachments only.
      const id = await storedTheOldWay(lines);
      await db.delete(transcriptLinesTable).where(eq(transcriptLinesTable.agentSessionId, id));
      const before = await turnsOf(id);

      const planned = await fillInChats(db, { execute: false, chats: [id] });
      expect(planned).toMatchObject({
        chatsToChange: 1,
        linesToInsert: 1,
        linesPlacedByParent: 1,
        linesWithoutPlace: 0,
        chatsChanged: 0,
      });
      expect(await turnsOf(id)).toEqual(before);

      const done = await fillInChats(db, { execute: true, chats: [id], expectLines: 1 });
      expect(done).toMatchObject({ chatsChanged: 1, chatsFailed: 0 });
      expect(await turnsOf(id)).toEqual(await turnsOf(fresh));
      const [row] = await db
        .select({ transcript: agentTranscriptsTable.transcript })
        .from(agentTranscriptsTable)
        .where(eq(agentTranscriptsTable.agentSessionId, id));
      expect(uuids(row?.transcript as RawTurnLine[])).toEqual(uuids(await transcriptOf(fresh)));
    });
  });
}

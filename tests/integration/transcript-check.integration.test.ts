/**
 * Noticing chats that are stored late or with lines missing (mt#6099), with real files, the
 * real ingest and a real Postgres. The chats are made up.
 *
 * Skips without a database:
 *
 *   RUN_INTEGRATION_TESTS=1
 *   INTEGRATION_POSTGRES_URL=<connection string of a throwaway database with all migrations>
 */
/* eslint-disable custom/no-real-fs-in-tests -- the checks read real files, which is what this is about */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql, inArray, eq } from "drizzle-orm";
import { subagentInvocationsTable } from "@minsky/domain/storage/schemas/subagent-invocations-schema";
import {
  previewTranscriptRestore,
  previewAllTranscriptRestores,
  previewClientOptions,
} from "@minsky/domain/transcripts/transcript-restore-preview";
import { encode } from "gpt-tokenizer/encoding/cl100k_base";
import { embeddingTokenBudget } from "@minsky/domain/ai/embeddings/truncate-input";
import { totalRestoreCounts } from "@minsky/domain/transcripts/transcript-restore-plan";
import type { ConversationId } from "@minsky/domain/ids";
import type { RawTurnLine } from "@minsky/domain/transcripts/transcript-source";
import { AgentSpawnsPipeline } from "@minsky/domain/transcripts/agent-spawns-pipeline";
import { prepareTranscriptRestore } from "@minsky/domain/transcripts/transcript-restore";
import {
  writeStoredTurns,
  writeTurnsForTranscript,
  DEFAULT_EXTRACT_ALL_BATCH_SIZE,
} from "@minsky/domain/transcripts/turn-writer";
import { agentSpawnsTable } from "@minsky/domain/storage/schemas/agent-spawns-schema";
import { agentTranscriptsTable } from "@minsky/domain/storage/schemas/agent-transcripts-schema";
import { transcriptLinesTable } from "@minsky/domain/storage/schemas/transcript-lines-schema";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { AgentTranscriptIngestService } from "@minsky/domain/transcripts/agent-transcript-ingest-service";
import {
  COMPARED_SINCE_MS,
  readStoredChats,
  snapshotChat,
} from "@minsky/domain/transcripts/chat-file-comparison";
import { listChatFiles } from "@minsky/domain/transcripts/chat-files";
import {
  LATE_AFTER_MS,
  SaveDelayMeter,
  type SaveDelayRound,
} from "@minsky/domain/transcripts/save-delay";
import { SingleFileTranscriptSource } from "@minsky/domain/transcripts/single-file-transcript-source";
import { appendWaitingLines } from "@minsky/domain/transcripts/stored-transcript";

import { previewRuntime, runPreview } from "../../scripts/preview-transcript-restore";
import { realSaveDelayIo } from "../../src/cockpit/transcript-save-delay";
import {
  checkTranscripts,
  type TranscriptCheckDeps,
} from "../../src/commands/ops/transcript-check-tick";

const previewFailure = "Transcript preview failed";
function requireThrowaway(name: unknown) {
  if (name !== "minsky-throwaway") throw new Error("not a throwaway database");
}

const DATABASE_URL = process.env.INTEGRATION_POSTGRES_URL;
const GATED = process.env.RUN_INTEGRATION_TESTS === "1" && Boolean(DATABASE_URL);

/** Lines are dated after the day from which the comparison counts. */
const WRITTEN = Math.max(Date.now(), COMPARED_SINCE_MS + 3_600_000);
const at = (seconds: number): string => new Date(WRITTEN + seconds * 1_000).toISOString();

let ids = 0;
const nextId = (what: string): string => `mt6099-${process.pid}-${what}-${ids++}`;

const user = (text: string, seconds: number) => ({
  type: "user",
  uuid: nextId("line"),
  timestamp: at(seconds),
  message: { role: "user", content: text },
});
const answer = (text: string, seconds: number) => ({
  type: "assistant",
  uuid: nextId("line"),
  timestamp: at(seconds),
  message: { id: nextId("message"), content: [{ type: "text", text }] },
});
/** A line without `uuid` and without a time, as Claude Code writes several kinds. */
const mode = () => ({ type: "permission-mode", permissionMode: "default" });

const text = (lines: object[]): string => lines.map((line) => `${JSON.stringify(line)}\n`).join("");

describe.skipIf(!GATED)("chats stored late or with lines missing", () => {
  describe("aggregate transcript preview", () => {
    const model = "text-embedding-3-small";
    const budget = embeddingTokenBudget(model);
    const zero = totalRestoreCounts([]);
    const clean = { unsupportedHarness: 0, pending: 0, missingData: 0, unsafe: 0 };
    const options = { max: 1, ...previewClientOptions };
    const url = DATABASE_URL ?? "";

    async function isolated(
      work: (
        writer: ReturnType<typeof postgres>,
        reader: ReturnType<typeof postgres>,
        schema: string
      ) => Promise<void>
    ) {
      const name = `aggregate_${crypto.randomUUID().replaceAll("-", "")}`;
      const config = { ...options, connection: { search_path: name } };
      const writer = postgres(url, config);
      const reader = postgres(url, config);
      let created = false;
      try {
        const [row] = await writer`SELECT current_setting('cluster_name') AS name`;
        requireThrowaway(row?.name);
        await writer`CREATE SCHEMA ${writer(name)}`;
        created = true;
        await writer`CREATE TABLE fixtures (LIKE public.agent_transcripts INCLUDING ALL)`;
        // A wrong isolation level or a writable transaction cannot see any fixture rows.
        await writer`CREATE VIEW agent_transcripts AS SELECT * FROM fixtures
          WHERE current_setting('transaction_read_only')='on'
          AND current_setting('transaction_isolation')='repeatable read'`;
        await writer`CREATE TABLE transcript_lines (LIKE public.transcript_lines INCLUDING ALL)`;
        await writer`CREATE TABLE agent_spawns (LIKE public.agent_spawns INCLUDING ALL)`;
        await writer`CREATE TABLE agent_transcript_turns (LIKE public.agent_transcript_turns INCLUDING ALL)`;
        await writer`CREATE TABLE subagent_invocations (LIKE public.subagent_invocations INCLUDING ALL)`;
        await work(writer, reader, name);
      } finally {
        await reader.end();
        try {
          if (created) await writer`DROP SCHEMA ${writer(name)} CASCADE`;
        } finally {
          await writer.end();
        }
      }
    }

    test("command closes its real client after aggregate success and database failure", async () => {
      await isolated(async (writer, _reader, schema) => {
        const target = new URL(url);
        target.searchParams.set("search_path", schema);
        const runtime = await previewRuntime(async () => ({
          backend: "postgres",
          source: "user",
          connectionString: target.href,
        }));
        const command = async () => {
          const clients: ReturnType<typeof postgres>[] = [];
          const result = await runPreview(["--use-configured-database"], {
            ...runtime,
            connect: (connection) => {
              const client = runtime.connect(connection);
              clients.push(client);
              return client;
            },
          });
          const [client] = clients;
          if (!client) throw new Error("No preview connection");
          await expect(client`SELECT 1`).rejects.toMatchObject({ code: "CONNECTION_ENDED" });
          return result;
        };
        await writer`INSERT INTO fixtures(agent_session_id,harness,transcript)
          VALUES ('sensitive-id','claude_code','[]'), ('agent-worker','claude_code','[]'),
          ('excluded-id','codex','[]')`;
        await writer`INSERT INTO transcript_lines(agent_session_id,line_ordinal,line_type,line)
          SELECT agent_session_id,0,'user',${JSON.stringify(user("hello", 1))}::text::jsonb FROM fixtures`;
        const versions = () => writer`SELECT agent_session_id, xmin::text FROM fixtures UNION ALL
          SELECT agent_session_id, xmin::text FROM transcript_lines ORDER BY 1,2`;
        const original = await versions();

        const result = await command();

        const counts = {
          ...zero,
          missingLines: 1,
          affectedChats: 1,
          addedTurns: 1,
          embeddings: 1,
          tokens: 1,
        };
        expect(result.code).toBe(0);
        expect(JSON.parse(result.message)).toEqual({
          model,
          conversations: 3,
          candidates: counts,
          workers: counts,
          excluded: { ...clean, unsupportedHarness: 1 },
        });
        expect(await versions()).toEqual(original);
        expect(await writer`SELECT * FROM agent_transcript_turns`).toHaveLength(0);

        await writer`ALTER TABLE transcript_lines RENAME TO unavailable_capture`;
        expect(await command()).toEqual({ code: 1, message: "Transcript preview failed." });
      });
    });

    test("keeps one snapshot across sparse pages and counts candidates, workers and exclusions separately", async () => {
      await isolated(async (writer, reader) => {
        await writer`INSERT INTO fixtures(agent_session_id,harness,transcript)
          SELECT 'chat-'||lpad((n*2)::text,5,'0'),'claude_code','[]'::jsonb FROM generate_series(1,104) n`;
        await writer`INSERT INTO fixtures(agent_session_id,harness,transcript) VALUES
          ('agent-child','claude_code','[]'),('zzz','claude_code','[]'),('absent','claude_code',NULL),
          ('unsupported','codex','[]'),('blocked','claude_code','[]'),('unsafe','claude_code','[]'),
          ('later','claude_code','[]'),('no-capture','claude_code','[]'),
          ('quoted-capture','claude_code','[]'),('quoted-readable','claude_code',to_jsonb('[]'::text))`;
        await writer`UPDATE fixtures SET ingested_at='epoch',last_ingested_jsonl_timestamp=${at(0)} WHERE agent_session_id='later'`;
        await writer`INSERT INTO transcript_lines(agent_session_id,line_ordinal,line_type,line)
          SELECT agent_session_id, CASE WHEN agent_session_id='unsafe' THEN 2 ELSE 0 END, 'user',${JSON.stringify(user("hello", 1))}::text::jsonb FROM fixtures WHERE agent_session_id <> 'no-capture'`;
        await writer`UPDATE transcript_lines SET line=to_jsonb(line::text) WHERE agent_session_id='quoted-capture'`;
        await writer`INSERT INTO agent_spawns(parent_agent_session_id,parent_turn_index,parent_tool_use_id) VALUES('blocked',42,'orphan')`;
        const source = drizzle(reader);
        const counts = {
          ...zero,
          missingLines: 105,
          affectedChats: 105,
          addedTurns: 105,
          embeddings: 105,
          tokens: 105,
        };
        const expected = {
          model,
          conversations: 114,
          candidates: counts,
          workers: {
            ...zero,
            missingLines: 1,
            affectedChats: 1,
            addedTurns: 1,
            embeddings: 1,
            tokens: 1,
          },
          excluded: { unsupportedHarness: 1, missingData: 2, pending: 1, unsafe: 4 },
        };
        const versions = () => writer`SELECT agent_session_id, xmin::text FROM fixtures UNION ALL
          SELECT agent_session_id,xmin::text FROM transcript_lines UNION ALL
          SELECT parent_agent_session_id,xmin::text FROM agent_spawns ORDER BY 1,2`;
        const original = await versions();
        let pages = 0;
        const snapshot = await previewAllTranscriptRestores(source, async () => {
          if (++pages === 1) {
            await writer`UPDATE fixtures SET transcript=jsonb_build_array((SELECT line FROM transcript_lines WHERE agent_session_id='zzz')) WHERE agent_session_id='zzz'`;
          }
        });
        expect(pages).toBe(2);
        expect(snapshot).toEqual(expected);
        const after = await versions();
        expect(after.filter((r) => r.agent_session_id !== "zzz")).toEqual(
          original.filter((r) => r.agent_session_id !== "zzz")
        );
        const [appended] =
          await writer`SELECT jsonb_typeof(l.line) AS kind, f.transcript->0=l.line AS same FROM fixtures f JOIN transcript_lines l USING(agent_session_id) WHERE f.agent_session_id='zzz'`;
        expect(appended?.same).toBe(true);
        expect(appended?.kind).toBe("object");
        expect(await previewAllTranscriptRestores(source)).toEqual({
          ...expected,
          candidates: {
            ...zero,
            missingLines: 104,
            affectedChats: 104,
            addedTurns: 104,
            embeddings: 104,
            tokens: 104,
          },
        });
        expect(await versions()).toEqual(after);
        await expect(
          previewAllTranscriptRestores(source, async () => {
            throw new Error("private");
          })
        ).rejects.toEqual(new Error(previewFailure));
      });
    });

    test("excludes a missing interrupt marker that extracts zero turns", async () => {
      await isolated(async (writer, reader) => {
        const marker = user("[Request interrupted by user]", 0);
        await writer`INSERT INTO fixtures(agent_session_id,harness,transcript) VALUES ('interrupt','claude_code','[]')`;
        await drizzle(writer).insert(transcriptLinesTable).values({
          agentSessionId: "interrupt",
          lineOrdinal: 0,
          line: marker,
          lineType: marker.type,
        });
        const report = await previewAllTranscriptRestores(drizzle(reader));
        expect(report.candidates).toEqual(zero);
        expect(report.excluded.unsafe).toBe(1);
      });
    });

    test("rejects a quoted tool array even if it decodes to the readable turn", async () => {
      await isolated(async (writer, reader) => {
        const id = nextId("tool-array");
        const first = answer("reply", 1);
        const call = {
          ...first,
          message: {
            ...first.message,
            content: [
              ...first.message.content,
              { type: "tool_use", name: "Read", id: "tool", input: {} },
            ],
          },
        };
        const more = user("another", 2);
        await writer`INSERT INTO fixtures(agent_session_id,harness,transcript) VALUES (${id},'claude_code',${JSON.stringify([call])}::text::jsonb)`;
        const db = drizzle(writer);
        await db.insert(transcriptLinesTable).values([
          { agentSessionId: id, lineOrdinal: 0, line: call, lineType: call.type },
          { agentSessionId: id, lineOrdinal: 1, line: more, lineType: more.type },
        ]);
        await writeTurnsForTranscript(db, id, [call]);
        const source = drizzle(reader);
        const valid = await previewAllTranscriptRestores(source);
        expect(valid.candidates.affectedChats).toBe(1);
        expect(valid.excluded.unsafe).toBe(0);
        await writer`UPDATE agent_transcript_turns SET tool_calls=to_jsonb(tool_calls::text) WHERE agent_session_id=${id}`;
        const invalid = await previewAllTranscriptRestores(source);
        expect(invalid.candidates).toEqual(zero);
        expect(invalid.excluded.unsafe).toBe(1);
      });
    });

    test("a PostgreSQL read failure after one complete page exposes no partial result or cause", async () => {
      await isolated(async (writer, reader) => {
        await writer`INSERT INTO fixtures(agent_session_id,harness,transcript)
          SELECT lpad(n::text,4,'0'),'claude_code','[]'::jsonb FROM generate_series(1,101) n`;
        await writer`ALTER TABLE transcript_lines RENAME TO fixture_lines`;
        await writer`INSERT INTO fixture_lines(agent_session_id,line_ordinal,line_type,line)
          SELECT agent_session_id,0,'user',${JSON.stringify(user("hello", 1))}::text::jsonb FROM fixtures`;
        await writer`CREATE VIEW transcript_lines AS SELECT agent_session_id,line_type,line_ordinal,
          CASE WHEN agent_session_id='0101' THEN ('private-'||agent_session_id)::jsonb ELSE line END AS line
          FROM fixture_lines`;
        let finished = 0;
        await expect(
          previewAllTranscriptRestores(drizzle(reader), async () => {
            finished++;
          })
        ).rejects.toEqual(new Error(previewFailure));
        expect(finished).toBe(1);
      });
    });

    test("uses the local embedding token budget for oversized and multibyte input and rejects unsafe clients", async () => {
      await isolated(async (writer, reader) => {
        const multi = "漢".repeat(budget - 1);
        const texts = ["hello", " test".repeat(budget + 100), multi];
        expect(encode(multi).length).toBeGreaterThan(budget);
        await writer`INSERT INTO fixtures(agent_session_id,harness,transcript)
          SELECT n::text,'claude_code','[]'::jsonb FROM generate_series(1,3) n`;
        await drizzle(writer)
          .insert(transcriptLinesTable)
          .values(
            texts.map((value, i) => ({
              agentSessionId: String(i + 1),
              lineOrdinal: 0,
              lineType: "user",
              line: user(value, 1),
            }))
          );
        const report = await previewAllTranscriptRestores(drizzle(reader));
        expect(report).toEqual({
          model,
          conversations: 3,
          candidates: {
            ...zero,
            missingLines: 3,
            affectedChats: 3,
            addedTurns: 3,
            embeddings: 3,
            tokens: 1 + 2 * budget,
          },
          workers: zero,
          excluded: clean,
        });
        const unsafe = postgres(url, { ...options, debug: true });
        try {
          await expect(previewAllTranscriptRestores(drizzle(unsafe))).rejects.toEqual(
            new Error(previewFailure)
          );
        } finally {
          await unsafe.end();
        }
      });
    });
  });

  describe("atomic transcript restore", () => {
    const url = DATABASE_URL ?? "";
    const reader = postgres(url, { max: 1, ...previewClientOptions });
    const source = drizzle(reader);
    const prepare = (id: string) =>
      prepareTranscriptRestore(source, id as ConversationId, (s) => s.length);
    const rejected = "Transcript restore refused";
    beforeAll(async () => {
      const [row] = await reader`SELECT current_setting('cluster_name') AS name`;
      requireThrowaway(row?.name);
    });
    afterAll(async () => {
      await reader.end();
    });

    async function state(id: string) {
      const row = (
        await client`SELECT transcript,
        (SELECT jsonb_agg(to_jsonb(t)-'agent_session_id' ORDER BY turn_index) FROM agent_transcript_turns t WHERE agent_session_id=${id}) AS turns,
        (SELECT jsonb_agg(to_jsonb(p)-'agent_session_id' ORDER BY turn_index, ordinal) FROM agent_tool_call_projection p WHERE agent_session_id=${id}) AS links,
        (SELECT jsonb_agg(to_jsonb(s)-'parent_agent_session_id' ORDER BY parent_tool_use_id) FROM agent_spawns s WHERE parent_agent_session_id=${id}) AS spawns
        FROM agent_transcripts WHERE agent_session_id=${id}`
      )[0];
      if (!row) throw new Error("Missing synthetic conversation");
      return row;
    }
    async function damaged() {
      const callId = nextId("call");
      const child = nextId("child");
      const reply = answer("launch", 3);
      const late = [
        user("later", 3),
        {
          ...reply,
          message: {
            ...reply.message,
            content: [
              ...reply.message.content,
              { type: "tool_use", id: callId, name: "Agent", input: { subagent_type: "worker" } },
            ],
          },
        },
      ];
      const complete = [user("early", 5), answer("first", 5), ...late];
      const chat = await newChat(complete);
      const { id } = chat;
      await ingest(chat.path, id);
      await client`INSERT INTO agent_spawns(parent_agent_session_id,parent_turn_index,parent_tool_use_id,child_agent_session_id,spawn_type,agent_kind,spawned_at)
      VALUES(${id},1,${callId},${child},'foreground','worker',${at(3)})
      ON CONFLICT(parent_agent_session_id,parent_tool_use_id) DO UPDATE SET child_agent_session_id=excluded.child_agent_session_id`;
      const clean = await state(id);
      await db
        .update(agentTranscriptsTable)
        .set({ transcript: late })
        .where(eq(agentTranscriptsTable.agentSessionId, id as ConversationId));
      await writeStoredTurns(db, id);
      await client`UPDATE agent_spawns SET parent_turn_index=0 WHERE parent_agent_session_id=${id}`;
      await client`UPDATE agent_transcript_turns SET embedding=array_fill(1::real,ARRAY[1536])::vector WHERE agent_session_id=${id}`;
      return { ...chat, clean, complete };
    }

    test("rebuilds shifted turns, embeddings, calls and resolved spawns, then writes nothing", async () => {
      const { id, clean } = await damaged();
      const approval = await prepare(id);
      expect(approval.counts.missingLines).toBe(2);
      expect(JSON.parse(JSON.stringify(approval))).toEqual({ counts: approval.counts });
      expect(await approval.execute()).toEqual(approval.counts);
      expect(await state(id)).toEqual(clean);
      const versions =
        () => client`SELECT xmin::text FROM agent_transcripts WHERE agent_session_id=${id}
        UNION ALL SELECT xmin::text FROM agent_transcript_turns WHERE agent_session_id=${id}
        UNION ALL SELECT xmin::text FROM agent_tool_call_projection WHERE agent_session_id=${id}
        UNION ALL SELECT xmin::text FROM agent_spawns WHERE parent_agent_session_id=${id} ORDER BY 1`;
      const before = await versions();
      expect(await (await prepare(id)).execute()).toEqual(totalRestoreCounts([]));
      expect(await versions()).toEqual(before);
    });

    test("a real append during the lock survives exactly once and matches clean ingest", async () => {
      const { id, path, complete, clean } = await damaged();
      const incoming = [user("another", 9), answer("done", 10)];
      await appendFile(path, text(incoming));
      const waiting = Promise.withResolvers<void>();
      const appender = drizzle(client, {
        logger: {
          logQuery(query) {
            if (query.includes("pg_advisory_xact_lock")) waiting.resolve();
          },
        },
      });
      const file = new SingleFileTranscriptSource(path);
      const discovered = await file.discovered();
      let append: Promise<void> | undefined;
      const plan = await prepareTranscriptRestore(
        source,
        id as ConversationId,
        (s) => s.length,
        async () => {
          const [held] =
            await client`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype='advisory' AND granted AND objid=hashtext(${id})::oid) AS locked`;
          expect(held?.locked).toBe(true);
          append = new AgentTranscriptIngestService(appender, file)
            .ingestSession(discovered)
            .then(async (result) => {
              expect(result.error).toBeUndefined();
              await appendWaitingLines(appender, id);
            });
          expect(
            await Promise.race([waiting.promise.then(() => true), append.then(() => false)])
          ).toBe(true);
        }
      );
      await plan.execute();
      expect(append).toBeDefined();
      await append;
      const reference = await newChat([...complete, ...incoming]);
      await ingest(reference.path, reference.id);
      expect(await state(id)).toEqual({ ...(await state(reference.id)), spawns: clean.spawns });
      expect((await prepare(id)).counts).toEqual(totalRestoreCounts([]));
    });

    test("rejects a stale approval even when totals match, pending appends and malformed captures", async () => {
      const { id } = await damaged();
      const approval = await prepare(id);
      await client`UPDATE transcript_lines SET line=jsonb_set(line,'{message,content}','"other"'::jsonb) WHERE agent_session_id=${id} AND line_ordinal=0`;
      expect((await prepare(id)).counts).toEqual(approval.counts);
      const before = await state(id);
      await expect(approval.execute()).rejects.toThrow(rejected);
      await client`UPDATE agent_transcripts SET ingested_at='epoch' WHERE agent_session_id=${id}`;
      await expect(prepare(id)).rejects.toThrow(rejected);
      await client`UPDATE agent_transcripts SET ingested_at=last_ingested_jsonl_timestamp WHERE agent_session_id=${id}`;
      await client`UPDATE transcript_lines SET line='null'::jsonb WHERE agent_session_id=${id} AND line_ordinal=0`;
      await expect(prepare(id)).rejects.toThrow(rejected);
      expect(await state(id)).toEqual(before);
    });

    test("does not overwrite independently redacted turn data or conflicting capture types", async () => {
      const { id } = await damaged();
      await client`UPDATE transcript_lines SET line_type='assistant' WHERE agent_session_id=${id} AND line_ordinal=0`;
      await expect(prepare(id)).rejects.toThrow(rejected);
      await client`UPDATE transcript_lines SET line_type='user' WHERE agent_session_id=${id} AND line_ordinal=0`;
      await client`UPDATE agent_transcript_turns SET user_text='[REDACTED]' WHERE agent_session_id=${id}`;
      const before = await state(id);
      await expect(prepare(id)).rejects.toThrow(rejected);
      expect(await state(id)).toEqual(before);
    });

    test("keeps a stored redaction and a queued prompt while adding later lines", async () => {
      const queued = {
        type: "attachment",
        uuid: nextId("queued"),
        timestamp: at(4),
        attachment: { type: "queued_command", prompt: "queued", origin: { kind: "human" } },
      };
      const first = user("original", 1);
      const hidden = { ...first, message: { role: "user", content: "[REDACTED]" } };
      const head = [answer("one", 2), queued, answer("two", 4)];
      const tail = [user("restore", 2), answer("three", 2)];
      const { id, path } = await newChat([first, ...head, ...tail]);
      await ingest(path, id);
      await db
        .update(agentTranscriptsTable)
        .set({ transcript: [hidden, ...head] })
        .where(eq(agentTranscriptsTable.agentSessionId, id as ConversationId));
      await writeStoredTurns(db, id);
      const plan = await prepare(id);
      await plan.execute();
      expect((await state(id)).transcript).toEqual([hidden, ...head, ...tail]);
    });

    test("a stale spawn writer cannot overwrite the restored parent index", async () => {
      const { id, clean } = await damaged();
      // Force a pending derived update even though the parent index still matches.
      await client`UPDATE agent_spawns SET agent_kind=NULL WHERE parent_agent_session_id=${id}`;
      const waiting = Promise.withResolvers<void>();
      const observed = drizzle(client, {
        logger: {
          logQuery(query) {
            if (query.includes("pg_advisory_xact_lock")) waiting.resolve();
          },
        },
      });
      const pipeline = new AgentSpawnsPipeline(observed, dir);
      let stale: ReturnType<typeof pipeline.runForSession> | undefined;
      const plan = await prepareTranscriptRestore(
        source,
        id as ConversationId,
        (s) => s.length,
        async () => {
          stale = pipeline.runForSession(id);
          expect(
            await Promise.race([waiting.promise.then(() => true), stale.then(() => false)])
          ).toBe(true);
        }
      );
      await plan.execute();
      const result = await stale;
      expect(result?.spawnsErrored).toBe(1);
      expect(result?.firstError).toEqual(new Error("Spawn source changed before write"));
      expect(await state(id)).toEqual(clean);
    });

    test("refuses worker restores even before any incoming launch is recorded", async () => {
      const id = `agent-${nextId("unknown-launch")}` as ConversationId;
      const line = user("launch", 0);
      await db
        .insert(agentTranscriptsTable)
        .values({ agentSessionId: id, harness: "claude_code", transcript: [] });
      await db
        .insert(transcriptLinesTable)
        .values({ agentSessionId: id, lineOrdinal: 0, line, lineType: line.type });
      const before = await state(id);
      expect(
        (await previewTranscriptRestore(source, [id], (s) => s.length)).counts.missingLines
      ).toBe(1);
      await expect(prepare(id)).rejects.toThrow(rejected);
      expect(await state(id)).toEqual(before);
    });

    test("refuses an unplaceable spawn without touching the chat", async () => {
      const { id } = await damaged();
      await client`UPDATE agent_spawns SET parent_tool_use_id=NULL WHERE parent_agent_session_id=${id}`;
      const before = await state(id);
      await expect(prepare(id)).rejects.toThrow(rejected);
      expect(await state(id)).toEqual(before);
    });

    test("rolls back earlier changes when the spawn update fails", async () => {
      const { id } = await damaged();
      const approval = await prepare(id);
      const before = await state(id);
      await client`ALTER TABLE agent_spawns ADD CONSTRAINT refuse_restore CHECK(parent_turn_index=0) NOT VALID`;
      try {
        await expect(approval.execute()).rejects.toThrow(rejected);
        expect(await state(id)).toEqual(before);
      } finally {
        await client`ALTER TABLE agent_spawns DROP CONSTRAINT refuse_restore`;
      }
    });
  });

  describe("offline transcript restore preview", () => {
    const newChat = () => nextId("chat") as ConversationId;
    const url = DATABASE_URL ?? "";
    const reader = postgres(url, { max: 1, ...previewClientOptions });
    const previewDb = drizzle(reader);
    beforeAll(async () => {
      const [row] = await reader`SELECT current_setting('cluster_name') AS name`;
      requireThrowaway(row?.name);
    });
    afterAll(async () => {
      await reader.end();
    });
    // SET TRANSACTION, mode check, readable rows with launches, capture rows.
    const snapshotStatements = 4;
    let statements = 0;
    const preview = (ids: ConversationId[]) =>
      previewTranscriptRestore(
        previewDb,
        ids,
        (text) => text.length,
        () => {
          statements++;
        }
      );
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
      const early = [
        user("ask", 8),
        {
          ...answer("response", 8),
          message: {
            id: nextId("message"),
            content: [
              { type: "text", text: "response" },
              { type: "tool_use", id: nextId("call"), name: "Read", input: { path: "private" } },
            ],
          },
        },
      ];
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
          ingestedAt: new Date(at(0)),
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
      const reads = statements;
      const report = await preview([id, ...batch, newChat()]);
      expect(statements - reads).toBe(snapshotStatements);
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

    test("distinguishes absent SQL data from malformed JSON null", async () => {
      const absent = newChat();
      const malformed = newChat();
      await db.insert(agentTranscriptsTable).values([
        { agentSessionId: absent, harness, transcript: null },
        { agentSessionId: malformed, harness, transcript: sql`'null'::jsonb` },
      ]);
      expect((await preview([absent, malformed])).excluded).toEqual({
        unsupportedHarness: 0,
        missingData: 1,
        unsafe: 1,
      });
    });

    test("keeps queued text when the next user line is a worker launch from a spawn or hook", async () => {
      const parent = newChat();
      const spawn = `agent-${nextId("spawn")}` as ConversationId;
      const raw = nextId("invoked");
      const hook = `agent-${raw}` as ConversationId;
      const ordinary = newChat();
      const queued = {
        type: "attachment",
        uuid: nextId("queued"),
        timestamp: at(1),
        attachment: { type: "queued_command", prompt: "keep this", origin: { kind: "human" } },
      };
      const chats = [spawn, hook, ordinary];
      await db.insert(agentTranscriptsTable).values(
        [parent, ...chats].map((agentSessionId) => ({
          agentSessionId,
          harness,
          transcript: [queued],
        }))
      );
      await db
        .insert(transcriptLinesTable)
        .values(chats.flatMap((id) => lines(id, [queued, user("brief", 2)])));
      await db.insert(agentSpawnsTable).values({
        parentAgentSessionId: parent,
        parentTurnIndex: 0,
        childAgentSessionId: spawn,
        parentToolUseId: nextId("spawn-call"),
      });
      const invoked = {
        taskId: nextId("task"),
        agentType: "worker",
        startedAt: new Date(at(1)),
        outcome: "pending" as const,
        parentToolUseId: nextId("hook-call"),
      };
      await db.insert(subagentInvocationsTable).values([
        { ...invoked, agentSessionId: raw, parentAgentSessionId: parent },
        {
          ...invoked,
          agentSessionId: spawn,
          parentAgentSessionId: null,
          parentToolUseId: nextId("invalid"),
        },
      ]);
      const accepted = { ...totalRestoreCounts([]), affectedChats: 1, missingLines: 1 };
      expect((await preview([spawn])).counts).toEqual(accepted);
      expect((await preview([hook])).counts).toEqual(accepted);
      expect((await preview([ordinary])).excluded.unsafe).toBe(1);
    });

    test("keeps sentinel IDs out of ORM logs and rejects driver diagnostics before a query", async () => {
      const id = newChat();
      const events: unknown[] = [];
      const observed = drizzle(reader, { logger: { logQuery: (...args) => events.push(args) } });
      const noisy = postgres(url, {
        ...previewClientOptions,
        debug: (...args) => events.push(args),
      });
      try {
        const report = await previewTranscriptRestore(
          observed,
          [id],
          () => 0,
          (...args) => events.push(...args)
        );
        expect(report.excluded.missingData).toBe(1);
        await expect(previewTranscriptRestore(drizzle(noisy), [id], () => 0)).rejects.toEqual(
          new Error(previewFailure)
        );
        expect(events).toEqual([]);
      } finally {
        await noisy.end();
      }
    });

    test("a concurrent append cannot change the capture seen after the readable row", async () => {
      const id = newChat();
      const first = user("first", 5);
      const missing = answer("missing", 4);
      const last = user("last", 6);
      await db
        .insert(agentTranscriptsTable)
        .values({ agentSessionId: id, harness, transcript: [first] });
      await db.insert(transcriptLinesTable).values(lines(id, [first, missing]));
      const reading = Promise.withResolvers<void>();
      let seen = 0;
      let running: ReturnType<typeof preview> | undefined;
      await db.transaction(async (writer) => {
        await writer.execute(sql`LOCK TABLE transcript_lines IN ACCESS EXCLUSIVE MODE`);
        running = previewTranscriptRestore(
          previewDb,
          [id],
          (text) => text.length,
          () => {
            if (++seen === snapshotStatements) reading.resolve();
          }
        );
        const reachedCapture = await Promise.race([
          reading.promise.then(() => true),
          running.then(() => false),
        ]);
        expect(reachedCapture).toBe(true);
        await writer
          .insert(transcriptLinesTable)
          .values(lines(id, [first, missing, last]).slice(2));
        await writer
          .update(agentTranscriptsTable)
          .set({ transcript: [first, missing, last] })
          .where(eq(agentTranscriptsTable.agentSessionId, id));
      });
      // The old readable transcript lacks one captured reply. Mixing in the append would report two.
      expect(await running).toEqual({
        counts: {
          ...totalRestoreCounts([]),
          missingLines: 1,
          affectedChats: 1,
          textChanges: 1,
          embeddings: 1,
          tokens: "first\n\nmissing".length,
        },
        excluded: { unsupportedHarness: 0, missingData: 0, unsafe: 0 },
      });
      expect(await preview([id])).toEqual({
        counts: totalRestoreCounts([]),
        excluded: { unsupportedHarness: 0, missingData: 0, unsafe: 0 },
      });
    });

    test("masks a failing local tokenizer instead of counting a data exclusion", async () => {
      const id = newChat();
      const first = user("sensitive", 0);
      await db
        .insert(agentTranscriptsTable)
        .values({ agentSessionId: id, harness, transcript: [] });
      await db.insert(transcriptLinesTable).values(lines(id, [first]));
      await expect(
        previewTranscriptRestore(previewDb, [id], (text) => {
          throw new Error(text);
        })
      ).rejects.toEqual(new Error(previewFailure));
      await expect(previewTranscriptRestore(previewDb, [id], () => NaN)).rejects.toEqual(
        new Error(previewFailure)
      );
    });

    test("refuses a writable outer transaction, oversize input and masks database errors", async () => {
      const id = newChat();
      await db.transaction(async (tx) => {
        await expect(
          previewTranscriptRestore(tx as unknown as typeof previewDb, [id], () => 0)
        ).rejects.toThrow(previewFailure);
      });
      await expect(
        preview(Array.from({ length: DEFAULT_EXTRACT_ALL_BATCH_SIZE + 1 }, newChat))
      ).rejects.toThrow("Invalid preview");
      const disconnected = postgres(url, previewClientOptions);
      const broken = drizzle(disconnected);
      await disconnected.end();
      await expect(previewTranscriptRestore(broken, [id], () => 0)).rejects.toEqual(
        new Error(previewFailure)
      );
    });
  });

  let client: ReturnType<typeof postgres>;
  let db: PostgresJsDatabase;
  let dir: string;

  beforeAll(async () => {
    client = postgres(DATABASE_URL ?? "", { max: 2, onnotice: () => {} });
    db = drizzle(client);
    dir = await mkdtemp(join(tmpdir(), "mt6099-"));
  });
  afterAll(async () => {
    // The rows stay: the database is a throwaway one, and every id is used once.
    await client.end({ timeout: 5 });
    await rm(dir, { recursive: true, force: true });
  });

  /** A new chat file in its own folder, so that each test lists only its own. */
  async function newChat(lines: object[]) {
    const id = nextId("chat");
    const folder = await mkdtemp(join(dir, "project-"));
    const path = join(folder, `${id}.jsonl`);
    await writeFile(path, text(lines));
    return { id, path, folder };
  }
  /** Stores what the file holds, as the watcher does, and appends it to the readable chat. */
  async function ingest(path: string, id: string) {
    const source = new SingleFileTranscriptSource(path);
    const result = await new AgentTranscriptIngestService(db, source).ingestSession(
      await source.discovered()
    );
    expect(result.error).toBeUndefined();
    await appendWaitingLines(db, id);
  }
  /** The daily job over one folder, two hours later, so that its chats count as quiet. */
  function job(folder: string, laterMs = 2 * 3_600_000): TranscriptCheckDeps {
    const now = Date.now() + laterMs;
    return {
      now: () => now,
      loadJournal: () =>
        JSON.stringify({
          updatedAt: new Date(now).toISOString(),
          roundMs: 5_000,
          rounds: 10,
          lateRounds: 0,
          errorRounds: 0,
          lateMinutes: [],
        }),
      loadState: () => null,
      saveState: () => {},
      listFiles: () => listChatFiles(folder),
      snapshot: snapshotChat,
      readStored: (snapshots) => readStoredChats(db, snapshots),
      sleep: async () => {},
      tasks: {
        listTasks: async () => [],
        createTaskFromTitleAndSpec: async (title) => ({ id: "mt#1", title, status: "TODO" }),
      },
    };
  }
  const talk = (exchanges: number, from = 0) =>
    Array.from({ length: exchanges }, (_, i) => [
      user(`question ${i}`, from + i * 2),
      answer(`answer ${i}`, from + i * 2 + 1),
    ]).flat();

  test("a chat that is stored whole has no finding, lines and turns without text included", async () => {
    const lines = [mode(), ...talk(3), user("", 10), mode(), answer("", 11), ...talk(2, 20)];
    const chat = await newChat(lines);
    await ingest(chat.path, chat.id);

    const result = await checkTranscripts(job(chat.folder), false);
    expect(result.findings).toEqual([]);
    expect(result.failures).toEqual([]);
    expect(result.compared).toEqual([
      expect.objectContaining({
        chat: chat.id,
        fileLines: lines.length,
        missingLines: 0,
        leftOutLines: 0,
        differingTurns: 0,
      }),
    ]);
  });

  test("AT1: one line removed from transcript_lines: the comparison names the chat", async () => {
    const chat = await newChat(talk(5));
    await ingest(chat.path, chat.id);
    await db.execute(
      sql`DELETE FROM transcript_lines WHERE agent_session_id = ${chat.id} AND line_ordinal = 4`
    );

    const result = await checkTranscripts(job(chat.folder), false);
    expect(result.outcome).toBe("found");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toContain(`Chat ${chat.id}`);
    expect(result.findings[0]).toContain("1 lines missing in transcript_lines");
  });

  test("a turn that the database lacks is a turn that differs", async () => {
    const chat = await newChat(talk(5));
    await ingest(chat.path, chat.id);
    await db.execute(
      sql`DELETE FROM agent_transcript_turns WHERE agent_session_id = ${chat.id} AND turn_index >= 2`
    );
    const result = await checkTranscripts(job(chat.folder), false);
    expect(result.compared[0]?.differingTurns).toBe(2);
    expect(result.outcome).toBe("found");
  });

  test("an old gap and an unsaved end: the end is a delay while the chat is written, a loss once it is quiet, and counted once", async () => {
    // Eight days old: older than the week that is reported, whatever today's date is.
    const chat = await newChat([...talk(2, -8 * 86_400), ...talk(3)]);
    await ingest(chat.path, chat.id);
    await db.execute(
      sql`DELETE FROM transcript_lines WHERE agent_session_id = ${chat.id} AND line_ordinal = 1`
    );
    await appendFile(chat.path, text([user("not stored yet", 30), mode(), answer("nor this", 31)]));

    const busy = await checkTranscripts(job(chat.folder, 0), false);
    expect(busy.compared[0]).toMatchObject({
      missingLines: 0,
      notYetStored: 3,
      olderLostLines: 1,
    });
    expect(busy.findings).toEqual([]);

    const quiet = await checkTranscripts(job(chat.folder), false);
    expect(quiet.compared[0]).toMatchObject({ missingLines: 3, olderLostLines: 1 });
    expect(quiet.outcome).toBe("found");
  });

  test("a lost line before the first line that says its time counts as new in a new chat", async () => {
    const chat = await newChat([mode(), mode(), ...talk(3)]);
    await ingest(chat.path, chat.id);
    await db.execute(
      sql`DELETE FROM transcript_lines WHERE agent_session_id = ${chat.id} AND line_ordinal = 0`
    );
    const result = await checkTranscripts(job(chat.folder), false);
    expect(result.compared[0]).toMatchObject({ missingLines: 1, olderLostLines: 0 });
  });

  test("a chat whose last ingest failed is named with its lines, and is no finding", async () => {
    const chat = await newChat(talk(3));
    await ingest(chat.path, chat.id);
    await db.execute(
      sql`DELETE FROM transcript_lines WHERE agent_session_id = ${chat.id} AND line_ordinal = 2`
    );
    await db.execute(
      sql`UPDATE agent_transcripts SET ingest_last_error = 'made up' WHERE agent_session_id = ${chat.id}`
    );
    const result = await checkTranscripts(job(chat.folder), false);
    expect(result.findings).toEqual([]);
    expect(result.ingestFailed).toEqual([{ chat: chat.id, unstoredLines: 1 }]);
  });

  test("the Workflow tool's run journals are no chats", async () => {
    const chat = await newChat(talk(1));
    const runFolder = join(chat.folder, "subagents", "workflows", "wf-1");
    await mkdir(runFolder, { recursive: true });
    await writeFile(join(runFolder, "journal.jsonl"), text(talk(1)));
    const listed = await listChatFiles(chat.folder);
    expect(listed.map((file) => file.path)).toEqual([chat.path]);
  });

  test("the state that the ingest left before PR #4390, set by hand, is reported on the first run", async () => {
    // Results of parallel calls are written out of order. Until PR #4390 a line that was not
    // later than the last stored one stayed in transcript_lines and was dropped from the
    // readable chat. This puts the database into that state by hand (the old ingest itself
    // was run once on made-up chats, see the pull request): the chat is stored in two
    // batches, and the lines of the second batch that are not later than the first batch's
    // last line are taken out of the readable chat again.
    const first = talk(3);
    const second = [user("late result", 2), answer("after it", 9), ...talk(2, 10)];
    const chat = await newChat([...first, ...second]);
    await ingest(chat.path, chat.id);
    const lastOfFirst = at(5);
    await db.execute(sql`
      UPDATE agent_transcripts
      SET transcript = (
        SELECT jsonb_agg(line ORDER BY place)
        FROM jsonb_array_elements(transcript) WITH ORDINALITY AS t(line, place)
        WHERE place <= ${first.length} OR line ->> 'timestamp' > ${lastOfFirst}
      )
      WHERE agent_session_id = ${chat.id}
    `);

    const result = await checkTranscripts(job(chat.folder), false);
    expect(result.outcome).toBe("found");
    expect(result.findings[0]).toContain(`Chat ${chat.id}`);
    expect(result.findings[0]).toContain("0 lines missing in transcript_lines, 1 left out");
  });

  describe("the delay", () => {
    /** The meter on real files and the real database, with a clock that the test moves. */
    function meterOn(folder: string) {
      // Whole seconds, because a file's time is set in whole seconds below.
      let now = Math.floor(Date.now() / 1_000) * 1_000;
      const meter = new SaveDelayMeter(
        realSaveDelayIo(folder, async () => db),
        now - 600_000
      );
      return {
        async round(afterMs = 5_000) {
          now += afterMs;
          return meter.round(now);
        },
        /** Appends lines and dates the file to the meter's clock. */
        async append(path: string, lines: object[]) {
          await appendFile(path, text(lines));
          await utimes(path, now / 1_000, now / 1_000);
        },
      };
    }

    test("AT1: an ingest that is held up for a minute shows, and ends when the lines are stored", async () => {
      const chat = await newChat([...talk(3), mode()]);
      await ingest(chat.path, chat.id);
      const meter = meterOn(chat.folder);
      await meter.round();
      await meter.round();

      await meter.append(chat.path, [user("held up", 30), mode(), answer("still", 31)]);
      const seen: SaveDelayRound[] = [];
      for (let i = 0; i < 13; i++) seen.push(await meter.round());
      const last = seen.at(-1);
      expect(last?.status).toBe("late");
      expect(last?.oldest).toEqual([
        { chat: chat.id, ageMs: 65_000, lines: 3, ingestError: false },
      ]);
      expect(seen.findIndex((round) => round.status === "late")).toBe(LATE_AFTER_MS / 5_000);

      await ingest(chat.path, chat.id);
      const after = await meter.round();
      expect(after.status).toBe("ok");
      expect(after.unsavedLines).toBe(0);
    });

    test("a small chat that the database holds half of at the start is counted as behind", async () => {
      // Far below the 64 KB that the meter reads of a file's end, so it reads all of it.
      const chat = await newChat(talk(2));
      await ingest(chat.path, chat.id);
      await appendFile(chat.path, text(talk(2, 10)));
      const meter = meterOn(chat.folder);
      await meter.round();
      const behind = await meter.round();
      expect(behind.status).toBe("ok");
      expect(behind.chatsBehindSinceStart).toBe(1);

      await ingest(chat.path, chat.id);
      expect((await meter.round()).chatsBehindSinceStart).toBe(0);
    });

    test("messages written later with their old time are not late", async () => {
      const chat = await newChat(talk(2));
      await ingest(chat.path, chat.id);
      const meter = meterOn(chat.folder);
      await meter.round();
      await meter.round();

      // Queued messages: the time in the line is ten minutes before the write.
      for (let i = 0; i < 4; i++) {
        await meter.append(chat.path, [user(`queued ${i}`, -600), mode()]);
        const read = await meter.round();
        expect(read.chatsWithUnsavedLines).toBe(0);
        await ingest(chat.path, chat.id);
      }
      const round = await meter.round();
      expect(round.status).toBe("ok");
      expect(round.oldestUnsavedAgeMs).toBe(0);
    });

    test("a database that does not answer is an error, not zero unsaved lines", async () => {
      const chat = await newChat(talk(2));
      const closed = postgres(DATABASE_URL ?? "", { max: 1 });
      await closed.end();
      let now = Date.now();
      const meter = new SaveDelayMeter(
        realSaveDelayIo(chat.folder, async () => drizzle(closed)),
        now - 600_000
      );
      await meter.round(now);
      now += 5_000;
      const round = await meter.round(now);
      expect(round.status).toBe("error");
      expect(round.errorKind).toBe("database");
    });
  });
});

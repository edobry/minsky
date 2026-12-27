/**
 * The stored launch and its readers (mt#5792).
 *
 * A prompt no longer carries a stamp, so every reader that decided "an agent wrote this" from
 * the stamp has to learn it from the launch. Each reader is tested with a hand-written prompt,
 * which carries no marker at all: without the stored launch it reads as the operator speaking.
 */
import { describe, expect, test } from "bun:test";
import type { PgTable } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { AgentSessionId } from "./transcript-source";
import { AgentTranscriptService } from "../provenance/transcript-service";
import { agentSpawnsTable } from "../storage/schemas/agent-spawns-schema";
import { agentTranscriptsTable } from "../storage/schemas/agent-transcripts-schema";
import { subagentInvocationsTable } from "../storage/schemas/subagent-invocations-schema";
import { assembleSessionContextSnapshot } from "./session-context-snapshot";
import { writeTurnsForTranscript } from "./turn-writer";
import { classifyUserLineOrigin, DISPATCH_BRIEF_ORIGIN, OPERATOR_ORIGIN } from "./user-line-origin";
import { findWorkerLaunch } from "./worker-launch";

const WORKER = "agent-a4736896d381290a6" as AgentSessionId;
const SPAWN = { parentAgentSessionId: "parent", parentToolUseId: "toolu_spawn" };
const INVOCATION = { parentAgentSessionId: "parent", parentToolUseId: "toolu_invocation" };

/** Answers every query on a table with that table's rows, and keeps what was inserted. */
function fakeDb(rows: Array<[PgTable, unknown[] | Error]>, windowRow?: Record<string, unknown>) {
  const byTable = new Map(rows);
  const asked: PgTable[] = [];
  const inserted: Array<Record<string, unknown>> = [];
  const query = (table: PgTable) => {
    asked.push(table);
    const answer = byTable.get(table) ?? [];
    const settled = answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    const chain = {
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      then: settled.then.bind(settled),
    };
    return chain;
  };
  const db = {
    select: () => ({ from: query }),
    execute: () => Promise.resolve(windowRow ? [windowRow] : []),
    transaction: (run: (tx: unknown) => unknown) => run(db),
    insert: () => ({
      values: (values: Record<string, unknown>[]) => {
        inserted.push(...values);
        return { onConflictDoUpdate: () => Promise.resolve() };
      },
    }),
    delete: () => ({ where: () => ({ returning: () => Promise.resolve([]) }) }),
  };
  return { db: db as unknown as PostgresJsDatabase, asked, inserted };
}

const line = (type: "user" | "assistant", text: string, second: number) => ({
  type,
  isSidechain: true,
  agentId: "a4736896d381290a6",
  uuid: `line-${second}`,
  parentUuid: null,
  timestamp: `2026-12-22T18:00:0${second}.000Z`,
  message: { role: type, content: type === "user" ? text : [{ type: "text", text }] },
});

/** A worker launched from a hand-written prompt that the operator then spoke to directly. */
const WORKER_CHAT = [
  line("user", "Find the parser.", 0),
  line("assistant", "Found it.", 1),
  line("user", "Thanks, stop there.", 2),
  line("assistant", "Stopped.", 3),
];

describe("findWorkerLaunch", () => {
  test("prefers the launch result that ingest read from the parent's chat", async () => {
    const { db } = fakeDb([
      [agentSpawnsTable, [SPAWN]],
      [subagentInvocationsTable, [INVOCATION]],
    ]);
    expect(await findWorkerLaunch(db, WORKER)).toEqual(SPAWN);
  });

  test("uses the dispatch record while the parent's chat is not ingested yet", async () => {
    const { db } = fakeDb([[subagentInvocationsTable, [INVOCATION]]]);
    expect(await findWorkerLaunch(db, WORKER)).toEqual(INVOCATION);
  });

  test("returns null for a worker that neither table knows", async () => {
    expect(await findWorkerLaunch(fakeDb([]).db, WORKER)).toBeNull();
  });

  test("asks nothing about a conversation that is not a worker's", async () => {
    const { db, asked } = fakeDb([[agentSpawnsTable, [SPAWN]]]);
    expect(await findWorkerLaunch(db, "b3473bd6-c93a-4e28-836f-038734ed1697")).toBeNull();
    expect(asked).toEqual([]);
  });

  test("a failed lookup reads as unknown, so readers fall back to the stamp", async () => {
    const { db } = fakeDb([[agentSpawnsTable, new Error("connection lost")]]);
    expect(await findWorkerLaunch(db, WORKER)).toBeNull();
  });
});

describe("readers ask the stored launch", () => {
  const launched: Array<[PgTable, unknown[]]> = [
    [agentSpawnsTable, [SPAWN]],
    [agentTranscriptsTable, [{ harness: "claude_code", transcript: WORKER_CHAT }]],
  ];

  test("stored turns: the launch prompt is a dispatch brief, a later message is the operator's", async () => {
    const { db, inserted } = fakeDb(launched);
    await writeTurnsForTranscript(db, WORKER, WORKER_CHAT);
    expect(inserted.map((turn) => turn["userOrigin"])).toEqual([
      DISPATCH_BRIEF_ORIGIN,
      OPERATOR_ORIGIN,
    ]);
  });

  test("getTranscript: the launch prompt no longer counts as operator speech", async () => {
    const messages = await new AgentTranscriptService(fakeDb(launched).db).getTranscript(WORKER);
    expect(messages?.filter((m) => m.type === "user").map(classifyUserLineOrigin)).toEqual([
      DISPATCH_BRIEF_ORIGIN,
      OPERATOR_ORIGIN,
    ]);
  });

  test("snapshot: the opening block is a dispatch brief and names the launching call", async () => {
    const snapshot = await assembleSessionContextSnapshot(fakeDb(launched).db, WORKER);
    expect(snapshot?.blocks[0]).toMatchObject({
      userOrigin: DISPATCH_BRIEF_ORIGIN,
      workerLaunch: SPAWN,
    });
    expect(snapshot?.blocks[2]?.userOrigin).toBe(OPERATOR_ORIGIN);
    expect(snapshot?.blocks[2]?.workerLaunch).toBeUndefined();
  });

  /** One page of the chat, as the windowed query returns it. */
  const page = (from: number) => ({
    harness: "claude_code",
    total_turns: WORKER_CHAT.length,
    slice_start: from,
    lines: WORKER_CHAT.slice(from),
    head_line: from > 0 ? WORKER_CHAT[0] : null,
    attachments: [],
  });
  const structure = { abandonedBlockIds: [], toolNamesByUseId: {} };

  test("windowed snapshot: a page past the opening pins the brief and marks nothing else", async () => {
    const { db } = fakeDb(launched, page(2));
    const snapshot = await assembleSessionContextSnapshot(db, WORKER, { limit: 2 }, structure);
    expect(snapshot?.headBlock).toMatchObject({
      userOrigin: DISPATCH_BRIEF_ORIGIN,
      workerLaunch: SPAWN,
    });
    expect(snapshot?.blocks.map((b) => b.workerLaunch)).toEqual([undefined, undefined]);
    expect(snapshot?.blocks[0]?.userOrigin).toBe(OPERATOR_ORIGIN);
  });

  test("windowed snapshot: a page that reaches the opening marks it in place", async () => {
    const { db } = fakeDb(launched, page(0));
    const snapshot = await assembleSessionContextSnapshot(db, WORKER, { limit: 9 }, structure);
    expect(snapshot?.headBlock).toBeUndefined();
    expect(snapshot?.blocks[0]?.workerLaunch).toEqual(SPAWN);
  });

  test("an unknown worker without a marker still fails open to the operator", async () => {
    const { db, inserted } = fakeDb([]);
    await writeTurnsForTranscript(db, WORKER, WORKER_CHAT);
    expect(inserted[0]?.["userOrigin"]).toBe(OPERATOR_ORIGIN);
  });
});

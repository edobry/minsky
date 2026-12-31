/* eslint-disable custom/no-real-fs-in-tests -- the subject is files on disk as Antigravity leaves them, in a temporary home. */
/**
 * Saves made-up Antigravity chats from files on disk into a real Postgres, and finds them there.
 * Run: RUN_INTEGRATION_TESTS=1 RUN_TESTCONTAINER_TESTS=1 bun test --preload ./tests/setup.ts
 *      --timeout=180000 tests/integration/antigravity-capture.testcontainer.integration.test.ts
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { PGVECTOR_DOCKER_IMAGE } from "../../packages/domain/src/persistence/pgvector-preflight";
import { runPostgresSchemaMigrations } from "../../packages/domain/src/persistence/postgres-migration-operations";
import type { ConversationId } from "../../packages/domain/src/ids";
import { ingestAntigravityConversation } from "../../packages/domain/src/transcripts/antigravity-ingest";
import { readAntigravitySteps } from "../../packages/domain/src/transcripts/antigravity-steps";
import { TranscriptFtsService } from "../../packages/domain/src/transcripts/transcript-fts-service";
import {
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "../../scripts/lib/throwaway-postgres";
import {
  AntigravityCapture,
  antigravityFiles,
  databaseStorage,
} from "../../src/cockpit/antigravity-capture";

const GATED =
  process.env.RUN_INTEGRATION_TESTS === "1" && process.env.RUN_TESTCONTAINER_TESTS === "1";
const USER = "antigravity";
const APP_CHAT = "11111111-0000-4000-8000-000000000001";
const COMMAND_CHAT = "22222222-0000-4000-8000-000000000002";
const HELPER_CHAT = "33333333-0000-4000-8000-000000000003";
/** Only the tests that change a record use these two, because the tests run in any order. */
const GROWING_CHAT = "44444444-0000-4000-8000-000000000004";
const REWRITTEN_CHAT = "55555555-0000-4000-8000-000000000005";
const TOOL = "tasks_get";
const TOKEN = `ghp_${"f".repeat(36)}`;
const MAIL = '[from the chat "Database", through the supervisor mail.]\nviolet walrus';

type Step = Record<string, unknown>;
const prompt = (text: string): Step => ({
  type: "USER_INPUT",
  source: "USER_EXPLICIT",
  content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n</ADDITIONAL_METADATA>`,
});
const answer = (content?: string, ...tool_calls: object[]): Step => ({
  type: "PLANNER_RESPONSE",
  source: "MODEL",
  model: "gemini-4-neon-medium",
  thinking: "Quiet thought.",
  ...(content ? { content } : {}),
  ...(tool_calls.length > 0 ? { tool_calls } : {}),
});
const result = (content: string, over: Step = {}): Step => ({
  type: "GENERIC",
  content: `Created At: 2026-01-01T00:00:01Z\nCompleted At: 2026-01-01T00:00:02Z\n${content}`,
  ...over,
});
const minsky = {
  name: "call_mcp_tool",
  args: { ServerName: "minsky", ToolName: TOOL, Arguments: { taskId: "mt#1" } },
};
const failing = { name: "run_command", args: { CommandLine: `curl -H ${TOKEN}` } };

const lineOf = (step: Step, step_index: number) =>
  `${JSON.stringify({ step_index, created_at: `2026-01-01T00:00:${String(step_index).padStart(2, "0")}Z`, status: "DONE", ...step })}\n`;

describe.if(GATED)("Antigravity chats in the database", () => {
  const handle = newHandle("antigravity-capture");
  const home = mkdtempSync(join(tmpdir(), "antigravity-home-"));
  let client: ReturnType<typeof postgres>;
  let db: PostgresJsDatabase;

  const record = (store: string, chat: string) =>
    join(home, ".gemini", store, "brain", chat, ".system_generated/logs/transcript_full.jsonl");
  function put(path: string, text: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  function sqlite(path: string, ...statements: string[]): void {
    mkdirSync(dirname(path), { recursive: true });
    const file = new Database(path, { create: true });
    for (const statement of statements) file.run(statement);
    file.close();
  }
  function makeStore(store: string, chats: Record<string, { steps: Step[]; parent?: string }>) {
    const root = join(home, ".gemini", store);
    for (const [id, { steps }] of Object.entries(chats)) {
      put(record(store, id), steps.map(lineOf).join(""));
      sqlite(
        join(root, "conversations", `${id}.db`),
        "CREATE TABLE trajectory_meta (source)",
        `INSERT INTO trajectory_meta VALUES (${store === "antigravity" ? 1 : 17})`
      );
    }
    sqlite(
      join(root, "conversation_summaries.db"),
      "CREATE TABLE conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id)",
      ...Object.entries(chats).map(
        ([id, { parent }]) =>
          `INSERT INTO conversation_summaries VALUES ('${id}', 'Orchard', '["file:///work/repo"]', '${parent ?? ""}')`
      )
    );
  }
  /** A new pass, as after a restart: it remembers no file. */
  const pass = () => new AntigravityCapture(antigravityFiles(home)).pass(databaseStorage(db));
  const versions = () => client`
    SELECT xmin::text AS version, 'chat' AS kind, agent_session_id AS id, 0 AS n FROM agent_transcripts
    UNION ALL SELECT xmin::text, 'line', agent_session_id, line_ordinal FROM transcript_lines
    UNION ALL SELECT xmin::text, 'turn', agent_session_id, turn_index FROM agent_transcript_turns
    UNION ALL SELECT xmin::text, 'call', agent_session_id, ordinal FROM agent_tool_call_projection
    ORDER BY kind, id, n`;
  const find = async (query: string, more = {}) =>
    (await new TranscriptFtsService(db).searchText(query, { mode: "exact", ...more })).map(
      (hit) => hit.agentSessionId as string
    );

  beforeAll(async () => {
    const { port } = await startThrowawayPostgres(handle, "antigravity-capture", USER, undefined, {
      image: PGVECTOR_DOCKER_IMAGE,
      marked: true,
    });
    const url = `postgresql://${USER}@127.0.0.1:${port}/${USER}`;
    await runPostgresSchemaMigrations(url, { dryRun: false });
    client = postgres(url, { max: 4, onnotice: () => {} });
    db = drizzle(client);
    makeStore("antigravity", {
      [APP_CHAT]: {
        steps: [
          prompt("prune the crimson orchard"),
          answer("Pruning now.", minsky, failing),
          result('{"success":true}'),
          result("Command exited with code 7.\n\nCommand output:\nno route"),
          answer("The orchard is pruned."),
          prompt(MAIL),
        ],
      },
      [HELPER_CHAT]: { steps: [prompt("measure the teal fence")], parent: APP_CHAT },
      [GROWING_CHAT]: { steps: [prompt("open the copper door")] },
    });
    makeStore("antigravity-cli", {
      [COMMAND_CHAT]: { steps: [prompt("count the amber bees"), answer("Nine.", minsky)] },
      [REWRITTEN_CHAT]: { steps: [prompt("the first past")] },
    });
    put(
      join(home, ".gemini/antigravity/sidecar_data/mail/events/1.json"),
      JSON.stringify({ payload: { sendMessage: { recipientId: APP_CHAT, content: MAIL } } })
    );
    expect(await pass()).toMatchObject({ seen: 5, saved: 5, appended: 11, failed: [] });
  });
  afterAll(async () => {
    await client?.end({ timeout: 5 });
    removeThrowawayPostgres(handle);
    rmSync(home, { recursive: true, force: true });
  });

  test("both stores are saved with folder, title, model and their own harness", async () => {
    const rows = await client`
      SELECT agent_session_id AS id, harness, cwd, title, model FROM agent_transcripts
      WHERE agent_session_id IN ${client([APP_CHAT, COMMAND_CHAT, HELPER_CHAT])} ORDER BY id`;
    const common = { harness: "antigravity", cwd: "/work/repo", title: "Orchard" };
    const model = "gemini-4-neon-medium";
    expect([...rows]).toEqual([
      { id: APP_CHAT, ...common, model },
      { id: COMMAND_CHAT, ...common, model },
      { id: HELPER_CHAT, ...common, model: null },
    ]);
  });

  test("prompts and answers are found, and only proven ones as the person's", async () => {
    expect(await find("crimson orchard")).toEqual([APP_CHAT]);
    expect(await find("The orchard is pruned", { role: "assistant" })).toEqual([APP_CHAT]);
    const his = { originKind: "human" };
    expect(await find("crimson orchard", his)).toEqual([APP_CHAT]);
    for (const text of ["violet walrus", "teal fence", "amber bees"]) {
      expect([text, (await find(text)).length, await find(text, his)]).toEqual([text, 1, []]);
    }
  });

  test("a tool is found in both apps' chats by one name, and each result has its outcome", async () => {
    const calls = await client`
      SELECT agent_session_id AS id, server FROM agent_tool_call_projection
      WHERE tool_name = ${TOOL} AND agent_session_id IN ${client([APP_CHAT, COMMAND_CHAT])}
      ORDER BY id`;
    expect([...calls]).toEqual([
      { id: APP_CHAT, server: "minsky" },
      { id: COMMAND_CHAT, server: "minsky" },
    ]);
    const results = await client`
      SELECT block->>'is_error' AS failed, block->>'content' AS content
      FROM transcript_lines, jsonb_array_elements(line->'message'->'content') AS block
      WHERE agent_session_id = ${APP_CHAT} AND block->>'type' = 'tool_result' ORDER BY line_ordinal`;
    expect([...results]).toEqual([
      { failed: "false", content: '{"success":true}' },
      { failed: "true", content: expect.stringContaining("no route") },
    ]);
  });

  test("a result opens no turn of its own", async () => {
    const turns = await client`
      SELECT user_text AS prompt, assistant_text AS answer FROM agent_transcript_turns
      WHERE agent_session_id = ${APP_CHAT} ORDER BY turn_index`;
    expect([...turns]).toEqual([
      { prompt: "prune the crimson orchard", answer: "Pruning now." },
      { prompt: null, answer: "The orchard is pruned." },
      { prompt: MAIL, answer: null },
    ]);
  });

  test("no password reaches a table, and the thinking is kept on its line", async () => {
    const [row] = await client`
      SELECT (SELECT string_agg(line::text, '') FROM transcript_lines) AS lines,
             (SELECT string_agg(transcript::text, '') FROM agent_transcripts) AS chats,
             (SELECT string_agg(t::text, '') FROM agent_transcript_turns t) AS turns`;
    expect(JSON.stringify(row)).not.toContain(TOKEN);
    expect(row?.lines).toContain("Quiet thought.");
  });

  test("a second pass writes nothing, and one more step adds one line", async () => {
    const before = [...(await versions())];
    expect(await pass()).toMatchObject({ saved: 0, appended: 0, failed: [] });
    expect([...(await versions())]).toEqual(before);

    const path = record("antigravity", GROWING_CHAT);
    const more = lineOf(prompt("now the silver gate"), 1);
    appendFileSync(path, more.slice(0, 30));
    expect(await pass()).toMatchObject({ appended: 0, failed: [] });
    appendFileSync(path, more.slice(30));
    expect(await pass()).toMatchObject({ appended: 1, failed: [] });
    expect(await find("silver gate", { originKind: "human" })).toEqual([GROWING_CHAT]);
  });

  test("a stored line stays as it is when a later proof or a later step says otherwise", async () => {
    const id = "66666666-0000-4000-8000-000000000006" as ConversationId;
    const steps = [prompt("a grey heron"), answer(undefined, minsky), result("{}")].map(lineOf);
    const keys = new Set(readAntigravitySteps(id, steps).steps.map((step) => step.key));
    await ingestAntigravityConversation(db, id, steps);
    const lines = () => client`
      SELECT line FROM transcript_lines WHERE agent_session_id = ${id} ORDER BY line_ordinal`;
    const before = [...(await lines())];
    // The number of the result a second time: by itself it would untie the first one.
    const more = [...steps, lineOf(prompt("a second heron"), 2)];
    const saved = await ingestAntigravityConversation(db, id, more, keys);
    expect(saved.appended).toBe(1);
    expect([...(await lines())].slice(0, 3)).toEqual(before);
    expect(await find("grey heron", { originKind: "human" })).toEqual([]);
    const [row] = await client`
      SELECT jsonb_array_length(transcript) AS n FROM agent_transcripts WHERE agent_session_id = ${id}`;
    expect(row?.n).toBe(4);
  });

  test("a record that was rewritten is refused and named, and the others go on", async () => {
    const before = [...(await versions())];
    const path = record("antigravity-cli", REWRITTEN_CHAT);
    // Of the same length as the stored one, which a count of lines would take for it.
    put(path, lineOf(prompt("another past"), 0));
    const { failed, saved } = await pass();
    put(path, lineOf(prompt("the first past"), 0));
    expect(failed).toEqual([
      { id: REWRITTEN_CHAT, reason: expect.stringContaining("Changed Antigravity") },
    ]);
    expect(saved).toBe(0);
    expect([...(await versions())]).toEqual(before);
  });
});

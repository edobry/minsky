/* eslint-disable custom/no-real-fs-in-tests -- Codex and Claude ingest read rollout files from a temporary home. */
/**
 * Discovers made-up Codex rollouts on disk and stores them beside a Claude chat.
 * Run: RUN_INTEGRATION_TESTS=1 RUN_TESTCONTAINER_TESTS=1 bun test --preload ./tests/setup.ts
 *      --timeout=180000 tests/integration/codex-disk-ingest.testcontainer.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { PGVECTOR_DOCKER_IMAGE } from "../../packages/domain/src/persistence/pgvector-preflight";
import { runPostgresSchemaMigrations } from "../../packages/domain/src/persistence/postgres-migration-operations";
import { ingestClaudeThenCodex } from "../../packages/domain/src/transcripts/ingest-claude-and-codex";
import { ingestCodexConversationsFromDisk } from "../../packages/domain/src/transcripts/codex-disk-ingest";
import {
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "../../scripts/lib/throwaway-postgres";

const GATED =
  process.env.RUN_INTEGRATION_TESTS === "1" && process.env.RUN_TESTCONTAINER_TESTS === "1";
const USER = "codexdisk";
const CODEX_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CODEX_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CONT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const CLAUDE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

function jsonl(records: unknown[]): string {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

function codexChat(id: string, text: string, at: string): unknown[] {
  return [
    { type: "session_meta", payload: { id, source: "vscode" } },
    {
      type: "response_item",
      timestamp: at,
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ["user.text"],
          content_item_metadata: [{ provenance: { type: "user" } }],
        },
      },
    },
    {
      type: "response_item",
      timestamp: at,
      payload: {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: "Noted." }],
      },
    },
  ];
}

describe.if(GATED)("Codex disk ingest", () => {
  const handle = newHandle("codex-disk-ingest");
  const home = mkdtempSync(join(tmpdir(), "codex-disk-"));
  const claudeDir = join(home, "claude-projects");
  const codexHome = join(home, ".codex");
  let client: ReturnType<typeof postgres>;
  let db: PostgresJsDatabase;

  function put(path: string, body: string | Uint8Array): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }

  beforeAll(async () => {
    const { port } = await startThrowawayPostgres(handle, "codex-disk-ingest", USER, undefined, {
      image: PGVECTOR_DOCKER_IMAGE,
      marked: true,
    });
    const url = `postgresql://${USER}@127.0.0.1:${port}/${USER}`;
    await runPostgresSchemaMigrations(url, { dryRun: false });
    client = postgres(url, { max: 4, onnotice: () => {} });
    db = drizzle(client);

    put(
      join(claudeDir, "-tmp-project", `${CLAUDE}.jsonl`),
      jsonl([
        {
          type: "user",
          uuid: "u1",
          timestamp: "2026-12-01T09:00:00.000Z",
          message: { role: "user", content: "paint the clay pot" },
        },
        {
          type: "assistant",
          uuid: "u2",
          timestamp: "2026-12-01T09:00:01.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "Painting." }] },
        },
      ])
    );
    put(
      join(
        codexHome,
        "sessions",
        "2026",
        "12",
        "01",
        `rollout-2026-12-01T09-00-00-${CODEX_A}.jsonl`
      ),
      jsonl(codexChat(CODEX_A, "stack the oak crates", "2026-12-01T09:00:00.000Z"))
    );
    put(
      join(
        codexHome,
        "sessions",
        "2026",
        "12",
        "02",
        `rollout-2026-12-02T10-00-00-${CODEX_A}_${CONT}.jsonl`
      ),
      jsonl([
        { type: "session_meta", payload: { id: CODEX_A, source: "vscode" } },
        {
          type: "response_item",
          timestamp: "2026-12-02T10:00:00.000Z",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "label the crates" }],
            internal_chat_message_metadata_passthrough: {
              content_item_kinds: ["user.text"],
              content_item_metadata: [{ provenance: { type: "user" } }],
            },
          },
        },
      ])
    );
    put(
      join(codexHome, "archived_sessions", `rollout-2026-12-03T11-00-00-${CODEX_B}.jsonl.zst`),
      zstdCompressSync(
        Buffer.from(jsonl(codexChat(CODEX_B, "rinse the copper pan", "2026-12-03T11:00:00.000Z")))
      )
    );
  });

  afterAll(async () => {
    await client?.end({ timeout: 5 });
    await removeThrowawayPostgres(handle);
    rmSync(home, { recursive: true, force: true });
  });

  test("stores discovered Codex chats and a Claude chat, then writes nothing on replay", async () => {
    const first = await ingestClaudeThenCodex(db, {
      claudeProjectsDir: claudeDir,
      codexHome,
    });
    expect(first.sessionsErrored).toBe(0);
    expect(first.sessionsProcessed).toBeGreaterThanOrEqual(3);

    const rows = await client`
      SELECT agent_session_id, harness, transcript
      FROM agent_transcripts
      WHERE agent_session_id IN (${CODEX_A}, ${CODEX_B}, ${CLAUDE})
    `;
    const byId = Object.fromEntries(rows.map((row) => [row.agent_session_id, row]));
    expect(byId[CODEX_A]?.harness).toBe("codex");
    expect(byId[CODEX_B]?.harness).toBe("codex");
    expect(byId[CLAUDE]?.harness).toBe("claude_code");
    expect(JSON.stringify(byId[CODEX_A]?.transcript)).toContain("stack the oak crates");
    expect(JSON.stringify(byId[CODEX_A]?.transcript)).toContain("label the crates");
    expect(JSON.stringify(byId[CODEX_B]?.transcript)).toContain("rinse the copper pan");
    expect(JSON.stringify(byId[CLAUDE]?.transcript)).toContain("paint the clay pot");

    const replay = await ingestClaudeThenCodex(db, {
      claudeProjectsDir: claudeDir,
      codexHome,
    });
    expect(replay.totalIngested).toBe(0);
  });

  test("stores one Codex conversation by id", async () => {
    const result = await ingestCodexConversationsFromDisk(db, {
      home: codexHome,
      conversationId: CODEX_B,
    });
    expect(result.sessionsProcessed).toBe(1);
    expect(result.sessionsErrored).toBe(0);
    expect(result.totalIngested).toBe(0);
  });
});

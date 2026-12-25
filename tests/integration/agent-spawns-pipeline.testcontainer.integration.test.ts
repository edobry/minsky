/**
 * A turn can dispatch several agents. The old primary key on (parent, turn)
 * rejected the second call even with the unique index on (parent, tool_use id).
 * A fake upsert cannot reproduce that PostgreSQL constraint failure (mt#3709).
 *
 * RUN_INTEGRATION_TESTS=1 RUN_TESTCONTAINER_TESTS=1 bun test --preload ./tests/setup.ts \
 *   --timeout=180000 tests/integration/agent-spawns-pipeline.testcontainer.integration.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { GenericContainer, type StartedTestContainer, type WaitStrategy } from "testcontainers";
import { runPostgresSchemaMigrationsForBackend } from "@minsky/domain/persistence/postgres-migration-operations";
import { AgentSpawnsPipeline } from "@minsky/domain/transcripts/agent-spawns-pipeline";

const enabled =
  process.env.RUN_INTEGRATION_TESTS === "1" && process.env.RUN_TESTCONTAINER_TESTS === "1";
const PARENT = "synthetic-multi-spawn";
const TURN = 7;
const CALL_IDS = ["toolu_a", "toolu_b", "toolu_c"];

// Like the merge-lock suite, wait for a successful query. Testcontainers' built-in
// wait strategies can hang under Bun.
const noWait: WaitStrategy = {
  waitUntilReady: async () => {},
  withStartupTimeout: () => noWait,
  isStartupTimeoutSet: () => true,
  getStartupTimeout: () => 120_000,
};

describe.if(enabled)("AgentSpawnsPipeline on migrated PostgreSQL", () => {
  let container: StartedTestContainer | undefined;
  let sql: ReturnType<typeof postgres>;
  let pipeline: AgentSpawnsPipeline;

  beforeAll(async () => {
    const account = "spawn_test";
    container = await new GenericContainer("pgvector/pgvector:pg16")
      .withEnvironment({ POSTGRES_USER: account, POSTGRES_PASSWORD: account, POSTGRES_DB: account })
      .withExposedPorts(5432)
      .withWaitStrategy(noWait)
      .start();
    const address = `${container.getHost()}:${container.getMappedPort(5432)}`;
    const url = `postgres://${account}:${account}@${address}/${account}`;
    sql = postgres(url, { max: 1, prepare: false, connect_timeout: 2 });
    for (let tries = 0; ; tries++) {
      try {
        await sql`SELECT 1`;
        break;
      } catch (error) {
        if (tries === 120) throw error;
        await Bun.sleep(500);
      }
    }

    // The fresh-database path loads the committed snapshot and then later migrations.
    await runPostgresSchemaMigrationsForBackend(url);
    const calls = CALL_IDS.map((id) => ({
      type: "tool_use",
      name: "Agent",
      id,
      input: { subagent_type: "Explore" },
    }));
    await sql`INSERT INTO agent_transcripts (agent_session_id, harness)
              VALUES (${PARENT}, 'claude_code')`;
    await sql`INSERT INTO agent_transcript_turns
                (agent_session_id, turn_index, is_spawn_boundary, tool_calls)
              VALUES (${PARENT}, ${TURN}, true, ${sql.json(calls)})`;
    // Drizzle replaces the client’s JSON serializers, so seed with sql.json first.
    pipeline = new AgentSpawnsPipeline(drizzle(sql), "/synthetic/workspaces");
  });

  afterAll(async () => {
    try {
      await sql?.end({ timeout: 5 });
    } finally {
      await container?.stop();
    }
  });

  beforeEach(async () => {
    await sql`DELETE FROM agent_spawns WHERE parent_agent_session_id = ${PARENT}`;
  });

  async function storeTurn() {
    const result = await pipeline.runForSession(PARENT);
    const rows = await sql`SELECT parent_tool_use_id FROM agent_spawns
                           WHERE parent_agent_session_id = ${PARENT} AND parent_turn_index = ${TURN}
                           ORDER BY parent_tool_use_id`;
    return { result, ids: rows.map((row) => row.parent_tool_use_id) };
  }

  test("stores all three Agent calls on the same turn under their tool_use ids", async () => {
    const { result, ids } = await storeTurn();

    expect(ids).toEqual(CALL_IDS);
    expect(result.spawnsErrored).toBe(0);
  });

  test("the old per-turn primary key rejects the same three-call write", async () => {
    await sql`ALTER TABLE agent_spawns
              ADD PRIMARY KEY (parent_agent_session_id, parent_turn_index)`;
    try {
      const { result, ids } = await storeTurn();

      // The pipeline catches the Drizzle error. Check the underlying PostgreSQL
      // violation so an unrelated failure cannot satisfy the negative control.
      expect(result.firstError).toMatchObject({
        cause: { code: "23505", constraint_name: "agent_spawns_pkey" },
      });
      expect(ids).toEqual([]);
    } finally {
      await sql`ALTER TABLE agent_spawns DROP CONSTRAINT agent_spawns_pkey`;
    }
  });
});

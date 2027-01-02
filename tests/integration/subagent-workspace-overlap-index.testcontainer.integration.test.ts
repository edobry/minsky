/**
 * mt#6291 — the stop-hook overlap lookup must not scan unrelated invocation history.
 *
 * `lookupLaunchWorkspace()` asks whether any other row in the same workspace overlaps
 * the current launch. Without an index that begins with `subagent_session_id`, a stop
 * with no competitor still walks historical rows from other workspaces. A four-row
 * table would seq-scan either way, so this seeds many unrelated workspaces and asks
 * the planner which path it takes.
 *
 * Gate: RUN_INTEGRATION_TESTS=1 and RUN_TESTCONTAINER_TESTS=1.
 *
 * Run:
 *   RUN_INTEGRATION_TESTS=1 RUN_TESTCONTAINER_TESTS=1 \
 *     bun test --preload ./tests/setup.ts --timeout=180000 \
 *       tests/integration/subagent-workspace-overlap-index.testcontainer.integration.test.ts
 */

import { afterAll, describe, expect, test } from "bun:test";
import { join } from "path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import {
  resolvePgMigrationsFolder,
  type Journal,
} from "@minsky/domain/persistence/postgres-migration-operations";
import { bootstrapFreshPostgres } from "@minsky/domain/persistence/postgres-bootstrap";
// eslint-disable-next-line custom/no-real-fs-in-tests -- reads the committed migration journal, matching production bootstrap
import { readFileSync } from "fs";
import { startPostgresContainer, type StartedPostgres } from "./postgres-container";

const GATED =
  process.env.RUN_INTEGRATION_TESTS === "1" && process.env.RUN_TESTCONTAINER_TESTS === "1";

const POSTGRES_IMAGE = "pgvector/pgvector:pg17";
const TARGET_WORKSPACE = "ws-target";
const TARGET_PARENT = "parent-target";
const TARGET_TOOL = "tool-target";
const STOPPED_AT = "2026-12-25T15:00:00.000Z";
const UNRELATED_ROWS = 5000;

let container: StartedPostgres | undefined;
let sql: ReturnType<typeof postgres> | undefined;

function conn(): ReturnType<typeof postgres> {
  if (!sql) throw new Error("test harness: queried before bringUp()");
  return sql;
}

afterAll(async () => {
  await sql?.end({ timeout: 5 });
  await container?.stop().catch(() => {
    // intentional-swallow: leave the exit cleanup armed for this fixture.
  });
});

let ready: Promise<void> | undefined;

async function bringUp(): Promise<void> {
  ready ??= (async () => {
    container = await startPostgresContainer({
      image: POSTGRES_IMAGE,
      environment: {
        POSTGRES_PASSWORD: "test",
        POSTGRES_USER: "test",
        POSTGRES_DB: "test",
      },
    });
    const url = `postgres://test:test@${container.getHost()}:${container.getMappedPort(5432)}/test`;
    sql = postgres(url, { max: 4, onnotice: () => {} });
    for (let i = 0; i < 60; i++) {
      try {
        await sql`SELECT 1`;
        break;
      } catch {
        // intentional-swallow: Postgres is still starting; retry until the loop ends.
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    const migrationsFolder = resolvePgMigrationsFolder();
    const journal = JSON.parse(
      // eslint-disable-next-line custom/no-real-fs-in-tests -- reads the committed migration journal, matching production bootstrap
      readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8")
    ) as Journal;
    const db = drizzle(sql);
    await bootstrapFreshPostgres(sql, migrationsFolder, journal);
    await migrate(db, { migrationsFolder });
  })();
  await ready;
}

async function seedHistory(): Promise<void> {
  await conn()`TRUNCATE subagent_invocations`;
  await conn()`
    INSERT INTO subagent_invocations (
      task_id, agent_type, started_at, ended_at, outcome,
      parent_agent_session_id, parent_tool_use_id, subagent_session_id
    )
    SELECT
      'mt#1',
      'implementer',
      timestamptz '2026-01-01 00:00:00+00' + (g || ' seconds')::interval,
      timestamptz '2026-01-01 00:00:30+00' + (g || ' seconds')::interval,
      'committed-no-pr',
      'parent-' || g,
      'tool-' || g,
      'ws-' || g
    FROM generate_series(1, ${UNRELATED_ROWS}) AS g`;
  await conn()`
    INSERT INTO subagent_invocations (
      task_id, agent_type, started_at, outcome,
      parent_agent_session_id, parent_tool_use_id, subagent_session_id
    ) VALUES (
      'mt#6291',
      'implementer',
      timestamptz '2026-12-25 14:00:00+00',
      'pending',
      ${TARGET_PARENT},
      ${TARGET_TOOL},
      ${TARGET_WORKSPACE}
    )`;
  await conn()`ANALYZE subagent_invocations`;
}

describe.skipIf(!GATED)("workspace overlap lookup plan", () => {
  test("a no-competitor stop uses the workspace-leading index", async () => {
    await bringUp();
    await seedHistory();

    const plan = await conn().unsafe(
      `EXPLAIN (COSTS OFF)
       SELECT workers.id,
         exists (
           select 1 from subagent_invocations other
           where other.subagent_session_id = workers.subagent_session_id
             and other.id <> workers.id
             and other.started_at <= $1
             and (other.ended_at is null or other.ended_at >= workers.started_at)
         ) as competing
       FROM subagent_invocations workers
       WHERE workers.parent_agent_session_id = $2
         AND workers.parent_tool_use_id = $3
         AND workers.ended_at is null`,
      [STOPPED_AT, TARGET_PARENT, TARGET_TOOL]
    );
    const rendered = plan.map((row) => String(Object.values(row)[0])).join("\n");

    expect(rendered).toContain("idx_subagent_invocations_workspace_started_at");
    expect(rendered).not.toContain("Seq Scan on subagent_invocations other");
  });
});

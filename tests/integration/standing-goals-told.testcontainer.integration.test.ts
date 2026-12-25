/**
 * mt#6195: the record that a chat was told its main goal stands still, against a REAL Postgres.
 *
 * The record is a row in `wake_pending`. Three things only real SQL can show:
 *
 *  1. **The row that is written.** `insertMessage` passes its payload as text with a cast, and
 *     writes only when no row has the key. A fake database checks the statement's text, not
 *     what lands in the row.
 *  2. **The times that are read back.** `queryTold` asks for `emitted_at` and `drained_at` as
 *     epoch milliseconds, so no timestamp text reaches the driver. A fake cannot show that they
 *     come back on the database's own clock and in that unit.
 *  3. **How long the record lives.** The retention sweep must keep it for as long as the
 *     standstill stands, at any age, and remove it once the goal is closed, has lost its mark,
 *     or was told of a later standstill. That is a join on `tasks` and on the table itself.
 *
 * A throwaway container, never the live database: the sweep deletes rows. All data is made up.
 *
 * Gate: TWO env vars, both required (matching the sibling harnesses):
 *   RUN_INTEGRATION_TESTS=1
 *   RUN_TESTCONTAINER_TESTS=1
 *
 * Run:
 *   RUN_INTEGRATION_TESTS=1 RUN_TESTCONTAINER_TESTS=1 \
 *     bun test --preload ./tests/setup.ts --timeout=300000 \
 *       tests/integration/standing-goals-told.testcontainer.integration.test.ts
 */

import { afterAll, describe, expect, test } from "bun:test";
import { GenericContainer, type StartedTestContainer, type WaitStrategy } from "testcontainers";
import postgres from "postgres";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";

import {
  runWakePendingRetentionSweep,
  WAKE_PENDING_DELIVERED_RETENTION_MS,
} from "../../packages/domain/src/ask/wake-pending-retention";
import {
  standstillKey,
  type GoalMessage,
} from "../../packages/domain/src/watch/standing-goals-speak";
import { insertMessage, queryTold } from "../../packages/domain/src/watch/standing-goals-store";

const GATED =
  process.env.RUN_INTEGRATION_TESTS === "1" && process.env.RUN_TESTCONTAINER_TESTS === "1";

const DAY_MS = 24 * 60 * 60 * 1000;
const CHAT = "11111111-1111-4111-8111-111111111111";
const OTHER_CHAT = "22222222-2222-4222-8222-222222222222";
const AGENT = `com.anthropic.claude-code:conv:${CHAT}`;
const MARK = '["main-goal:Area supervisor"]';
/** Far outside the window after which other delivered rows are removed. */
const LONG_AGO_MS = WAKE_PENDING_DELIVERED_RETENTION_MS + 30 * DAY_MS;

/**
 * No-op wait strategy: every built-in testcontainers strategy hangs under Bun. Readiness is the
 * SQL probe below. Copied from the sibling harnesses on purpose, not shared.
 */
function makeNoOpWaitStrategy(defaultTimeoutMs: number): WaitStrategy {
  let storedTimeoutMs: number | undefined;
  const strategy: WaitStrategy = {
    async waitUntilReady(): Promise<void> {},
    getStartupTimeout: () => storedTimeoutMs ?? defaultTimeoutMs,
    withStartupTimeout(ms: number) {
      storedTimeoutMs = ms;
      return strategy;
    },
  } as unknown as WaitStrategy;
  return strategy;
}

let container: StartedTestContainer | undefined;
let sql: ReturnType<typeof postgres> | undefined;

function conn(): ReturnType<typeof postgres> {
  if (!sql) throw new Error("test harness: queried before bringUp() established a connection");
  return sql;
}

afterAll(async () => {
  await sql?.end({ timeout: 5 });
  await container?.stop().catch(() => {
    // intentional-swallow: a container that failed to stop cannot fail the run, and Docker
    // reaps it anyway.
  });
});

let dbPromise: Promise<PostgresJsDatabase> | undefined;

/** One container for the whole file, tables emptied between tests. */
async function getDb(): Promise<PostgresJsDatabase> {
  dbPromise ??= bringUp();
  const db = await dbPromise;
  await conn()`TRUNCATE wake_pending, asks, sessions, tasks`;
  return db;
}

async function bringUp(): Promise<PostgresJsDatabase> {
  container = await new GenericContainer("postgres:16-alpine")
    .withEnvironment({ POSTGRES_PASSWORD: "test", POSTGRES_USER: "test", POSTGRES_DB: "test" })
    .withExposedPorts(5432)
    .withWaitStrategy(makeNoOpWaitStrategy(120_000))
    .start();

  const url = `postgres://test:test@${container.getHost()}:${container.getMappedPort(5432)}/test`;
  sql = postgres(url, { max: 4, onnotice: () => {} });

  for (let i = 0; i < 60; i++) {
    try {
      await sql`SELECT 1`;
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  // The shapes the migrations produce, written out so that this harness pins what the code
  // expects. Only the columns that are read or written here.
  await sql`
    CREATE TABLE wake_pending (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      parent_session_id text,
      agent_id text,
      ask_id text NOT NULL,
      payload_json jsonb NOT NULL,
      emitted_at timestamptz NOT NULL DEFAULT now(),
      drained_at timestamptz,
      drained_for_tool text
    )`;
  await sql`
    ALTER TABLE wake_pending ADD CONSTRAINT wake_pending_addressable
      CHECK (parent_session_id IS NOT NULL OR agent_id IS NOT NULL)`;
  await sql`CREATE TABLE asks (id uuid PRIMARY KEY, state text NOT NULL)`;
  await sql`CREATE TABLE sessions (session varchar(255) PRIMARY KEY)`;
  // `status` is an enum in production, which is why the sweep compares it as text.
  await sql`
    CREATE TYPE task_status AS ENUM
      ('TODO', 'PLANNING', 'READY', 'IN-PROGRESS', 'IN-REVIEW', 'DONE', 'BLOCKED', 'CLOSED')`;
  await sql`CREATE TABLE tasks (id text PRIMARY KEY, status task_status, tags text DEFAULT '[]')`;

  return drizzle(sql);
}

async function seedTask(id: string, status: string, tags: string): Promise<void> {
  await conn()`INSERT INTO tasks (id, status, tags) VALUES (${id}, ${status}::task_status, ${tags})`;
}

/** A record that a chat was told, `toldAgoMs` ago, picked up a minute later or never. */
async function seedTold(key: string, toldAgoMs: number, pickedUp: boolean): Promise<void> {
  // The times are the database's own, so that they stand on the clock the sweep reads.
  const toldAgo = `${toldAgoMs} milliseconds`;
  await conn()`
    INSERT INTO wake_pending (agent_id, ask_id, payload_json, emitted_at, drained_at)
    VALUES (
      ${AGENT},
      ${key},
      ${JSON.stringify({ kind: "goal.standstill", askId: key })}::jsonb,
      now() - ${toldAgo}::interval,
      CASE WHEN ${pickedUp} THEN now() - ${toldAgo}::interval + interval '1 minute' END
    )`;
}

async function remainingKeys(): Promise<string[]> {
  const rows = await conn()`SELECT ask_id FROM wake_pending ORDER BY ask_id`;
  return rows.map((r) => String(r.ask_id));
}

async function databaseNowMs(): Promise<number> {
  const [row] = await conn()`SELECT (extract(epoch from now()) * 1000)::bigint AS now`;
  return Number(row?.now);
}

const MESSAGE: GoalMessage = {
  key: standstillKey("mt#10", 1_766_390_400_000, CHAT),
  goalId: "mt#10",
  chat: "Area supervisor",
  conversationId: CHAT,
  text: 'Your main goal mt#10 "Move the services" has not moved.',
};

describe.skipIf(!GATED)("that a chat was told, against a real Postgres (mt#6195)", () => {
  test("the message is written once, as a JSON object addressed to the conversation", async () => {
    const db = await getDb();

    expect(await insertMessage(db, MESSAGE)).toBe(true);
    expect(await insertMessage(db, MESSAGE)).toBe(false);

    const rows = await conn()`
      SELECT agent_id, ask_id, jsonb_typeof(payload_json) AS shape,
        payload_json->>'kind' AS kind, payload_json->>'reviewBody' AS body, drained_at
      FROM wake_pending`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      agent_id: AGENT,
      ask_id: MESSAGE.key,
      // Not a JSON string that holds JSON: the reader takes the payload as an object.
      shape: "object",
      kind: "goal.standstill",
      body: MESSAGE.text,
      drained_at: null,
    });
  });

  test("what was told is read back with the time it was told and the time it was picked up", async () => {
    const db = await getDb();
    await insertMessage(db, MESSAGE);
    const nowMs = await databaseNowMs();

    const waiting = (await queryTold(db)).get(MESSAGE.key);
    expect(waiting?.pickedUpMs).toBeNull();
    // Within a minute of the database's own clock: a time read in the wrong zone is hours off.
    expect(Math.abs((waiting?.toldMs ?? 0) - nowMs)).toBeLessThan(60_000);

    await conn()`UPDATE wake_pending SET drained_at = emitted_at + interval '4 minutes'`;
    const pickedUp = (await queryTold(db)).get(MESSAGE.key);
    expect((pickedUp?.pickedUpMs ?? 0) - (pickedUp?.toldMs ?? 0)).toBe(4 * 60_000);
  });

  test("a record of a standstill that still stands survives a sweep at any age, picked up or not", async () => {
    const db = await getDb();
    await seedTask("mt#10", "IN-PROGRESS", MARK);
    await seedTask("mt#20", "BLOCKED", MARK);
    const pickedUp = standstillKey("mt#10", 1, CHAT);
    const neverPickedUp = standstillKey("mt#20", 2, CHAT);
    await seedTold(pickedUp, LONG_AGO_MS, true);
    await seedTold(neverPickedUp, LONG_AGO_MS, false);

    const result = await runWakePendingRetentionSweep(db);

    expect(result).toEqual({
      deletedDelivered: 0,
      deletedUndeliverable: 0,
      deletedEndedStandstills: 0,
    });
    expect(await remainingKeys()).toEqual([pickedUp, neverPickedUp].sort());
  });

  test("it is removed when the goal is closed, has lost its mark, or is gone", async () => {
    const db = await getDb();
    await seedTask("mt#30", "CLOSED", MARK);
    await seedTask("mt#31", "IN-PROGRESS", '["process"]');
    await seedTask("mt#32", "TODO", MARK);
    const kept = standstillKey("mt#32", 4, CHAT);
    await seedTold(standstillKey("mt#30", 1, CHAT), 60_000, true);
    await seedTold(standstillKey("mt#31", 2, CHAT), 60_000, false);
    await seedTold(standstillKey("mt#39", 3, CHAT), 60_000, true);
    await seedTold(kept, 60_000, true);

    const result = await runWakePendingRetentionSweep(db);

    expect(result.deletedEndedStandstills).toBe(3);
    expect(await remainingKeys()).toEqual([kept]);
  });

  test("it is removed when the same goal was told again later: it moved, or its mark did", async () => {
    const db = await getDb();
    await seedTask("mt#10", "IN-PROGRESS", MARK);
    const earlier = standstillKey("mt#10", 1, CHAT);
    const afterWork = standstillKey("mt#10", 2, CHAT);
    const newHolder = standstillKey("mt#10", 2, OTHER_CHAT);
    await seedTold(earlier, 3 * DAY_MS, true);
    await seedTold(afterWork, 2 * DAY_MS, true);
    await seedTold(newHolder, DAY_MS, false);

    const result = await runWakePendingRetentionSweep(db);

    expect(result.deletedEndedStandstills).toBe(2);
    expect(await remainingKeys()).toEqual([newHolder]);
  });

  test("other delivered rows still go after the retention window", async () => {
    const db = await getDb();
    const answered = "aaaaaaaa-0000-4000-8000-000000000001";
    await conn()`INSERT INTO asks (id, state) VALUES (${answered}, 'responded')`;
    await seedTold(answered, LONG_AGO_MS, true);

    const result = await runWakePendingRetentionSweep(db);

    expect(result.deletedDelivered).toBe(1);
    expect(await remainingKeys()).toEqual([]);
  });
});

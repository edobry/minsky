#!/usr/bin/env bun
/**
 * bun scripts/verify-task-conversation-owners.ts            # preview, no Docker
 * bun scripts/verify-task-conversation-owners.ts --execute  # one disposable postgres:17
 */
import "reflect-metadata";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { verifyPackages, verifyStarts } from "./lib/task-ownership-exercise";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { MIGRATION_LIMITS, readMigrationTree } from "@minsky/domain/persistence/guarded-migrate";
import { whyDatabaseIsLive } from "@minsky/domain/persistence/live-database";
import { directPostgresOptions } from "@minsky/domain/persistence/postgres-socket";
import { taskConversationOwnersTable as owner } from "@minsky/domain/storage/schemas/task-conversation-owners";
import { projectsTable } from "@minsky/domain/storage/schemas/projects-schema";
import {
  taskBackendEnum,
  taskOriginEnum,
  taskStatusEnum,
  tasksTable,
  taskSpecsTable,
} from "@minsky/domain/storage/schemas/task-embeddings";
import {
  systemEventsTable,
  systemEventTypeEnum,
} from "@minsky/domain/storage/schemas/system-events-schema";
import {
  workPackageMembersTable,
  workPackageTransfersTable,
} from "@minsky/domain/storage/schemas/work-package-schema";
import { MinskyTaskBackend } from "@minsky/domain/tasks/minskyTaskBackend";
import {
  newHandle,
  removeThrowawayPostgres,
  startThrowawayPostgres,
} from "./lib/throwaway-postgres";

const PURPOSE = "task-conversation-owners";
const USER = "minsky";
const COMMAND = "bun scripts/verify-task-conversation-owners.ts";
const DIRECTORY = join(import.meta.dir, "../packages/domain/src/storage/migrations/pg");
const TASK = "mt#1";
const SECOND_TASK = "mt#2";
const CLAIMED_AT = new Date("2026-01-01T00:00:00Z");
const first = {
  task_id: TASK,
  conversation_id: "codex:fixture-a",
  project_id: "00000000-0000-4000-8000-000000000001",
  harness: "codex",
  agent_session_id: "fixture-a",
  claimed_at: CLAIMED_AT,
};
const second = {
  ...first,
  conversation_id: "claude_code:fixture-b",
  harness: "claude_code",
  agent_session_id: "00000000-0000-4000-8000-000000000003",
};

function ownerMigration(directory: string) {
  const matches = readMigrationTree(directory).filter((file) =>
    /^\s*CREATE TABLE "task_conversation_owners"\s*\(/m.test(file.text)
  );
  const [file] = matches;
  assert(
    file && matches.length === 1,
    `Expected one journaled owner migration, found ${matches.length}`
  );
  assert.match(file.tag, /^\d+_[\w-]+$/);
  const path = join(directory, `${file.tag}.sql`);
  assert.equal(realpathSync(path), path);
  const statements = file.statements.map((statement) => statement.trim()).filter(Boolean);
  assert.equal(statements.length, 2, "Expected just the owner table and its foreign key");
  assert.match(statements[0] ?? "", /^CREATE TABLE "task_conversation_owners"\s*\([^;]+\);$/);
  const foreignKey = statements[1] ?? "";
  assert.match(foreignKey, /^ALTER TABLE "task_conversation_owners" ADD CONSTRAINT "[\w]+" /);
  assert.match(foreignKey, / FOREIGN KEY \("task_id"\) REFERENCES "public"\."tasks"\("id"\) /);
  assert.match(foreignKey, /^[^;]+ ON DELETE cascade ON UPDATE no action;$/i);
  return file;
}

function connect(port: number) {
  return postgres({
    ...directPostgresOptions(),
    host: "127.0.0.1",
    port,
    database: USER,
    username: USER,
    ssl: false,
    max: 1,
    connection: { statement_timeout: MIGRATION_LIMITS.totalMs },
  });
}

function insert(sql: Pick<postgres.Sql, "unsafe">, row: Partial<typeof first>) {
  // TransactionSql exposes the parameterized method but omits the tag signature.
  // DEFAULT exercises the actual column default when a required value is missing.
  const values: string[] = [];
  const slots = (
    [
      "task_id",
      "conversation_id",
      "project_id",
      "harness",
      "agent_session_id",
      "claimed_at",
    ] as const
  ).map((key) => {
    const value = row[key];
    if (value === undefined) return "DEFAULT";
    values.push(value instanceof Date ? value.toISOString() : value);
    return `$${values.length}`;
  });
  return sql.unsafe(
    `INSERT INTO task_conversation_owners
       (task_id, conversation_id, project_id, harness, agent_session_id, claimed_at)
     VALUES (${slots.join(", ")})`,
    values
  );
}

async function checkRequired(sql: postgres.Sql, column: keyof typeof first) {
  const row: Partial<typeof first> = { ...first };
  delete row[column];
  await assert.rejects(async () => insert(sql, row), { code: "23502", column_name: column });
}

async function contend(writer: postgres.Sql, rival: postgres.Sql) {
  const [backend] = await rival`SELECT pg_backend_pid() AS pid`;
  const pid = backend?.pid;
  assert(Number.isInteger(pid));
  let result: Promise<unknown> | undefined;
  await writer.begin(async (tx) => {
    await insert(tx, first);
    // Observe the pending insert on the server before committing. A sequential
    // duplicate check would pass even if the clients never contended.
    result = insert(rival, second).then(
      () => null,
      (error: unknown) => error
    );
    await tx.unsafe(`
      SET LOCAL statement_timeout = ${MIGRATION_LIMITS.tableWaitMs};
      DO $$ BEGIN
        WHILE NOT (pg_backend_pid() = ANY(pg_blocking_pids(${pid}))) LOOP
          PERFORM pg_sleep(0.01);
        END LOOP;
      END $$;
    `);
  });
  const error = await result;
  assert(error instanceof postgres.PostgresError, "Expected the contending insert to fail");
  assert.equal(error.code, "23505");
}

export async function baselineSql(): Promise<string> {
  const baseline = generateDrizzleJson({
    projectsTable,
    taskSpecsTable,
    workPackageMembersTable,
    workPackageTransfersTable,
    systemEventsTable,
    systemEventTypeEnum,
    tasksTable,
    taskBackendEnum,
    taskOriginEnum,
    taskStatusEnum,
  });
  const statements = await generateMigration(generateDrizzleJson({}), baseline);
  return statements.join(";\n");
}

async function verify(sql: postgres.Sql, rival: postgres.Sql, migration: string) {
  assert.equal(await whyDatabaseIsLive(sql), null);
  assert.equal(await whyDatabaseIsLive(rival), null);
  await sql.unsafe(await baselineSql());
  const db = drizzle(sql);
  await db.insert(tasksTable).values([
    { id: TASK, status: "READY", kind: "implementation", title: "First task" },
    {
      id: SECOND_TASK,
      status: "IN-PROGRESS",
      kind: "work-package",
      title: "Existing claim",
      claimedBy: "fixture-worker",
      claimedAt: CLAIMED_AT,
    },
  ]);
  const backend = new MinskyTaskBackend({ name: "minsky", workspacePath: import.meta.dir, db });
  const read = () => Promise.all([backend.getTask(TASK), backend.getTask(SECOND_TASK)]);
  // getTask does not expose every stored column, including the work-package audit fields.
  const tasks = () => db.select().from(tasksTable).orderBy(tasksTable.id);
  // Drizzle sets the shared client's timestamp parser to return wire text.
  // Read the new table through its typed columns just like the existing tasks.
  const owners = () =>
    db
      .select({
        task_id: owner.taskId,
        conversation_id: owner.conversationId,
        project_id: owner.projectId,
        harness: owner.harness,
        agent_session_id: owner.agentSessionId,
        claimed_at: owner.claimedAt,
      })
      .from(owner)
      .orderBy(owner.taskId);
  const before = await tasks();
  assert.equal(before.length, 2);
  assert.equal(before[1]?.claimedBy, "fixture-worker");
  assert.deepEqual(before[1]?.claimedAt, CLAIMED_AT);
  const original = await read();
  assert.equal(original[0]?.status, "READY");
  assert.equal(original[1]?.status, "IN-PROGRESS");
  assert.equal(original[1]?.kind, "work-package");
  await sql.unsafe(migration);
  assert.deepEqual(await read(), original);
  assert.deepEqual(await tasks(), before);
  assert.deepEqual(await owners(), []);

  await assert.rejects(async () => insert(sql, { ...first, task_id: "mt#999" }), { code: "23503" });
  await checkRequired(sql, "task_id");
  await checkRequired(sql, "conversation_id");
  await checkRequired(sql, "project_id");
  await checkRequired(sql, "harness");
  await checkRequired(sql, "agent_session_id");
  await checkRequired(sql, "claimed_at");

  const rollback = new Error("Roll back the synthetic claim");
  await assert.rejects(
    sql.begin(async (tx) => {
      await insert(tx, first);
      throw rollback;
    }),
    (error) => error === rollback
  );
  assert.deepEqual(await owners(), []);
  await contend(sql, rival);
  assert.deepEqual(await owners(), [first]);
  const other = { ...first, task_id: SECOND_TASK };
  await insert(sql, other);
  assert.deepEqual(await owners(), [first, other]);
  await sql`DELETE FROM task_conversation_owners WHERE task_id = ${TASK}`;
  assert.deepEqual(await owners(), [other]);
  await insert(rival, second);
  assert.deepEqual(await owners(), [second, other]);
  assert.deepEqual(await tasks(), before);
  await sql`DELETE FROM tasks WHERE id = ${TASK}`;
  assert.deepEqual(await owners(), [other]);
  assert.deepEqual(await tasks(), before.slice(1));
  await sql`DELETE FROM task_conversation_owners WHERE task_id = ${SECOND_TASK}`;
  await verifyStarts(sql, rival);
  await verifyPackages(sql, rival);
}

async function run(migration: string) {
  const handle = newHandle(PURPOSE);
  let started = false;
  const interrupt = () => {
    removeThrowawayPostgres(handle);
    process.exit(1);
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const { port } = await startThrowawayPostgres(handle, PURPOSE, USER);
    started = true;
    const writer = connect(port);
    const rival = connect(port);
    try {
      await verify(writer, rival, migration);
    } finally {
      await Promise.all([writer.end({ timeout: 5 }), rival.end({ timeout: 5 })]);
    }
  } finally {
    if (started) removeThrowawayPostgres(handle);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      migrations: { type: "string" },
      execute: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  const help = `Preview with ${COMMAND} [--migrations DIR]\nRun with ${COMMAND} [--migrations DIR] --execute`;
  if (values.help) {
    console.log(help);
  } else {
    const migration = ownerMigration(values.migrations ? resolve(values.migrations) : DIRECTORY);
    console.log(`${migration.tag} sha256=${migration.hash}`);
    console.log(
      "Create a disposable database with synthetic tasks. Apply the owner migration, " +
        "check the task service with two clients, rollback, release and cascade, then remove the container."
    );
    if (!values.execute) console.log(help);
    else {
      await run(migration.text);
      console.log("PASS");
    }
  }
}

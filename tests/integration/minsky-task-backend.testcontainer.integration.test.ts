import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { GenericContainer, Wait } from "testcontainers";
import { FakeTaskService } from "../../packages/domain/src/tasks/fake-task-service";
import { MinskyTaskBackend } from "../../packages/domain/src/tasks/minskyTaskBackend";

const id = "mt#1";
const missing = "mt#2";
const initial = "TODO";
const next = "PLANNING";

// Both stores report matches. Transition validation belongs to the command.
// The fake has no SQL constraints or timestamp behavior, so compare only status.
async function checkStatusWrites(store: Pick<FakeTaskService, "setTaskStatus" | "getTaskStatus">) {
  expect(await store.getTaskStatus(id)).toBe(initial);
  expect(await store.setTaskStatus(id, next)).toEqual({ recordsAffected: 1 });
  expect(await store.getTaskStatus(id)).toBe(next);
  expect(await store.setTaskStatus(missing, initial)).toEqual({ recordsAffected: 0 });
  expect(await store.getTaskStatus(missing)).toBeUndefined();
  expect(await store.getTaskStatus(id)).toBe(next);
}

test("FakeTaskService persists status and reports missing rows", async () => {
  await checkStatusWrites(
    new FakeTaskService({ initialTasks: [{ id, title: id, status: initial }] })
  );
});

if (process.env.RUN_INTEGRATION_TESTS === "1" && process.env.RUN_TESTCONTAINER_TESTS === "1") {
  test("MinskyTaskBackend persists status and reports missing rows in Postgres", async () => {
    const port = 5432;
    const user = "postgres";
    const password = "fixture-only";
    const container = await new GenericContainer("postgres:16-alpine")
      .withEnvironment({ POSTGRES_PASSWORD: password })
      .withExposedPorts(port)
      .withWaitStrategy(Wait.forLogMessage("database system is ready to accept connections", 2))
      .start();
    try {
      const sql = postgres({
        host: container.getHost(),
        port: container.getMappedPort(port),
        user,
        database: user,
        password,
        max: 1,
      });
      try {
        await sql`CREATE TEMP TABLE tasks (
          id text PRIMARY KEY, source_task_id text, backend text, status text, title text,
          tags text DEFAULT '[]', kind text DEFAULT 'implementation', claimed_by text,
          claimed_at timestamptz, origin text, last_indexed_at timestamptz,
          created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), project_id uuid
        )`;
        await sql`INSERT INTO tasks (id, title, status) VALUES (${id}, ${id}, ${initial})`;
        await checkStatusWrites(
          new MinskyTaskBackend({
            name: "minsky",
            workspacePath: "/fixture",
            db: drizzle(sql),
          })
        );
      } finally {
        await sql.end();
      }
    } finally {
      await container.stop();
    }
  });
}

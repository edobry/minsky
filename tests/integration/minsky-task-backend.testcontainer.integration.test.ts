import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { Wait } from "testcontainers";
import { startPostgresContainer } from "./postgres-container";
import { FakeTaskService } from "../../packages/domain/src/tasks/fake-task-service";
import { TaskStatus } from "../../packages/domain/src/tasks/taskConstants";
import { MinskyTaskBackend } from "../../packages/domain/src/tasks/minskyTaskBackend";
import { TaskServiceImpl } from "../../packages/domain/src/tasks/multi-backend-service";
import { FakeEventProvider } from "../../packages/domain/src/events/fake-event-provider";
import { FakeSessionProvider } from "../../packages/domain/src/session/fake-session-provider";
import { applyPostMergeStateSync } from "../../packages/domain/src/session/session-merge-status-sync";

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
  async function withTaskDatabase(
    check: (backend: MinskyTaskBackend, sql: postgres.Sql) => Promise<void>
  ) {
    const port = 5432;
    const user = "postgres";
    const password = "fixture-only";
    const container = await startPostgresContainer({
      image: "postgres:16-alpine",
      environment: { POSTGRES_PASSWORD: password },
      waitStrategy: Wait.forLogMessage("database system is ready to accept connections", 2),
    });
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
        const backend = new MinskyTaskBackend({
          name: "minsky",
          workspacePath: "/fixture",
          db: drizzle(sql),
        });
        await check(backend, sql);
      } finally {
        await sql.end();
      }
    } finally {
      await container.stop();
    }
  }

  test("MinskyTaskBackend persists status and reports missing rows in Postgres", async () => {
    await withTaskDatabase(checkStatusWrites);
  });

  test("a merge completes a NULL status and never confuses a concurrent TODO with NULL", async () => {
    await withTaskDatabase(async (backend, sql) => {
      const sessionId = "nullable-status-merge";
      const taskService = new TaskServiceImpl({ workspacePath: "/fixture" });
      backend.prefix = "mt";
      taskService.registerBackend(backend);
      const persistenceProvider = new FakeEventProvider();
      const sessionDB = new FakeSessionProvider({
        initialSessions: [
          {
            sessionId,
            taskId: id,
            repoName: "owner/repo",
            repoUrl: "https://github.com/owner/repo",
            createdAt: "2026-12-25T12:00:00Z",
          },
        ],
      });
      await sql`CREATE TEMP TABLE task_specs (
        task_id text PRIMARY KEY, content text, version integer, created_at timestamptz, updated_at timestamptz
      )`;
      await sql`UPDATE tasks SET status = NULL WHERE id = ${id}`;
      expect(await taskService.getTaskStatus(id)).toBe(initial);

      const sync = await applyPostMergeStateSync(
        { sessionId, cleanupSession: false, mergedAt: "2026-12-25T14:00:00Z" },
        { sessionDB, taskService, persistenceProvider }
      );

      expect(sync.taskStatusUpdated).toBe(true);
      expect(sync.partialFailure).toBe(false);
      expect(await taskService.getTaskStatus(id)).toBe(TaskStatus.DONE);
      expect(persistenceProvider.rows).toEqual([
        expect.objectContaining({
          eventType: "task.status_changed",
          relatedTaskId: id,
          payload: { taskId: id, previousStatus: null, newStatus: TaskStatus.DONE },
        }),
      ]);

      await sql`UPDATE tasks SET status = NULL WHERE id = ${id}`;
      const snapshot = await taskService.getTaskStatusSnapshot(id);
      if (!snapshot) throw new Error("Expected a stored task");
      expect(snapshot.status).toBeNull();
      await taskService.setTaskStatus(id, initial);
      expect(await taskService.setTaskStatusIfUnchanged(id, snapshot, TaskStatus.DONE)).toEqual({
        recordsAffected: 0,
      });
      expect(await taskService.getTaskStatus(id)).toBe(initial);
    });
  });
}

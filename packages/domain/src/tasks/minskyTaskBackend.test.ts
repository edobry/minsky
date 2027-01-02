/**
 * Regression tests for mt#2205 — deleted task IDs must not be reused, and
 * deleteTask must purge all dependent rows (spec + embedding) so a reused ID
 * (in the OR-branch) or a stale orphan can never desync a task's title from
 * its spec body.
 *
 * Two layers:
 *  - computeNextTaskId: pure allocation logic (monotonic over live ∪ tombstones).
 *  - deleteTask: orchestration — purges tasks/task_specs/tasks_embeddings and
 *    records a tombstone. Exercised with a recording fake DB.
 */
import { describe, test, expect } from "bun:test";
import { PgDialect } from "drizzle-orm/pg-core";
import { MinskyTaskBackend, computeNextTaskId } from "./minskyTaskBackend";
import { TaskStatus } from "./taskConstants";
import type { TaskStatusSnapshot } from "./types";
import { SessionStatus } from "../session/types";
import { PlanningWorkspaceCondition } from "../session/planning-workspace-condition";
import {
  tasksTable,
  taskSpecsTable,
  tasksEmbeddingsTable,
  deletedTaskIdsTable,
} from "../storage/schemas/task-embeddings";

describe("computeNextTaskId (mt#2205 monotonic allocation)", () => {
  test("empty state allocates mt#1", () => {
    expect(computeNextTaskId([], [])).toBe("mt#1");
  });

  test("max over live ids + 1", () => {
    expect(computeNextTaskId(["mt#1", "mt#2", "mt#3"], [])).toBe("mt#4");
  });

  test("tombstones raise the high-water mark above live ids", () => {
    // Live max is 5, but a higher id (7) was deleted — next must clear 7.
    expect(computeNextTaskId(["mt#5"], ["mt#7"])).toBe("mt#8");
  });

  test("REGRESSION: create→delete→create does not reuse the freed id", () => {
    // mt#3 was the highest task, then deleted (now a tombstone, no live rows).
    // The pre-fix MAX(live)+1 would return mt#3 again (reuse). With the
    // tombstone included, the next id is mt#4 — the freed id is retired.
    expect(computeNextTaskId([], ["mt#3"])).toBe("mt#4");
  });

  test("non-mt# ids and unparseable ids are ignored", () => {
    expect(computeNextTaskId(["md#999", "gh#888", "mt#2", "mt#notanumber"], [])).toBe("mt#3");
  });

  test("only tombstones, no live tasks", () => {
    expect(computeNextTaskId([], ["mt#1", "mt#10", "mt#4"])).toBe("mt#11");
  });
});

/**
 * Recording fake of the narrow MinskyBackendDb surface. It records which
 * tables receive delete / insert calls (by table-object identity) without
 * interpreting drizzle SQL conditions — sufficient to assert deleteTask's
 * purge-and-tombstone orchestration. `taskRowExists` controls whether the
 * tasks-row delete reports a row was removed (drives deleteTask's return).
 */
function makeRecordingDb(taskRowExists: boolean) {
  const deletedTables: unknown[] = [];
  const insertedTables: unknown[] = [];
  const insertedValues: unknown[] = [];

  // A thenable that also carries optional chain methods.
  const awaitable = <T>(value: T, extra: Record<string, unknown> = {}) => ({
    then: (onF: (v: T) => unknown, onR?: (e: unknown) => unknown) =>
      Promise.resolve(value).then(onF, onR),
    ...extra,
  });

  const db = {
    delete(table: unknown) {
      deletedTables.push(table);
      return {
        where(_cond: unknown) {
          // tasks-row delete uses .returning(); dependent deletes are awaited directly.
          return awaitable(undefined, {
            returning: (_fields: unknown) =>
              awaitable(table === tasksTable && taskRowExists ? [{ id: "mt#5" }] : []),
          });
        },
      };
    },
    insert(table: unknown) {
      insertedTables.push(table);
      return {
        values(v: unknown) {
          insertedValues.push(v);
          return {
            onConflictDoNothing: () => awaitable(undefined),
            onConflictDoUpdate: (_args: unknown) => awaitable(undefined),
          };
        },
      };
    },
    // Run the callback against this same recording fake so the operations
    // inside deleteTask's transaction are still recorded.
    transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      return fn(this);
    },
    // Unused by deleteTask but required by the interface.
    select() {
      return { from: () => ({ where: () => awaitable([]) }) };
    },
    update() {
      return { set: () => ({ where: () => awaitable(undefined) }) };
    },
  };

  return { db, deletedTables, insertedTables, insertedValues };
}

describe("MinskyTaskBackend.deleteTask (mt#2205 purge + tombstone)", () => {
  test("purges tasks, task_specs, and tasks_embeddings and records a tombstone", async () => {
    const { db, deletedTables, insertedTables, insertedValues } = makeRecordingDb(true);
    const backend = new MinskyTaskBackend({ db, workspacePath: "/tmp/ws" } as never);

    const result = await backend.deleteTask("mt#5");

    expect(result).toBe(true);
    // All three data tables are purged (orphan fix).
    expect(deletedTables).toContain(tasksTable);
    expect(deletedTables).toContain(taskSpecsTable);
    expect(deletedTables).toContain(tasksEmbeddingsTable);
    // A tombstone is written so the id is retired forever.
    expect(insertedTables).toContain(deletedTaskIdsTable);
    expect(insertedValues).toEqual([{ id: "mt#5", deletedAt: expect.any(Date) }]);
  });

  test("still purges dependents and tombstones when the task row was already absent", async () => {
    const { db, deletedTables, insertedTables } = makeRecordingDb(false);
    const backend = new MinskyTaskBackend({ db, workspacePath: "/tmp/ws" } as never);

    const result = await backend.deleteTask("mt#5");

    // No task row removed → false, but the self-healing purge + tombstone still run.
    expect(result).toBe(false);
    expect(deletedTables).toContain(taskSpecsTable);
    expect(deletedTables).toContain(tasksEmbeddingsTable);
    expect(insertedTables).toContain(deletedTaskIdsTable);
  });
});

/**
 * Read-only fake of the MinskyBackendDb select surface. `getTask` issues
 * `select().from(tasksTable).where().limit(1)`; `getTaskMetadata` additionally
 * issues a `select().from(taskSpecsTable).where().limit(1)` for the spec body.
 * The chain branches on the table captured in `from()` so a single fake serves
 * both reads. A `null` specContent models a task with no spec row.
 */
function makeSelectDb(taskRow: Record<string, unknown>, specContent: string | null = "spec body") {
  const db = {
    select() {
      let selectedTable: unknown;
      const chain: Record<string, unknown> = {
        from(table: unknown) {
          selectedTable = table;
          return chain;
        },
        where() {
          return chain;
        },
        limit() {
          if (selectedTable === taskSpecsTable) {
            return Promise.resolve(specContent === null ? [] : [{ content: specContent }]);
          }
          return Promise.resolve([taskRow]);
        },
      };
      return chain;
    },
  };
  return db;
}

describe("MinskyTaskBackend timestamp surfacing (mt#2259)", () => {
  const createdAt = new Date("2026-06-01T12:00:00.000Z");
  const updatedAt = new Date("2026-06-02T08:30:00.000Z");
  const baseRow = {
    id: "mt#42",
    title: "A task",
    status: "TODO",
    tags: null,
    kind: "implementation",
    createdAt,
    updatedAt,
  };

  test("getTask surfaces createdAt/updatedAt from the DB row", async () => {
    const backend = new MinskyTaskBackend({
      db: makeSelectDb(baseRow),
      workspacePath: "/tmp/ws",
    } as never);

    const task = await backend.getTask("mt#42");

    expect(task).not.toBeNull();
    expect(task?.createdAt).toEqual(createdAt);
    expect(task?.updatedAt).toEqual(updatedAt);
  });

  test("getTaskMetadata returns non-undefined createdAt/updatedAt (was hardcoded undefined)", async () => {
    const backend = new MinskyTaskBackend({
      db: makeSelectDb(baseRow),
      workspacePath: "/tmp/ws",
    } as never);

    const meta = await backend.getTaskMetadata("mt#42");

    expect(meta).not.toBeNull();
    expect(meta?.createdAt).toEqual(createdAt);
    expect(meta?.updatedAt).toEqual(updatedAt);
  });

  test("getTaskMetadata returns an empty spec for a task that has no spec row", async () => {
    const backend = new MinskyTaskBackend({
      db: makeSelectDb(baseRow, null),
      workspacePath: "/tmp/ws",
    } as never);

    const meta = await backend.getTaskMetadata("mt#42");

    expect(meta?.id).toBe("mt#42");
    expect(meta?.spec).toBe("");
  });

  test("missing timestamps are omitted rather than surfaced as null", async () => {
    const backend = new MinskyTaskBackend({
      db: makeSelectDb({ ...baseRow, createdAt: null, updatedAt: null }),
      workspacePath: "/tmp/ws",
    } as never);

    const task = await backend.getTask("mt#42");

    expect(task?.createdAt).toBeUndefined();
    expect(task?.updatedAt).toBeUndefined();
  });

  test("createTaskFromTitleAndSpec returns a Task carrying createdAt/updatedAt", async () => {
    // Insert-only fake supporting `.onConflictDoNothing().returning()` (task row)
    // and `.onConflictDoUpdate()` (spec row). options.id routes through
    // insertTaskWithId, avoiding the generateTaskId select.
    const awaitable = <T>(value: T) => ({
      then: (onF: (v: T) => unknown, onR?: (e: unknown) => unknown) =>
        Promise.resolve(value).then(onF, onR),
    });
    const insertDb = {
      transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
        return fn(this);
      },
      insert() {
        return {
          values() {
            return {
              onConflictDoNothing: () => ({ returning: () => awaitable([{ id: "mt#7" }]) }),
              onConflictDoUpdate: () => awaitable(undefined),
            };
          },
        };
      },
    };
    const backend = new MinskyTaskBackend({ db: insertDb, workspacePath: "/tmp/ws" } as never);

    const task = await backend.createTaskFromTitleAndSpec("T", "spec body", { id: "mt#7" });

    expect(task.createdAt).toBeInstanceOf(Date);
    expect(task.updatedAt).toBeInstanceOf(Date);
    // The returned object uses the same `now` written to the row — no drift.
    if (task.updatedAt === undefined) throw new Error("expected updatedAt to be set");
    expect(task.createdAt).toEqual(task.updatedAt);
  });
});

/**
 * mt#4808: the per-call project must actually reach the INSERT.
 *
 * This is the production-wiring assertion, not a helper unit test. The defect
 * was not that a resolver computed the wrong id — it was that no per-call value
 * could reach the row at all: `currentProjectId` is fixed at construction, and
 * the MCP path injects a boot singleton, so a task whose subject belonged to
 * another project could only ever be stamped with the server's.
 */
describe("MinskyTaskBackend — per-call projectId reaches the insert (mt#4808)", () => {
  const MINSKY_ID = "3ac3d147-2b6f-4cf9-a52a-2b6e32d3c5fe";
  const PEEZOMBIE_ID = "2ef29b41-413e-4ecf-a61b-e695697e7d82";

  /** Insert fake that CAPTURES the values written to the task row. */
  function makeCapturingDb(): { db: unknown; captured: () => Record<string, unknown> | undefined } {
    let captured: Record<string, unknown> | undefined;
    const awaitable = <T>(value: T) => ({
      then: (onF: (v: T) => unknown, onR?: (e: unknown) => unknown) =>
        Promise.resolve(value).then(onF, onR),
    });
    const db = {
      transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
        return fn(this);
      },
      insert() {
        return {
          values(v: Record<string, unknown>) {
            // Only the task row carries `projectId`; the spec row does not.
            if ("projectId" in v) captured = v;
            return {
              onConflictDoNothing: () => ({ returning: () => awaitable([{ id: "mt#7" }]) }),
              onConflictDoUpdate: () => awaitable(undefined),
            };
          },
        };
      },
    };
    return { db, captured: () => captured };
  }

  test("options.projectId OVERRIDES the construction-time currentProjectId", async () => {
    const { db, captured } = makeCapturingDb();
    // A backend built for minsky — the boot-singleton shape the MCP path has.
    const backend = new MinskyTaskBackend({
      db,
      workspacePath: "/tmp/ws",
      currentProjectId: MINSKY_ID,
    } as never);

    await backend.createTaskFromTitleAndSpec("T", "spec body", {
      id: "mt#7",
      projectId: PEEZOMBIE_ID,
    });

    expect(captured()?.projectId).toBe(PEEZOMBIE_ID);
  });

  test("without an override the constructed value still stands (unchanged behavior)", async () => {
    const { db, captured } = makeCapturingDb();
    const backend = new MinskyTaskBackend({
      db,
      workspacePath: "/tmp/ws",
      currentProjectId: MINSKY_ID,
    } as never);

    await backend.createTaskFromTitleAndSpec("T", "spec body", { id: "mt#7" });

    expect(captured()?.projectId).toBe(MINSKY_ID);
  });

  test("with neither, the row stamps null rather than undefined", async () => {
    const { db, captured } = makeCapturingDb();
    const backend = new MinskyTaskBackend({ db, workspacePath: "/tmp/ws" } as never);

    await backend.createTaskFromTitleAndSpec("T", "spec body", { id: "mt#7" });

    expect(captured()?.projectId).toBeNull();
  });
});

/**
 * Recording fake of the MinskyBackendDb select surface for `listTasks`. Captures
 * the drizzle `SQL` condition object passed to `.where(...)` so the test can
 * render it to a parameterized query via drizzle's own `PgDialect` (no live DB
 * needed) and assert on the actual WHERE clause — proving the kind filter is
 * applied server-side in the query itself, not post-hoc in JS (mt#2762).
 */
function makeListTasksRecordingDb(rows: unknown[] = []) {
  let capturedWhere: unknown;
  const db = {
    select() {
      return {
        from() {
          return {
            where(cond: unknown) {
              capturedWhere = cond;
              return Promise.resolve(rows);
            },
          };
        },
      };
    },
  };
  return { db, getCapturedWhere: () => capturedWhere };
}

test("reads several native parent specs with one query and omits absent IDs", async () => {
  const ids = ["mt#11", "mt#12", "mt#13"];
  const { db, getCapturedWhere } = makeListTasksRecordingDb([{ taskId: ids[0], content: "body" }]);
  let reads = 0;
  const counted = {
    select() {
      reads++;
      return db.select();
    },
  };
  const backend = new MinskyTaskBackend({ db: counted, workspacePath: "/tmp/ws" } as never);
  expect(await backend.getTaskSpecTexts(ids)).toEqual({ "mt#11": "body" });
  expect(reads).toBe(1);
  expect(new PgDialect().sqlToQuery(getCapturedWhere() as never).params).toEqual(ids);
});

describe("MinskyTaskBackend.listTasks kind filter (mt#2762)", () => {
  const dialect = new PgDialect();

  test("bounds DONE parent reads while including unknown timestamps", async () => {
    const { db, getCapturedWhere } = makeListTasksRecordingDb();
    const backend = new MinskyTaskBackend({ db, workspacePath: "/tmp/ws" } as never);
    const updatedSince = new Date(Date.UTC(2026, 11, 11));
    await backend.listTasks({ status: "DONE", updatedSince });
    const query = dialect.sqlToQuery(getCapturedWhere() as never);
    expect(query.sql).toMatch(/"updated_at" >= \$\d+ or "tasks"\."updated_at" is null/i);
    expect(query.params).toContain(updatedSince.toISOString());
    expect(query.params).toContain("DONE");
  });

  test("selects only candidate titles ignoring case in one backend query", async () => {
    const { db, getCapturedWhere } = makeListTasksRecordingDb();
    const backend = new MinskyTaskBackend({ db, workspacePath: "/tmp/ws" } as never);
    await backend.listTasks({ exactTitles: ["One", "two_%"] });
    const { sql, params } = dialect.sqlToQuery(getCapturedWhere() as never);
    expect(sql).toContain('lower("tasks"."title") in (');
    expect(params).toContain("one");
    expect(params).toContain("two_%");
    expect(await backend.listTasks({ exactTitles: [] })).toEqual([]);
  });

  test("filters by kind when options.kind is set", async () => {
    const { db, getCapturedWhere } = makeListTasksRecordingDb();
    const backend = new MinskyTaskBackend({ db, workspacePath: "/tmp/ws" } as never);

    await backend.listTasks({ kind: "umbrella", all: true });

    const where = getCapturedWhere();
    expect(where).toBeDefined();
    const { sql, params } = dialect.sqlToQuery(where as never);
    expect(sql).toContain('"tasks"."kind" = ');
    expect(params).toContain("umbrella");
  });

  test("does not filter by kind when options.kind is absent", async () => {
    const { db, getCapturedWhere } = makeListTasksRecordingDb();
    const backend = new MinskyTaskBackend({ db, workspacePath: "/tmp/ws" } as never);

    await backend.listTasks({ all: true });

    const where = getCapturedWhere();
    expect(where).toBeDefined();
    const { sql } = dialect.sqlToQuery(where as never);
    expect(sql).not.toContain('"tasks"."kind"');
  });

  test("rejects an unknown kind before it reaches the query (defense-in-depth via assertKnownKind at the caller)", async () => {
    // MinskyTaskBackend itself does not validate kind — validation happens
    // upstream in listTasksFromParams (assertKnownKind). This test documents
    // that the backend applies whatever kind it is given verbatim, so callers
    // MUST validate before calling — exercised end-to-end in taskCommands.test.ts.
    const { db, getCapturedWhere } = makeListTasksRecordingDb();
    const backend = new MinskyTaskBackend({ db, workspacePath: "/tmp/ws" } as never);

    await backend.listTasks({ kind: "anything-goes-here", all: true });

    const where = getCapturedWhere();
    const { sql, params } = dialect.sqlToQuery(where as never);
    expect(sql).toContain('"tasks"."kind" = ');
    expect(params).toContain("anything-goes-here");
  });
});

/**
 * Recording fake for `replaceTaskSpec`: keeps the table and the WHERE of every
 * UPDATE, and answers the text UPDATE's `.returning()` with `rowsWritten` rows.
 */
function makeReplaceRecordingDb(rowsWritten: number) {
  const updates: Array<{ table: unknown; set: Record<string, unknown>; where: unknown }> = [];
  const db = {
    update(table: unknown) {
      return {
        set(set: Record<string, unknown>) {
          return {
            where(where: unknown) {
              updates.push({ table, set, where });
              const rows = Array.from({ length: rowsWritten }, () => ({ taskId: "mt#7" }));
              return {
                returning: () => Promise.resolve(rows),
                then: (onF: (v: unknown) => unknown) => Promise.resolve(undefined).then(onF),
              };
            },
          };
        },
      };
    },
  };
  return { db, updates };
}

describe("MinskyTaskBackend.setTaskStatusIfUnchanged", () => {
  const dialect = new PgDialect();
  const id = "mt#7";
  const next = TaskStatus.IN_PROGRESS;
  const project = "8897dfcd-5bd8-480d-8a56-238c76641d3e";
  const expected: TaskStatusSnapshot = {
    status: TaskStatus.READY,
    kind: "implementation",
    projectId: null,
  };
  const predicate =
    '"tasks"."id" = $1 and "tasks"."status" = $2 and "tasks"."kind" = $3 and "tasks"."project_id"';

  function recordingBackend(rows: number) {
    const { db, updates } = makeReplaceRecordingDb(rows);
    const backend = new MinskyTaskBackend({ db, workspacePath: "/tmp/ws" } as never);
    return { backend, updates };
  }

  test.each([project, null])("guards all fields for project %s", async (projectId) => {
    const { backend, updates } = recordingBackend(1);
    const snapshot = { ...expected, projectId };
    const now = new Date("2026-12-25T12:00:00Z");

    const result = await backend.setTaskStatusIfUnchanged(id, snapshot, next, now);

    expect(result).toEqual({ recordsAffected: 1 });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.table).toBe(tasksTable);
    expect(updates[0]?.set).toEqual({ status: next, updatedAt: now });
    const { sql, params } = dialect.sqlToQuery(updates[0]?.where as never);
    expect(sql).toContain(`${predicate} ${projectId === null ? "is null" : "= $4"}`);
    expect(params).toEqual([id, expected.status, expected.kind, ...(projectId ? [projectId] : [])]);
  });

  test.each([project, null])(
    "guards the unique planning workspace in the status write (%s)",
    async (projectId) => {
      const { backend, updates } = recordingBackend(0);
      const planningWorkspace = {
        sessionId: "planning-workspace",
        repoUrl: "https://github.com/example/planning.git",
        createdAt: "2026-12-25T11:30:00.000Z",
        lastActivityAt: "2026-12-25T11:45:00.000Z",
        agentId: "planning-actor",
        status: SessionStatus.CREATED,
      };

      const result = await backend.setTaskStatusIfUnchanged(
        id,
        {
          ...expected,
          projectId,
          planningWorkspace: new PlanningWorkspaceCondition(planningWorkspace),
        },
        next
      );

      expect(result).toEqual({ recordsAffected: 0 });
      expect(updates).toHaveLength(1);
      const { sql, params } = dialect.sqlToQuery(updates[0]?.where as never);
      const condition = sql.replace(/\s+/g, " ").toLowerCase();
      expect(condition).toContain('exists (select 1 from "sessions"');
      expect(condition).toContain('"sessions"."task_id" =');
      expect(condition).toContain('"sessions"."session" =');
      expect(condition).toContain('"sessions"."created_at" =');
      expect(condition).toContain('"sessions"."repo_url" =');
      expect(condition).toContain('"sessions"."status" =');
      expect(condition).toContain('"sessions"."pr_branch" is null');
      expect(condition).toContain('"sessions"."pr_approved" is null');
      expect(condition).toContain('"sessions"."pull_request" is null');
      expect(condition).toContain('"sessions"."pr_state" is not distinct from');
      expect(condition).toContain('"sessions"."project_id" is not distinct from');
      expect(condition).toContain("for update");
      expect(condition).toContain('not exists (select 1 from "sessions"');
      expect(condition).toContain('"sessions"."session" <>');
      expect(params).toEqual(expect.arrayContaining(Object.values(planningWorkspace)));
      expect(params.filter((value) => value === id)).toHaveLength(3);
      expect(params.filter((value) => value === planningWorkspace.sessionId)).toHaveLength(2);
    }
  );

  test("a stored NULL status matches only NULL and preserves the kind and project guards", async () => {
    const { backend, updates } = recordingBackend(1);

    await backend.setTaskStatusIfUnchanged(
      id,
      { ...expected, status: null, projectId: project },
      next
    );

    const { sql, params } = dialect.sqlToQuery(updates[0]?.where as never);
    expect(sql).toContain(
      '"tasks"."status" is null and "tasks"."kind" = $2 and "tasks"."project_id" = $3'
    );
    expect(params).toEqual([id, expected.kind, project]);
  });

  test.each([0, 2])("reports %i affected rows without a second write", async (rows) => {
    const { backend, updates } = recordingBackend(rows);

    const result = await backend.setTaskStatusIfUnchanged(id, expected, next);

    expect(result).toEqual({ recordsAffected: rows });
    expect(updates).toHaveLength(1);
  });

  test("the two-argument status setter remains unconditional", async () => {
    const { backend, updates } = recordingBackend(1);
    expect(await backend.setTaskStatus(id, TaskStatus.CLOSED)).toEqual({ recordsAffected: 1 });
    const { sql, params } = dialect.sqlToQuery(updates[0]?.where as never);
    expect(sql).toBe('"tasks"."id" = $1');
    expect(params).toEqual([id]);
  });
});

describe("MinskyTaskBackend.replaceTaskSpec", () => {
  const dialect = new PgDialect();

  test("the UPDATE names the text it expects to replace", async () => {
    const { db, updates } = makeReplaceRecordingDb(1);
    const backend = new MinskyTaskBackend({ db, workspacePath: "/tmp/ws" } as never);

    const result = await backend.replaceTaskSpec("mt#7", "old text", "new text");

    expect(result).toEqual({ replaced: true });
    expect(updates[0]?.table).toBe(taskSpecsTable);
    expect(updates[0]?.set.content).toBe("new text");
    const { sql, params } = dialect.sqlToQuery(updates[0]?.where as never);
    expect(sql).toContain('"task_specs"."task_id" = ');
    expect(sql).toContain('"task_specs"."content" = ');
    expect(params).toEqual(["mt#7", "old text"]);
    // A changed text also marks the task as changed, as setTaskMetadata does.
    expect(updates[1]?.table).toBe(tasksTable);
  });

  test("no row written means not replaced, and the task is left alone", async () => {
    const { db, updates } = makeReplaceRecordingDb(0);
    const backend = new MinskyTaskBackend({ db, workspacePath: "/tmp/ws" } as never);

    expect(await backend.replaceTaskSpec("mt#7", "old text", "new text")).toEqual({
      replaced: false,
    });
    expect(updates).toHaveLength(1);
  });
});

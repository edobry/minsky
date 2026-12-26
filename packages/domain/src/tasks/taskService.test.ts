/**
 * Tests for createConfiguredTaskService's "mt" backend registration
 * silent-degrade fix (mt#2949).
 *
 * Root cause (2026-07-19 outage forensics): when the injected
 * persistenceProvider's `getDatabaseConnection()` throws (the Unconfigured
 * placeholder DI substitutes when Postgres initialization fails), the catch
 * block always logged at `log.warn` and silently skipped registering the
 * "mt" backend — the SAME log severity whether persistence was deliberately
 * unconfigured (local/dev, expected) or configured-but-unreachable
 * (deployed, a genuine outage). The failure only surfaced much later,
 * confusingly, as "No backends registered" once something tried to use the
 * task service.
 *
 * mt#3628: the severity split itself is `classifyBackendUnavailableSeverity`,
 * a pure function tested below by return value. `createConfiguredTaskService`
 * gets one wiring test verifying the shell routes through the decision via
 * its injected `logSink` (constructor option), never `spyOn(log)`.
 */

import { describe, test, expect } from "bun:test";
import { createConfiguredTaskService, classifyBackendUnavailableSeverity } from "./taskService";
import { UnconfiguredPersistenceProvider } from "../persistence/unconfigured-provider";
import { FakeTaskService } from "./fake-task-service";
import { TaskServiceImpl } from "./multi-backend-service";
import { TaskStatus } from "./taskConstants";
import type { Task, TaskBackend, TaskStatusSnapshot } from "./types";

describe("conditional status changes", () => {
  const id = "mt#19";
  const projectId = "67edf17c-eb39-4fd1-8a4e-1b9f0dbdacb8";
  const expected = {
    status: TaskStatus.READY,
    kind: "implementation",
    projectId: null,
  } satisfies TaskStatusSnapshot;
  const next = TaskStatus.IN_PROGRESS;

  function fixture(changes: Partial<Task> = {}) {
    const task = { id, title: "Plan", status: TaskStatus.READY, ...changes };
    const backend: TaskBackend = Object.assign(new FakeTaskService({ initialTasks: [task] }), {
      name: "minsky",
      prefix: "mt",
      getCapabilities: () => ({}),
    });
    const service = new TaskServiceImpl({ workspacePath: backend.getWorkspacePath() });
    service.registerBackend(backend);
    const advance = () => service.setTaskStatusIfUnchanged(id, expected, next);
    return { service, backend, advance };
  }

  test("includes unknown and boundary timestamps but excludes older tasks", async () => {
    const updatedSince = new Date(Date.UTC(2026, 11, 11));
    const old = fixture({ updatedAt: new Date(updatedSince.getTime() - 1) });
    expect(await old.service.listTasks({ updatedSince })).toEqual([]);
    for (const { service } of [fixture(), fixture({ updatedAt: updatedSince })]) {
      expect((await service.listTasks({ updatedSince })).map((task) => task.id)).toEqual([id]);
    }
  });

  test("forwards exact title filters to the registered backend", async () => {
    const { service } = fixture();
    expect(await service.listTasks({ exactTitles: ["Plan extra"] })).toEqual([]);
    expect((await service.listTasks({ exactTitles: ["PLAN"] })).map((task) => task.id)).toEqual([
      id,
    ]);
    expect(await service.listTasks({ exactTitles: [] })).toEqual([]);
  });

  test("the task prefix wins when another backend is the default", async () => {
    const { backend, service, advance } = fixture();
    const other = fixture().backend;
    other.name = "secondary";
    other.prefix = "other";
    service.registerBackend(other);
    service.setDefaultBackend(other.name);

    expect(await advance()).toEqual({ recordsAffected: 1 });
    expect(await backend.getTaskStatus(id)).toBe(next);
    expect(await other.getTaskStatus(id)).toBe(expected.status);
  });

  test("a stored NULL status survives routing despite the ordinary TODO display value", async () => {
    const { service, backend } = fixture({ status: TaskStatus.TODO });
    const stored = { ...expected, status: null };
    const read = async (taskId: string) => (taskId === id ? stored : null);
    Object.assign(backend, { getTaskStatusSnapshot: read });

    expect(await service.getTaskStatus(id)).toBe(TaskStatus.TODO);
    expect(await service.getTaskStatusSnapshot(id)).toEqual(stored);
    expect(await service.getTaskStatusSnapshot("mt#20")).toBeNull();
    expect(await service.setTaskStatusIfUnchanged(id, stored, next)).toEqual({
      recordsAffected: 0,
    });
    expect(await service.getTaskStatus(id)).toBe(TaskStatus.TODO);
  });

  test("only one of two callers that observed READY can advance the task", async () => {
    const { service, advance } = fixture();
    const read = () => service.getTaskStatus(id);
    expect(await Promise.all([read(), read()])).toEqual([expected.status, expected.status]);

    const outcomes = await Promise.all([advance(), advance()]);

    expect(outcomes.map((outcome) => outcome.recordsAffected).sort()).toEqual([0, 1]);
    expect(await read()).toBe(next);
  });

  test.each([TaskStatus.DONE, TaskStatus.CLOSED, TaskStatus.BLOCKED])(
    "does not overwrite a competing %s transition",
    async (winner) => {
      const { service, advance } = fixture();
      expect(await service.getTaskStatus(id)).toBe(expected.status);
      expect(await service.setTaskStatus(id, winner)).toEqual({ recordsAffected: 1 });

      expect(await advance()).toEqual({ recordsAffected: 0 });
      expect(await service.getTaskStatus(id)).toBe(winner);
    }
  );

  test("a missing task is a lost update, without creating a replacement", async () => {
    const { service, advance } = fixture();
    await service.deleteTask(id);

    expect(await advance()).toEqual({ recordsAffected: 0 });
    expect(await service.getTask(id)).toBeNull();
  });

  test("matching status alone cannot advance a different kind or a newly scoped task", async () => {
    const changedKind = fixture({ kind: "work-package" });
    const moved = fixture({ projectId });

    expect(await changedKind.advance()).toEqual({ recordsAffected: 0 });
    expect(await moved.advance()).toEqual({ recordsAffected: 0 });
    expect(await changedKind.service.getTaskStatus(id)).toBe(expected.status);
    expect(await moved.service.getTaskStatus(id)).toBe(expected.status);
  });

  test("a project must match exactly, including a row without a project", async () => {
    const scoped = { ...expected, projectId };
    const unscoped = fixture();
    const other = fixture({ projectId: "f95df2bd-f68a-4907-844f-0c6ec8489702" });
    const matching = fixture({ projectId });
    const advance = (service: TaskServiceImpl) =>
      service.setTaskStatusIfUnchanged(id, scoped, next);

    expect(await advance(unscoped.service)).toEqual({ recordsAffected: 0 });
    expect(await advance(other.service)).toEqual({ recordsAffected: 0 });
    expect(await advance(matching.service)).toEqual({ recordsAffected: 1 });
    expect(await matching.service.getTaskStatus(id)).toBe(next);
  });

  test("a backend without conditional writes cannot fall back to its ordinary setter", async () => {
    const { service, backend, advance } = fixture();
    Object.assign(backend, { setTaskStatusIfUnchanged: undefined });

    await expect(advance()).rejects.toThrow(/does not support conditional status/i);
    expect(await service.getTaskStatus(id)).toBe(expected.status);
  });

  test.each(["unknown#19", "19"])("does not route %s to the default backend", async (badId) => {
    const { service, backend } = fixture({ id: badId });

    await expect(service.setTaskStatusIfUnchanged(badId, expected, next)).rejects.toThrow(
      /backend not found/i
    );
    expect(await backend.getTaskStatus(badId)).toBe(expected.status);
  });

  test("a conditional write failure propagates without falling back to a plain write", async () => {
    const { service, backend, advance } = fixture();
    backend.setTaskStatusIfUnchanged = async () => {
      throw new Error("conditional write unavailable");
    };

    await expect(advance()).rejects.toThrow("conditional write unavailable");
    expect(await service.getTaskStatus(id)).toBe(expected.status);
  });
});

describe("classifyBackendUnavailableSeverity (pure core, mt#3628 / mt#2949)", () => {
  test("configured-but-unavailable classifies as error", () => {
    expect(classifyBackendUnavailableSeverity(true)).toBe("error");
  });

  test("deliberately unconfigured classifies as warn", () => {
    expect(classifyBackendUnavailableSeverity(false)).toBe("warn");
  });
});

describe("createConfiguredTaskService — mt backend silent-degrade fix (mt#2949)", () => {
  test("wiring: severity routes to the matching logSink method, not spyOn(log) (mt#3628)", async () => {
    const errorCalls: string[] = [];
    const warnCalls: string[] = [];
    const logSink = {
      error: (message: string) => errorCalls.push(message),
      warn: (message: string) => warnCalls.push(message),
    };

    // configured-but-unavailable -> error, not warn.
    await createConfiguredTaskService({
      workspacePath: "/tmp/mt2949-test-workspace",
      persistenceProvider: new UnconfiguredPersistenceProvider(
        "connect ECONNREFUSED — Postgres unreachable",
        true
      ),
      logSink,
    });
    expect(errorCalls.some((msg) => msg.includes("Minsky task backend unavailable"))).toBe(true);
    // The pre-existing "Minsky backend database connection failed" warn must
    // NOT also fire for this case — it's the deliberately-unconfigured path.
    expect(warnCalls.some((msg) => msg.includes("Minsky backend database connection failed"))).toBe(
      false
    );

    // deliberately unconfigured -> warn, not error — no regression for local/dev.
    errorCalls.length = 0;
    warnCalls.length = 0;
    await createConfiguredTaskService({
      workspacePath: "/tmp/mt2949-test-workspace",
      persistenceProvider: new UnconfiguredPersistenceProvider(
        "no Postgres connection configured",
        false
      ),
      logSink,
    });
    expect(warnCalls.some((msg) => msg.includes("Minsky backend database connection failed"))).toBe(
      true
    );
    expect(errorCalls.some((msg) => msg.includes("Minsky task backend unavailable"))).toBe(false);
  });
});

/**
 * mt#3636 — the same failure, one layer further out.
 *
 * mt#2949 (above) made the boot failure LOUD in the log. It stayed invisible at
 * the tool surface anyway, because the log goes to stderr and an MCP client
 * only sees the tool result — which was `{tasks: [], total: 0}`. These tests
 * exercise the REAL factory (not a hand-built `TaskServiceImpl`) so they cover
 * the production wiring: the reason recorded in the catch block must reach the
 * zero-backend guard's message.
 */
describe("createConfiguredTaskService — degraded reads fail closed (mt#3636)", () => {
  /** The verbatim boot failure from the 2026-08-03 incident. */
  const BOOT_FAILURE = "getaddrinfo ENOTFOUND";
  const WORKSPACE = "/tmp/mt3636-test-workspace";

  // No log spies: these assert on the THROWN error, which is the observable
  // this task is about. The boot log is separately covered by the pure-core
  // `classifyBackendUnavailableSeverity` tests above (mt#3628) — the whole
  // point of mt#3636 being that the log alone never reached the caller.

  test("configured-but-unavailable: listTasks RAISES and carries the boot reason end-to-end", async () => {
    const service = await createConfiguredTaskService({
      workspacePath: WORKSPACE,
      persistenceProvider: new UnconfiguredPersistenceProvider(BOOT_FAILURE, true),
    });

    const error = await service.listTasks().then(
      (): never => {
        throw new Error("expected listTasks to reject, but it resolved");
      },
      (e: unknown) => e as Error
    );

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("TaskBackendUnavailableError");
    // The verbatim reason from the persistence provider survives the hop from
    // the catch block through setBackendUnavailable into the guard's message.
    expect(error.message).toContain(BOOT_FAILURE);
    expect(error.message).toContain("postgres");
  });

  test("configured-but-unavailable: a task that EXISTS is not reported as not-found", async () => {
    const service = await createConfiguredTaskService({
      workspacePath: WORKSPACE,
      persistenceProvider: new UnconfiguredPersistenceProvider(BOOT_FAILURE, true),
    });

    // The incident: `tasks_status_get mt#3524` answered "not found or has no
    // status" for a real task. Returning undefined here is the defect.
    await expect(service.getTaskStatus("mt#3524")).rejects.toThrow(/Task backend unavailable/);
  });

  test("deliberately unconfigured: still raises, with configure-Postgres guidance", async () => {
    const service = await createConfiguredTaskService({
      workspacePath: WORKSPACE,
      persistenceProvider: new UnconfiguredPersistenceProvider(
        "no Postgres connection configured",
        false
      ),
    });

    const error = await service.listTasks().then(
      (): never => {
        throw new Error("expected listTasks to reject, but it resolved");
      },
      (e: unknown) => e as Error
    );

    expect(error.message).toContain("persistence is not configured");
    expect(error.message).not.toContain("failed to initialize at boot");
  });
});

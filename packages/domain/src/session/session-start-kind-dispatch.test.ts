/**
 * Regression test: session_start kind-aware status guard (mt#1870)
 *
 * mt#1812 added the `kind` field but session_start's PLANNING/READY guards
 * were kind-blind. The implementation-kind path requires READY (via the
 * PLANNING→READY planning gate). The umbrella-kind workflow has no READY
 * state — PLANNING→IN-PROGRESS is the direct transition. Without kind
 * dispatch, every umbrella task in PLANNING hit the "Set status to READY"
 * error with no way forward.
 *
 * These tests verify:
 *   1. implementation-kind in PLANNING: rejected with the READY-gate message.
 *   2. implementation-kind in READY: succeeds, transitions to IN-PROGRESS.
 *   3. umbrella-kind in PLANNING: succeeds, transitions to IN-PROGRESS.
 *   4. umbrella-kind in TODO: still rejected (must go through PLANNING).
 */

import { describe, it, expect, mock } from "bun:test";
import { startSessionImpl, type StartSessionDependencies } from "./start-session-operations";
import type { SessionStartParameters } from "../schemas";
import type { SessionRecord } from "./types";
import { FakeSessionProvider } from "./fake-session-provider";
import { FakeGitService } from "../git/fake-git-service";
import { FakeTaskService } from "../tasks/fake-task-service";
import { TaskStatus } from "../tasks/taskConstants";
import { FakeWorkspaceUtils } from "../workspace/fake-workspace-utils";

const vi = { fn: mock };

function createDeps(opts: { kind: string; initialStatus: string }): StartSessionDependencies & {
  setStatusSpy: ReturnType<typeof mock>;
} {
  const sessionDB = new FakeSessionProvider();
  sessionDB.addSession = vi.fn(async (_record: SessionRecord) => {});

  const gitService = new FakeGitService();
  gitService.clone = vi.fn(async () => ({ workdir: "/tmp/work", session: "test-uuid-session" }));
  gitService.branchWithoutSession = vi.fn(async () => ({
    workdir: "/tmp/work",
    branch: "task/mt-9999",
  }));

  const setStatusSpy = vi.fn(async () => ({ recordsAffected: 1 }));
  const taskService = new FakeTaskService();
  taskService.getTask = vi.fn(async () => ({
    id: "mt#9999",
    title: "Test task",
    kind: opts.kind,
  })) as any;
  taskService.getTaskStatus = vi.fn(async () => opts.initialStatus);
  taskService.setTaskStatus = setStatusSpy;
  taskService.getTaskSpecContent = vi.fn(async () => null) as any;

  const workspaceUtils = new FakeWorkspaceUtils();
  const getRepositoryBackend = vi.fn(async () => ({
    repoUrl: "https://github.com/owner/repo.git",
    backendType: "github" as const,
  }));

  return {
    sessionDB,
    gitService,
    taskService,
    workspaceUtils,
    getRepositoryBackend,
    setStatusSpy,
  } as unknown as StartSessionDependencies & { setStatusSpy: ReturnType<typeof mock> };
}

const PRINCIPAL_DRIVEN_INTENT = "principal-driven";

describe("startSessionImpl kind-aware status gate (mt#1870)", () => {
  it("rejects implementation-kind task in PLANNING with the READY-gate error", async () => {
    const deps = createDeps({ kind: "implementation", initialStatus: "PLANNING" });
    const params = { task: "mt#9999" } as unknown as SessionStartParameters;
    await expect(startSessionImpl(params, deps)).rejects.toThrow(
      /READY when investigation is done/
    );
  });

  it("accepts implementation-kind task in READY and transitions to IN-PROGRESS", async () => {
    const deps = createDeps({ kind: "implementation", initialStatus: "READY" });
    const params = { task: "mt#9999" } as unknown as SessionStartParameters;
    await startSessionImpl(params, deps);
    // Last call should be setTaskStatus to IN-PROGRESS
    const calls = deps.setStatusSpy.mock.calls as unknown[][];
    const lastCall = calls[calls.length - 1];
    expect(lastCall?.[1]).toBe("IN-PROGRESS");
  });

  it("accepts umbrella-kind task in PLANNING and transitions to IN-PROGRESS", async () => {
    const deps = createDeps({ kind: "umbrella", initialStatus: "PLANNING" });
    const params = { task: "mt#9999" } as unknown as SessionStartParameters;
    await startSessionImpl(params, deps);
    const calls = deps.setStatusSpy.mock.calls as unknown[][];
    const lastCall = calls[calls.length - 1];
    expect(lastCall?.[1]).toBe("IN-PROGRESS");
  });

  it("rejects umbrella-kind task in TODO (must go through PLANNING first)", async () => {
    const deps = createDeps({ kind: "umbrella", initialStatus: "TODO" });
    const params = { task: "mt#9999" } as unknown as SessionStartParameters;
    await expect(startSessionImpl(params, deps)).rejects.toThrow(/PLANNING/);
  });

  it("refuses state-ops-kind tasks regardless of status — no-session flow (mt#455)", async () => {
    const deps = createDeps({ kind: "state-ops", initialStatus: "READY" });
    const params = { task: "mt#9999" } as unknown as SessionStartParameters;
    await expect(startSessionImpl(params, deps)).rejects.toThrow(/without a session/);
  });

  it("refuses work-package-kind tasks — claim the bundle, session per member task (ADR-046)", async () => {
    const deps = createDeps({ kind: "work-package", initialStatus: "READY" });
    const params = { task: "mt#9999" } as unknown as SessionStartParameters;
    await expect(startSessionImpl(params, deps)).rejects.toThrow(/claimable bundle/);
  });

  it("defaults to implementation behavior when task has no kind field (back-compat)", async () => {
    // Task object returned without a kind property
    const sessionDB = new FakeSessionProvider();
    sessionDB.addSession = vi.fn(async (_record: SessionRecord) => {});
    const gitService = new FakeGitService();
    gitService.clone = vi.fn(async () => ({ workdir: "/tmp/work", session: "test-uuid-session" }));
    gitService.branchWithoutSession = vi.fn(async () => ({
      workdir: "/tmp/work",
      branch: "task/mt-9999",
    }));

    const taskService = new FakeTaskService();
    taskService.getTask = vi.fn(async () => ({ id: "mt#9999", title: "No-kind task" })) as any;
    taskService.getTaskStatus = vi.fn(async () => "PLANNING");
    taskService.setTaskStatus = vi.fn(async () => ({ recordsAffected: 1 }));
    taskService.getTaskSpecContent = vi.fn(async () => null) as any;
    const workspaceUtils = new FakeWorkspaceUtils();
    const getRepositoryBackend = vi.fn(async () => ({
      repoUrl: "https://github.com/owner/repo.git",
      backendType: "github" as const,
    }));

    const deps = {
      sessionDB,
      gitService,
      taskService,
      workspaceUtils,
      getRepositoryBackend,
    } as unknown as StartSessionDependencies;

    const params = { task: "mt#9999" } as unknown as SessionStartParameters;
    // No kind → default to implementation behavior → PLANNING rejected with READY-gate error
    await expect(startSessionImpl(params, deps)).rejects.toThrow(
      /READY when investigation is done/
    );
  });
});

describe("principal-driven launch intent (mt#2986)", () => {
  it("accepts a TODO implementation task and walks it to PLANNING (not IN-PROGRESS)", async () => {
    const deps = createDeps({ kind: "implementation", initialStatus: "TODO" });
    const params = {
      task: "mt#9999",
      launchIntent: PRINCIPAL_DRIVEN_INTENT,
    } as unknown as SessionStartParameters;
    await startSessionImpl(params, deps);
    const calls = deps.setStatusSpy.mock.calls as unknown[][];
    expect(calls.length).toBe(1);
    expect(calls[0]?.[1]).toBe("PLANNING");
  });

  it("keeps the READY → IN-PROGRESS walk for principal-driven launches", async () => {
    const deps = createDeps({ kind: "implementation", initialStatus: "READY" });
    const params = {
      task: "mt#9999",
      launchIntent: PRINCIPAL_DRIVEN_INTENT,
    } as unknown as SessionStartParameters;
    await startSessionImpl(params, deps);
    const calls = deps.setStatusSpy.mock.calls as unknown[][];
    const lastCall = calls[calls.length - 1];
    expect(lastCall?.[1]).toBe("IN-PROGRESS");
  });

  it("autonomous launches on TODO are still rejected (gate unchanged)", async () => {
    const deps = createDeps({ kind: "implementation", initialStatus: "TODO" });
    const params = { task: "mt#9999" } as unknown as SessionStartParameters;
    await expect(startSessionImpl(params, deps)).rejects.toThrow(/READY/);
  });
});

describe("task start with verified conversation ownership", () => {
  const TASK_ID = "mt#9999";
  const PROJECT_ID = "01920c42-f991-7abe-bbe2-a8f6f349cb27";
  const CONVERSATION = "01920c42-f991-7abe-bbe2-a8f6f349cb29";
  const owner = { agentId: `com.openai.codex:conv:${CONVERSATION}`, projectId: PROJECT_ID };
  const rival = { ...owner, agentId: `com.anthropic.claude-code:conv:${CONVERSATION}` };
  const { TODO, PLANNING, READY, IN_PROGRESS, BLOCKED } = TaskStatus;

  function ownedFixture(status: TaskStatus, kind = "implementation") {
    let actor: typeof owner | null = owner;
    let duringClone = async () => {};
    const removedPaths: string[] = [];
    const tasks = new FakeTaskService({
      initialTasks: [{ id: TASK_ID, title: "Owned task", status, kind, projectId: PROJECT_ID }],
      ownership: { source: async () => actor },
    });
    const sessionDB = new FakeSessionProvider();
    const gitService = new FakeGitService();
    const clone = mock(async () => {
      await duringClone();
      return { workdir: "/tmp/work", session: "test-uuid-session" };
    });
    gitService.clone = clone;
    const deps = {
      sessionDB,
      gitService,
      taskService: tasks,
      workspaceUtils: new FakeWorkspaceUtils(),
      getRepositoryBackend: async () => ({
        repoUrl: "https://github.com/owner/repo.git",
        backendType: "github",
      }),
      fs: {
        exists: () => false,
        rm: async (path: string) => {
          removedPaths.push(path);
        },
      },
    } as unknown as StartSessionDependencies;

    return {
      tasks,
      sessionDB,
      clone,
      removedPaths,
      start: (extra: Record<string, unknown> = {}) =>
        startSessionImpl(
          { task: TASK_ID, quiet: true, ...extra } as unknown as SessionStartParameters,
          deps
        ),
      setActor: (next: typeof actor) => {
        actor = next;
      },
      onClone: (action: () => Promise<void>) => {
        duringClone = action;
      },
    };
  }

  async function expectWorkspaceKept(fixture: ReturnType<typeof ownedFixture>) {
    expect(await fixture.sessionDB.listSessions({ taskId: TASK_ID })).toHaveLength(1);
    expect(fixture.removedPaths).toEqual([]);
  }

  it.each([
    ["implementation", READY],
    ["umbrella", PLANNING],
  ] as const)("claims a startable %s task", async (kind, status) => {
    const { tasks, start } = ownedFixture(status, kind);

    await start();

    expect(await tasks.getTask(TASK_ID)).toMatchObject({
      status: IN_PROGRESS,
      ownerAddress: { harness: "codex", agentSessionId: CONVERSATION },
    });
  });

  it("rejects an unverified conversation and keeps the workspace", async () => {
    const fixture = ownedFixture(READY);
    fixture.setActor(null);

    const failure = fixture.start({ agentId: owner.agentId, ownerConversationId: "guessed" });

    await expect(failure).rejects.toMatchObject({
      name: "TaskOwnershipError",
      reason: "unverified-conversation",
    });
    expect(await fixture.tasks.getTaskStatus(TASK_ID)).toBe(READY);
    await expectWorkspaceKept(fixture);
  });

  it("accepts the owner repeating a start on a task already in progress", async () => {
    const { tasks, start } = ownedFixture(READY);
    await tasks.setTaskStatus(TASK_ID, IN_PROGRESS);
    const claimed = await tasks.getTask(TASK_ID);

    expect(await start()).toMatchObject({ taskId: TASK_ID });

    expect(await tasks.getTask(TASK_ID)).toEqual(claimed);
  });

  it("asks the service about an in-progress task and rejects another conversation", async () => {
    const { tasks, start, setActor } = ownedFixture(READY);
    await tasks.setTaskStatus(TASK_ID, IN_PROGRESS);
    const claimed = await tasks.getTask(TASK_ID);
    setActor(rival);

    await expect(start()).rejects.toMatchObject({ reason: "owned-by-another-conversation" });

    expect(await tasks.getTask(TASK_ID)).toEqual(claimed);
  });

  it("does not adopt in-progress work without a recorded owner", async () => {
    const { start } = ownedFixture(IN_PROGRESS);

    await expect(start()).rejects.toMatchObject({ reason: "owner-unknown" });
  });

  it("succeeds when the same conversation claimed the task during the clone", async () => {
    const { tasks, start, onClone } = ownedFixture(READY);
    onClone(async () => {
      await tasks.setTaskStatus(TASK_ID, IN_PROGRESS);
    });

    expect(await start()).toMatchObject({ taskId: TASK_ID });
  });

  it("rejects when another conversation claimed the task during the clone", async () => {
    const fixture = ownedFixture(READY);
    const { tasks, start, setActor, onClone } = fixture;
    onClone(async () => {
      setActor(rival);
      await tasks.setTaskStatus(TASK_ID, IN_PROGRESS);
      setActor(owner);
    });

    await expect(start()).rejects.toMatchObject({ reason: "owned-by-another-conversation" });

    await expectWorkspaceKept(fixture);
  });

  it.each([PLANNING, BLOCKED])(
    "rejects a task that moved to %s during the clone",
    async (status) => {
      const fixture = ownedFixture(READY);
      const { tasks, start, onClone } = fixture;
      onClone(async () => {
        await tasks.setTaskStatus(TASK_ID, status);
      });

      await expect(start()).rejects.toMatchObject({
        name: "StatusWriteDidNotPersistError",
        fromStatus: READY,
        toStatus: IN_PROGRESS,
      });

      expect(await tasks.getTaskStatus(TASK_ID)).toBe(status);
      await expectWorkspaceKept(fixture);
    }
  );

  it("writes against the state, kind and project it checked before the clone", async () => {
    const { tasks, start, onClone } = ownedFixture(READY);
    const write = mock(async () => ({ recordsAffected: 0 }));
    tasks.setTaskStatusIfUnchanged = write;
    onClone(async () => {
      tasks.getTaskStatusSnapshot = async () => ({
        status: PLANNING,
        kind: "umbrella",
        projectId: "another-project",
      });
    });

    await expect(start()).rejects.toMatchObject({ name: "StatusWriteDidNotPersistError" });

    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(
      TASK_ID,
      { status: READY, kind: "implementation", projectId: PROJECT_ID },
      IN_PROGRESS
    );
  });

  it("applies the kind restriction to the kind in the checked snapshot", async () => {
    const { tasks, start, clone } = ownedFixture(READY);
    tasks.getTaskStatusSnapshot = async () => ({
      status: READY,
      kind: "state-ops",
      projectId: PROJECT_ID,
    });

    await expect(start()).rejects.toThrow(/without a session/);

    expect(clone).not.toHaveBeenCalled();
  });

  it.each(["getTaskStatusSnapshot", "setTaskStatusIfUnchanged"])(
    "refuses before the clone when the service lacks %s",
    async (method) => {
      const { tasks, start, clone } = ownedFixture(READY);
      Object.assign(tasks, { [method]: undefined });

      await expect(start()).rejects.toMatchObject({ reason: "unsupported-backend" });

      expect(clone).not.toHaveBeenCalled();
      expect(await tasks.getTaskStatus(TASK_ID)).toBe(READY);
    }
  );

  it("refuses before the clone when the checked task is gone", async () => {
    const { tasks, start, clone } = ownedFixture(READY);
    tasks.getTaskStatusSnapshot = async () => null;

    await expect(start()).rejects.toThrow(/not found/);

    expect(clone).not.toHaveBeenCalled();
  });

  it("checks ownership when the caller names the session id", async () => {
    const { start, setActor } = ownedFixture(READY);
    setActor(null);

    await expect(start({ sessionId: "named-session" })).rejects.toMatchObject({
      reason: "unverified-conversation",
    });
  });

  it("keeps the autonomous planning gate", async () => {
    const { start, clone } = ownedFixture(PLANNING);

    await expect(start()).rejects.toThrow(/READY when investigation is done/);

    expect(clone).not.toHaveBeenCalled();
  });

  it.each([TODO, PLANNING])(
    "leaves a principal-driven %s task in planning without an owner",
    async (status) => {
      const { tasks, start, setActor } = ownedFixture(status);
      setActor(null);

      await start({ launchIntent: PRINCIPAL_DRIVEN_INTENT });

      expect(await tasks.getTask(TASK_ID)).toMatchObject({
        status: PLANNING,
        ownerConversationId: null,
      });
    }
  );

  it("does not start a planning-only launch whose task became READY during the clone", async () => {
    const { tasks, start, onClone } = ownedFixture(PLANNING);
    onClone(async () => {
      await tasks.setTaskStatus(TASK_ID, READY);
    });

    await start({ launchIntent: PRINCIPAL_DRIVEN_INTENT });

    expect(await tasks.getTaskStatus(TASK_ID)).toBe(READY);
  });

  it("does not check or change the task for a checkout without a status update", async () => {
    const { tasks, start, setActor } = ownedFixture(READY);
    setActor(null);

    expect(await start({ noStatusUpdate: true })).toMatchObject({ taskId: TASK_ID });

    expect(await tasks.getTaskStatus(TASK_ID)).toBe(READY);
  });

  it("still returns the workspace after a failed status write when ownership is off", async () => {
    const deps = createDeps({ kind: "implementation", initialStatus: READY });
    deps.taskService.setTaskStatus = async () => {
      throw new Error("status store unavailable");
    };

    const params = { task: TASK_ID } as unknown as SessionStartParameters;

    expect(await startSessionImpl(params, deps)).toMatchObject({ taskId: TASK_ID });
  });
});

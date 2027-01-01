/**
 * Evidence-gate tests for tasks_dispatch (mt#2488).
 *
 * Verifies the tool-boundary evidence gate: a dispatch whose premise is not well-formed
 * is BLOCKED before any side effect; a dispatch with a well-formed premise passes the
 * gate. The deps are throwing stubs — on an env without native subagent support the gate
 * passes straight to the harness check (no dep touched); on an env WITH support it reaches
 * a stub. Either way the assertion is that the failure (if any) is NOT an evidence-gate
 * error, i.e. the gate let it through.
 *
 * This is environment-AGNOSTIC by construction (NOT environment-sensitive): the assertions
 * hold regardless of what `hasNativeSubagentSupport()` returns in this env. `mock.module`
 * is deliberately avoided — bun runs test files in one shared process, so a module mock of
 * harness-detection could leak into sibling test files that rely on the real implementation.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { createTasksDispatchCommand, getTrackerForDispatch } from "./dispatch-command";
import { clock, pass } from "@minsky/shared/test-support/fake-clock";
import { FakeGitService } from "@minsky/domain/git/fake-git-service";
import { RepositoryBackendType } from "@minsky/domain/repository";
import { SessionStartParametersSchema } from "@minsky/domain/schemas/session-schemas";
import type { FallbackFiles } from "@minsky/domain/session/clove/fallback";
import { startSessionImpl } from "@minsky/domain/session/start-session-operations";
import { FakeWorkspaceUtils } from "@minsky/domain/workspace/fake-workspace-utils";
import { verifyWorkerSetup } from "../session/local-clove";
import { CloveStartError } from "@minsky/domain/session/clove/workspace";
import { ValidationError } from "@minsky/domain/errors";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import type { SubagentDispatchTracker } from "../../../../mcp/subagent-dispatch-tracker";
import { createPartialMock } from "../../../../utils/test-utils/mocking";
import { captureWorkspaceEvents } from "../../../../utils/test-utils/workspace-events.ts";
import { peerActivityFor, peerSourcesFrom } from "./peer-activity";
import { FakePersistenceProvider } from "@minsky/domain/persistence/fake-persistence-provider";
import { SessionStatus } from "@minsky/domain/session/types";
import type { SessionRecord } from "@minsky/domain/session/types";
import { TASK_STATUS } from "@minsky/domain/tasks/taskConstants";
import { sessionStartBlockedReason } from "@minsky/domain/session/session-startability";
import type { DispatchSessionStarter } from "./dispatch-session-start";
import {
  EMBEDDED_SKILLS_HEADER,
  RECOMMENDED_SKILLS_HEADER,
} from "@minsky/domain/session/prompt-generation";

const throwingDep = () => {
  throw new Error("dispatch dependency should not be reached in this test");
};

function makeCommand() {
  return createTasksDispatchCommand(
    throwingDep as never,
    throwingDep as never,
    throwingDep as never,
    throwingDep as never
  );
}

const CLAUDE_CALLER = "com.anthropic.claude-code:conv:2f1c3b1a-9d6f-4e1b-8a0c-5b7d9e2f4a61";

const validPremise = {
  premiseClaim: "cold-start-migrate is red because of this PR's new init slug-stamping",
  premiseFalsifier: "check whether the same check is red on main and other open branches",
  premiseEvidence: "forge_check_runs_list <main-sha> shows it red on main too — not this PR",
};

const EVIDENCE_ERROR = /evidence argument|not well-formed/;

describe("tasks_dispatch evidence gate (mt#2488)", () => {
  test("blocks a dispatch with an absent premise", async () => {
    const cmd = makeCommand();
    await expect(
      cmd.execute({ title: "t", instructions: "i", type: "implementation" } as never)
    ).rejects.toThrow(ValidationError);
  });

  test("blocks a dispatch whose premise fields are empty", async () => {
    const cmd = makeCommand();
    await expect(
      cmd.execute({
        title: "t",
        instructions: "i",
        type: "implementation",
        premiseClaim: "",
        premiseFalsifier: "",
        premiseEvidence: "",
      } as never)
    ).rejects.toThrow(EVIDENCE_ERROR);
  });

  test("blocks a dispatch whose premise is below the substance floor", async () => {
    const cmd = makeCommand();
    await expect(
      cmd.execute({
        title: "t",
        instructions: "i",
        type: "implementation",
        premiseClaim: "ok",
        premiseFalsifier: "ok",
        premiseEvidence: "ok",
      } as never)
    ).rejects.toThrow(EVIDENCE_ERROR);
  });

  test("a well-formed premise passes the evidence gate", async () => {
    const cmd = makeCommand();
    let caught: unknown;
    let result: unknown;
    try {
      result = await cmd.execute({
        title: "t",
        instructions: "i",
        type: "implementation",
        ...validPremise,
      } as never);
    } catch (err) {
      caught = err;
    }
    // The gate let it through: any failure past it is a harness/dep concern, NOT an
    // evidence-gate ValidationError.
    if (caught !== undefined) {
      expect((caught as Error).message).not.toMatch(EVIDENCE_ERROR);
    } else {
      expect(result).toBeDefined();
    }
  });
});

/**
 * Mode-selection tests for the existing-taskId dispatch mode (mt#2657).
 *
 * `validateDispatchMode` runs right after the evidence gate and before the harness check, so —
 * like the evidence gate tests above — these assertions are deterministic regardless of what
 * `hasNativeSubagentSupport()` returns in this environment.
 */
const MODE_ERROR =
  /requires either `taskId`|are mutually exclusive|only applies to new-task creation/;

describe("tasks_dispatch mode selection (mt#2657)", () => {
  test("blocks when neither taskId nor title is provided", async () => {
    const cmd = makeCommand();
    await expect(
      cmd.execute({
        instructions: "i",
        type: "implementation",
        ...validPremise,
      } as never)
    ).rejects.toThrow(MODE_ERROR);
  });

  // R1 review fix (PR #1837 review 4651483333): both taskId and title were previously
  // accepted together — taskId silently won, ignoring title. Now rejected outright.
  test("blocks when both taskId and title are provided", async () => {
    const cmd = makeCommand();
    await expect(
      cmd.execute({
        taskId: "mt#2657",
        title: "t",
        instructions: "i",
        type: "implementation",
        ...validPremise,
      } as never)
    ).rejects.toThrow(/mutually exclusive/);
  });

  test("blocks when both taskId and parentTaskId are provided", async () => {
    const cmd = makeCommand();
    await expect(
      cmd.execute({
        taskId: "mt#2657",
        parentTaskId: "mt#1",
        instructions: "i",
        type: "implementation",
        ...validPremise,
      } as never)
    ).rejects.toThrow(MODE_ERROR);
  });

  // R1 review fix (PR #1837 review 4651474893): description was previously silently
  // ignored in existing-task mode, risking operator confusion. Now rejected outright.
  test("blocks when both taskId and description are provided", async () => {
    const cmd = makeCommand();
    await expect(
      cmd.execute({
        taskId: "mt#2657",
        description: "spec content",
        instructions: "i",
        type: "implementation",
        ...validPremise,
      } as never)
    ).rejects.toThrow(/only applies to new-task creation/);
  });

  test("title-only (no taskId) passes mode selection unaffected (backward compat)", async () => {
    const cmd = makeCommand();
    let caught: unknown;
    let result: unknown;
    try {
      result = await cmd.execute({
        title: "t",
        instructions: "i",
        type: "implementation",
        ...validPremise,
      } as never);
    } catch (err) {
      caught = err;
    }
    if (caught !== undefined) {
      expect((caught as Error).message).not.toMatch(MODE_ERROR);
    } else {
      expect(result).toBeDefined();
    }
  });

  test("taskId-only (existing-task mode) passes mode selection", async () => {
    const cmd = makeCommand();
    let caught: unknown;
    let result: unknown;
    try {
      result = await cmd.execute({
        taskId: "mt#2657",
        instructions: "i",
        type: "implementation",
        ...validPremise,
      } as never);
    } catch (err) {
      caught = err;
    }
    // The mode gate let it through: any failure past it is a harness/dep concern (the deps are
    // throwing stubs), NOT a mode-selection ValidationError.
    if (caught !== undefined) {
      expect((caught as Error).message).not.toMatch(MODE_ERROR);
    } else {
      expect(result).toBeDefined();
    }
  });
});

/**
 * Model-selection tests (mt#3043). Like the mode-selection tests above, the model check runs
 * inside `validateDispatchMode` at module scope — before the harness check — so these
 * assertions are deterministic regardless of `hasNativeSubagentSupport()`.
 */
describe("tasks_dispatch model selection (mt#3043)", () => {
  test("rejects an unrecognized model id before dispatching", async () => {
    const cmd = makeCommand();
    await expect(
      cmd.execute({
        taskId: "mt#3043",
        instructions: "i",
        type: "implementation",
        model: "gpt-4o",
        ...validPremise,
      } as never)
    ).rejects.toThrow(/Unknown dispatch model/);
  });

  test("the rejection names the valid registry ids so the caller can correct it", async () => {
    const cmd = makeCommand();
    await expect(
      cmd.execute({
        taskId: "mt#3043",
        instructions: "i",
        type: "implementation",
        model: "sonnet-4",
        ...validPremise,
      } as never)
    ).rejects.toThrow(/fable/);
  });

  test("a registry model id is never rejected as unknown", async () => {
    const cmd = makeCommand();
    let caught: unknown;
    try {
      await cmd.execute({
        taskId: "mt#3043",
        instructions: "i",
        type: "implementation",
        model: "fable",
        ...validPremise,
      } as never);
    } catch (e) {
      caught = e;
    }
    // Dispatch may still fail downstream on the harness/session stubs in this environment —
    // what must NOT happen is a model-validation rejection for a valid registry id.
    if (caught !== undefined) {
      expect(String((caught as Error).message)).not.toMatch(/Unknown dispatch model/);
    }
  });
});

/**
 * Type-default and crash-safety (resume) tests for tasks_dispatch existing-task mode (mt#2695).
 *
 * Root cause 1 (type default): the MCP/CLI parameter layers only apply a default from the
 * sibling `defaultValue` field on a `CommandParameterDefinition` — the Zod schema's own
 * `.default(...)` on the `type` param is never consulted by either boundary (see the comment on
 * the `type` param def in dispatch-command.ts). Omitting `type` used to crash at
 * packages/domain/src/session/prompt-generation.ts:207 (`params.type.charAt(0)`).
 *
 * Root cause 2 (crash-safety): a dispatch that crashed after the status walk + session_start but
 * before prompt generation completed left the task IN-PROGRESS with a stranded, commit-free
 * (`SessionStatus.CREATED`) session. A repeat dispatch now detects that exact signature and
 * RESUMES against the existing session instead of refusing.
 *
 * These tests drive `execute()` through a REAL status read (via FakeTaskService) and a REAL
 * resume-detection lookup (via FakeSessionProvider) — fully hermetic, no filesystem/git I/O. The
 * resume path doubles as the vehicle to reach Step 4 (prompt generation, where `type` is
 * actually consumed): Step 3's fresh-session-creation branch calls the REAL
 * `createGitService()`/`SessionService.start()` pipeline, which is not injectable here and would
 * do real git I/O — unsuitable for a hermetic unit test (this mirrors why the mode-selection
 * tests above use throwing stubs and never reach that branch either).
 *
 * `hasNativeSubagentSupport()` is forced to `true` via `CLAUDECODE` for this block since a
 * `success: true` assertion — unlike the environment-agnostic "not this error" assertions above —
 * requires the pipeline to actually run to completion regardless of the host environment.
 */
describe("tasks_dispatch existing-task mode: type default + crash-safety resume (mt#2695)", () => {
  let savedClaudeCode: string | undefined;

  beforeEach(() => {
    savedClaudeCode = process.env.CLAUDECODE;
    process.env.CLAUDECODE = "1";
  });

  afterEach(() => {
    if (savedClaudeCode === undefined) {
      delete process.env.CLAUDECODE;
    } else {
      process.env.CLAUDECODE = savedClaudeCode;
    }
  });

  function makeResumeFixtures(
    taskId: string,
    taskStatus: string,
    session?: Partial<SessionRecord>
  ): {
    taskService: FakeTaskService;
    sessionProvider: FakeSessionProvider;
    sessionRecord?: SessionRecord;
  } {
    const taskService = new FakeTaskService({
      initialTasks: [{ id: taskId, title: "mt#2695 fixture task", status: taskStatus }],
    });
    const sessionRecord: SessionRecord | undefined = session
      ? {
          sessionId: `task-${taskId}`,
          repoName: "minsky",
          repoUrl: "https://github.com/edobry/minsky.git",
          createdAt: new Date().toISOString(),
          taskId,
          status: SessionStatus.CREATED,
          ...session,
        }
      : undefined;
    const sessionProvider = new FakeSessionProvider({
      initialSessions: sessionRecord ? [sessionRecord] : [],
    });
    return { taskService, sessionProvider, sessionRecord };
  }

  function makeCommandWithFixtures(
    taskService: FakeTaskService,
    sessionProvider: FakeSessionProvider,
    provider = new FakePersistenceProvider()
  ) {
    return createTasksDispatchCommand(
      () => provider,
      async () => sessionProvider,
      throwingDep as never, // getTaskGraphService — never touched (no parentTaskId in these tests)
      () => taskService
    );
  }

  test("t1: omitted `type` defaults to implementation instead of crashing", async () => {
    const { taskService, sessionProvider } = makeResumeFixtures(
      "mt#9101",
      TASK_STATUS.IN_PROGRESS,
      {}
    );
    const cmd = makeCommandWithFixtures(taskService, sessionProvider);

    const result = (await cmd.execute({
      taskId: "mt#9101",
      instructions: "do the thing",
      ...validPremise,
    } as never)) as Record<string, unknown>;

    expect(result.success).toBe(true);
    expect(result.prompt as string).toContain("Implementation work");
  });

  test("t2: a repeat dispatch resumes a stranded (CREATED, commit-free) session instead of refusing", async () => {
    const { taskService, sessionProvider, sessionRecord } = makeResumeFixtures(
      "mt#9102",
      TASK_STATUS.IN_PROGRESS,
      {}
    );
    const { provider, events } = captureWorkspaceEvents();
    const cmd = makeCommandWithFixtures(taskService, sessionProvider, provider);

    const result = (await cmd.execute({
      taskId: "9102",
      instructions: "do the thing",
      type: "implementation",
      ...validPremise,
    } as never)) as Record<string, unknown>;

    expect(result.success).toBe(true);
    expect(result.resumed).toBe(true);
    expect(events).toEqual([]);
    expect(result.sessionId).toBe(sessionRecord?.sessionId);
    expect(result.statusWalk).toEqual([]);
    // No new session was created — the store still holds exactly the one stranded session.
    expect((await sessionProvider.listSessions()).length).toBe(1);
  });

  test.each(["compile", "nested"])(
    "cannot resume an opted-in ordinary fallback after a failed %s step",
    async (failure) => {
      const taskId = "mt#9102";
      const { taskService, sessionProvider } = makeResumeFixtures(taskId, TASK_STATUS.READY);
      const path = "/mock/ordinary-copy";
      sessionProvider.getRepoPath = async () => path;
      const files = new Map<string, string>();
      const fallbackFiles: FallbackFiles = {
        read: (name) => files.get(name),
        create: (name, text) => {
          files.set(name, text);
        },
        replace: (name, _expected, next) => {
          files.set(name, JSON.stringify(next));
        },
      };
      let starts = 0;
      const start: DispatchSessionStarter = async ({ taskId: task, clove }) => {
        starts++;
        if (!clove) throw new Error("Expected initial opt-in");
        return startSessionImpl(
          SessionStartParametersSchema.parse({ task, quiet: true, packageManager: "bun" }),
          {
            taskService,
            sessionDB: sessionProvider,
            gitService: new FakeGitService(),
            workspaceUtils: new FakeWorkspaceUtils(),
            workspacePath: () => path,
            getRepositoryBackend: async () => ({
              repoUrl: "https://github.com/other/repo.git",
              backendType: RepositoryBackendType.GITHUB,
            }),
            db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) },
            clove: {
              ...clove,
              checkout: async () => ({ status: "ordinary", reason: "unsupported-repository" }),
            },
            isManaged: () => false,
            fs: { exists: (file) => file.endsWith("package.json"), rm: async () => {} },
            fallbackFiles,
            snapshotWorktree: async () => new Map(),
            installDependencies: async () => ({ success: true }),
            installNestedDependencies: async () => {
              if (failure === "nested") throw new Error("nested installation failed");
              return { attempted: 0, succeeded: 0, failed: 0, results: [] };
            },
            compileCheckout: async () =>
              failure === "compile"
                ? { status: "failed", warning: "compile failed" }
                : { status: "compiled", changedFiles: [] },
          }
        );
      };
      const dispatch = (cloveBinary?: string) => {
        // Recreate the adapter on each call. Only the workspace files and records survive.
        const command = createTasksDispatchCommand(
          () => new FakePersistenceProvider(),
          async () => sessionProvider,
          throwingDep,
          () => taskService,
          undefined,
          start,
          undefined,
          (id, dir, setup) =>
            verifyWorkerSetup(id, dir, setup, {
              managed: () => false,
              verify: throwingDep,
              fallbackFiles,
            })
        );
        return command.execute(
          {
            taskId,
            instructions: "work",
            type: "implementation",
            cloveBinary,
            ...validPremise,
          } as Parameters<typeof command.execute>[0],
          { interface: "cli" }
        );
      };

      const binary = "/opt/clove";
      const first = await dispatch(binary);
      const record = await sessionProvider.getSessionByTaskId(taskId);
      expect(record?.status).toBe(SessionStatus.CREATED);
      expect(await taskService.getTaskStatus(taskId)).toBe(TASK_STATUS.IN_PROGRESS);
      const blocked = {
        success: false,
        sessionId: record?.sessionId,
        setup: { source: "ordinary", ready: false, reason: failure },
      };
      expect(first).toMatchObject(blocked);
      expect(first).not.toHaveProperty("prompt");
      for (const flag of [undefined, binary]) {
        const retry = await dispatch(flag);
        expect(retry).toMatchObject(blocked);
        expect(retry).not.toHaveProperty("prompt");
      }
      expect(starts).toBe(1);
    }
  );

  test("a failed resume identifies a missing directory without disclosing provider text", async () => {
    const taskId = "mt#9102";
    const { taskService, sessionProvider, sessionRecord } = makeResumeFixtures(
      taskId,
      TASK_STATUS.IN_PROGRESS,
      {}
    );
    sessionProvider.getRepoPath = async () => {
      throw Object.assign(new Error("private provider path"), { code: "ENOENT" });
    };
    const cmd = makeCommandWithFixtures(taskService, sessionProvider);
    const result = await cmd.execute({ taskId, instructions: "work", ...validPremise } as never);
    expect(result).toMatchObject({
      success: false,
      sessionId: sessionRecord?.sessionId,
      taskId,
      reason: "workspace-directory",
      detail: "Workspace directory was not found.",
    });
    expect(JSON.stringify(result)).not.toContain("private provider path");
    expect(result).not.toHaveProperty("prompt");
  });

  test("checks the managed checkout again before resuming a stranded dispatch", async () => {
    const taskId = "mt#9102";
    const { taskService, sessionProvider, sessionRecord } = makeResumeFixtures(
      taskId,
      TASK_STATUS.IN_PROGRESS,
      { status: SessionStatus.CREATED }
    );
    const setup = { source: "clove", ready: false, reason: "verification" } as const;
    const command = createTasksDispatchCommand(
      () => new FakePersistenceProvider(),
      async () => sessionProvider,
      throwingDep as never,
      () => taskService,
      undefined,
      throwingDep as never,
      undefined,
      async () => setup
    );
    const result = await command.execute({
      taskId,
      instructions: "work",
      ...validPremise,
    } as never);
    expect(result).toMatchObject({ success: false, sessionId: sessionRecord?.sessionId, setup });
    expect(result).not.toHaveProperty("prompt");
  });

  test("IN-PROGRESS with an ACTIVE (committed-work) session is refused, not resumed", async () => {
    const { taskService, sessionProvider } = makeResumeFixtures(
      "mt#9103",
      TASK_STATUS.IN_PROGRESS,
      { status: SessionStatus.ACTIVE, commitCount: 1 }
    );
    const cmd = makeCommandWithFixtures(taskService, sessionProvider);

    const result = (await cmd.execute({
      taskId: "mt#9103",
      instructions: "do the thing",
      type: "implementation",
      ...validPremise,
    } as never)) as Record<string, unknown>;

    expect(result.success).toBe(false);
    expect(result.error as string).toMatch(/committed work/);
  });

  test("IN-PROGRESS with no session at all is refused with PLANNING-path guidance, not a bare READY suggestion", async () => {
    const { taskService, sessionProvider } = makeResumeFixtures("mt#9104", TASK_STATUS.IN_PROGRESS);
    const cmd = makeCommandWithFixtures(taskService, sessionProvider);

    const result = (await cmd.execute({
      taskId: "mt#9104",
      instructions: "do the thing",
      type: "implementation",
      ...validPremise,
    } as never)) as Record<string, unknown>;

    expect(result.success).toBe(false);
    const error = result.error as string;
    expect(error).toMatch(/via PLANNING/);
    expect(error).toMatch(/IN-PROGRESS -> READY is NOT a valid/);
  });
});

// ---------------------------------------------------------------------------
// getTrackerForDispatch (mt#3017 R1 BLOCKING #2) — Step 5's best-effort
// telemetry write must never let a slow/hung tracker stall the dispatch
// pipeline; a timeout degrades to "skip the write" (tracker: null).
// ---------------------------------------------------------------------------

describe("getTrackerForDispatch", () => {
  test("no getTracker supplied -> null, no error", async () => {
    const result = await getTrackerForDispatch(undefined);
    expect(result).toBeNull();
  });

  test("getTracker resolves before the timeout -> returns the tracker", async () => {
    const fakeTracker = { marker: "fake-tracker" };
    const result = await getTrackerForDispatch(
      async () => fakeTracker as never,
      50 // generous relative to the instant-resolving fake
    );
    expect(result).toBe(fakeTracker as never);
  });

  test("releases its deadline when the tracker finishes early", async () => {
    clock.useFakeTimers();
    try {
      const before = clock.getTimerCount();
      await getTrackerForDispatch(async () => null);
      expect(clock.getTimerCount()).toBe(before);
    } finally {
      clock.useRealTimers();
    }
  });

  test("getTracker resolves to null -> returns null (tracker genuinely unavailable)", async () => {
    const result = await getTrackerForDispatch(async () => null, 50);
    expect(result).toBeNull();
  });

  test("getTracker hangs past the bound -> degrades to null instead of blocking the pipeline", async () => {
    const neverResolves = new Promise<never>(() => {
      // Intentionally never settles — simulates a hung DB-connection attempt.
    });
    clock.useFakeTimers();
    try {
      let result: unknown = "still waiting";
      void getTrackerForDispatch(() => neverResolves as never, 20).then((value) => {
        result = value;
      });

      // The call returns at the injected bound, not before it and not later.
      await pass(19);
      expect(result).toBe("still waiting");
      await pass(1);
      expect(result).toBeNull();
    } finally {
      clock.useRealTimers();
    }
  });

  test("getTracker throws synchronously -> degrades to null instead of propagating", async () => {
    const result = await getTrackerForDispatch(() => {
      throw new Error("getTracker threw — exercises the catch branch");
    }, 50);
    expect(result).toBeNull();
  });

  test("getTracker returns a rejecting promise -> degrades to null instead of propagating", async () => {
    const result = await getTrackerForDispatch(async () => {
      throw new Error("tracker factory rejected");
    }, 50);
    expect(result).toBeNull();
  });

  describe("lookup deadlines", () => {
    const DEFAULT_TIMEOUT_MS = 1500;

    beforeEach(() => clock.useFakeTimers());
    afterEach(() => clock.useRealTimers());

    test("an absent lookup arms no deadline", async () => {
      const result = getTrackerForDispatch(undefined);
      expect(clock.getTimerCount()).toBe(0);
      expect(await result).toBeNull();
      expect(clock.getTimerCount()).toBe(0);
    });

    test.each(["tracker", "null", "rejection", "synchronous throw"])(
      "an early %s releases only the lookup deadline",
      async (outcome) => {
        const tracker = createPartialMock<SubagentDispatchTracker>();
        let unrelatedFired = false;
        setTimeout(() => {
          unrelatedFired = true;
        }, 1);
        let timersAtLookup = 0;

        const result = await getTrackerForDispatch(() => {
          timersAtLookup = clock.getTimerCount();
          if (outcome === "synchronous throw") throw new Error("lookup threw");
          if (outcome === "rejection") return Promise.reject(new Error("lookup rejected"));
          return Promise.resolve(outcome === "tracker" ? tracker : null);
        });

        expect(result).toBe(outcome === "tracker" ? tracker : null);
        expect(timersAtLookup).toBe(2);
        expect(clock.getTimerCount()).toBe(1);
        await pass(1);
        expect(unrelatedFired).toBe(true);
        expect(clock.getTimerCount()).toBe(0);
      }
    );

    test.each(["resolution", "rejection"])(
      "the default deadline wins once and tolerates a late %s",
      async (outcome) => {
        const lookup = Promise.withResolvers<SubagentDispatchTracker>();
        const results: Array<SubagentDispatchTracker | null> = [];
        let calls = 0;
        void getTrackerForDispatch(() => {
          calls++;
          return lookup.promise;
        }).then((value) => results.push(value));

        await pass(DEFAULT_TIMEOUT_MS - 1, { stepMs: DEFAULT_TIMEOUT_MS });
        expect(results).toEqual([]);
        await pass(1);
        expect(results).toEqual([null]);
        expect(clock.getTimerCount()).toBe(0);

        // The race must still observe a late rejection without help from a test-side catch.
        if (outcome === "rejection") lookup.reject(new Error("late rejection"));
        else lookup.resolve(createPartialMock<SubagentDispatchTracker>());
        await pass(0);
        expect(results).toEqual([null]);
        expect(calls).toBe(1);
        expect(clock.getTimerCount()).toBe(0);
      }
    );
  });
});

/**
 * mt#5153 (closes mt#4510 SC1-2): the harness check reads the CALLER's identity
 * over MCP, not the serving process's environment. The dependencies are the
 * throwing stubs from `makeCommand()`, so a run that gets PAST the harness
 * check fails on the first dependency it touches — a distinguishable error
 * from the refusal, which is exactly the assertion: "not refused as
 * standalone", without needing the pipeline to complete.
 */
describe("tasks_dispatch harness check reads the MCP caller, not the daemon env (mt#5153)", () => {
  const HARNESS_VARS = [
    "CLAUDECODE",
    "CLAUDE_CODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_PROJECT_DIR",
    "VSCODE_PID",
    "CURSOR_SESSION_ID",
    "CURSOR_TRACE_ID",
  ];
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {};
    for (const v of HARNESS_VARS) {
      saved[v] = process.env[v];
      delete process.env[v];
    }
  });

  afterEach(() => {
    for (const v of HARNESS_VARS) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
  });

  const STANDALONE_REFUSAL = /Detected harness: "standalone"/;

  test("a Claude Code caller id under a bare environment is NOT refused as standalone", async () => {
    const cmd = makeCommand();
    let caught: unknown;
    try {
      await cmd.execute({
        taskId: "mt#4510",
        instructions: "i",
        type: "implementation",
        callerActorId: CLAUDE_CALLER,
        ...validPremise,
      } as never);
    } catch (error) {
      caught = error;
    }
    // Past the harness check the throwing stubs fire; before mt#5153 this
    // returned the refusal instead (the 2026-08-24 / 09-03 observations).
    expect(caught).toBeDefined();
    expect((caught as Error).message).not.toMatch(STANDALONE_REFUSAL);
  });

  test("an unrecognised caller id is refused, naming the witness and the working path", async () => {
    const cmd = makeCommand();
    const result = (await cmd.execute({
      taskId: "mt#4510",
      instructions: "i",
      type: "implementation",
      callerActorId: "unknown:proc:0123456789abcdef",
      ...validPremise,
    } as never)) as { success: boolean; harness?: string; error?: string };
    expect(result.success).toBe(false);
    expect(result.harness).toBe("standalone");
    expect(result.error).toMatch(STANDALONE_REFUSAL);
    expect(result.error).toContain("from the MCP client identity unknown:proc:0123456789abcdef");
    expect(result.error).toContain("session_generate_prompt");
  });

  test("with no caller id and a bare environment (the CLI case) the refusal names the environment", async () => {
    const cmd = makeCommand();
    const result = (await cmd.execute({
      taskId: "mt#4510",
      instructions: "i",
      type: "implementation",
      ...validPremise,
    } as never)) as { success: boolean; error?: string };
    expect(result.success).toBe(false);
    expect(result.error).toContain("from this process's environment");
  });

  test("a Cursor caller id wins even when the daemon's own env says Claude Code (the witness is the caller, not the env)", async () => {
    // The inverse of the first test: CLAUDECODE=1 in the env (a tray-spawned
    // daemon, 2026-09-14) must NOT make a Cursor caller look like Claude Code.
    process.env.CLAUDECODE = "1";
    const cmd = makeCommand();
    const result = (await cmd.execute({
      taskId: "mt#4510",
      instructions: "i",
      type: "implementation",
      callerActorId: "com.cursor.cursor:proc:0123456789abcdef",
      ...validPremise,
    } as never)) as { success: boolean; harness?: string };
    expect(result.success).toBe(false);
    expect(result.harness).toBe("cursor");
  });
});

/**
 * mt#5413: the harness this command resolves from the caller must also decide
 * the prompt's shape. Before the fix the generator re-detected from the
 * daemon's `process.env`; with that environment bare it answered `standalone`
 * and embedded skill bodies inline (~150 KB), while the response still
 * reported `harness: "claude-code"`.
 *
 * The environment is cleared here so the caller id is the ONLY Claude Code
 * witness: a lean prompt can come from nowhere else. Reaches generation via the
 * stranded-session resume path, as the mt#2695 suite does.
 */
describe("tasks_dispatch prompt shape follows the MCP caller (mt#5413)", () => {
  const HARNESS_VARS = [
    "CLAUDECODE",
    "CLAUDE_CODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_PROJECT_DIR",
    "VSCODE_PID",
    "CURSOR_SESSION_ID",
    "CURSOR_TRACE_ID",
  ];
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = {};
    for (const v of HARNESS_VARS) {
      saved[v] = process.env[v];
      delete process.env[v];
    }
  });

  afterEach(() => {
    for (const v of HARNESS_VARS) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
  });

  test("a Claude Code caller under a bare environment gets no embedded skills", async () => {
    const taskId = "mt#9413";
    const taskService = new FakeTaskService({
      initialTasks: [
        { id: taskId, title: "mt#5413 fixture task", status: TASK_STATUS.IN_PROGRESS },
      ],
    });
    const sessionProvider = new FakeSessionProvider({
      initialSessions: [
        {
          sessionId: `task-${taskId}`,
          repoName: "minsky",
          repoUrl: "https://github.com/edobry/minsky.git",
          createdAt: new Date().toISOString(),
          taskId,
          status: SessionStatus.CREATED,
        },
      ],
    });
    const rows: Array<{ parentAgentSessionId?: string | null }> = [];
    const tracker = {
      recordSubagentInvocation: async (row: { parentAgentSessionId?: string | null }) => {
        rows.push(row);
        return null;
      },
    };
    const cmd = createTasksDispatchCommand(
      () => new FakePersistenceProvider(),
      async () => sessionProvider,
      throwingDep as never,
      () => taskService,
      async () => tracker as never
    );

    const result = (await cmd.execute({
      taskId,
      instructions: "do the thing",
      type: "implementation",
      callerActorId: CLAUDE_CALLER,
      ...validPremise,
    } as never)) as Record<string, unknown>;

    expect(result.success).toBe(true);
    expect(result.harness).toBe("claude-code");
    // mt#5610: the caller's conversation owns the dispatch from the start.
    expect(rows.map((row) => row.parentAgentSessionId)).toEqual([
      "2f1c3b1a-9d6f-4e1b-8a0c-5b7d9e2f4a61",
    ]);
    expect(result.skillsEmbedded).toEqual([]);
    expect(result.prompt as string).not.toContain(EMBEDDED_SKILLS_HEADER);
    expect(result.prompt as string).not.toContain(RECOMMENDED_SKILLS_HEADER);
  });
});

// ---------------------------------------------------------------------------
// Title mode (mt#6105): the task it mints must reach a worker, or not stay behind
// ---------------------------------------------------------------------------

describe("tasks_dispatch title mode (mt#6105)", () => {
  let savedClaudeCode: string | undefined;

  beforeEach(() => {
    savedClaudeCode = process.env.CLAUDECODE;
    process.env.CLAUDECODE = "1";
  });

  afterEach(() => {
    if (savedClaudeCode === undefined) {
      delete process.env.CLAUDECODE;
    } else {
      process.env.CLAUDECODE = savedClaudeCode;
    }
  });

  function makeFixtures(failStart?: string) {
    const taskService = new FakeTaskService({ idPrefix: "mt#" });
    const sessionProvider = new FakeSessionProvider({ initialSessions: [] });
    // Stands in for the git work only: the status rule is the one SessionService applies.
    const startSession: DispatchSessionStarter = async ({ taskId }) => {
      const task = await taskService.getTask(taskId);
      const blocked = sessionStartBlockedReason(task?.status, task?.kind);
      if (blocked) throw new Error(blocked);
      if (failStart) throw new Error(failStart);
      const sessionId = `session-for-${taskId}`;
      await sessionProvider.addSession({
        sessionId,
        repoName: "minsky",
        repoUrl: "https://github.com/edobry/minsky.git",
        createdAt: new Date().toISOString(),
        taskId,
        status: SessionStatus.CREATED,
      });
      return { sessionId };
    };
    const { events, provider } = captureWorkspaceEvents();
    const cmd = createTasksDispatchCommand(
      () => provider,
      async () => sessionProvider,
      throwingDep as never, // no parentTaskId in these tests
      () => taskService,
      undefined,
      startSession
    );
    const dispatch = (extra: Record<string, unknown> = {}) =>
      cmd.execute({
        title: "A task the dispatch creates",
        instructions: "do the thing",
        type: "implementation",
        ...validPremise,
        ...extra,
      } as never) as Promise<Record<string, unknown>>;
    // The spec writes the command makes, which the fake task service does not store.
    const specWrites: string[] = [];
    Object.assign(taskService, {
      updateTask: async (taskId: string, updates: { spec?: string }) => {
        if (updates.spec) specWrites.push(updates.spec);
        return taskService.getTask(taskId);
      },
    });
    return { taskService, sessionProvider, dispatch, specWrites, events, provider };
  }

  const localStart = {
    title: "Start",
    instructions: "work",
    ...validPremise,
    cloveBinary: "/opt/clove",
  };
  const cli = { interface: "cli" };

  test("refuses a raw remote Clove request before creating the task", async () => {
    const { dispatch, taskService } = makeFixtures();
    await expect(dispatch(localStart)).rejects.toThrow(/local CLI/);
    expect(await taskService.listTasks()).toHaveLength(0);
  });

  test("keeps a minted task open when the provider retains its reservation", async () => {
    const { taskService, provider, sessionProvider } = makeFixtures();
    const command = createTasksDispatchCommand(
      () => provider,
      async () => sessionProvider,
      throwingDep as never,
      () => taskService,
      undefined,
      async ({ clove }) => {
        if (!clove) throw new Error("Missing local pilot");
        throw new CloveStartError("reserved", "retained", "registration");
      }
    );
    const result = await command.execute(localStart as never, cli);
    const [created] = await taskService.listTasks();
    expect(created?.status).toBe(TASK_STATUS.READY);
    expect(result).toMatchObject({
      success: false,
      taskId: created?.id,
      sessionId: "reserved",
      reason: "registration",
      status: "retained",
    });
    expect(result).not.toHaveProperty("prompt");
  });

  test.each(["install", "nested", "compile"])(
    "a failed %s in a fresh pilot start keeps the new task without a prompt",
    async (reason) => {
      const { taskService, sessionProvider, provider } = makeFixtures();
      const setup = { source: "ordinary", ready: false, reason } as const;
      const cmd = createTasksDispatchCommand(
        () => provider,
        async () => sessionProvider,
        throwingDep as never,
        () => taskService,
        undefined,
        async () => ({ sessionId: "incomplete", setup })
      );
      const result = await cmd.execute(localStart as never, cli);
      const [created] = await taskService.listTasks();
      expect(created?.status).toBe(TASK_STATUS.READY);
      expect(result).toMatchObject({
        success: false,
        setup,
        taskId: created?.id,
        sessionId: "incomplete",
      });
      expect(result).not.toHaveProperty("prompt");
    }
  );

  test("returns a fresh managed prompt only after checking the actual checkout", async () => {
    const { taskService, sessionProvider, provider } = makeFixtures();
    const setup = { source: "clove", ready: true, reason: "prepared" } as const;
    const sessionId = "fresh-workspace";
    const checked: string[] = [];
    const command = createTasksDispatchCommand(
      () => provider,
      async () => sessionProvider,
      throwingDep as never,
      () => taskService,
      undefined,
      async ({ taskId, clove }) => {
        if (!clove) throw new Error("Missing local pilot");
        await sessionProvider.addSession({
          sessionId,
          taskId,
          repoName: "minsky",
          repoUrl: "https://github.com/edobry/minsky.git",
          createdAt: "2026-12-20T00:00:00Z",
          status: SessionStatus.CREATED,
        });
        return { sessionId, setup };
      },
      undefined,
      async (id, _dir, reported) => {
        checked.push(id);
        return reported;
      }
    );
    const result = await command.execute(localStart as never, cli);
    expect(checked).toEqual([sessionId]);
    expect(result).toMatchObject({ success: true, setup, sessionId, prompt: expect.any(String) });
  });

  test("records one workspace that another conversation sees without a claim", async () => {
    const { dispatch, events, sessionProvider, provider } = makeFixtures();
    const actor = CLAUDE_CALLER;
    const { success, taskId, sessionId } = await dispatch({ callerActorId: actor });
    expect(success).toBe(true);
    expect(events).toHaveLength(1);
    const [startedEvent] = events;
    if (!startedEvent || typeof sessionId !== "string" || typeof taskId !== "string") {
      throw new Error("Expected the dispatch to return a workspace and record its start");
    }

    expect(events).toMatchObject([
      {
        eventType: "session.started",
        actor,
        relatedTaskId: taskId,
        relatedSessionId: sessionId,
        payload: { taskId, sessionId },
      },
    ]);
    const peers = await peerActivityFor({
      taskId,
      callerActorId: "com.openai.codex:conv:b5984143-9714-4286-9f26-209ee58c2607",
      resolveSources: peerSourcesFrom(() => provider),
      sessionRecords: () => sessionProvider.listSessions(),
    });
    expect(peers?.unread).toBeUndefined();
    expect(peers?.claims).toEqual([]);
    expect(peers?.sessions).toEqual([
      { actorId: actor, sessionId, startedAt: startedEvent.createdAt },
    ]);
  });

  test("walks the new task to READY and returns a session and a prompt", async () => {
    const { taskService, dispatch } = makeFixtures();

    const result = await dispatch();

    expect(result.success).toBe(true);
    expect(result.mode).toBe("created");
    expect(result.statusWalk).toEqual(["PLANNING", "READY"]);
    expect(result.sessionId).toBe(`session-for-${result.taskId}`);
    expect(result.prompt as string).toContain("do the thing");
    expect((await taskService.listTasks()).length).toBe(1);
  });

  test("closes the new task and names it when the session cannot start", async () => {
    const { taskService, dispatch, specWrites, events } = makeFixtures("clone failed");

    const failure = await dispatch().then(
      () => null,
      (error: Error) => error
    );

    const [task] = await taskService.listTasks();
    expect(task?.status).toBe(TASK_STATUS.CLOSED);
    expect(events).toEqual([]);
    expect(failure?.message).toContain("clone failed");
    expect(failure?.message).toContain(`${task?.id} was created by this call and has been closed`);
    expect(specWrites).toEqual(["do the thing\n\n## No worker was started\n\nclone failed\n"]);
  });

  test("names the session too when the failure comes after it started", async () => {
    const { taskService, sessionProvider, dispatch, events } = makeFixtures();
    const lookupFailed = async () => {
      throw new ValidationError("no session directory");
    };
    Object.assign(sessionProvider, {
      getSession: lookupFailed,
      getSessionWorkdir: lookupFailed,
    });

    const failure = await dispatch().then(
      () => null,
      (error: Error) => error
    );

    const [task] = await taskService.listTasks();
    expect(task?.status).toBe(TASK_STATUS.CLOSED);
    expect(events).toHaveLength(1);
    expect(failure).toBeInstanceOf(ValidationError);
    expect(failure?.message).toContain(`Session session-for-${task?.id} had already been started`);
  });

  test("says so when the created task cannot be closed", async () => {
    const { taskService, dispatch } = makeFixtures("clone failed");
    const setStatus = taskService.setTaskStatus.bind(taskService);
    Object.assign(taskService, {
      setTaskStatus: async (taskId: string, status: string) => {
        if (status === TASK_STATUS.CLOSED) throw new Error("database is down");
        return setStatus(taskId, status);
      },
    });

    await expect(dispatch()).rejects.toThrow(/could not be closed \(database is down\)/);

    expect((await taskService.listTasks())[0]?.status).toBe(TASK_STATUS.READY);
  });

  test("refuses a prose scope before any task exists", async () => {
    const { taskService, dispatch } = makeFixtures();

    await expect(dispatch({ scope: "the files about dispatch" })).rejects.toThrow(ValidationError);

    expect(await taskService.listTasks()).toEqual([]);
  });
});

describe("tasks_dispatch refuses unauthorized implementation holds before side effects (mt#6886)", () => {
  const HOLD = "Do not commit, push, or open a pull request. Leave the workspace dirty.";

  test("new-task mode refuses a hold before creating a task", async () => {
    const cmd = makeCommand();
    await expect(
      cmd.execute({
        title: "t",
        instructions: HOLD,
        type: "implementation",
        ...validPremise,
      } as never)
    ).rejects.toThrow(/withhold/i);
  });

  test("existing-task mode refuses a hold before walking status or starting a workspace", async () => {
    const cmd = makeCommand();
    await expect(
      cmd.execute({
        taskId: "mt#6886",
        instructions: HOLD,
        type: "implementation",
        ...validPremise,
      } as never)
    ).rejects.toThrow(/withhold/i);
  });
});

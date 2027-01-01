/**
 * Tests for workspace.info command
 *
 * Covers:
 *  - Main workspace detection (initialised project with .minsky/config.yaml)
 *  - Session workspace detection (path under sessions dir)
 *  - Uninitialized directory (no config.yaml, not a session)
 *  - Backend fields parsed from config.yaml
 *  - requiresSetup: false (command registered without setup guard)
 *
 * Uses injected mocks for filesystem and session DB so no real I/O occurs.
 */

import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test";
import { detectSessionWorkspace, getWorkspaceInfo } from "@minsky/domain/workspace/info";
import type { WorkspaceInfoDeps } from "@minsky/domain/workspace/info";
import type { SessionProviderInterface, SessionRecord } from "@minsky/domain/session/index";
import { SessionAutoRepairProvider } from "@minsky/domain/session/session-auto-repair-provider";
import type { AppContainerInterface, ServiceKey } from "@minsky/domain/composition/types";
import {
  makeDeferredFailurePlaceholder,
  TsyringeContainer,
} from "@minsky/domain/composition/container";
import { sharedCommandRegistry } from "../../command-registry";
import { registerWorkspaceCommands } from "./info-command";

/** Build a fake fileSystem shim with explicit "exists" + content lookup. */
function makeFakeFileSystem(files: Record<string, string>): WorkspaceInfoDeps["fileSystem"] {
  return {
    existsSync: (path: string) => Object.prototype.hasOwnProperty.call(files, path),
    readFileSync: (path: string, _encoding: BufferEncoding) => {
      if (!Object.prototype.hasOwnProperty.call(files, path)) {
        throw new Error(`ENOENT: ${path}`);
      }
      return files[path] as string;
    },
  };
}

// ---------------------------------------------------------------------------
// detectSessionWorkspace unit tests
// ---------------------------------------------------------------------------

describe("detectSessionWorkspace", () => {
  const origXdgState = process.env.XDG_STATE_HOME;

  beforeEach(() => {
    // Redirect the sessions dir to a predictable mock path so these tests
    // don't depend on the real ~/.local/state layout.
    process.env.XDG_STATE_HOME = "/mock/state";
  });

  afterEach(() => {
    if (origXdgState === undefined) {
      delete process.env.XDG_STATE_HOME;
    } else {
      process.env.XDG_STATE_HOME = origXdgState;
    }
  });

  it("detects a path directly under the sessions dir as a session workspace", () => {
    // With XDG_STATE_HOME=/mock/state, sessions dir = /mock/state/minsky/sessions
    const result = detectSessionWorkspace("/mock/state/minsky/sessions/abc-def-123");
    expect(result.isSession).toBe(true);
    expect(result.sessionId).toBe("abc-def-123");
  });

  it("detects a subdirectory inside a session as a session workspace", () => {
    const result = detectSessionWorkspace("/mock/state/minsky/sessions/abc-def-123/src/domain");
    expect(result.isSession).toBe(true);
    expect(result.sessionId).toBe("abc-def-123");
  });

  it("does not flag an unrelated path as a session workspace", () => {
    const result = detectSessionWorkspace("/Users/someone/Projects/myapp");
    expect(result.isSession).toBe(false);
    expect(result.sessionId).toBeUndefined();
  });

  it("does not flag a path that merely contains the sessions dir string", () => {
    // e.g. a project named "sessions" outside the state dir
    const result = detectSessionWorkspace("/home/user/sessions/myproject");
    expect(result.isSession).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Minimal fake SessionProviderInterface for tests
// ---------------------------------------------------------------------------

function makeSessionProvider(taskId: string | undefined): SessionProviderInterface {
  return {
    listSessions: async () => [],
    getSession: async (_id: string) =>
      taskId !== undefined
        ? ({
            sessionId: _id,
            repoName: "test-repo",
            repoUrl: "https://github.com/test/repo",
            createdAt: new Date().toISOString(),
            taskId,
          } as import("@minsky/domain/session/types").SessionRecord)
        : null,
    getSessionByTaskId: async () => null,
    addSession: async () => {},
    updateSession: async () => {},
    deleteSession: async () => false,
    getRepoPath: async () => "/mock/repo",
    getSessionWorkdir: async () => "/mock/workdir",
  };
}

// ---------------------------------------------------------------------------
// getWorkspaceInfo tests — filesystem mocked via XDG redirect + real paths
// that don't need disk access for the non-config cases
// ---------------------------------------------------------------------------

describe("getWorkspaceInfo", () => {
  const origXdgState = process.env.XDG_STATE_HOME;

  beforeEach(() => {
    process.env.XDG_STATE_HOME = "/mock/state";
  });

  afterEach(() => {
    if (origXdgState === undefined) {
      delete process.env.XDG_STATE_HOME;
    } else {
      process.env.XDG_STATE_HOME = origXdgState;
    }
  });

  it("returns isSessionWorkspace: true for a path under the sessions dir", async () => {
    const sessionId = "dead-beef-1234";
    const sessionDir = `/mock/state/minsky/sessions/${sessionId}`;

    // No config.yaml at that path (doesn't exist), so no backends
    const info = await getWorkspaceInfo(sessionDir);

    expect(info.isSessionWorkspace).toBe(true);
    expect(info.isMainWorkspace).toBe(false);
    expect(info.sessionId).toBe(sessionId);
    expect(info.cwd).toBe(sessionDir);
  });

  it("resolves taskId from injected session provider", async () => {
    const sessionId = "dead-beef-1234";
    const sessionDir = `/mock/state/minsky/sessions/${sessionId}`;
    const deps: WorkspaceInfoDeps = {
      sessionProvider: makeSessionProvider("1168"),
    };

    const info = await getWorkspaceInfo(sessionDir, deps);

    expect(info.isSessionWorkspace).toBe(true);
    expect(info.taskId).toBe("mt#1168");
  });

  it("preserves mt# prefix when taskId already has it", async () => {
    const sessionId = "dead-beef-5678";
    const sessionDir = `/mock/state/minsky/sessions/${sessionId}`;
    const deps: WorkspaceInfoDeps = {
      sessionProvider: makeSessionProvider("mt#999"),
    };

    const info = await getWorkspaceInfo(sessionDir, deps);
    expect(info.taskId).toBe("mt#999");
  });

  it("returns undefined taskId when session not found in provider", async () => {
    const sessionId = "unknown-session";
    const sessionDir = `/mock/state/minsky/sessions/${sessionId}`;
    const deps: WorkspaceInfoDeps = {
      sessionProvider: makeSessionProvider(undefined),
    };

    const info = await getWorkspaceInfo(sessionDir, deps);
    expect(info.taskId).toBeUndefined();
  });

  it("returns all false flags and no configPath for an uninitialised non-session directory", async () => {
    // /tmp itself has no .minsky/config.yaml and is not under the sessions dir
    const info = await getWorkspaceInfo("/tmp");

    expect(info.isMainWorkspace).toBe(false);
    expect(info.isSessionWorkspace).toBe(false);
    expect(info.configPath).toBeUndefined();
    expect(info.tasksBackend).toBeUndefined();
    expect(info.repoBackend).toBeUndefined();
  });

  it("does not throw for a non-existent directory path", async () => {
    const info = await getWorkspaceInfo("/this-path-does-not-exist-minsky-test-xyz");
    expect(info.isMainWorkspace).toBe(false);
    expect(info.isSessionWorkspace).toBe(false);
  });

  it("returns isMainWorkspace: true for a directory containing .minsky/config.yaml", async () => {
    // Use a path outside the mocked sessions dir so isSessionWorkspace stays false.
    // Inject a fake file system that reports config.yaml exists with backend
    // declarations — confirms isMainWorkspace=true and configPath populated.
    const projectDir = "/mock/projects/myapp";
    const configPath = `${projectDir}/.minsky/config.yaml`;
    const deps: WorkspaceInfoDeps = {
      fileSystem: makeFakeFileSystem({
        [configPath]: "tasks:\n  backend: minsky\nrepository:\n  backend: github\n",
      }),
    };

    const info = await getWorkspaceInfo(projectDir, deps);

    expect(info.isMainWorkspace).toBe(true);
    expect(info.isSessionWorkspace).toBe(false);
    expect(info.configPath).toBe(configPath);
    expect(info.cwd).toBe(projectDir);
    expect(info.tasksBackend).toBe("minsky");
    expect(info.repoBackend).toBe("github");
  });

  it("reports repositoryDrift when the recorded backend disagrees with origin (mt#5159)", async () => {
    // The 20:30Z flowtato state: config froze `backend: local` before the
    // remote existed; origin now points at GitHub.
    const projectDir = "/mock/projects/flotato";
    const configPath = `${projectDir}/.minsky/config.yaml`;
    const info = await getWorkspaceInfo(projectDir, {
      fileSystem: makeFakeFileSystem({
        [configPath]: "tasks:\n  backend: minsky\nrepository:\n  backend: local\n",
      }),
      readOriginUrl: () => "https://github.com/edobry/flotato.git",
    });
    expect(info.repoBackend).toBe("local");
    expect(info.repositoryDrift).toBeDefined();
    expect(info.repositoryDrift).toContain('repository.backend is "local"');
    expect(info.repositoryDrift).toContain("minsky init --overwrite");
  });

  it("no repositoryDrift when the recorded identity matches origin (mt#5159)", async () => {
    const projectDir = "/mock/projects/ok";
    const configPath = `${projectDir}/.minsky/config.yaml`;
    const info = await getWorkspaceInfo(projectDir, {
      fileSystem: makeFakeFileSystem({
        [configPath]:
          "repository:\n  backend: github\n  url: https://github.com/edobry/minsky.git\nproject:\n  slug: edobry/minsky\n",
      }),
      readOriginUrl: () => "https://github.com/edobry/minsky.git",
    });
    expect(info.repositoryDrift).toBeUndefined();
  });

  it("reports the no-origin case rather than silently trusting config (mt#5159)", async () => {
    const projectDir = "/mock/projects/noremote";
    const configPath = `${projectDir}/.minsky/config.yaml`;
    const info = await getWorkspaceInfo(projectDir, {
      fileSystem: makeFakeFileSystem({
        [configPath]: "repository:\n  backend: local\n",
      }),
      readOriginUrl: () => null,
    });
    expect(info.repositoryDrift).toContain("no `origin` remote");
  });
});

// ---------------------------------------------------------------------------
// Command registration tests
// ---------------------------------------------------------------------------

describe("registerWorkspaceCommands", () => {
  beforeEach(() => {
    sharedCommandRegistry.unregisterCommand("workspace.info");
  });

  afterEach(() => {
    sharedCommandRegistry.unregisterCommand("workspace.info");
  });

  it("registers workspace.info with requiresSetup: false", () => {
    registerWorkspaceCommands();
    const cmd = sharedCommandRegistry.getCommand("workspace.info");
    expect(cmd).toBeDefined();
    expect(cmd?.requiresSetup).toBe(false);
  });

  it("workspace.info execute returns success and cwd fields for a plain directory", async () => {
    registerWorkspaceCommands();
    const cmd = sharedCommandRegistry.getCommand("workspace.info");
    if (!cmd) throw new Error("workspace.info command not registered");

    // Use /tmp — always exists, never has .minsky/config.yaml
    const result = (await cmd.execute({ cwd: "/tmp" }, { interface: "test" })) as Record<
      string,
      unknown
    >;
    expect(result.success).toBe(true);
    expect(result.cwd).toBe("/tmp");
    expect(typeof result.isMainWorkspace).toBe("boolean");
    expect(typeof result.isSessionWorkspace).toBe("boolean");
    expect("taskId" in result).toBe(false);
    expect("sessionId" in result).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Registered workspace.info command with execution context & real repair wrapper
// ---------------------------------------------------------------------------

const SYNTHETIC_CREATED_AT = "2026-01-01T00:00:00.000Z";
const SYNTHETIC_SESSIONS_ROOT = "/mock/state/minsky/sessions";

function makeSyntheticRecord(
  sessionId: string,
  extra?: Partial<Pick<SessionRecord, "taskId" | "shortId">>
): SessionRecord {
  return {
    sessionId,
    repoName: "synthetic-repo",
    repoUrl: "https://example.invalid/synthetic/repo.git",
    createdAt: SYNTHETIC_CREATED_AT,
    ...extra,
  };
}

function makeGuardedBaseProvider(records: SessionRecord[]): {
  base: SessionProviderInterface;
  unexpectedCalls: string[];
  getSessionCalls: string[];
  listSessionCalls: number;
} {
  const state = {
    unexpectedCalls: [] as string[],
    getSessionCalls: [] as string[],
    listSessionCalls: 0,
  };

  const failUnexpected = (op: string): never => {
    state.unexpectedCalls.push(op);
    throw new Error(`Unexpected ${op}() during workspace.info inspection`);
  };

  const base: SessionProviderInterface = {
    getSession: async (input: string) => {
      state.getSessionCalls.push(input);
      // Mirror DrizzleSessionRepository: exact match first, then shortId / 8+ hex prefix alias.
      const exact = records.find((r) => r.sessionId === input);
      if (exact) return exact;
      const byShortId = records.find((r) => r.shortId === input);
      if (byShortId) return byShortId;
      if (/^[0-9a-f]{8,}$/i.test(input)) {
        const prefixMatches = records.filter((r) => r.sessionId.startsWith(input));
        if (prefixMatches.length === 1) return prefixMatches[0] ?? null;
      }
      return null;
    },
    listSessions: async () => {
      state.listSessionCalls += 1;
      state.unexpectedCalls.push("listSessions");
      throw new Error("Unexpected listSessions() during workspace.info inspection");
    },
    getSessionByTaskId: async () => failUnexpected("getSessionByTaskId"),
    addSession: async () => failUnexpected("addSession"),
    updateSession: async () => failUnexpected("updateSession"),
    setPreserveWorkspace: async () => failUnexpected("setPreserveWorkspace"),
    deleteSession: async () => failUnexpected("deleteSession"),
    getRepoPath: async () => failUnexpected("getRepoPath"),
    getSessionWorkdir: async () => failUnexpected("getSessionWorkdir"),
  };

  return {
    base,
    get unexpectedCalls() {
      return state.unexpectedCalls;
    },
    get getSessionCalls() {
      return state.getSessionCalls;
    },
    get listSessionCalls() {
      return state.listSessionCalls;
    },
  };
}

function makeFakeContainer(options?: {
  sessionProvider?: SessionProviderInterface;
  hasSessionProvider?: boolean;
  throwOnGet?: Error;
}): {
  container: AppContainerInterface;
  initializeSpy: ReturnType<typeof mock>;
  getSpy: ReturnType<typeof mock>;
  resolvedSpy: ReturnType<typeof mock>;
} {
  const initializeSpy = mock(async () => {});
  const getSpy = mock((key: ServiceKey) => {
    if (key === "sessionProvider") {
      if (options?.throwOnGet) throw options.throwOnGet;
      if (options?.sessionProvider) return options.sessionProvider;
    }
    throw new Error(`Service "${String(key)}" is not available.`);
  });
  const hasProvider = options?.hasSessionProvider ?? options?.sessionProvider !== undefined;

  const resolvedSpy = mock((key: ServiceKey) => {
    if (key !== "sessionProvider" || !hasProvider) return undefined;
    if (options?.throwOnGet) throw options.throwOnGet;
    return options?.sessionProvider;
  });
  const container: AppContainerInterface = {
    register() {
      return this;
    },
    set() {
      return this;
    },
    get: getSpy as AppContainerInterface["get"],
    getResolved: resolvedSpy as AppContainerInterface["getResolved"],
    has: (key: ServiceKey) => key === "sessionProvider" && hasProvider,
    initialize: initializeSpy,
    close: async () => {},
  };

  return { container, initializeSpy, getSpy, resolvedSpy };
}

describe("registered workspace.info taskId resolution (mt#6855)", () => {
  const origXdgState = process.env.XDG_STATE_HOME;

  beforeEach(() => {
    process.env.XDG_STATE_HOME = "/mock/state";
    sharedCommandRegistry.unregisterCommand("workspace.info");
    registerWorkspaceCommands();
  });

  afterEach(() => {
    sharedCommandRegistry.unregisterCommand("workspace.info");
    if (origXdgState === undefined) {
      delete process.env.XDG_STATE_HOME;
    } else {
      process.env.XDG_STATE_HOME = origXdgState;
    }
  });

  const getRegisteredCommand = () => {
    const cmd = sharedCommandRegistry.getCommand("workspace.info");
    if (!cmd) throw new Error("workspace.info command not registered");
    return cmd;
  };

  it("returns sessionId and qualified taskId through CLI and MCP execution contexts for short and prequalified task IDs", async () => {
    const uuidShort = "11111111-1111-4111-8111-111111111111";
    const uuidQualified = "22222222-2222-4222-8222-222222222222";
    const guarded = makeGuardedBaseProvider([
      makeSyntheticRecord(uuidShort, { taskId: "6855" }),
      makeSyntheticRecord(uuidQualified, { taskId: "mt#9001" }),
    ]);
    const wrapper = new SessionAutoRepairProvider(guarded.base, () => false);
    const { container, initializeSpy } = makeFakeContainer({ sessionProvider: wrapper });
    const cmd = getRegisteredCommand();

    const cliResult = (await cmd.execute(
      { cwd: `${SYNTHETIC_SESSIONS_ROOT}/${uuidShort}` },
      { interface: "cli", format: "json", container }
    )) as Record<string, unknown>;
    expect(cliResult.success).toBe(true);
    expect(cliResult.isSessionWorkspace).toBe(true);
    expect(cliResult.isMainWorkspace).toBe(false);
    expect(cliResult.sessionId).toBe(uuidShort);
    expect(cliResult.taskId).toBe("mt#6855");

    const mcpResult = (await cmd.execute(
      { cwd: `${SYNTHETIC_SESSIONS_ROOT}/${uuidQualified}/packages/domain` },
      { interface: "mcp", format: "json", container }
    )) as Record<string, unknown>;
    expect(mcpResult.success).toBe(true);
    expect(mcpResult.isSessionWorkspace).toBe(true);
    expect(mcpResult.sessionId).toBe(uuidQualified);
    expect(mcpResult.taskId).toBe("mt#9001");
    expect(mcpResult.cwd).toBe(`${SYNTHETIC_SESSIONS_ROOT}/${uuidQualified}/packages/domain`);

    expect(initializeSpy).toHaveBeenCalledTimes(0);
    expect(guarded.unexpectedCalls).toEqual([]);
  });

  it("uses only resolved values and only for a workspace directory", async () => {
    const guarded = makeGuardedBaseProvider([makeSyntheticRecord("task17", { taskId: "17" })]);
    const { container, getSpy, resolvedSpy } = makeFakeContainer({ sessionProvider: guarded.base });
    const cmd = getRegisteredCommand();
    const context = { interface: "cli" as const, container };
    await cmd.execute({ cwd: "/mock/plain" }, context);
    expect(resolvedSpy).not.toHaveBeenCalled();
    expect(getSpy).not.toHaveBeenCalled();

    const cwd = `${SYNTHETIC_SESSIONS_ROOT}/task17`;
    const found = await cmd.execute({ cwd }, context);
    expect(found).toMatchObject({ sessionId: "task17", taskId: "mt#17" });
    expect(resolvedSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).not.toHaveBeenCalled();

    // A container without a safe read capability must not use retrying get().
    const legacy = { ...container, getResolved: undefined };
    const unavailable = await cmd.execute({ cwd }, { interface: "mcp", container: legacy });
    expect(unavailable).toMatchObject({ success: true, sessionId: "task17" });
    expect(unavailable).not.toHaveProperty("taskId");
    expect(getSpy).not.toHaveBeenCalled();
    expect(guarded.getSessionCalls).toEqual(["task17"]);
  });

  it("reads an initialized provider in the real container through both adapters", async () => {
    const guarded = makeGuardedBaseProvider([makeSyntheticRecord("task18", { taskId: "18" })]);
    const factory = mock(() => new SessionAutoRepairProvider(guarded.base, () => false));
    const container = new TsyringeContainer();
    const cmd = getRegisteredCommand();
    container.register("sessionProvider", factory);
    try {
      await container.initialize();
      for (const caller of ["cli", "mcp"] as const) {
        const result = await cmd.execute(
          { cwd: `${SYNTHETIC_SESSIONS_ROOT}/task18/src` },
          { interface: caller, format: "json", container }
        );
        expect(result).toMatchObject({ success: true, sessionId: "task18", taskId: "mt#18" });
      }
      expect(factory).toHaveBeenCalledTimes(1);
      expect(guarded.getSessionCalls).toEqual(["task18", "task18"]);
      expect(guarded.unexpectedCalls).toEqual([]);
    } finally {
      await container.close();
    }
  });

  it("leaves deferred factories alone for plain directories and missing workspace rows", async () => {
    const cmd = getRegisteredCommand();
    const callsAfterInspection: number[] = [];
    for (const [caller, cwd] of [
      ["cli", "/mock/plain"],
      ["mcp", `${SYNTHETIC_SESSIONS_ROOT}/task1234`],
    ] as const) {
      const container = new TsyringeContainer();
      const factory = mock(() => {
        throw Object.assign(new Error("synthetic provider unavailable"), { bootDeferrable: true });
      });
      container.register("sessionProvider", factory);
      try {
        await container.initialize();
        expect(container.has("sessionProvider")).toBe(true);
        expect(factory).toHaveBeenCalledTimes(1);

        const result = (await cmd.execute(
          { cwd },
          { interface: caller, format: "json", container }
        )) as Record<string, unknown>;
        expect(result.success).toBe(true);
        expect("taskId" in result).toBe(false);
        callsAfterInspection.push(factory.mock.calls.length);

        // Ordinary service access must still trigger recovery on the same container.
        container.get("sessionProvider");
        expect(factory).toHaveBeenCalledTimes(2);
      } finally {
        await container.close();
      }
    }
    expect(callsAfterInspection).toEqual([1, 1]);
  });

  it("omits taskId key for taskless rows, missing rows, and unavailable dependencies without initializing services", async () => {
    const uuidTaskless = "33333333-3333-4333-8333-333333333333";
    const uuidMissing = "44444444-4444-4444-8444-444444444444";
    const guarded = makeGuardedBaseProvider([makeSyntheticRecord(uuidTaskless)]);
    const wrapper = new SessionAutoRepairProvider(guarded.base, () => false);
    const { container } = makeFakeContainer({ sessionProvider: wrapper });
    const cmd = getRegisteredCommand();

    const tasklessRes = (await cmd.execute(
      { cwd: `${SYNTHETIC_SESSIONS_ROOT}/${uuidTaskless}` },
      { interface: "mcp", format: "json", container }
    )) as Record<string, unknown>;
    expect(tasklessRes.sessionId).toBe(uuidTaskless);
    expect("taskId" in tasklessRes).toBe(false);

    const missingRes = (await cmd.execute(
      { cwd: `${SYNTHETIC_SESSIONS_ROOT}/${uuidMissing}` },
      { interface: "cli", format: "json", container }
    )) as Record<string, unknown>;
    expect(missingRes.sessionId).toBe(uuidMissing);
    expect("taskId" in missingRes).toBe(false);
    expect(guarded.unexpectedCalls).toEqual([]);

    // Uninitialized container (has("sessionProvider") === false)
    const uninit = makeFakeContainer({ hasSessionProvider: false });
    const uninitRes = (await cmd.execute(
      { cwd: `${SYNTHETIC_SESSIONS_ROOT}/${uuidTaskless}` },
      { interface: "mcp", format: "json", container: uninit.container }
    )) as Record<string, unknown>;
    expect(uninitRes.success).toBe(true);
    expect(uninitRes.sessionId).toBe(uuidTaskless);
    expect("taskId" in uninitRes).toBe(false);
    expect(uninit.getSpy).toHaveBeenCalledTimes(0);
    expect(uninit.initializeSpy).toHaveBeenCalledTimes(0);

    // Deferred-failure placeholder in container (DB unavailable at boot)
    const placeholder = makeDeferredFailurePlaceholder(
      "sessionProvider",
      "DB down"
    ) as unknown as SessionProviderInterface;
    const deferred = makeFakeContainer({ sessionProvider: placeholder });
    const deferredRes = (await cmd.execute(
      { cwd: `${SYNTHETIC_SESSIONS_ROOT}/${uuidTaskless}` },
      { interface: "mcp", format: "json", container: deferred.container }
    )) as Record<string, unknown>;
    expect(deferredRes.success).toBe(true);
    expect(deferredRes.sessionId).toBe(uuidTaskless);
    expect("taskId" in deferredRes).toBe(false);

    // Container whose get() throws
    const broken = makeFakeContainer({
      hasSessionProvider: true,
      throwOnGet: new Error("container error"),
    });
    const brokenRes = (await cmd.execute(
      { cwd: `${SYNTHETIC_SESSIONS_ROOT}/${uuidTaskless}` },
      { interface: "cli", format: "json", container: broken.container }
    )) as Record<string, unknown>;
    expect(brokenRes.success).toBe(true);
    expect(brokenRes.sessionId).toBe(uuidTaskless);
    expect("taskId" in brokenRes).toBe(false);
  });

  it("rejects short-id and hex-prefix aliases while allowing exact literal rows with those names", async () => {
    const fullUuid = "abcdef12-3456-4789-8abc-def012345678";
    const guarded = makeGuardedBaseProvider([
      makeSyntheticRecord(fullUuid, { shortId: "ws#42", taskId: "mt#777" }),
      makeSyntheticRecord("ws#99", { taskId: "mt#888" }),
      makeSyntheticRecord("deadbeef", { taskId: "mt#889" }),
    ]);
    const wrapper = new SessionAutoRepairProvider(guarded.base, () => false);
    const { container } = makeFakeContainer({ sessionProvider: wrapper });
    const cmd = getRegisteredCommand();

    // Alias miss: directory named "ws#42" resolves to fullUuid !== "ws#42"
    const shortAliasRes = (await cmd.execute(
      { cwd: `${SYNTHETIC_SESSIONS_ROOT}/ws#42` },
      { interface: "mcp", format: "json", container }
    )) as Record<string, unknown>;
    expect(shortAliasRes.sessionId).toBe("ws#42");
    expect("taskId" in shortAliasRes).toBe(false);

    // Prefix alias miss: directory named "abcdef12" resolves to fullUuid !== "abcdef12"
    const prefixAliasRes = (await cmd.execute(
      { cwd: `${SYNTHETIC_SESSIONS_ROOT}/abcdef12` },
      { interface: "mcp", format: "json", container }
    )) as Record<string, unknown>;
    expect(prefixAliasRes.sessionId).toBe("abcdef12");
    expect("taskId" in prefixAliasRes).toBe(false);

    // Literal exact row whose sessionId resembles a short ID
    const exactShortRes = (await cmd.execute(
      { cwd: `${SYNTHETIC_SESSIONS_ROOT}/ws#99` },
      { interface: "mcp", format: "json", container }
    )) as Record<string, unknown>;
    expect(exactShortRes.sessionId).toBe("ws#99");
    expect(exactShortRes.taskId).toBe("mt#888");

    // Literal exact row whose sessionId resembles an 8-char hex prefix
    const exactHexRes = (await cmd.execute(
      { cwd: `${SYNTHETIC_SESSIONS_ROOT}/deadbeef` },
      { interface: "cli", format: "json", container }
    )) as Record<string, unknown>;
    expect(exactHexRes.sessionId).toBe("deadbeef");
    expect(exactHexRes.taskId).toBe("mt#889");

    expect(guarded.unexpectedCalls).toEqual([]);
  });

  it("never triggers repair, list scans, writes, or repair bookkeeping on missing legacy or UUID directories", async () => {
    const missingUuid = "55555555-5555-4555-8555-555555555555";
    const missingLegacy = "task1234";
    const guarded = makeGuardedBaseProvider([]);
    const isManaged = mock(() => false);
    const wrapper = new SessionAutoRepairProvider(guarded.base, isManaged);
    const { container } = makeFakeContainer({ sessionProvider: wrapper });
    const cmd = getRegisteredCommand();

    const legacyRes = (await cmd.execute(
      { cwd: `${SYNTHETIC_SESSIONS_ROOT}/${missingLegacy}` },
      { interface: "mcp", format: "json", container }
    )) as Record<string, unknown>;
    expect(legacyRes.sessionId).toBe(missingLegacy);
    expect("taskId" in legacyRes).toBe(false);
    // Legacy reconstruction can start and stop before any repository write.
    expect(isManaged).not.toHaveBeenCalled();

    const uuidRes = (await cmd.execute(
      { cwd: `${SYNTHETIC_SESSIONS_ROOT}/${missingUuid}` },
      { interface: "cli", format: "json", container }
    )) as Record<string, unknown>;
    expect(uuidRes.sessionId).toBe(missingUuid);
    expect("taskId" in uuidRes).toBe(false);

    expect(guarded.unexpectedCalls).toEqual([]);
    expect(guarded.listSessionCalls).toBe(0);
    expect(isManaged).not.toHaveBeenCalled();

    // Ordinary wrapper callers still attempt normal UUID repair (proves inspection did not pollute repair bookkeeping)
    await wrapper.getSession(missingUuid);
    expect(guarded.listSessionCalls).toBe(1);
    expect(isManaged).toHaveBeenCalledTimes(1);
  });

  it("preserves ordinary wrapper alias resolution and managed-path protection", async () => {
    const fullUuid = "66666666-6666-4666-8666-666666666666";
    const missingManagedUuid = "77777777-7777-4777-8777-777777777777";
    const guarded = makeGuardedBaseProvider([
      makeSyntheticRecord(fullUuid, { shortId: "ws#77", taskId: "mt#770" }),
    ]);
    const managedWrapper = new SessionAutoRepairProvider(guarded.base, () => true);

    // Ordinary caller still resolves short-id alias
    const resolved = await managedWrapper.getSession("ws#77");
    expect(resolved?.sessionId).toBe(fullUuid);

    // Managed path protection still prevents list/repair on missing UUID
    const managedMiss = await managedWrapper.getSession(missingManagedUuid);
    expect(managedMiss).toBeNull();
    expect(guarded.listSessionCalls).toBe(0);
  });

  it("does not carry over container or provider state across calls", async () => {
    const uuid = "88888888-8888-4888-8888-888888888888";
    const first = makeGuardedBaseProvider([makeSyntheticRecord(uuid, { taskId: "mt#101" })]);
    const second = makeGuardedBaseProvider([makeSyntheticRecord(uuid, { taskId: "mt#202" })]);
    const { container: containerA } = makeFakeContainer({
      sessionProvider: new SessionAutoRepairProvider(first.base, () => false),
    });
    const { container: containerB } = makeFakeContainer({
      sessionProvider: new SessionAutoRepairProvider(second.base, () => false),
    });
    const cmd = getRegisteredCommand();

    const r1 = (await cmd.execute(
      { cwd: `${SYNTHETIC_SESSIONS_ROOT}/${uuid}` },
      { interface: "cli", format: "json", container: containerA }
    )) as Record<string, unknown>;
    expect(r1.taskId).toBe("mt#101");

    const r2 = (await cmd.execute(
      { cwd: `${SYNTHETIC_SESSIONS_ROOT}/${uuid}` },
      { interface: "mcp", format: "json", container: containerB }
    )) as Record<string, unknown>;
    expect(r2.taskId).toBe("mt#202");

    const r3 = (await cmd.execute(
      { cwd: `${SYNTHETIC_SESSIONS_ROOT}/${uuid}` },
      { interface: "test" }
    )) as Record<string, unknown>;
    expect("taskId" in r3).toBe(false);
  });
});

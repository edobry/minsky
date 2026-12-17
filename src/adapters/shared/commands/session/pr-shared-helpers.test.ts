import { describe, test, expect } from "bun:test";
import { cwd } from "process";
import type { CommandExecutionContext } from "../../command-registry";
import type { SessionCommandDependencies } from "./types";
import { resolveMcpWorkingDirectory } from "./pr-shared-helpers";

interface FakeSession {
  sessionId: string;
  taskId?: string;
  repoPath: string;
}

interface FakeProviderOptions {
  sessions?: FakeSession[];
  getSessionError?: Error;
  getRepoPathError?: Error;
}

function makeDeps(
  options: FakeProviderOptions = {},
  calls: string[] = []
): SessionCommandDependencies {
  const sessions = options.sessions ?? [];
  const sessionProvider = {
    getSession: async (id: string) => {
      calls.push(`getSession:${id}`);
      if (options.getSessionError) throw options.getSessionError;
      return sessions.find((s) => s.sessionId === id) ?? null;
    },
    getSessionByTaskId: async (taskId: string) => {
      calls.push(`getSessionByTaskId:${taskId}`);
      return sessions.find((s) => s.taskId === taskId) ?? null;
    },
    listSessions: async () => sessions,
    getRepoPath: async (record: FakeSession) => {
      calls.push(`getRepoPath:${record.sessionId}`);
      if (options.getRepoPathError) throw options.getRepoPathError;
      return record.repoPath;
    },
  };
  return { sessionProvider } as unknown as SessionCommandDependencies;
}

const mcpContext = { interface: "mcp" } as CommandExecutionContext;
const cliContext = { interface: "cli" } as CommandExecutionContext;

const session1: FakeSession = { sessionId: "s1", taskId: "mt#101", repoPath: "/sessions/s1" };
const session2: FakeSession = { sessionId: "s2", taskId: "mt#202", repoPath: "/sessions/s2" };

describe("resolveMcpWorkingDirectory", () => {
  test("returns cwd() for the CLI without touching the session provider", async () => {
    const calls: string[] = [];
    const deps = makeDeps({ sessions: [session1] }, calls);

    const result = await resolveMcpWorkingDirectory(deps, { sessionId: "s1" }, cliContext);

    expect(result).toBe(cwd());
    expect(calls).toEqual([]);
  });

  test("returns the session repo path for MCP when sessionId resolves", async () => {
    const deps = makeDeps({ sessions: [session1] });

    const result = await resolveMcpWorkingDirectory(deps, { sessionId: "s1" }, mcpContext);

    expect(result).toBe("/sessions/s1");
  });

  test("falls back to cwd() for MCP when the session record is missing", async () => {
    const deps = makeDeps();

    const result = await resolveMcpWorkingDirectory(deps, { sessionId: "missing" }, mcpContext);

    expect(result).toBe(cwd());
  });

  test("falls back to cwd() for MCP when neither sessionId nor task is given", async () => {
    const deps = makeDeps({ sessions: [session1] });

    const result = await resolveMcpWorkingDirectory(deps, {}, mcpContext);

    expect(result).toBe(cwd());
  });

  test("resolves a task-only MCP call through the session context resolver", async () => {
    const calls: string[] = [];
    const deps = makeDeps({ sessions: [session1, session2] }, calls);

    const result = await resolveMcpWorkingDirectory(deps, { task: "mt#202" }, mcpContext);

    expect(result).toBe("/sessions/s2");
    expect(calls).toContain("getSessionByTaskId:mt#202");
  });

  test("prefers sessionId over task and does not look the task up", async () => {
    const calls: string[] = [];
    const deps = makeDeps({ sessions: [session1, session2] }, calls);

    const result = await resolveMcpWorkingDirectory(
      deps,
      { sessionId: "s1", task: "mt#202" },
      mcpContext
    );

    expect(result).toBe("/sessions/s1");
    expect(calls.some((c) => c.startsWith("getSessionByTaskId"))).toBe(false);
  });

  test("propagates the resolver's error when no session matches the task", async () => {
    const deps = makeDeps({ sessions: [session1] });

    await expect(resolveMcpWorkingDirectory(deps, { task: "mt#999" }, mcpContext)).rejects.toThrow(
      /No session found for task ID "mt#999"/
    );
  });

  test("propagates a getSession rejection unchanged", async () => {
    const failure = new Error("session store unavailable");
    const deps = makeDeps({ sessions: [session1], getSessionError: failure });

    await expect(resolveMcpWorkingDirectory(deps, { sessionId: "s1" }, mcpContext)).rejects.toBe(
      failure
    );
  });

  test("propagates a getRepoPath rejection unchanged", async () => {
    const failure = new Error("repo path unavailable");
    const deps = makeDeps({ sessions: [session1], getRepoPathError: failure });

    await expect(resolveMcpWorkingDirectory(deps, { sessionId: "s1" }, mcpContext)).rejects.toBe(
      failure
    );
  });
});

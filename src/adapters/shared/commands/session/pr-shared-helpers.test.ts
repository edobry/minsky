import { describe, test, expect } from "bun:test";
import { cwd } from "process";
import type { CommandExecutionContext } from "../../command-registry";
import type { SessionUpdateResult } from "@minsky/domain/session/session-stash-restore";
import type { SessionCommandDependencies } from "./types";
import { resolveMcpWorkingDirectory } from "./pr-shared-helpers";
import { executeSessionPrCreate } from "./pr-create-command";
import { executeSessionPrEdit } from "./pr-edit-command";
import { createSessionUpdateCommand } from "./management-commands";
import { ValidationError } from "@minsky/domain/errors/index";
import { resolveSessionIdForCommand } from "@minsky/domain/session/session-context-resolver";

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

describe("workspace setup reported by the update command", () => {
  const compiled = { status: "compiled" as const, changedFiles: [] };
  for (const setup of [
    { source: "clove", ready: false, reason: "verification" },
    { source: "clove", ready: true, reason: "ready" },
    { source: "ordinary", ready: false, reason: "nested" },
    undefined,
  ] as const) {
    test(`reports ${setup?.reason ?? "ordinary"} without losing the compile result`, async () => {
      const command = createSessionUpdateCommand(
        async () => makeDeps({ getSessionError: new Error("Unexpected live update") }),
        {
          update: async () => ({
            session: session1 as SessionUpdateResult["session"],
            ...(setup ? { setup } : {}),
            compile: compiled,
          }),
        }
      );
      const result = await command.execute({ sessionId: "s1", noPush: true }, mcpContext);
      expect(result).toMatchObject({
        session: "s1",
        success: setup?.ready ?? true,
        compile: compiled,
      });
      if (setup) expect(result).toHaveProperty("setup", setup);
      else expect(result).not.toHaveProperty("setup");
    });
  }
});

describe("a task with several sessions", () => {
  const TASK = "mt#303";
  const several = [
    { sessionId: "first", taskId: TASK, repoPath: "/sessions/first" },
    { sessionId: "second", taskId: TASK, repoPath: "/sessions/second" },
  ];
  const deps = makeDeps({ sessions: several });

  async function errorOf(call: Promise<unknown>): Promise<unknown> {
    try {
      await call;
      return undefined;
    } catch (error) {
      return error;
    }
  }

  /** What `session_commit` answers: its handler resolves the task with this function. */
  const commitToolError = () =>
    errorOf(
      resolveSessionIdForCommand({ task: TASK, sessionProvider: deps.sessionProvider })
    ) as Promise<Error>;

  /** Runs a command with a fake for its last step, and says whether that step was reached. */
  async function create(params: { sessionId?: string; task?: string }, from = deps) {
    let reached = false;
    const error = await errorOf(
      executeSessionPrCreate(
        from,
        { type: "fix", title: "Made-up change", body: "Made up", ...params } as never,
        mcpContext,
        (async () => {
          reached = true;
          return {};
        }) as never
      )
    );
    return { error, reached };
  }

  async function edit(params: { sessionId?: string; task?: string }, from = deps) {
    let reached = false;
    const error = await errorOf(
      executeSessionPrEdit(from, { body: "Made up", ...params } as never, mcpContext, {
        editPr: (async () => {
          reached = true;
          return {};
        }) as never,
      })
    );
    return { error, reached };
  }

  /** The real command: the first thing it does with the chosen session is to read its record. */
  async function update(params: { sessionId?: string; task?: string }, from = deps) {
    const REACHED = "made-up: the update reads the session";
    const sessionProvider = {
      ...from.sessionProvider,
      getSession: async () => {
        throw new Error(REACHED);
      },
    };
    const command = createSessionUpdateCommand(
      async () => ({ ...from, sessionProvider }) as unknown as SessionCommandDependencies
    );
    const error = await errorOf(command.execute(params, mcpContext));
    const reached = error instanceof Error && error.message.includes(REACHED);
    return { error: reached ? undefined : error, reached };
  }

  for (const [name, run] of [
    ["create", create],
    ["edit", edit],
    ["update", update],
  ] as const) {
    test(`AT3: ${name} refuses it with the message of the commit tool`, async () => {
      const { error, reached } = await run({ task: TASK });

      expect({ error, reached }).toEqual({ error: await commitToolError(), reached: false });
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toContain("first, second");
    });

    test(`${name} takes the session that is named beside the task`, async () => {
      expect(await run({ task: TASK, sessionId: "second" })).toEqual({
        error: undefined,
        reached: true,
      });
    });

    test(`${name} accepts a task with one session`, async () => {
      expect(await run({ task: "mt#101" }, makeDeps({ sessions: [session1] }))).toEqual({
        error: undefined,
        reached: true,
      });
    });
  }
});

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

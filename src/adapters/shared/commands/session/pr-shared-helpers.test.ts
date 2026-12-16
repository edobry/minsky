import { describe, test, expect } from "bun:test";
import { cwd } from "process";
import type { CommandExecutionContext } from "../../command-registry";
import type { SessionCommandDependencies } from "./types";
import { resolveMcpWorkingDirectory } from "./pr-shared-helpers";

function makeDeps(
  sessions: Record<string, string>,
  calls: string[] = []
): SessionCommandDependencies {
  const sessionProvider = {
    getSession: async (id: string) => {
      calls.push(`getSession:${id}`);
      return sessions[id] ? { sessionId: id } : null;
    },
    getRepoPath: async (record: { sessionId: string }) => sessions[record.sessionId],
  };
  return { sessionProvider } as unknown as SessionCommandDependencies;
}

const mcpContext = { interface: "mcp" } as CommandExecutionContext;
const cliContext = { interface: "cli" } as CommandExecutionContext;

describe("resolveMcpWorkingDirectory", () => {
  test("returns cwd() for the CLI without touching the session provider", async () => {
    const calls: string[] = [];
    const deps = makeDeps({ s1: "/sessions/s1" }, calls);

    const result = await resolveMcpWorkingDirectory(deps, { sessionId: "s1" }, cliContext);

    expect(result).toBe(cwd());
    expect(calls).toEqual([]);
  });

  test("returns the session repo path for MCP when sessionId resolves", async () => {
    const deps = makeDeps({ s1: "/sessions/s1" });

    const result = await resolveMcpWorkingDirectory(deps, { sessionId: "s1" }, mcpContext);

    expect(result).toBe("/sessions/s1");
  });

  test("falls back to cwd() for MCP when the session record is missing", async () => {
    const deps = makeDeps({});

    const result = await resolveMcpWorkingDirectory(deps, { sessionId: "missing" }, mcpContext);

    expect(result).toBe(cwd());
  });

  test("falls back to cwd() for MCP when neither sessionId nor task is given", async () => {
    const deps = makeDeps({ s1: "/sessions/s1" });

    const result = await resolveMcpWorkingDirectory(deps, {}, mcpContext);

    expect(result).toBe(cwd());
  });
});

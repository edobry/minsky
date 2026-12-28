import { registerSharedCommandsWithMcp } from "../../adapters/mcp/shared-command-integration";
import {
  CommandCategory,
  createSharedCommandRegistry,
  type CommandParameterMap,
  type CommandDefinition,
} from "../../adapters/shared/command-registry";
import { commonSessionParams } from "../../adapters/shared/commands/session/session-parameters";
import { CommandMapper } from "../command-mapper";
import { toClaudeDesktopName } from "../tool-name";
import { createTestServer } from "./create-test-server";

/**
 * Stand-in for an addTool({ legacyNames }) extension. Own the server here so
 * no caller can pass in an installed server or the process-wide registry.
 */
export function createProofServer() {
  const server = createTestServer({
    transportType: "stdio",
    projectContext: { repositoryPath: "/mock/project" },
  });

  function register(command: CommandDefinition, legacyNames: readonly string[] = []) {
    const tools = server.getTools();
    const reserved = new Set<string>();
    for (const name of [command.id, ...legacyNames]) {
      if (!/^[a-zA-Z0-9._-]{1,64}$/.test(name)) throw new Error(`Invalid tool name ${name}`);
      for (const key of new Set([name, toClaudeDesktopName(name)])) {
        if (reserved.has(key) || tools.has(key)) throw new Error(`Tool collision on ${key}`);
        reserved.add(key);
      }
    }

    const registry = createSharedCommandRegistry();
    registry.registerCommand(command);
    registerSharedCommandsWithMcp(new CommandMapper(server), {
      categories: [command.category],
      registry,
    });
    const definition = tools.get(command.id);
    if (!definition) throw new Error(`Tool registration failed for ${command.id}`);

    // Prototype on this fresh test map only. In production addTool would own
    // preflight and insertion together. Object identity keeps discovery unique.
    for (const key of reserved) tools.set(key, definition);
  }

  return { server, register };
}

const identityParameters = {
  workspaceId: { ...commonSessionParams.sessionId, description: "Workspace ID" },
  sessionId: commonSessionParams.sessionId,
  task: commonSessionParams.task,
} satisfies CommandParameterMap;

type ExampleRow = { sessionId: string; shortId: string; taskId: string };

function input(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error("Invalid selector");
  return value;
}

/** This small synthetic resolver models exact-name priority and unique prefixes.
 * Real commands must reuse the existing resolver and their own project checks.
 */
function select(
  rows: readonly ExampleRow[],
  id: string | undefined,
  task: string | undefined
): ExampleRow {
  if (!id && !task) throw new Error("Missing workspace selector");
  const literal = rows.filter((row) => row.sessionId === id);
  const candidates = !id
    ? rows.filter((row) => row.taskId === task)
    : literal.length
      ? literal
      : rows.filter(
          (row) =>
            row.shortId === id || (/^[0-9a-f]{8,}$/i.test(id) && row.sessionId.startsWith(id))
        );
  const [row] = candidates;
  if (!row || candidates.length !== 1) throw new Error("Unknown or ambiguous workspace");
  if (task && row.taskId !== task) throw new Error("Conflicting task and workspace");
  return row;
}

/** Independent of list. Its workspace option always remains a path. */
export function identityCommand(
  rows: readonly ExampleRow[],
  onRead: (id: string) => void
): CommandDefinition {
  return {
    id: "workspace.lookup",
    category: CommandCategory.WORKSPACE,
    name: "lookup",
    description: "Read a synthetic workspace identity",
    requiresSetup: false,
    parameters: identityParameters,
    execute: async (params) => {
      const current = input(params.workspaceId);
      const legacy = input(params.sessionId);
      if (current && legacy && current !== legacy) throw new Error("Conflicting workspace IDs");
      const row = select(rows, current ?? legacy, input(params.task));
      onRead(row.sessionId);
      return {
        success: true,
        session: { taskId: row.taskId, sessionId: row.sessionId, workspaceId: row.sessionId },
      };
    },
  };
}

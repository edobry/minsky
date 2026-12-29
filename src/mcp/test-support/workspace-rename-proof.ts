import "reflect-metadata";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { registerAllTools } from "../../commands/mcp/start-command";
import { CONNECTOR_CLIENT_NAME } from "../connector-caller";
import { registerSharedCommandsWithMcp } from "../../adapters/mcp/shared-command-integration";
import {
  CommandCategory,
  createSharedCommandRegistry,
  sharedCommandRegistry,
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

export const OLD_LIST = "session.list";
export const NEW_LIST = "workspace.list";

// Legacy discovery is the default. Change catalogs only for a migrated client.
export function createListProofServer(
  operation: CommandDefinition,
  listing: typeof OLD_LIST | typeof NEW_LIST = OLD_LIST
) {
  const proof = createProofServer();
  const alias = listing === OLD_LIST ? NEW_LIST : OLD_LIST;
  proof.register({ ...operation, id: listing }, [alias]);
  return proof;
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
      const row = select(rows, current ?? legacy, input(params.task));
      if (current && legacy) {
        // Resolve independently. The other selector must never disambiguate a prefix.
        const previous = select(rows, legacy, undefined);
        if (row.sessionId !== previous.sessionId) throw new Error("Conflicting workspace IDs");
      }
      onRead(row.sessionId);
      return {
        success: true,
        session: { taskId: row.taskId, sessionId: row.sessionId, workspaceId: row.sessionId },
      };
    },
  };
}

async function list(server: ReturnType<typeof createTestServer>, name: string) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name, version: "1.0.0" });
  try {
    await server.connectTransport(serverSide);
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    return tools;
  } finally {
    await client.close();
  }
}

// Only the isolated inventory process may change the SDK's naming mode.
// Use the registered list schema with an inert handler, even if discovery
// unexpectedly starts executing a tool.
async function listingCases() {
  const command = sharedCommandRegistry.getCommand(OLD_LIST);
  if (!command) throw new Error("Missing list command");
  const cases: Array<{
    mode: string;
    client: string;
    listing: string;
    target: string;
    keys: string[];
    advertised: string[];
    calls: number;
  }> = [];
  for (const [mode, client] of [
    ["underscore", "codex"],
    ["dotted", "test-client"],
    ["auto", "claude-desktop"],
    ["auto", "test-client"],
  ] as const) {
    process.env.MINSKY_MCP_TOOL_NAMES = mode;
    for (const listing of [OLD_LIST, NEW_LIST] as const) {
      let calls = 0;
      const { server } = createListProofServer(
        {
          ...command,
          execute: async () => {
            calls++;
            throw new Error("Discovery invoked list");
          },
        },
        listing
      );
      try {
        const tools = server.getTools();
        const target = tools.get(NEW_LIST);
        if (!target) throw new Error("Missing list alias");
        const keys = [...tools].filter(([, tool]) => tool === target).map(([key]) => key);
        const advertised = (await list(server, client)).map(({ name }) => name);
        cases.push({ mode, client, listing, target: target.name, keys, advertised, calls });
      } finally {
        await server.close();
      }
    }
  }
  return cases;
}

// The startup path registers commands in a singleton. Run it in a disposable
// Bun process so no other test can see or lose partially registered commands.
async function inventory() {
  // Load the optional bootstrap only in this process. A static import registers
  // commands as a side effect even when a caller only wants createProofServer.
  const { registerAllSharedCommands } = await import("../../adapters/shared/commands/index");
  await registerAllSharedCommands();
  const server = createTestServer({
    transportType: "stdio",
    projectContext: { repositoryPath: "/mock/project" },
  });
  try {
    await registerAllTools(new CommandMapper(server));
    const map = server.getTools();
    const definitions = [...new Set(map.values())]
      .filter(({ name }) => name.startsWith("session."))
      .map((tool) => ({
        name: tool.name,
        registered: map.get(tool.name) === tool,
        sameAlias: map.get(toClaudeDesktopName(tool.name)) === tool,
      }));
    const commands = sharedCommandRegistry
      .getAllCommands()
      .filter(({ id }) => id.startsWith("session."))
      .map(({ id, parameters }) => ({
        id,
        parameters: Object.fromEntries(
          Object.entries(parameters).map(([name, def]) => [name, { mcpHidden: !!def.mcpHidden }])
        ),
      }));
    const isLegacy = ({ name }: { name: string }) => /^session[._]/.test(name);
    // Read both default lists before switching modes in this disposable process.
    const local = (await list(server, "claude-code")).filter(isLegacy);
    const connector = (await list(server, CONNECTOR_CLIENT_NAME)).filter(isLegacy);
    return {
      commands,
      definitions,
      keys: [...map.keys()],
      local,
      connector,
      listings: await listingCases(),
    };
  } finally {
    await server.close();
  }
}

if (import.meta.main) {
  process.stdout.write(JSON.stringify(await inventory()));
}

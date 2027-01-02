/**
 * Every argument of every tool a cloud worker may call, as the server lists them: one whose
 * name speaks of a place on the Mac is refused by the route, or is named here as harmless.
 * A tool or an argument added later fails this until someone has decided. The route may refuse
 * names that no listed tool has today.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { CLOUD_WORKER_TOOLS } from "@minsky/domain/session/cloud/worker-tools";
import { sharedCommandRegistry } from "../../adapters/shared/command-registry";
import { registerAllSharedCommands } from "../../adapters/shared/commands/index";
import { registerAllTools } from "../../commands/mcp/start-command";
import { CommandMapper } from "../../mcp/command-mapper";
import { MinskyMCPServer } from "../../mcp/server";
import { toClaudeDesktopName } from "../../mcp/tool-name";
import { PATH_ARGUMENTS } from "./cloud-worker";

const SPEAKS_OF_A_PLACE = /path|file|dir|repo|workspace|folder|root|cwd/i;

/** `tool.argument`, with the reason why it names no place on the Mac. */
const HARMLESS: Record<string, string> = {
  "asks_create.homeResolutionPath":
    "Cockpit Home metadata enum (inline | workspace), not a filesystem path.",
  "asks_edit.homeResolutionPath":
    "Cockpit Home metadata enum (inline | workspace), not a filesystem path.",
};

let listed: Map<string, string[]>;
let before: ReturnType<typeof sharedCommandRegistry.getAllCommands> = [];

// The registration functions write to the process-wide registry, so it is emptied for this
// file and put back afterwards.
beforeAll(async () => {
  before = sharedCommandRegistry.getAllCommands();
  sharedCommandRegistry.clear();
  await registerAllSharedCommands();
  // `forge.*` registers when its module loads.
  for (const command of before) {
    if (!sharedCommandRegistry.getCommand(command.id)) {
      sharedCommandRegistry.registerCommand(command);
    }
  }
  const server = new MinskyMCPServer({
    name: "Test Server",
    version: "1.0.0",
    transportType: "stdio",
    projectContext: { repositoryPath: "/mock/test-repo" },
  });
  await registerAllTools(new CommandMapper(server));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connectTransport(serverTransport);
  const client = new Client({ name: "claude-code", version: "1.0.0" });
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  listed = new Map(
    tools.map((tool) => [
      toClaudeDesktopName(tool.name),
      Object.keys(tool.inputSchema.properties ?? {}),
    ])
  );
  await client.close();
  await server.close();
});

afterAll(() => {
  sharedCommandRegistry.clear();
  for (const command of before) sharedCommandRegistry.registerCommand(command);
});

/** `tool.argument` for every listed argument whose name speaks of a place. */
const placeArguments = () =>
  CLOUD_WORKER_TOOLS.flatMap((tool) =>
    (listed.get(tool) ?? [])
      .filter((name) => SPEAKS_OF_A_PLACE.test(name))
      .map((name) => ({ tool, name, key: `${tool}.${name}` }))
  );

describe("the arguments a cloud worker can send", () => {
  test("every tool of the list is one the server has", () => {
    expect(CLOUD_WORKER_TOOLS.filter((tool) => !listed.has(tool))).toEqual([]);
  });

  test("none that speaks of a place on the Mac is undecided", () => {
    const undecided = placeArguments()
      .filter(({ name, key }) => !PATH_ARGUMENTS.includes(name) && !(key in HARMLESS))
      .map(({ key }) => key);

    expect(undecided).toEqual([]);
  });
});

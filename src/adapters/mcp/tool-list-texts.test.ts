/**
 * mt#6191: the texts of parameters in `tools/list`.
 *
 * Registers every tool as `minsky mcp start` does and asks a real server for its
 * list, as two clients: one on this machine and the claude.ai connector.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { registerAllTools } from "../../commands/mcp/start-command";
import { CommandMapper } from "../../mcp/command-mapper";
import { CONNECTOR_CLIENT_NAME } from "../../mcp/connector-caller";
import { MinskyMCPServer } from "../../mcp/server";
import { toClaudeDesktopName } from "../../mcp/tool-name";
import { sharedCommandRegistry } from "../shared/command-registry";
import { registerAllSharedCommands } from "../shared/commands/index";

/** Twice the largest tool with all texts (5,696 characters when measured). */
const TOOL_CHARACTER_LIMIT = 12_000;

/** The connector gets every text of these, and of no other tool. */
const CONNECTOR_KEEPS_TEXTS = [
  "asks.create",
  "asks.respond",
  "tasks.edit",
  "tasks.spec.patch",
  "tasks.spec.search_replace",
];

/** A text set with `.describe()` at the type, beside a different one on the parameter. */
const DIRECT = "Said at the type.";
const PROBE = "probe.direct_describe";

interface ListedTool {
  name: string;
  description?: string;
  inputSchema: { properties?: Record<string, unknown> };
}

let local: Map<string, ListedTool>;
let connector: Map<string, ListedTool>;
let before: ReturnType<typeof sharedCommandRegistry.getAllCommands> = [];

async function listAs(server: MinskyMCPServer, clientName: string) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connectTransport(serverTransport);
  const client = new Client({ name: clientName, version: "1.0.0" });
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  await client.close();
  return new Map(
    (tools as ListedTool[]).map((tool) => [toClaudeDesktopName(tool.name), tool] as const)
  );
}

function textOf(tools: Map<string, ListedTool>, command: string, parameter: string) {
  const property = tools.get(toClaudeDesktopName(command))?.inputSchema.properties?.[parameter];
  return (property as { description?: string } | undefined)?.description;
}

/** Every parameter of a listed shared command that has a text in the code. */
function parametersWithText(): { command: string; parameter: string; text: string }[] {
  return sharedCommandRegistry
    .getAllCommands()
    .filter((command) => local.has(toClaudeDesktopName(command.id)))
    .flatMap((command) =>
      Object.entries(command.parameters)
        .filter(([name, param]) => name !== "json" && !param.mcpHidden && param.description)
        .map(([parameter, param]) => ({
          command: command.id,
          parameter,
          text: param.description as string,
        }))
    );
}

// The registration functions write to the process-wide registry, so it is
// emptied for this file and put back afterwards.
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
  const mapper = new CommandMapper(server);
  await registerAllTools(mapper);
  mapper.addCommand({
    name: PROBE,
    description: "Probe",
    parameters: z.strictObject({ value: z.string().describe(DIRECT).optional() }),
    paramDescriptions: { value: "Said on the parameter." },
    handler: async () => ({}),
  });

  local = await listAs(server, "claude-code");
  connector = await listAs(server, CONNECTOR_CLIENT_NAME);
  await server.close();
});

afterAll(() => {
  sharedCommandRegistry.clear();
  for (const command of before) sharedCommandRegistry.registerCommand(command);
});

describe("texts of parameters in the tool list (mt#6191)", () => {
  test("every parameter with a text has one for a client on this machine", () => {
    const expected = parametersWithText();
    const missing = expected
      .filter(({ command, parameter }) => !textOf(local, command, parameter))
      .map(({ command, parameter }) => `${command}.${parameter}`);

    expect(expected.length).toBeGreaterThan(900);
    expect(missing).toEqual([]);
  });

  test("shows the texts the spec names", () => {
    expect(textOf(local, "asks.create", "severity")).toBeTruthy();
    expect(textOf(local, "tasks.edit", "specFile")).toBeTruthy();
    expect(textOf(local, "session.pr.merge", "bypassReason")).toBeTruthy();
  });

  test("the spec section accepts a bare name or a Markdown heading", () => {
    for (const tools of [local, connector]) {
      const description = textOf(tools, "tasks.spec.get", "section");
      expect(description).toContain('"Summary"');
      expect(description).toContain('"## Summary"');
    }
  });

  test("a hidden parameter does not appear for either client", () => {
    for (const tools of [local, connector]) {
      const found = [...tools.values()].filter(
        (tool) => tool.inputSchema.properties?.["callerActorId"] !== undefined
      );
      expect(found).toEqual([]);
    }
  });

  test("a text set at the type is kept as it is", () => {
    expect(textOf(local, PROBE, "value")).toBe(DIRECT);
    expect(textOf(connector, PROBE, "value")).toBe(DIRECT);
  });

  test("the connector gets every text of the named tools", () => {
    for (const command of CONNECTOR_KEEPS_TEXTS) {
      const name = toClaudeDesktopName(command);
      const listed = local.get(name);
      expect(listed).toBeDefined();
      expect(connector.get(name)).toEqual(listed as ListedTool);
    }
    expect(textOf(connector, "tasks.edit", "accounting")).toContain("Only after a refusal");
  });

  test("the connector's other tools get no text from the parameter", () => {
    const added = parametersWithText().filter(
      ({ command, parameter, text }) =>
        !CONNECTOR_KEEPS_TEXTS.includes(command) && textOf(connector, command, parameter) === text
    );
    // Texts a command also sets at the type reached the list before and still do.
    const atType = added.filter(({ command, parameter }) => {
      const schema = sharedCommandRegistry.getCommand(command)?.parameters[parameter]?.schema;
      const emitted = z.toJSONSchema(schema as z.ZodType, { unrepresentable: "any" });
      return (emitted as { description?: string }).description !== undefined;
    });

    expect(added).toEqual(atType);
  });

  test(`no tool is above ${TOOL_CHARACTER_LIMIT} characters`, () => {
    const over = [...local.values()]
      .map((tool) => ({ name: tool.name, characters: JSON.stringify(tool).length }))
      .filter((tool) => tool.characters > TOOL_CHARACTER_LIMIT);

    expect(over).toEqual([]);
  });
});

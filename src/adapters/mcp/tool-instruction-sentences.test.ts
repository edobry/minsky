/**
 * mt#6236: instructions an agent needs while it holds a tool, carried by the tool's own text.
 *
 * Registers every tool as `minsky mcp start` does and reads the list a real server gives a
 * client on this machine, so an override that hides a command's description fails here.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { registerAllTools } from "../../commands/mcp/start-command";
import { CommandMapper } from "../../mcp/command-mapper";
import { MinskyMCPServer } from "../../mcp/server";
import { toClaudeDesktopName } from "../../mcp/tool-name";
import { sharedCommandRegistry } from "../shared/command-registry";
import { registerAllSharedCommands } from "../shared/commands/index";

interface ListedTool {
  name: string;
  description?: string;
  inputSchema: { properties?: Record<string, { description?: string }> };
}

let listed: Map<string, ListedTool>;
let before: ReturnType<typeof sharedCommandRegistry.getAllCommands> = [];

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
  await registerAllTools(new CommandMapper(server));

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connectTransport(serverTransport);
  const client = new Client({ name: "claude-code", version: "1.0.0" });
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  await client.close();
  await server.close();
  listed = new Map(
    (tools as ListedTool[]).map((tool) => [toClaudeDesktopName(tool.name), tool] as const)
  );
});

afterAll(() => {
  sharedCommandRegistry.clear();
  for (const command of before) sharedCommandRegistry.registerCommand(command);
});

const toolOf = (command: string) => listed.get(toClaudeDesktopName(command));

const DISCONNECT_RULE = "`.minsky/rules/mcp-disconnect-cadence.mdc`";
const DISPATCH_RULE = "`.minsky/rules/subagent-dispatch-cadence.mdc`";

const INSTRUCTIONS_TEXT =
  "Specific work instructions for the subagent. A ban in here carries its basis and an " +
  'explicit licence to falsify it ("do not attempt X because <the channel you checked>; if ' +
  "that basis doesn't hold, say so and proceed\"): bare, it strips the worker of standing to " +
  "correct you. Before you write that something is impossible or unavailable, run one search " +
  "for the capability itself, not the mechanism you already ruled out. If you call in a " +
  "stronger model because you are stuck, name its reporting register here: receipts " +
  "(narrated checkpoints, verification evidence inline, report before a consequential move), " +
  "whatever the model.";

describe("the worker's instructions field, as the tool list carries it (mt#6236)", () => {
  test.each(["session.generate_prompt", "tasks.dispatch"])("%s", (command) => {
    expect(toolOf(command)?.inputSchema.properties?.["instructions"]?.description).toBe(
      INSTRUCTIONS_TEXT
    );
  });
});

describe("tool descriptions, as the tool list carries them (mt#6236)", () => {
  test.each([
    [
      "tasks.create",
      "Create a new task. A task is for durable work: work that needs a spec, a status, a PR " +
        "or an audit trail. Short-lived steps of the current turn belong on your client's own " +
        "to-do list; inside a skill chain, neither.",
    ],
    [
      "validate.lint",
      "Run ESLint and return structured results. Do not spend turns hand-fixing formatting " +
        "that the linter fixes by itself (spacing, trailing commas, import order, " +
        "indentation): `.minsky/rules/ai-linter-autofix-guideline.mdc`.",
    ],
    [
      "validate.typecheck",
      "The explicit type check; never run `bun run tsc` by hand. In Claude Code, hooks run " +
        "the checker by themselves. Runs the TypeScript type checker and returns structured " +
        "results.",
    ],
    [
      "debug.systemInfo",
      `Get system information about the MCP server. How to read \`mcpDisconnects\`: ${
        DISCONNECT_RULE
      }; \`subagentDispatches\`: ${DISPATCH_RULE}.`,
    ],
  ])("%s", (command, description) => {
    expect(toolOf(command)?.description).toBe(description);
  });

  test.each([
    [
      "tasks.dispatch-recover",
      `To look into failed or lost workers (outcome classes, thresholds, queries), read ${
        DISPATCH_RULE
      }.`,
    ],
    [
      "mcp.status",
      `To look into lost connections (cause classes, thresholds, how to read the logs), read ${
        DISCONNECT_RULE
      }.`,
    ],
    ["credentials.request", "Then poll credentials.request-status for the answer."],
    ["credentials.request-status", "On `declined`, do not ask again."],
  ])("%s ends with its sentence", (command, sentence) => {
    expect(toolOf(command)?.description).toEndWith(` ${sentence}`);
  });
});

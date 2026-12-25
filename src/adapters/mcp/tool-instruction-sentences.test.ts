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

async function rawTools(client: Client): Promise<Map<string, ListedTool>> {
  const { tools } = await client.listTools();
  return new Map((tools as ListedTool[]).map((tool) => [tool.name, tool]));
}

let listed: Map<string, ListedTool>;
let dotted: Map<string, ListedTool>;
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
  const previous = process.env.MINSKY_MCP_TOOL_NAMES;
  try {
    process.env.MINSKY_MCP_TOOL_NAMES = "underscore";
    listed = await rawTools(client);
    process.env.MINSKY_MCP_TOOL_NAMES = "dotted";
    dotted = await rawTools(client);
  } finally {
    if (previous === undefined) delete process.env.MINSKY_MCP_TOOL_NAMES;
    else process.env.MINSKY_MCP_TOOL_NAMES = previous;
    await client.close();
    await server.close();
  }
});

afterAll(() => {
  sharedCommandRegistry.clear();
  for (const command of before) sharedCommandRegistry.registerCommand(command);
});

const toolOf = (command: string) => listed.get(toClaudeDesktopName(command));

const readRule = (name: string) =>
  `read the rule \`${name}\` if available (use the listed MCP tool \`rules_get\` or \`rules.get\` ` +
  `in the server's working directory or check \`.minsky/rules/${name}.mdc\` in your project)`;
// A fresh project lacks this rule. Both mcp.status and debug.systemInfo must qualify the advice.
const DISCONNECT_RULE = readRule("mcp-disconnect-cadence");
const DISPATCH_RULE = readRule("subagent-dispatch-cadence");

const INSTRUCTIONS_TEXT = [
  "Specific work instructions for the subagent.",
  "Give every ban in here its basis and an explicit licence to falsify it",
  '("do not attempt X because <your basis>; if that basis doesn\'t hold, say so and proceed"):',
  "bare, it strips the worker of standing to correct you.",
  "Before you write a negative conclusion in here (blocked, unavailable, not there), run one",
  "search for the capability itself, not the mechanism you already ruled out.",
  'Name the channel you checked ("verified unavailable via <channel>"), never a bare "blocked".',
  "If this dispatch is an escalation to Opus (you are struggling: the same tool error twice,",
  "an architecture question you cannot resolve, multi-file reasoning that is not converging;",
  "or it is a deep investigation), name its reporting register here: receipts (narrated",
  "checkpoints, verification evidence inline, report before a consequential move), whatever",
  "the model tier.",
].join(" ");

describe("the worker's instructions field, as the tool list carries it (mt#6236)", () => {
  test.each(["session.generate_prompt", "tasks.dispatch"])("%s", (command) => {
    expect(toolOf(command)?.inputSchema.properties?.["instructions"]?.description).toBe(
      INSTRUCTIONS_TEXT
    );
  });
});

describe("tool descriptions, as the tool list carries them (mt#6236)", () => {
  test.each(["mcp.status", "tasks.dispatch-recover", "validate.lint", "debug.systemInfo"])(
    "%s names the lookup that the client actually receives in both modes",
    (command) => {
      expect(listed.has("rules_get")).toBe(true);
      expect(dotted.has("rules.get")).toBe(true);
      expect(listed.get(toClaudeDesktopName(command))?.description).toContain("`rules_get`");
      expect(dotted.get(command)?.description).toContain("`rules.get`");
    }
  );

  test.each([
    [
      "tasks.create",
      "Create a new task. A task is for durable work: work that needs a spec, a status, a PR " +
        "or an audit trail. Ephemeral items belong on your client's own to-do list. While a " +
        "skill chain is driving the work, its task is the list: keep no second to-do list, and " +
        "file no task just to track its steps.",
    ],
    [
      "validate.lint",
      "Run ESLint and return structured results. Do not make repeated attempts to hand-fix " +
        "minor formatting that the project's linter autofix handles (spacing, trailing commas, " +
        "import sorting, indentation) when the code is otherwise correct: " +
        `${readRule("ai-linter-autofix-guideline")}.`,
    ],
    [
      "validate.typecheck",
      "The explicit type check. In the Minsky repository, never run `bun run tsc` by hand, " +
        "and in Claude Code its hooks run the checker by themselves. Runs the TypeScript type " +
        "checker and returns structured results.",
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
      `To investigate subagent outcomes (outcome classes, escalation thresholds, SQL queries), ${
        DISPATCH_RULE
      }.`,
    ],
    [
      "mcp.status",
      "To investigate MCP disconnects (cause classes, escalation thresholds, " +
        `log-reading recipes), ${DISCONNECT_RULE}.`,
    ],
    ["credentials.request", "Then poll credentials.request-status for the answer."],
    ["credentials.request-status", "On `declined`, do not ask again."],
  ])("%s ends with its sentence", (command, sentence) => {
    const description = toolOf(command)?.description;
    expect(description).toEndWith(` ${sentence}`);
    expect(description?.split(sentence)).toHaveLength(2);
  });
});

describe("the fields an agent needs for an ask, as the tool list carries them (mt#6237)", () => {
  test.each([
    ["asks.respond", ["chat", "quote", "option"]],
    ["asks.create", ["downsideIfWrong"]],
  ])("%s", (command, fields) => {
    const properties = toolOf(command)?.inputSchema.properties;
    for (const field of fields) expect(properties?.[field]?.description).toBeTruthy();
  });
});

describe("tasks.edit, as the tool list carries it (mt#6189)", () => {
  test("does not offer `spec`, which opens an editor an agent cannot use", () => {
    const properties = toolOf("tasks.edit")?.inputSchema.properties ?? {};
    expect(Object.keys(properties)).toContain("specContent");
    expect(Object.keys(properties)).not.toContain("spec");
  });
});

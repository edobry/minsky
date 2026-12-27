/**
 * mt#6160: sentences an agent needs at the moment it holds a tool's description. Read from
 * the tool list as the mapper hands it to the server.
 */
import { describe, expect, test } from "bun:test";
import { CommandMapper } from "../../mcp/command-mapper";
import type { MinskyMCPServer, ToolDefinition } from "../../mcp/server";
import { asksCreateParams } from "../shared/commands/asks";
import { registerTasksCommands } from "../shared/commands/tasks-modular";
import { registerMemoryCommands } from "../shared/commands/memory/index";
import { registerMemoryTools } from "./memory";
import { registerTaskTools } from "./tasks";
import { convertParametersToZodSchema } from "./shared-command-integration";

function toolList(): Map<string, ToolDefinition> {
  const tools = new Map<string, ToolDefinition>();
  const server = {
    addTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
  } as unknown as MinskyMCPServer;
  const mapper = new CommandMapper(server);
  registerTasksCommands();
  registerMemoryCommands();
  registerTaskTools(mapper);
  registerMemoryTools(mapper);
  return tools;
}

const TOOLS = toolList();
const description = (name: string) => TOOLS.get(name)?.description ?? "";

describe("where to go instead (mt#6160)", () => {
  test("memory_update names memory_patch", () => {
    expect(description("memory.update")).toContain("`memory_patch`");
  });

  test.each(["tasks.get", "tasks.edit"])("%s names the two bulk tools", (name) => {
    expect(description(name)).toContain("`refs_status`");
    expect(description(name)).toContain("change kind or tags on many tasks");
    expect(description(name)).toContain("`tasks_bulk-edit`");
  });

  test("the reading tool leads with the reading tool", () => {
    const text = description("tasks.get");
    expect(text.indexOf("`refs_status`")).toBeLessThan(text.indexOf("`tasks_bulk-edit`"));
  });

  test.each([
    "tasks.spec.get",
    "memory.search",
    "memory.get",
    "memory.list",
    "memory.create",
    "memory.update",
    "memory.patch",
    "memory.similar",
    "memory.supersede",
    "memory.lineage",
  ])("%s answers without a link and names refs_status", (name) => {
    expect(description(name)).toContain("`refs_status`");
  });
});

// Characters each sentence adds to the tool list, as the pull request states them.
describe("what the sentences cost (mt#6160)", () => {
  const added = (name: string, before: string) => {
    const text = description(name);
    return text.slice(text.indexOf(before) + before.length).length;
  };

  test.each([
    ["tasks.get", "Get a specific task by ID", 95],
    ["tasks.edit", "use tasks.spec.patch instead.", 94],
    ["tasks.spec.get", "Get the specification for a task", 39],
    ["memory.search", "with similarity scores.", 38],
    ["memory.update", "for `id`.", 42 + 38],
  ])("%s", (name, before, limit) => {
    expect(description(name)).toContain(before);
    expect(added(name, before)).toBeLessThanOrEqual(limit);
  });
});

describe("asks_create parameters, as the tool list carries them (mt#6160)", () => {
  const mapper = new CommandMapper({} as unknown as MinskyMCPServer);
  const schema = mapper.zodToJsonSchema(convertParametersToZodSchema(asksCreateParams));
  const text = (name: string) =>
    (schema.properties as Record<string, { description?: string }>)[name]?.description ?? "";

  test.each([
    // mt#6254: the rule's whole exception, both sentences.
    ["severity", "while they are actively responding", 304],
    ["question", "what each option does", 150],
  ])("%s carries its sentence", (name, part, limit) => {
    expect(text(name)).toContain(part);
    expect(text(name).length).toBeLessThanOrEqual(limit);
  });

  test("severity says first when to set it", () => {
    expect(text("severity")).toStartWith("Set it for a production incident");
    expect(text("severity")).toContain("Leave it out while");
  });
});

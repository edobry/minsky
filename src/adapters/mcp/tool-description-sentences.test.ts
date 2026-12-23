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
    expect(description(name)).toContain("`tasks_bulk-edit`");
    expect(description(name)).toContain("`refs_status`");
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

describe("asks_create parameters (mt#6160)", () => {
  test("severity: leave it out while the user is answering here", () => {
    expect(asksCreateParams.severity.description).toContain("while the user is answering");
  });

  test("question: carries the short checklist", () => {
    const text = asksCreateParams.question.description;
    expect(text).toContain("recommend one");
    expect(text).toContain("what each option does");
  });
});

import { describe, expect, test } from "bun:test";
import { FakeTaskService } from "@minsky/domain/tasks/fake-task-service";
import { CommandMapper } from "../../mcp/command-mapper.ts";
import type { MinskyMCPServer, ToolDefinition } from "../../mcp/server.ts";
import { MCP_CATEGORY_ADAPTERS } from "../../commands/mcp/discovery-config.ts";
import {
  CommandCategory,
  createSharedCommandRegistry,
  type InferParams,
} from "../shared/command-registry.ts";
import { TasksGetCommand } from "../shared/commands/tasks/crud-commands.ts";
import { registerTasksCommands } from "../shared/commands/tasks-modular.ts";

type TaskAdapter = typeof import("./tasks.ts").registerTaskTools;

const taskId = "mt#101";
const spec = "## Plan\nTake $& and $1 literally 👩🏽‍🔧\n部署\n";
const marker = "[see spec field]";
const prefix = `Task ${taskId} retrieved\n\nDirections: build boats\n\nSubtasks: 1 of 2 done\n\nSpec:\n`;
const suffix = "\n\nSession: w123 [ACTIVE] (healthy)\n  Last activity: 2026-12-23";
const read = { taskId, includeSpec: true };
const view = { ...read, modelView: true };
const raw = {
  success: true,
  taskId,
  spec,
  message: `${prefix}${spec}${suffix}`,
  task: { id: taskId, title: spec },
  directions: { lines: ["build boats"] },
  subtasks: { total: 2, done: 1 },
  peerActivity: { claims: [{ actorId: "peer" }] },
  session: { sessionId: "w123", status: "ACTIVE", liveness: "healthy" },
};

function registeredTools(registry: ReturnType<typeof createSharedCommandRegistry>) {
  const tools = new Map<string, ToolDefinition>();
  const mapper = new CommandMapper({
    addTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
  } as unknown as MinskyMCPServer);
  const adapters: TaskAdapter[] = MCP_CATEGORY_ADAPTERS[CommandCategory.TASKS] ?? [];
  for (const register of adapters) register(mapper, undefined, registry);
  return tools;
}

function taskTool(answer?: unknown) {
  const service = new FakeTaskService({
    initialTasks: [{ id: taskId, title: "Boats", status: "READY", spec }],
  });
  const command = new TasksGetCommand(undefined, undefined, () => service);
  const registry = createSharedCommandRegistry();
  const calls: Record<string, unknown>[] = [];
  registry.registerCommand({
    id: command.id,
    name: command.name,
    category: command.category,
    description: command.description,
    parameters: command.parameters,
    requiresSetup: false,
    execute: async (params, context) => {
      calls.push(params);
      return answer === undefined ? command.execute(params, context) : answer;
    },
  });
  const tools = registeredTools(registry);
  const tool = tools.get(command.id);
  if (!tool?.handler) throw new Error("Missing tasks.get handler");
  return {
    command,
    call: tool.handler,
    schema: tool.inputSchema,
    description: tool.description,
    calls,
  };
}

describe("tasks.get model view", () => {
  test("only the task read offers the option across the task registry", () => {
    const registry = createSharedCommandRegistry();
    registerTasksCommands(undefined, registry);
    const tools = [...registeredTools(registry).values()];

    const offered = tools.filter(
      ({ inputSchema }) =>
        inputSchema &&
        "properties" in inputSchema &&
        inputSchema.properties &&
        typeof inputSchema.properties === "object" &&
        "modelView" in inputSchema.properties
    );
    expect(offered.map(({ name }) => name)).toEqual(["tasks.get"]);
  });

  test("refuses to shadow an existing command parameter", () => {
    const registry = createSharedCommandRegistry();
    const command = new TasksGetCommand();
    registry.registerCommand({
      id: command.id,
      name: command.name,
      category: command.category,
      description: command.description,
      parameters: { ...command.parameters, modelView: command.parameters.includeSpec },
      execute: async () => raw,
    });

    expect(() => registeredTools(registry)).toThrow("modelView would shadow");
  });

  test("shows the single-copy call at selection without growing the two descriptions", () => {
    const { description, schema } = taskTool();
    // Keep the bulk guidance within its own limit and put the full recipe on the option.
    expect(description).toContain("Get a specific task by ID");
    expect(description).toContain("See modelView.");
    expect(description).toContain("Statuses? `refs_status`");
    expect(description).toContain("tasks_bulk-edit");
    const option = (schema as { properties: { modelView: { description: string } } }).properties
      .modelView.description;
    expect(option).toContain("With includeSpec and modelView true, read spec.");
    // Ambiguous messages are left intact, so the option cannot promise a single copy.
    expect(option).toContain("Replace exact message copy if unambiguous.");
    expect(option).toContain("Omit modelView for message only.");
    // The combined UTF-8 size of the two descriptions before the guidance changed.
    const previousBytes = 246;
    expect(Buffer.byteLength(description + option)).toBeLessThanOrEqual(previousBytes);
  });

  test("advertises an MCP opt-in and leaves the shared command and its input intact", async () => {
    const { command, call, calls, schema } = taskTool();
    expect(schema).toMatchObject({
      properties: {
        modelView: { type: "boolean", description: expect.stringContaining("includeSpec") },
      },
    });
    expect(command.parameters).not.toHaveProperty("modelView");
    const original = await call(read);
    const projected = await call(view);
    const disabled = await call({ ...read, modelView: false });
    expect(disabled).toStrictEqual(original);
    expect(original).toMatchObject({ spec, message: expect.stringContaining(spec) });
    expect(projected).toMatchObject({ spec, message: expect.stringContaining(marker) });
    expect(projected).toMatchObject({ message: expect.not.stringContaining(spec) });
    if (
      !original ||
      typeof original !== "object" ||
      !("message" in original) ||
      typeof original.message !== "string"
    )
      throw new Error("Expected a task message");
    const field = "\n\nSpec:\n";
    expect(projected).toStrictEqual({
      ...original,
      message: original.message.replace(`${field}${spec}`, () => `${field}${marker}`),
    });
    const saved =
      Buffer.byteLength(JSON.stringify(original)) - Buffer.byteLength(JSON.stringify(projected));
    expect(saved).toBe(
      Buffer.byteLength(JSON.stringify(spec)) - Buffer.byteLength(JSON.stringify(marker))
    );
    // Measure the command-backed response and pay for the extra flag in the same
    // compact JSON representation. A smaller response alone can be a net loss.
    const requestGrowth =
      Buffer.byteLength(JSON.stringify(view)) - Buffer.byteLength(JSON.stringify(read));
    expect({ requestGrowth, saved, net: saved - requestGrowth }).toEqual({
      requestGrowth: 17,
      saved: 43,
      net: 26,
    });
    expect(calls).toEqual(Array.from({ length: 3 }, () => expect.objectContaining(read)));
    const [normal, optedIn] = calls;
    if (!normal || !optedIn) throw new Error("Expected both task reads");
    expect(optedIn).toEqual(normal);
    expect(calls[2]).toEqual(normal);
    expect(optedIn).not.toHaveProperty("modelView");
  });

  test("the CLI still shows the full spec in its message", async () => {
    const { command } = taskTool();
    const params = { ...read, json: false } as InferParams<typeof command.parameters>;
    expect(await command.execute(params, { interface: "cli", format: "text" })).toContain(spec);
  });

  test("rejects invalid modelView before executing", async () => {
    const { call, calls } = taskTool(raw);
    await expect(call({ ...read, modelView: "maybe" })).rejects.toThrow("modelView");
    expect(calls).toEqual([]);
  });

  test("keeps the raw answer for existing callers and metadata reads", async () => {
    const { call } = taskTool(raw);
    expect(await call(read)).toBe(raw);
    expect(await call({ ...read, modelView: false })).toBe(raw);
    expect(await call({ taskId, modelView: true })).toBe(raw);
  });

  test.each(["", suffix, "\n\nSession: (none)"])(
    "restores every field with trailing text %j",
    async (tail) => {
      const answer = { ...raw, message: `${prefix}${spec}${tail}` };
      const before = JSON.stringify(answer);
      const projected = (await taskTool(answer).call(view)) as typeof answer;
      expect(projected).toEqual({ ...raw, message: `${prefix}${marker}${tail}` });
      const restored = {
        ...projected,
        message: projected.message.replace(marker, () => projected.spec),
      };
      expect(JSON.stringify(restored)).toBe(before);
      expect(JSON.stringify(answer)).toBe(before);
    }
  );

  test.each([
    ["error", { ...raw, success: false }],
    ["error field", { ...raw, error: "missing data" }],
    ["tool error", { ...raw, isError: true }],
    ["missing", { ...raw, spec: undefined }],
    ["empty", { ...raw, spec: "" }],
    ["mismatch", { ...raw, spec: spec.trimEnd() }],
    ["unrelated", { ...raw, message: spec }],
    ["extra text", { ...raw, message: `${prefix}${spec}more` }],
    ["ambiguous", { ...raw, message: `${prefix}${spec}${prefix}${spec}` }],
    ["marker collision", { ...raw, message: raw.message.replace("build boats", marker) }],
    ["unknown workspace text", { ...raw, message: `${raw.message}\nadditional context` }],
    ["unrelated message", { ...raw, message: raw.message.replace("retrieved", "edited") }],
    ["other task", { ...raw, taskId: "mt#102" }],
    ["non-JSON", raw.message],
    ["null", null],
  ])("passes through %s unchanged", async (_reason, answer) => {
    expect(await taskTool(answer).call(view)).toBe(answer);
  });
});

import "reflect-metadata";
import { expect, test } from "bun:test";
import { FakePersistenceProvider } from "@minsky/domain/persistence/fake-persistence-provider";
import {
  CommandCategory,
  createSharedCommandRegistry,
  type CommandExecutionContext,
} from "../../command-registry";
import { ToolsSearchCommand, ToolsSimilarCommand } from "./similarity-commands";

const readKey = "session_read_file";
const readId = "session.read_file";
const sharedId = "session.edit-file";
const nativeId = "session.edit_file";
const methods = [
  { id: readId, description: "Read zircon", keys: [readId, readKey] },
  { id: nativeId, description: "Edit zircon", keys: [nativeId, "session_edit_file"] },
  { id: sharedId, description: "Edit zircon", keys: [sharedId, "session_edit-file"] },
];
const context: CommandExecutionContext = { interface: "mcp", getMcpCatalog: () => methods };

test("a native seed resolves by either registered key and excludes itself before the limit", async () => {
  const command = new ToolsSimilarCommand(() => new FakePersistenceProvider());
  for (const toolId of [readId, readKey]) {
    const actual = await command.execute(
      { toolId, limit: 2, threshold: undefined, details: true, json: true },
      context
    );
    if (typeof actual === "string") throw new Error("Expected JSON");
    expect(actual.results.map((tool) => tool.id)).toEqual([sharedId, nativeId]);
    expect(actual.results.map((tool) => tool.description)).toEqual(["Edit zircon", "Edit zircon"]);
  }
});

const taskId = "tasks.list";
const privateId = "session.inspect";
const task = { id: taskId, description: "List zircon", keys: [taskId, "tasks_list"] };
const search = {
  query: "zircon",
  limit: 1,
  threshold: undefined,
  details: true,
  json: true,
  quiet: true,
  category: CommandCategory.SESSION,
};

function registryWithDistractors() {
  const registry = createSharedCommandRegistry();
  for (const id of [taskId, privateId]) {
    registry.registerCommand({
      id,
      name: "zircon",
      category: id === taskId ? CommandCategory.TASKS : CommandCategory.SESSION,
      description: "Private description",
      parameters: {},
      execute: async () => {
        throw new Error("Unexpected invocation");
      },
    });
  }
  return registry;
}

test("search limits within the current category, with no shared or stale details", async () => {
  const command = new ToolsSearchCommand(() => new FakePersistenceProvider(), {
    registry: registryWithDistractors(),
  });
  const scope = {
    ...context,
    getMcpCatalog: () => [task, ...methods.filter((row) => row.id === readId)],
  };
  const actual = await command.execute(search, scope);
  expect(actual).toEqual({
    success: true,
    details: true,
    count: 1,
    results: [
      {
        id: readId,
        name: "read_file",
        category: CommandCategory.SESSION,
        description: "Read zircon",
        score: 0.5,
      },
    ],
  });
});

test("missing or expired MCP views never restore the shared registry", async () => {
  const getProvider = () => new FakePersistenceProvider();
  const options = { registry: registryWithDistractors() };
  const similar = new ToolsSimilarCommand(getProvider, options);
  const find = new ToolsSearchCommand(getProvider, options);
  for (const ctx of [{ interface: "mcp" }, { interface: "mcp", getMcpCatalog: () => [] }]) {
    const response = await find.execute({ ...search, category: undefined }, ctx);
    expect(response).toEqual({ success: true, details: true, results: [], count: 0 });
    const denied = await similar.execute(
      { toolId: privateId, limit: 1, json: true, details: true, threshold: undefined },
      ctx
    );
    expect(denied).toEqual(response);
  }
});

test("registered spelling and current server metadata survive text and JSON formatting", async () => {
  const command = new ToolsSearchCommand(() => new FakePersistenceProvider(), {
    registry: registryWithDistractors(),
  });
  let views = 0;
  const getMcpCatalog = () => {
    views += 1;
    return methods.map((row) => ({ ...row, description: "Other server" }));
  };
  const params = { ...search, query: readKey, json: false };
  const message = await command.execute(params, { ...context, getMcpCatalog });
  expect(message).toContain("read_file [session.read_file]");
  expect(message).toContain("Description: Other server");
  const response = await command.execute(
    { ...params, details: false },
    { ...context, format: "json", getMcpCatalog }
  );
  if (typeof response === "string") throw new Error("Expected a structured result");
  expect(response.results.map((row) => row.id)).toEqual([readId]);
  expect(JSON.stringify(response)).not.toContain("Other server");
  expect(views).toBe(2);
  const cli = await command.execute(
    { ...params, query: "nonexistentquartz", details: false },
    { interface: "cli" }
  );
  expect(cli).toBe('No tools found matching: "nonexistentquartz"');
});

test("matched shared definitions keep their declared names and categories in MCP results", async () => {
  const registry = registryWithDistractors();
  const definitions = [
    { id: "asks.list", name: "list", category: CommandCategory.TOOLS },
    { id: "session.pr.create", name: "create", category: CommandCategory.SESSION },
  ];
  const description = "Matching public definition";
  const own = definitions.map(({ id }) => ({ id, description, keys: [id] }));
  for (const definition of definitions) {
    registry.registerCommand({
      ...definition,
      parameters: {},
      description,
      execute: async () => {
        throw new Error("Unexpected execution");
      },
    });
  }
  const command = new ToolsSearchCommand(() => new FakePersistenceProvider(), { registry });
  const getMcpCatalog = () => [...own, task];
  for (const { id, name, category } of definitions) {
    const hit = await command.execute(
      { ...search, query: id, category },
      { ...context, getMcpCatalog }
    );
    if (typeof hit === "string") throw new Error("Expected structured output");
    expect(hit.results).toEqual([{ id, name, category, description, score: 1 }]);
  }
  const other = await command.execute(
    { ...search, query: taskId, category: CommandCategory.TASKS },
    { ...context, getMcpCatalog }
  );
  if (typeof other === "string") throw new Error("Expected structured output");
  expect(other.results).toEqual([
    {
      id: taskId,
      name: "list",
      category: CommandCategory.TASKS,
      description: task.description,
      score: 1,
    },
  ]);
});

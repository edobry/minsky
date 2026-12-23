/* eslint-disable custom/no-real-fs-in-tests -- the defect is that the REAL file
 * tools overwrite a file on disk when told "false" as text; only a real
 * directory shows whether the file survived. Same precedent as
 * session-workspace.write-file.test.ts: an isolated mkdtemp dir, removed in
 * afterEach. */
/**
 * mt#6139: the text "false" for a boolean of a tool registered directly with
 * `CommandMapper.addCommand`. Every case goes through the real mapper and the
 * tool definition it hands to the server, the way a call arrives.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { detectSuspiciousCollapse } from "@minsky/domain/ai/edit-pattern-utils";
import { CommandMapper } from "../../mcp/command-mapper";
import type { MinskyMCPServer, ToolDefinition } from "../../mcp/server";
import { registerSessionEditTools } from "./session-edit-tools";
import { registerSessionFileTools } from "./session-files";
import { decideSpecPatchOutcome, registerTaskEditTools } from "./task-edit-tools";

const SESSION_ID = "test-session";
const SOURCE = "source.txt";
const TARGET = "target.txt";
const MOVE = "session.move_file";
const SEARCH_REPLACE = "session.search_replace";
const SPEC_PATCH = "tasks.spec.patch";

function makeMapper() {
  const tools = new Map<string, ToolDefinition>();
  const server = {
    addTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
  } as unknown as MinskyMCPServer;
  return { mapper: new CommandMapper(server), tools };
}

async function call(
  tools: Map<string, ToolDefinition>,
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const tool = tools.get(name);
  if (!tool) throw new Error(`${name} was not registered`);
  const handler = tool.handler ?? (await tool.getHandler?.());
  if (!handler) throw new Error(`${name} has no handler`);
  return (await handler(args)) as Record<string, unknown>;
}

describe("boolean sent as text to the registered file tools (mt#6139)", () => {
  let dir: string;
  let tools: Map<string, ToolDefinition>;

  const read = (name: string) => String(readFileSync(join(dir, name), "utf8"));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mt6139-"));
    writeFileSync(join(dir, SOURCE), "source");
    writeFileSync(join(dir, TARGET), "target");
    const provider = {
      getSession: async () => ({ session: SESSION_ID }),
      getRepoPath: async () => dir,
    };
    const container = {
      has: (key: string) => key === "sessionProvider",
      get: () => provider,
    } as unknown as Parameters<typeof registerSessionFileTools>[1];
    const made = makeMapper();
    tools = made.tools;
    registerSessionFileTools(made.mapper, container);
    registerSessionEditTools(made.mapper, container);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test.each([false, "false"])("move_file keeps the target on overwrite %p", async (overwrite) => {
    const result = await call(tools, MOVE, {
      sessionId: SESSION_ID,
      sourcePath: SOURCE,
      targetPath: TARGET,
      overwrite,
    });

    expect(result.success).toBe(false);
    expect(read(TARGET)).toBe("target");
  });

  test.each([false, "false"])("rename_file keeps the target on overwrite %p", async (overwrite) => {
    const result = await call(tools, "session.rename_file", {
      sessionId: SESSION_ID,
      path: SOURCE,
      newName: TARGET,
      overwrite,
    });

    expect(result.success).toBe(false);
    expect(read(TARGET)).toBe("target");
  });

  test.each([false, "false"])("search_replace refuses 2 matches on replace_all %p", async (all) => {
    writeFileSync(join(dir, SOURCE), "a a");

    const result = await call(tools, SEARCH_REPLACE, {
      sessionId: SESSION_ID,
      path: SOURCE,
      search: "a",
      replace: "b",
      replace_all: all,
    });

    expect(result.success).toBe(false);
    expect(read(SOURCE)).toBe("a a");
  });

  test.each([false, "false"])("search_replace refuses growth on allow_growth %p", async (grow) => {
    writeFileSync(join(dir, SOURCE), "a a");

    const result = await call(tools, SEARCH_REPLACE, {
      sessionId: SESSION_ID,
      path: SOURCE,
      search: "a",
      replace: "aaaaaaaaaa",
      replace_all: true,
      allow_growth: grow,
    });

    expect(result.success).toBe(false);
    expect(read(SOURCE)).toBe("a a");
  });

  test("'yes' is refused, naming the tool and the parameter and not the value", async () => {
    const refused = call(tools, MOVE, {
      sessionId: SESSION_ID,
      sourcePath: SOURCE,
      targetPath: TARGET,
      overwrite: "yes",
    });

    await expect(refused).rejects.toThrow(
      `Invalid value for parameter "overwrite" of "${MOVE}": expected a boolean`
    );
    await expect(refused).rejects.not.toThrow("yes");
    expect(read(TARGET)).toBe("target");
  });
});

describe("boolean sent as text to the registered tasks.spec.patch (mt#6139)", () => {
  const spec = "## Summary\n\nOriginal line.\n";

  function register() {
    const writes: unknown[] = [];
    const taskService = {
      getTaskSpecContent: async () => ({ content: spec, specPath: "spec", task: {} }),
      updateTask: async (_id: string, updates: unknown) => {
        writes.push(updates);
        return { id: "mt#1" };
      },
    };
    const container = {
      has: (key: string) => key === "persistence" || key === "taskService",
      get: (key: string) => (key === "taskService" ? taskService : {}),
    } as unknown as Parameters<typeof registerTaskEditTools>[1];
    const made = makeMapper();
    registerTaskEditTools(made.mapper, container);
    return { tools: made.tools, writes };
  }

  test.each([false, "false"])("writes, and does not preview, on dryRun %p", async (dryRun) => {
    const { tools, writes } = register();

    const result = await call(tools, SPEC_PATCH, {
      taskId: "mt#1",
      content: "// ... existing code ...\n\n## Added\n\nMore.\n",
      dryRun,
    });

    expect(result.dryRun).toBeUndefined();
    expect(writes).toHaveLength(1);
  });

  // A collapsed merge only comes out of the apply model, which a test cannot
  // reach. So this takes the parameters the real tool declares and runs the
  // handler's own guard on the value that arrives.
  test.each([false, "false"])("keeps the collapse guard on allowShrink %p", async (allow) => {
    let parameters: Parameters<CommandMapper["addCommand"]>[0]["parameters"];
    registerTaskEditTools({
      addCommand: (command: { name: string; parameters?: typeof parameters }) => {
        if (command.name === SPEC_PATCH) parameters = command.parameters;
      },
    } as unknown as CommandMapper);

    const made = makeMapper();
    made.mapper.addCommand({
      name: SPEC_PATCH,
      description: "guard",
      parameters,
      handler: async (args) =>
        decideSpecPatchOutcome({
          taskId: "mt#1",
          originalContent: "line\n".repeat(200),
          finalContent: "line\n",
          allowShrink: args.allowShrink as boolean,
          dryRun: false,
          wasMarkerMerge: true,
          detect: detectSuspiciousCollapse,
        }),
    });

    const outcome = await call(made.tools, SPEC_PATCH, {
      taskId: "mt#1",
      content: "x",
      allowShrink: allow,
    });

    expect(outcome.kind).toBe("refuse");
  });
});

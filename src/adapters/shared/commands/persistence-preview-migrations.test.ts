import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { getSessionsDir } from "@minsky/shared/paths";
import type { AppContainerInterface, ServiceKey } from "@minsky/domain/composition/types";
import type { SessionRecord } from "@minsky/domain/session/types";
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { registerPersistenceCommandsWithMcp } from "../../mcp/shared-command-integration";
import { createSharedCommandRegistry, sharedCommandRegistry } from "../command-registry";
import { CommandGeneratorCore } from "../bridges/cli/command-generator-core";
import { CommandCustomizationManager } from "../bridges/cli/command-customization-manager";
import { ParameterProcessor } from "../bridges/cli/parameter-processor";
import { DefaultCommandResultFormatter } from "../bridges/cli/result-formatter";
import { registerPersistenceCommands, type PersistenceCommandOverrides } from "./persistence";

const id = "persistence.preview-migrations";
const request = {
  workspaceId: "244a64c3-2310-4800-984d-f6ea51811715",
  projectId: "f4ba57b9-8ee6-4795-b017-beb79dd3b347",
  baseCommit: "1".repeat(40),
  headCommit: "2".repeat(40),
};
const callerId = "2d86ddd8-9bbd-4935-9e4a-a17da1d429aa";
const caller = { workspacePath: join(getSessionsDir(), callerId) };
const row: SessionRecord = {
  sessionId: request.workspaceId,
  projectId: request.projectId,
  taskId: "mt#1",
  repoName: "example/project",
  repoUrl: "https://github.com/example/project.git",
  createdAt: "2026-01-01T00:00:00Z",
};

function history(count: number) {
  const entries = Array.from({ length: count }, (_, idx) => ({
    version: "7",
    idx,
    tag: `${String(idx).padStart(4, "0")}_fixture`,
    when: idx + 1,
    breakpoints: true,
  }));
  return {
    journal: JSON.stringify({ version: "7", dialect: "postgresql", entries }),
    sql: new Map(
      entries.map(({ tag, idx }) => [`${tag}.sql`, `CREATE TABLE fixture_${idx} (id int);`])
    ),
  };
}

async function setup(
  change: Partial<SessionRecord> = {},
  drift?: "refs" | "registration" | "caller",
  count = 1,
  callerProject = request.projectId
) {
  let selected = false;
  const lookups: string[] = [];
  class Registry extends FakeSessionProvider {
    override async getSession(workspace: string) {
      lookups.push(workspace);
      const record = await super.getSession(workspace);
      if (selected && record && workspace === callerId && drift === "caller")
        return { ...record, projectId: request.workspaceId };
      if (selected && record && workspace !== callerId && drift === "registration")
        return { ...record, taskId: "mt#2" };
      return record;
    }
  }
  const provider = new Registry();
  await provider.addSession({ ...row, ...change });
  await provider.addSession({
    ...row,
    sessionId: callerId,
    taskId: "mt#9",
    projectId: callerProject,
  });
  const container: AppContainerInterface = {
    register: () => container,
    set: () => container,
    has: ((key: ServiceKey) => key === "sessionProvider") as AppContainerInterface["has"],
    get: ((key: ServiceKey) => {
      if (key !== "sessionProvider") throw new Error("Unexpected database initialization");
      return provider;
    }) as AppContainerInterface["get"],
    initialize: async () => {},
    close: async () => {},
  };
  const calls: unknown[] = [];
  const overrides: PersistenceCommandOverrides = {
    previewCliCwd: () => caller.workspacePath,
    runSchemaMigrations: async () => {
      throw new Error("Unexpected target preview");
    },
    readPreviewSource: async (selection) => {
      calls.push(selection);
      selected = true;
      return {
        before: history(count),
        after: history(count + 1),
        verify: async () => {
          calls.push("verified");
          if (drift === "refs") throw new Error("untrusted diagnostic");
        },
      };
    },
  };
  const registry = createSharedCommandRegistry();
  registerPersistenceCommands(container, registry, overrides);
  const command = registry.getCommand(id);
  if (!command) throw new Error("Missing preview registration");
  return { registry, command, calls, lookups };
}

const expected = {
  success: true,
  ...request,
  tree: "minsky",
  sourceOnly: true,
  targetChecked: false,
  targetPreviewRequired: true,
  additions: [{ tag: "0001_fixture", when: 2, kinds: ["adds"] }],
};

describe("persistence.preview-migrations", () => {
  test("the supplied project and row cannot authorize a caller in another project", async () => {
    const { command, calls, lookups } = await setup({}, undefined, 1, request.workspaceId);
    await expect(command.execute(request, caller)).rejects.toThrow();
    expect(lookups).toEqual([callerId]);
    expect(calls).toEqual([]);
  });

  test("unknown caller scope cannot select a workspace", async () => {
    const { command, calls, lookups } = await setup();
    for (const context of [{}, { interface: "mcp" }, { workspacePath: "/unregistered" }]) {
      await expect(command.execute(request, context)).rejects.toThrow();
    }
    expect(lookups).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("a caller moving to another project discards a pending comparison", async () => {
    const { command, calls } = await setup({}, "caller");
    await expect(command.execute(request, caller)).rejects.toThrow(
      "Migration source comparison refused"
    );
    expect(calls).toHaveLength(1);
  });

  test("only the registered project and exact workspace select a checkout", async () => {
    const { command, calls } = await setup();
    expect(command.mutating).toBe(false);
    expect(Object.keys(command.parameters).sort()).toEqual([
      "baseCommit",
      "headCommit",
      "projectId",
      "tree",
      "workspaceId",
    ]);
    expect(await command.execute(request, caller)).toMatchObject(expected);
    expect(calls).toEqual([
      {
        repo: join(getSessionsDir(), request.workspaceId),
        origin: row.repoUrl,
        branch: "task/mt-1",
        base: request.baseCommit,
        head: request.headCommit,
      },
      "verified",
    ]);
  });

  test("missing or mismatched workspace, project and ref fail before a read", async () => {
    const { command, calls } = await setup();
    for (const change of [
      { workspaceId: request.projectId },
      { workspaceId: "../outside" },
      { projectId: request.workspaceId },
      { baseCommit: "main" },
      { headCommit: "HEAD" },
      { tree: "reviewer" },
      { sql: "SELECT 1" },
      { execute: true },
      { path: "elsewhere" },
      { connectionString: "unused" },
      { workspacePath: caller.workspacePath },
    ]) {
      await expect(command.execute({ ...request, ...change }, caller)).rejects.toThrow();
    }
    expect(calls).toEqual([]);
  });

  test("rejects unverified paths and ambiguous registration", async () => {
    for (const change of [
      { branch: "main" },
      { repoPath: "/outside" },
      { repoUrl: "file:///other" },
      { projectId: undefined },
      { taskId: undefined },
      { backendType: "gitlab" as const },
    ]) {
      const { command, calls } = await setup(change);
      await expect(command.execute(request, caller)).rejects.toThrow();
      expect(calls).toEqual([]);
    }
  });

  test("a reassigned workspace discards the evidence", async () => {
    const { command, calls } = await setup({}, "registration");
    await expect(command.execute(request, caller)).rejects.toThrow(
      "Migration source comparison refused"
    );
    expect(calls).toHaveLength(1);
  });

  test("a changed ref discards the evidence and the raw diagnostic", async () => {
    const { command } = await setup({}, "refs");
    await expect(command.execute(request, caller)).rejects.toThrow(
      "Migration source comparison refused. Check the pinned commits and journal."
    );
  });

  test("the MCP bridge returns source evidence with no target effect", async () => {
    // Match the current base length so a wire cap cannot quietly discard earlier hashes.
    const { registry } = await setup({}, undefined, 129);
    type Handler = (
      args: Record<string, unknown>,
      projectContext?: undefined,
      progress?: undefined,
      capabilities?: { localWorkspacePath: () => string | undefined }
    ) => Promise<unknown>;
    let handler: Handler | undefined;
    const mapper = {
      addCommand(command: { name: string; handler: Handler }) {
        if (command.name === id) handler = command.handler;
      },
    };
    registerPersistenceCommandsWithMcp(mapper as never, { registry });
    if (!handler) throw new Error("MCP preview missing");
    await expect(handler(request)).rejects.toThrow();
    const report = await handler(request, undefined, undefined, {
      localWorkspacePath: () => caller.workspacePath,
    });
    expect(report).toMatchObject({
      ...expected,
      additions: [{ tag: "0129_fixture", when: 130, kinds: ["adds"] }],
    });
    expect(report).toHaveProperty("prefix.length", 129);
    expect(JSON.stringify(report)).not.toContain("CREATE TABLE");
  });

  test("the generated CLI passes the exact selection to the same reader", async () => {
    const { command } = await setup();
    const local = "persistence.synthetic-preview-migrations";
    const customizationManager = new CommandCustomizationManager();
    const outputs: unknown[] = [];
    customizationManager.registerCommandCustomization(local, {
      outputFormatter: (result) => {
        outputs.push(result);
      },
    });
    const generator = new CommandGeneratorCore({
      customizationManager,
      parameterProcessor: new ParameterProcessor(),
      resultFormatter: new DefaultCommandResultFormatter(),
    });
    sharedCommandRegistry.registerCommand({ ...command, id: local });
    try {
      const cli = generator.generateCommand(local, { viaFactory: true });
      if (!cli) throw new Error("CLI preview missing");
      expect(cli.name()).toBe("preview-migrations");
      cli.exitOverride();
      await cli.parseAsync(
        [
          request.workspaceId,
          "--project-id",
          request.projectId,
          "--base-commit",
          request.baseCommit,
          "--head-commit",
          request.headCommit,
        ],
        { from: "user" }
      );
      expect(outputs).toMatchObject([expected]);
    } finally {
      sharedCommandRegistry.unregisterCommand(local);
    }
  });
});

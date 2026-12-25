/**
 * Regression test for the retirement of the `session.changeset.*` /
 * `session.cs.*` MCP alias command families (mt#2611).
 *
 * The task's acceptance test is "tools/list contains no session_cs_* or
 * session_changeset_* entries". This exercises the actual registration path
 * (`registerSessionCommands`) against the shared command registry — the
 * same registry the MCP `tools/list` surface is built from — so a future
 * re-introduction of either alias family fails a test instead of only being
 * caught by a code-review grep.
 */
import { describe, it, expect, afterAll, mock } from "bun:test";
import { registerSessionCommands } from "./session";
import {
  sharedCommandRegistry,
  CommandCategory,
  createSharedCommandRegistry,
} from "../command-registry";
import { createTestDeps } from "../../../utils/test-utils/dependencies";
import { createSessionGetCommand, createSessionDirCommand } from "./session/basic-commands";
import {
  createSessionDeleteCommand,
  createSessionUpdateCommand,
} from "./session/management-commands";

describe("registerSessionCommands (mt#2611)", () => {
  const registeredIds: string[] = [];

  it("registers no session.changeset.* or session.cs.* alias commands", async () => {
    // Order-independence (mt#3022): the shared command registry is a
    // process-wide singleton, and bunfig.toml's `randomize: true` varies test
    // FILE execution order every run. If some other test file's own
    // registration pass (e.g. via the src/adapters/shared/commands/index.ts
    // aggregator) already populated the SESSION category before this test
    // runs, `registerSessionCommands()` below throws "already registered" on
    // its very first command instead of running cleanly. Unregistering any
    // pre-existing session-category commands first makes this test start
    // from a known-clean slate every time, independent of file order --
    // without weakening the assertion intent (the `before`/`after` diff below
    // still isolates exactly the commands THIS call registers).
    for (const cmd of sharedCommandRegistry.getCommandsByCategory(CommandCategory.SESSION)) {
      sharedCommandRegistry.unregisterCommand(cmd.id);
    }

    const before = new Set(
      sharedCommandRegistry.getCommandsByCategory(CommandCategory.SESSION).map((cmd) => cmd.id)
    );

    await registerSessionCommands();

    const after = sharedCommandRegistry.getCommandsByCategory(CommandCategory.SESSION);
    for (const cmd of after) {
      if (!before.has(cmd.id)) {
        registeredIds.push(cmd.id);
      }
    }

    const ids = after.map((cmd) => cmd.id);
    const aliasIds = ids.filter(
      (id) => id.startsWith("session.changeset.") || id.startsWith("session.cs.")
    );

    expect(aliasIds).toEqual([]);

    // Sanity check: the canonical family the aliases delegated to is still
    // registered, so an empty `aliasIds` isn't a false negative from a
    // broken/no-op registration call.
    expect(ids).toContain("session.pr.list");
    expect(ids).toContain("session.pr.get");
    expect(ids).toContain("session.pr.create");
    expect(ids).toContain("session.pr.approve");
    expect(ids).toContain("session.pr.merge");
    expect(ids).toContain("session.pr.edit");
  });

  afterAll(() => {
    for (const id of registeredIds) {
      sharedCommandRegistry.unregisterCommand(id);
    }
  });
});

describe("Workspace operations through the registry", () => {
  const selection = { sessionId: "work-1", task: "mt#789", repo: "/fixture/project", json: true };

  function fixture() {
    const registry = createSharedCommandRegistry();
    const deps = createTestDeps();
    const getDeps = async () => ({
      ...deps,
      sessionProvider: deps.sessionDB,
      getCurrentSession: async () => null,
      getRepositoryBackend: async (): Promise<never> => {
        throw new Error("No remote backend in this fixture");
      },
    });
    const session = { sessionId: selection.sessionId };
    const service = {
      get: mock(async () => session),
      getDir: mock(async () => "/fixture/work"),
      update: mock(async () => ({ session })),
    };
    class WorkspaceService {
      readonly get = service.get;
      readonly getDir = service.getDir;
      readonly update = service.update;
    }
    const loadService = async () => WorkspaceService;
    const remove = mock(async () => ({ deleted: true }));
    registry.registerCommand(createSessionGetCommand(getDeps, undefined, loadService));
    registry.registerCommand(createSessionDirCommand(getDeps, loadService));
    registry.registerCommand(createSessionUpdateCommand(getDeps, loadService));
    registry.registerCommand(createSessionDeleteCommand(getDeps, undefined, async () => remove));
    return { registry, service, remove, deps };
  }

  for (const [id, method] of [
    ["session.get", "get"],
    ["session.dir", "getDir"],
  ] as const) {
    it(`${id} forwards the requested workspace and output options`, async () => {
      const { registry, service } = fixture();

      await registry.getCommand(id)?.execute({ ...selection }, {});

      expect(service[method]).toHaveBeenCalledTimes(1);
      expect(service[method]).toHaveBeenCalledWith(selection);
    });
  }

  it("session.delete forwards the reason and dependencies for the workspace guards", async () => {
    const { registry, remove, deps } = fixture();
    const params = { ...selection, overrideReason: "synthetic test" };

    await registry.getCommand("session.delete")?.execute({ ...params }, {});

    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith(params, {
      sessionDB: deps.sessionDB,
      gitService: deps.gitService,
      persistenceProvider: undefined,
    });
  });

  it("session.update forwards the requested branch, protections and cancellation signal", async () => {
    const { registry, service } = fixture();
    const callSignal = new AbortController().signal;
    const params = {
      ...selection,
      branch: "release",
      noStash: true,
      noPush: true,
      force: false,
      skipConflictCheck: false,
      autoResolveDeleteConflicts: true,
      dryRun: true,
      skipIfAlreadyMerged: true,
      pushTimeoutMs: 4123,
    };

    await registry.getCommand("session.update")?.execute({ ...params }, { callSignal });

    expect(service.update).toHaveBeenCalledTimes(1);
    expect(service.update).toHaveBeenCalledWith(params, callSignal);
  });
});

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
import { FakeSessionProvider } from "@minsky/domain/session/fake-session-provider";
import { FakeGitService } from "@minsky/domain/git/fake-git-service";
import { FakePersistenceProvider } from "@minsky/domain/persistence/fake-persistence-provider";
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
  const sessionId = "work-1";
  const taskId = "mt#789";
  const workdir = "/fixture/work-1";
  const branch = "task/mt-789";

  function fixture() {
    const registry = createSharedCommandRegistry();
    const sessionProvider = new FakeSessionProvider({
      initialSessions: [
        {
          sessionId,
          taskId,
          repoName: "fixture",
          repoUrl: "https://example.invalid/fixture.git",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    const checkout = (id: string) => `/fixture/${id}`;
    sessionProvider.getSessionWorkdir = async (id) => checkout(id);
    sessionProvider.getRepoPath = async (record) => checkout(String(record.sessionId));
    const gitService = new FakeGitService({ defaultBranch: branch });
    const update = mock(async () => ({
      workdir,
      updated: true,
      skipped: false,
      integrationCommit: FakeGitService.originCommit,
    }));
    gitService.smartSessionUpdate = update;
    const deps = createTestDeps({ sessionDB: sessionProvider, gitService });
    const getDeps = async () => ({
      ...deps,
      sessionProvider,
      getCurrentSession: async () => null,
      getRepositoryBackend: async (): Promise<never> => {
        throw new Error("No remote backend in this fixture");
      },
    });

    // A missing connection makes the real presence guard refuse the deletion.
    const queried: FakePersistenceProvider[] = [];
    const provider = Object.assign(new FakePersistenceProvider(), {
      async getDatabaseConnection(this: FakePersistenceProvider) {
        queried.push(this);
        return null;
      },
    });
    const fs = { existsSync: () => false, removeDirectory: mock(async () => {}) };
    registry.registerCommand(createSessionGetCommand(getDeps));
    registry.registerCommand(createSessionDirCommand(getDeps));
    registry.registerCommand(createSessionUpdateCommand(getDeps));
    registry.registerCommand(createSessionDeleteCommand(getDeps, () => provider, fs));
    return { registry, sessionProvider, gitService, update, provider, queried, fs };
  }

  it("session.get reads the workspace matching the requested ID", async () => {
    const { registry } = fixture();

    const result = await registry.getCommand("session.get")?.execute({ sessionId }, {});

    expect(result).toMatchObject({ success: true, session: { sessionId, taskId } });
  });

  it("session.dir resolves the requested workspace directory", async () => {
    const { registry } = fixture();

    const result = await registry.getCommand("session.dir")?.execute({ sessionId }, {});

    expect(result).toEqual({ success: true, directory: workdir });
  });

  it("session.delete consults the supplied provider and refuses an uncertain deletion", async () => {
    const { registry, sessionProvider, provider, queried } = fixture();

    const result = await registry.getCommand("session.delete")?.execute({ sessionId }, {});

    expect(queried[0]).toBe(provider);
    expect(result).toMatchObject({ success: false, session: sessionId });
    expect(await sessionProvider.getSession(sessionId)).toMatchObject({ taskId });
  });

  it("session.delete forwards the explicit reason to the workspace guards", async () => {
    const { registry, sessionProvider, fs } = fixture();
    const params = { sessionId, overrideReason: "synthetic guard test with no checkout" };

    const result = await registry.getCommand("session.delete")?.execute(params, {});

    expect(result).toMatchObject({ success: true, session: sessionId });
    expect(await sessionProvider.getSession(sessionId)).toBeNull();
    expect(fs.removeDirectory).not.toHaveBeenCalled();
  });

  it("session.update forwards the branch, merge options and cancellation signal", async () => {
    const { registry, gitService, update } = fixture();
    const callSignal = new AbortController().signal;
    const params = {
      sessionId,
      branch: "release",
      noStash: true,
      autoResolveDeleteConflicts: true,
      skipIfAlreadyMerged: true,
      pushTimeoutMs: 4123,
    };

    await registry.getCommand("session.update")?.execute(params, { callSignal });

    expect(update).toHaveBeenCalledWith(workdir, branch, params.branch, {
      skipIfAlreadyMerged: true,
      // The registered command supplies false when the caller leaves prediction enabled.
      skipConflictCheck: false,
      autoResolveConflicts: true,
    });
    expect(gitService.pushConfigs).toEqual([{ pushTimeoutMs: params.pushTimeoutMs, callSignal }]);
    expect(gitService.pushedCalls).toEqual([
      {
        repoPath: workdir,
        remote: "origin",
        guardedUpdate: {
          branch,
          destinationTip: FakeGitService.destinationTip,
          outgoingCommit: "4".repeat(40),
        },
      },
    ]);
  });
});

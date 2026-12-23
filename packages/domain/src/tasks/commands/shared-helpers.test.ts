import { describe, test, expect } from "bun:test";
import { createMock } from "../../../../../src/utils/test-utils/mocking";
import { FakePersistenceProvider } from "../../persistence/fake-persistence-provider";
import type { TaskServiceInterface } from "../taskService";
import {
  resolveTaskService,
  type InjectedTaskServiceFactory,
  type TaskServiceResolutionDeps,
} from "./shared-helpers";
import { createTaskFromParams, deleteTaskFromParams } from "./mutation-commands";
import { getTaskSpecContentFromParams, listTasksFromParams } from "./query-commands";

const makeService = (label: string): TaskServiceInterface =>
  ({ label }) as unknown as TaskServiceInterface;

// createMock's return type is a union that no dependency slot accepts; this keeps
// the recording behaviour and gives each mock the type of the function it replaces.
const mockOf = <T>(impl: T): T => createMock(impl as never) as unknown as T;

const BOTH = { mainWorkspacePath: true, repoPathOverride: true };
const MAIN_ONLY = { mainWorkspacePath: true, repoPathOverride: false };
const REPO_ONLY = { mainWorkspacePath: false, repoPathOverride: true };

describe("resolveTaskService", () => {
  test("returns the injected taskService without resolving a workspace or building a service", async () => {
    const injected = makeService("injected");
    const resolveMain = mockOf(async () => "/main");
    const resolveRepo = mockOf(async () => "/repo");
    const factory: InjectedTaskServiceFactory = mockOf(async () => makeService("factory"));

    const result = await resolveTaskService(
      {
        taskService: injected,
        resolveMainWorkspacePath: resolveMain,
        resolveRepoPath: resolveRepo,
        createConfiguredTaskService: factory,
      },
      {},
      BOTH
    );

    expect(result).toBe(injected);
    expect(resolveMain).not.toHaveBeenCalled();
    expect(resolveRepo).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
  });

  test("uses the injected factory with the main workspace path and backend", async () => {
    const built = makeService("factory");
    const factory: InjectedTaskServiceFactory = mockOf(async () => built);

    const result = await resolveTaskService(
      { createConfiguredTaskService: factory, resolveMainWorkspacePath: async () => "/main" },
      { backend: "minsky" },
      BOTH
    );

    expect(result).toBe(built);
    expect(factory).toHaveBeenCalledWith({ workspacePath: "/main", backend: "minsky" });
  });

  test("prefers resolveMainWorkspacePath over resolveRepoPath", async () => {
    const resolveRepo = mockOf(async () => "/repo");
    const factory: InjectedTaskServiceFactory = mockOf(async () => makeService("factory"));

    await resolveTaskService(
      {
        createConfiguredTaskService: factory,
        resolveMainWorkspacePath: async () => "/main",
        resolveRepoPath: resolveRepo,
      },
      {},
      BOTH
    );

    expect(resolveRepo).not.toHaveBeenCalled();
    expect(factory).toHaveBeenCalledWith({ workspacePath: "/main", backend: undefined });
  });

  test("falls back to the injected resolveRepoPath with session and repo when no main path is available", async () => {
    const resolveRepo = mockOf(async () => "/resolved-repo");
    const factory: InjectedTaskServiceFactory = mockOf(async () => makeService("factory"));

    await resolveTaskService(
      { createConfiguredTaskService: factory, resolveRepoPath: resolveRepo },
      { session: "s1", repo: "/r" },
      BOTH
    );

    expect(resolveRepo).toHaveBeenCalledWith({ session: "s1", repo: "/r" });
    expect(factory).toHaveBeenCalledWith({ workspacePath: "/resolved-repo", backend: undefined });
  });

  test("falls back to the built-in resolveRepoPath (repo option) when nothing else is injected", async () => {
    const factory: InjectedTaskServiceFactory = mockOf(async () => makeService("factory"));

    await resolveTaskService({ createConfiguredTaskService: factory }, { repo: "/explicit" }, BOTH);

    expect(factory).toHaveBeenCalledWith({ workspacePath: "/explicit", backend: undefined });
  });

  test("falls through to resolveRepoPath when resolveMainWorkspacePath yields nothing", async () => {
    const factory: InjectedTaskServiceFactory = mockOf(async () => makeService("factory"));
    const deps: TaskServiceResolutionDeps = {
      createConfiguredTaskService: factory,
      resolveMainWorkspacePath: (async () => undefined) as unknown as () => Promise<string>,
      resolveRepoPath: async () => "/fallback",
    };

    await resolveTaskService(deps, {}, BOTH);

    expect(factory).toHaveBeenCalledWith({ workspacePath: "/fallback", backend: undefined });
  });

  test("does not read deps.resolveRepoPath when a main workspace path is produced", async () => {
    const factory: InjectedTaskServiceFactory = mockOf(async () => makeService("factory"));
    const deps: TaskServiceResolutionDeps = {
      createConfiguredTaskService: factory,
      resolveMainWorkspacePath: async () => "/main",
    };
    Object.defineProperty(deps, "resolveRepoPath", {
      get() {
        throw new Error("resolveRepoPath must not be read");
      },
    });

    await resolveTaskService(deps, {}, BOTH);

    expect(factory).toHaveBeenCalledWith({ workspacePath: "/main", backend: undefined });
  });

  test("builds the real default service from the persistence provider when no factory is injected", async () => {
    const service = await resolveTaskService(
      {
        persistenceProvider: new FakePersistenceProvider(),
        resolveMainWorkspacePath: async () => "/test/workspace",
      },
      {},
      BOTH
    );

    expect(service.getWorkspacePath()).toBe("/test/workspace");
  });

  test("mainWorkspacePath=false never reads or calls resolveMainWorkspacePath", async () => {
    const resolveMain = mockOf(async () => "/main");
    const factory: InjectedTaskServiceFactory = mockOf(async () => makeService("factory"));

    await resolveTaskService(
      {
        createConfiguredTaskService: factory,
        resolveMainWorkspacePath: resolveMain,
        resolveRepoPath: async () => "/repo",
      },
      {},
      REPO_ONLY
    );

    expect(resolveMain).not.toHaveBeenCalled();
    expect(factory).toHaveBeenCalledWith({ workspacePath: "/repo", backend: undefined });
  });

  test("repoPathOverride=false ignores deps.resolveRepoPath and uses the built-in resolver", async () => {
    const resolveRepo = mockOf(async () => "/override");
    const factory: InjectedTaskServiceFactory = mockOf(async () => makeService("factory"));

    await resolveTaskService(
      { createConfiguredTaskService: factory, resolveRepoPath: resolveRepo },
      { repo: "/explicit" },
      MAIN_ONLY
    );

    expect(resolveRepo).not.toHaveBeenCalled();
    expect(factory).toHaveBeenCalledWith({ workspacePath: "/explicit", backend: undefined });
  });

  test("throws when no service, factory, or persistence provider is available", async () => {
    await expect(
      resolveTaskService({ resolveMainWorkspacePath: async () => "/main" }, {}, BOTH)
    ).rejects.toThrow("persistenceProvider is required when taskService is not injected");
  });

  test("accepts undefined deps and still requires persistence", async () => {
    await expect(resolveTaskService(undefined, { repo: "/explicit" }, BOTH)).rejects.toThrow(
      "persistenceProvider is required"
    );
  });
});

/**
 * Command-level regression: each command is handed a WIDER deps object than its
 * declared type (both path callbacks plus a recording factory) and must pass the
 * same workspacePath it did before the helper existed.
 */
describe("command call sites keep their pre-refactor override behaviour", () => {
  const drive = async (run: (deps: never) => Promise<unknown>) => {
    const seen: string[] = [];
    const resolveMain = mockOf(async () => "/main");
    const resolveRepo = mockOf(async () => "/override-repo");
    const deps = {
      resolveMainWorkspacePath: resolveMain,
      resolveRepoPath: resolveRepo,
      createConfiguredTaskService: async (o: { workspacePath: string }) => {
        seen.push(o.workspacePath);
        throw new Error("stop after resolution");
      },
    } as never;
    await run(deps).catch(() => undefined);
    return { seen, resolveMain, resolveRepo };
  };

  test("createTaskFromParams: repo resolver override, never resolveMainWorkspacePath", async () => {
    const { seen, resolveMain } = await drive((deps) =>
      createTaskFromParams({ title: "t", spec: "s" } as never, deps)
    );
    expect(seen).toEqual(["/override-repo"]);
    expect(resolveMain).not.toHaveBeenCalled();
  });

  test("deleteTaskFromParams: repo resolver override, never resolveMainWorkspacePath", async () => {
    const { seen, resolveMain } = await drive((deps) =>
      deleteTaskFromParams({ taskId: "mt#1" } as never, deps)
    );
    expect(seen).toEqual(["/override-repo"]);
    expect(resolveMain).not.toHaveBeenCalled();
  });

  test("getTaskSpecContentFromParams: repo resolver override, never resolveMainWorkspacePath", async () => {
    const { seen, resolveMain } = await drive((deps) =>
      getTaskSpecContentFromParams({ taskId: "mt#1" } as never, deps)
    );
    expect(seen).toEqual(["/override-repo"]);
    expect(resolveMain).not.toHaveBeenCalled();
  });

  test("listTasksFromParams: main workspace path, never deps.resolveRepoPath", async () => {
    const { seen, resolveRepo } = await drive((deps) => listTasksFromParams({} as never, deps));
    expect(seen).toEqual(["/main"]);
    expect(resolveRepo).not.toHaveBeenCalled();
  });
});

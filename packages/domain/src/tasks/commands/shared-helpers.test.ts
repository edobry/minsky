import { describe, test, expect } from "bun:test";
import { createMock } from "../../../../../src/utils/test-utils/mocking";
import type { BasePersistenceProvider } from "../../persistence/types";
import type { TaskServiceInterface } from "../taskService";
import { resolveTaskService, type TaskServiceResolutionDeps } from "./shared-helpers";

const makeService = (label: string): TaskServiceInterface =>
  ({ label }) as unknown as TaskServiceInterface;
const persistence = {} as BasePersistenceProvider;

type CreateDefault = NonNullable<Parameters<typeof resolveTaskService>[2]>;

// createMock's return type is a union that no dependency slot accepts; this keeps
// the recording behaviour and gives each mock the type of the function it replaces.
const mockOf = <T>(impl: T): T => createMock(impl as never) as unknown as T;

describe("resolveTaskService", () => {
  test("returns the injected taskService without resolving a workspace or building a service", async () => {
    const injected = makeService("injected");
    const resolveMain = mockOf(async () => "/main");
    const resolveRepo = mockOf(async () => "/repo");
    const factory = mockOf(async () => makeService("factory"));
    const createDefault: CreateDefault = mockOf(async () => makeService("default"));

    const result = await resolveTaskService(
      {
        taskService: injected,
        resolveMainWorkspacePath: resolveMain,
        resolveRepoPath: resolveRepo,
        createConfiguredTaskService: factory,
      },
      {},
      createDefault
    );

    expect(result).toBe(injected);
    expect(resolveMain).not.toHaveBeenCalled();
    expect(resolveRepo).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
    expect(createDefault).not.toHaveBeenCalled();
  });

  test("uses the injected factory with the main workspace path and backend, not the default", async () => {
    const built = makeService("factory");
    const factory = mockOf(async () => built);
    const createDefault: CreateDefault = mockOf(async () => makeService("default"));

    const result = await resolveTaskService(
      {
        createConfiguredTaskService: factory,
        resolveMainWorkspacePath: async () => "/main",
      },
      { backend: "minsky" },
      createDefault
    );

    expect(result).toBe(built);
    expect(factory).toHaveBeenCalledWith({ workspacePath: "/main", backend: "minsky" });
    expect(createDefault).not.toHaveBeenCalled();
  });

  test("prefers resolveMainWorkspacePath over resolveRepoPath", async () => {
    const resolveRepo = mockOf(async () => "/repo");
    const factory = mockOf(async () => makeService("factory"));

    await resolveTaskService(
      {
        createConfiguredTaskService: factory,
        resolveMainWorkspacePath: async () => "/main",
        resolveRepoPath: resolveRepo,
      },
      {}
    );

    expect(resolveRepo).not.toHaveBeenCalled();
    expect(factory).toHaveBeenCalledWith({ workspacePath: "/main", backend: undefined });
  });

  test("falls back to the injected resolveRepoPath with session and repo when no main path is available", async () => {
    const resolveRepo = mockOf(async () => "/resolved-repo");
    const factory = mockOf(async () => makeService("factory"));

    await resolveTaskService(
      { createConfiguredTaskService: factory, resolveRepoPath: resolveRepo },
      { session: "s1", repo: "/r" }
    );

    expect(resolveRepo).toHaveBeenCalledWith({ session: "s1", repo: "/r" });
    expect(factory).toHaveBeenCalledWith({ workspacePath: "/resolved-repo", backend: undefined });
  });

  test("falls back to the default resolveRepoPath (repo option) when nothing else is injected", async () => {
    const factory = mockOf(async () => makeService("factory"));

    await resolveTaskService({ createConfiguredTaskService: factory }, { repo: "/explicit" });

    expect(factory).toHaveBeenCalledWith({ workspacePath: "/explicit", backend: undefined });
  });

  test("falls through to resolveRepoPath when resolveMainWorkspacePath yields nothing", async () => {
    const factory = mockOf(async () => makeService("factory"));
    const deps: TaskServiceResolutionDeps = {
      createConfiguredTaskService: factory,
      resolveMainWorkspacePath: (async () => undefined) as unknown as () => Promise<string>,
      resolveRepoPath: async () => "/fallback",
    };

    await resolveTaskService(deps, {});

    expect(factory).toHaveBeenCalledWith({ workspacePath: "/fallback", backend: undefined });
  });

  test("builds the default service with the persistence provider when no factory is injected", async () => {
    const built = makeService("default");
    const createDefault: CreateDefault = mockOf(async () => built);

    const result = await resolveTaskService(
      { persistenceProvider: persistence, resolveMainWorkspacePath: async () => "/main" },
      { backend: "github-issues" },
      createDefault
    );

    expect(result).toBe(built);
    expect(createDefault).toHaveBeenCalledWith({
      workspacePath: "/main",
      backend: "github-issues",
      persistenceProvider: persistence,
    });
  });

  test("throws when no service, factory, or persistence provider is available", async () => {
    const createDefault: CreateDefault = mockOf(async () => makeService("default"));

    await expect(
      resolveTaskService({ resolveMainWorkspacePath: async () => "/main" }, {}, createDefault)
    ).rejects.toThrow("persistenceProvider is required when taskService is not injected");
    expect(createDefault).not.toHaveBeenCalled();
  });

  test("accepts undefined deps and still requires persistence", async () => {
    await expect(resolveTaskService(undefined, { repo: "/explicit" })).rejects.toThrow(
      "persistenceProvider is required"
    );
  });
});

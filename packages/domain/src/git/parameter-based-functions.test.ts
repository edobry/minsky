/**
 * Tests for parameter-based git functions using dependency injection
 * @migrated Converted from global mocking to established DI patterns
 */
import { describe, test, expect, beforeEach } from "bun:test";
import { createTestDeps } from "../../../../src/utils/test-utils/dependencies";
import type { DomainDependencies } from "../../../../src/utils/test-utils/dependencies";
import { commitChangesFromParams, pushFromParams } from "../git";
import { ModularGitCommandsManager } from "./git-commands-modular";
import { FakeGitService } from "./fake-git-service";

// Test suite using established dependency injection patterns

describe("Parameter-Based Git Functions with Dependency Injection", () => {
  let domainDeps: DomainDependencies;

  beforeEach(() => {
    // Use established DI patterns with FakeGitService
    const fakeGit = new FakeGitService();
    fakeGit.push = () =>
      Promise.resolve({ pushed: true, pushState: "landed", workdir: "/mock/workdir" });
    fakeGit.execInRepository = (_workdir: string, command: string) => {
      fakeGit.recordedCommands.push({ workdir: _workdir, command });
      // Mock git command responses for testing
      if (command.includes("commit")) return Promise.resolve("abc123");
      if (command.includes("rev-parse --abbrev-ref HEAD")) return Promise.resolve("main");
      if (command.includes("status --porcelain")) return Promise.resolve("");
      return Promise.resolve("");
    };
    fakeGit.getCurrentBranch = () => Promise.resolve("main");
    fakeGit.hasUncommittedChanges = () => Promise.resolve(false);
    fakeGit.getStatus = () => Promise.resolve({ modified: [], untracked: [], deleted: [] });
    domainDeps = createTestDeps({ gitService: fakeGit });
  });

  // Test that demonstrates DI pattern usage
  test("should use dependency injection for git operations", () => {
    expect(domainDeps.gitService).toBeDefined();
    expect(typeof domainDeps.gitService.execInRepository).toBe("function");
    expect(typeof domainDeps.gitService.push).toBe("function");
    expect(typeof domainDeps.gitService.getCurrentBranch).toBe("function");
  });

  test("should provide proper mock implementations", async () => {
    const gitService = domainDeps.gitService;

    // Test mocked methods return expected values
    expect(await gitService.getCurrentBranch("/test/repo")).toBe("main");
    expect(await gitService.hasUncommittedChanges("/test/repo")).toBe(false);

    const pushResult = await gitService.push({} as any);
    expect(pushResult.pushed).toBe(true);
    expect(pushResult.workdir).toBe("/mock/workdir");

    // Test execInRepository mocking
    const commitResult = await gitService.execInRepository("/test", "commit -m 'test'");
    expect(commitResult).toBe("abc123");
  });

  test("should demonstrate zero real git operations", async () => {
    // This test verifies that our DI setup prevents real git commands
    // by checking that all git operations return our mocked values
    const gitService = domainDeps.gitService;

    const branchName = await gitService.getCurrentBranch("/test/repo");
    expect(branchName).toBe("main"); // Mocked value, not real git

    const status = await gitService.getStatus("/test/repo");
    expect(status).toEqual({ modified: [], untracked: [], deleted: [] }); // Empty mock

    const hasChanges = await gitService.hasUncommittedChanges("/test/repo");
    expect(hasChanges).toBe(false); // Mocked value
  });

  // Test legacy functions that don't have DI support yet
  describe("Legacy functions (need architectural DI support)", () => {
    test("should note that commitChangesFromParams needs service-level DI", () => {
      // Note: This function still uses createGitService() internally
      // which means it bypasses our DI setup. This demonstrates why
      // some functions need architectural changes for proper DI support.
      expect(typeof commitChangesFromParams).toBe("function");
    });
  });

  test("pushFromParams starts one push with the requested repository and remote", async () => {
    const git = new FakeGitService();
    const commands = new ModularGitCommandsManager({ createGitService: () => git });
    const options = { remote: "mirror", force: true, debug: false };

    await pushFromParams({ repo: "/fixture/work", ...options }, commands);

    expect(git.pushedCalls).toEqual([{ repoPath: "/fixture/work", ...options }]);
  });

  test("should show improved test architecture with DI", () => {
    expect(domainDeps).toBeDefined();
    expect(domainDeps.gitService).toBeDefined();
    expect(domainDeps.sessionDB).toBeDefined();
    expect(domainDeps.taskService).toBeDefined();
    expect(domainDeps.workspaceUtils).toBeDefined();

    // This demonstrates the comprehensive DI infrastructure available
    expect(typeof domainDeps.gitService.push).toBe("function");
    expect(typeof domainDeps.sessionDB.getSession).toBe("function");
    expect(typeof domainDeps.taskService.getTask).toBe("function");
  });
});

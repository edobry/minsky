import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import {
  getCurrentSessionContext,
  getSessionFromWorkspace,
  resolveMainWorkspaceFromRepoUrl,
  resolveWorkspacePath,
} from "./workspace";
import { FakeSessionProvider } from "./session/fake-session-provider";
import type { WorkspaceResolutionOptions, TestDependencies } from "./workspace";
import { createMockFilesystem } from "../../../src/utils/test-utils/filesystem/mock-filesystem";
import { mockCurrentWorkingDirectory } from "@minsky/shared/process";

describe("resolveWorkspacePath", () => {
  let mockFs: ReturnType<typeof createMockFilesystem>;

  beforeEach(() => {
    mockFs = createMockFilesystem();
    // No mock.module("fs") needed — fs.access is injected via TestDependencies
  });

  afterEach(() => {
    mockFs.cleanup();
  });
  it("uses explicitly provided workspace path", async () => {
    const _options: WorkspaceResolutionOptions = {
      workspace: "/test/workspace",
    };

    // Ensure the workspace exists in our mock filesystem
    mockFs.ensureDirectoryExists("/test/workspace");

    const mockDeps: TestDependencies = {
      access: mockFs.access as any,
    };

    const _result = await resolveWorkspacePath(_options, mockDeps);

    expect(_result).toBe("/test/workspace");
  });

  it("returns current directory when no workspace option is provided", async () => {
    // Use mockCurrentWorkingDirectory for hermetic cwd injection
    const restore = mockCurrentWorkingDirectory(() => "/current/directory");
    try {
      const _result = await resolveWorkspacePath();
      expect(_result).toBe("/current/directory");
    } finally {
      restore();
    }
  });

  it("returns sessionRepo when provided", async () => {
    const _options: WorkspaceResolutionOptions = {
      sessionRepo: "/session/repo/path",
    };

    const _result = await resolveWorkspacePath(_options);

    expect(_result).toBe("/session/repo/path");
  });

  it("validates that explicitly provided workspace exists", async () => {
    const _options: WorkspaceResolutionOptions = {
      workspace: "/invalid/workspace",
    };

    // Don't add the workspace to mockFs, so it doesn't exist
    // The mock filesystem will throw an error when trying to access a non-existent path

    const mockDeps: TestDependencies = {
      access: mockFs.access as any,
    };

    await expect(resolveWorkspacePath(_options, mockDeps)).rejects.toThrow(
      "Invalid workspace path: /invalid/workspace"
    );
  });
});

describe("getSessionFromWorkspace", () => {
  it("returns null when git fails", async () => {
    const failingGit = async () => {
      throw new Error("fatal: not a git repository");
    };

    const result = await getSessionFromWorkspace(
      "/not/a/repo",
      failingGit as never,
      new FakeSessionProvider()
    );

    expect(result).toBeNull();
  });
});

describe("getCurrentSessionContext", () => {
  const record = {
    sessionId: "session-1",
    repoName: "repo",
    repoUrl: "https://github.com/org/repo.git",
    createdAt: "2026-01-01T00:00:00.000Z",
    taskId: "mt#123",
  };

  it("returns the session id with its task id", async () => {
    const result = await getCurrentSessionContext("/any/dir", {
      sessionDbOverride: new FakeSessionProvider({ initialSessions: [record] }),
      getCurrentSessionFn: async () => "session-1",
    });

    expect(result).toEqual({ sessionId: "session-1", taskId: "mt#123" });
  });

  it("returns null when the session database fails", async () => {
    const sessionDb = new FakeSessionProvider();
    sessionDb.getSession = async () => {
      throw new Error("database is down");
    };

    const result = await getCurrentSessionContext("/any/dir", {
      sessionDbOverride: sessionDb,
      getCurrentSessionFn: async () => "session-1",
    });

    expect(result).toBeNull();
  });
});

describe("resolveMainWorkspaceFromRepoUrl", () => {
  it("removes the file:// prefix from a local repository URL", () => {
    expect(resolveMainWorkspaceFromRepoUrl("file:///srv/repos/minsky")).toBe("/srv/repos/minsky");
  });
});

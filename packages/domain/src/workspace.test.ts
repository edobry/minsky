import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import {
  getCurrentSessionContext,
  isSessionWorkspace,
  getSessionFromWorkspace,
  resolveMainWorkspaceFromRepoUrl,
  resolveWorkspacePath,
} from "./workspace";
import { getSessionsDir } from "@minsky/shared/paths";
import { getWorkspaceInfo } from "./workspace/info";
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
  const id = "73be0190-d906-4978-9ec6-ef409ca4e355";
  const physical = `/state/minsky/clove/mounts/${id}/repo`;
  const logical = `${getSessionsDir()}/${id}`;
  const map = (path: string) => path.replace(physical, logical);
  const record = {
    sessionId: id,
    repoName: "repo",
    repoUrl: "https://github.com/org/repo.git",
    createdAt: "2026-01-01T00:00:00.000Z",
    taskId: "mt#123",
  };

  it("refuses to classify an unverified checkout as outside a workspace", () => {
    for (const path of [logical, physical]) {
      expect(() => isSessionWorkspace(path, () => undefined)).toThrow("verify workspace");
      expect(isSessionWorkspace(path, map)).toBe(true);
    }
    expect(isSessionWorkspace("/ordinary/project", map)).toBe(false);
  });

  it("uses the same verification for paths returned to callers and rejects an ambiguous mapping", async () => {
    const options = { sessionWorkspace: physical };
    expect(await resolveWorkspacePath(options, { mapWorkspacePath: map })).toBe(logical);
    await expect(
      resolveWorkspacePath(options, { mapWorkspacePath: () => undefined })
    ).rejects.toThrow("verify workspace");
  });

  it("reports a logical cwd when a task operation falls back from a hosted upstream", async () => {
    const restore = mockCurrentWorkingDirectory(() => physical);
    try {
      const result = await resolveWorkspacePath(
        { forTaskOperations: true },
        {
          mapWorkspacePath: map,
          getSessionFromRepo: async () => ({
            session: id,
            upstreamRepository: record.repoUrl,
            gitRoot: logical,
          }),
        }
      );
      expect(result).toBe(logical);
    } finally {
      restore();
    }
  });

  it("looks up the logical workspace when Git reports a verified mounted root", async () => {
    const provider = new FakeSessionProvider({ initialSessions: [record] });
    const git = async () => ({ stdout: physical, stderr: "" });
    const result = await getSessionFromWorkspace(`${physical}/src`, git, provider, map);

    expect(result).toEqual({ session: id, upstreamRepository: record.repoUrl, gitRoot: logical });
    expect(await getSessionFromWorkspace(physical, git, provider, () => undefined)).toBeNull();
  });

  it("reports the same workspace and task for a verified physical cwd", async () => {
    const info = await getWorkspaceInfo(physical, {
      mapWorkspacePath: map,
      sessionProvider: new FakeSessionProvider({ initialSessions: [record] }),
      fileSystem: { existsSync: () => false, readFileSync: () => "" },
    });

    expect(info).toMatchObject({
      cwd: logical,
      sessionId: id,
      taskId: record.taskId,
      isSessionWorkspace: true,
      isMainWorkspace: false,
    });
  });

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

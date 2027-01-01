import { test, expect, describe, mock, beforeEach } from "bun:test";
import { ConflictDetectionService, type ConflictDetectionDeps } from "./conflict-detection";
import { ConflictSeverity, ConflictType, FileConflictStatus } from "./conflict-detection-types";
import { FakeGitService } from "./fake-git-service";
import { MergeOperation, setupGitOperationRegistry } from "./operations";

describe("merge targets", () => {
  const command = "merge";
  const missingTarget = "--repo or --session";
  const sourceBranch = "topic";
  const workspace = "work-42";
  const repo = "/repos/selected";

  function withLookup(getSessionWorkdir: (id: string) => Promise<string>) {
    const git = new FakeGitService();
    const merge = mock(git.mergeWithConflictPrevention.bind(git));
    git.mergeWithConflictPrevention = merge;
    const lookup = mock(getSessionWorkdir);
    const registry = setupGitOperationRegistry({
      createGitService: () => git,
      sessionProvider: { getSessionWorkdir: lookup },
    });
    return { registry, merge, lookup };
  }

  test("merges in the workspace resolved by the registry's provider", async () => {
    const { registry, merge, lookup } = withLookup(async () => repo);

    await registry.execute(command, { sourceBranch, session: ` ${workspace} `, preview: true });

    expect(lookup).toHaveBeenCalledWith(workspace);
    expect(merge).toHaveBeenCalledWith(repo, sourceBranch, "HEAD", {
      dryRun: true,
      autoResolveDeleteConflicts: undefined,
      skipConflictCheck: false,
    });
  });

  test("an unknown workspace fails before Git runs", async () => {
    const { registry, merge } = withLookup(async () => {
      throw new Error("Workspace not found");
    });

    await expect(registry.execute(command, { sourceBranch, session: workspace })).rejects.toThrow(
      "Workspace not found"
    );
    expect(merge).not.toHaveBeenCalled();
  });

  test("a blank workspace path cannot fall through to Git", async () => {
    const { registry, merge } = withLookup(async () => " ");

    await expect(registry.execute(command, { sourceBranch, session: workspace })).rejects.toThrow(
      missingTarget
    );
    expect(merge).not.toHaveBeenCalled();
  });

  test("blank selectors never reach the workspace provider", async () => {
    const { registry, merge, lookup } = withLookup(async () => repo);

    await expect(registry.execute(command, { sourceBranch, session: " " })).rejects.toThrow(
      missingTarget
    );
    expect(lookup).not.toHaveBeenCalled();
    expect(merge).not.toHaveBeenCalled();
  });

  test("an explicit repository takes precedence over a workspace", async () => {
    const { registry, merge, lookup } = withLookup(async () => "/repos/other");

    await registry.execute(command, { sourceBranch, repo, session: workspace });

    expect(lookup).not.toHaveBeenCalled();
    expect(merge).toHaveBeenCalledWith(repo, sourceBranch, "HEAD", expect.anything());
  });

  test("never guesses a path from an absent or unresolved workspace", async () => {
    const git = new FakeGitService();
    const merge = mock(git.mergeWithConflictPrevention.bind(git));
    git.mergeWithConflictPrevention = merge;
    const operation = new MergeOperation({ createGitService: () => git });
    for (const target of [{}, { repo: " " }, { session: "missing" }]) {
      await expect(operation.execute({ sourceBranch, ...target })).rejects.toThrow(missingTarget);
    }
    expect(merge).not.toHaveBeenCalled();
  });
});

describe("automatic deletion resolution", () => {
  const conflict = "UD document\0";
  const failureMessage = "read or write failed";
  const stage = "restore";
  const commit = "commit --no-edit";
  function scenario({
    before = "",
    actual = conflict,
    fail = "",
    dryRun = false,
    clean = false,
    deletedHere = false,
    exitCode = 1,
    ignored = "",
    mergeTree = "a".repeat(40),
  } = {}) {
    const calls: string[] = [];
    class Predicted extends ConflictDetectionService {
      override async predictMergeConflicts() {
        calls.push("prediction");
        return {
          hasConflicts: !clean,
          conflictType: clean ? ConflictType.NONE : ConflictType.DELETE_MODIFY,
          severity: ConflictSeverity.AUTO_RESOLVABLE,
          affectedFiles: clean
            ? []
            : [
                {
                  path: "document",
                  status: deletedHere
                    ? FileConflictStatus.DELETED_BY_US
                    : FileConflictStatus.DELETED_BY_THEM,
                  deletionInfo: {
                    canAutoResolve: true,
                    deletedInBranch: "main" as const,
                    modifiedInBranch: "session" as const,
                    lastCommitHash: "original",
                  },
                },
              ],
          resolutionStrategies: [],
          userGuidance: "manual",
          recoveryCommands: [],
        };
      }
    }
    let attempted = false;
    const execAsync = async (cmd: string) => {
      calls.push(cmd);
      if (fail && cmd.includes(fail)) throw new Error(failureMessage);
      let stdout = "";
      if (cmd.includes("ls-files")) stdout = ignored;
      if (cmd.includes("merge-tree") || cmd === "git write-tree") stdout = mergeTree;
      if (cmd.includes("status")) stdout = attempted ? actual : before;
      if (cmd.includes("rev-parse"))
        stdout = cmd.includes("MERGE_HEAD") ? "source" : attempted && clean ? "new" : "original";
      if (cmd.includes(" merge ")) {
        attempted = true;
        if (!clean) throw Object.assign(new Error("conflict"), { code: exitCode });
      }
      return { stdout, stderr: "" };
    };
    const service = new Predicted({
      ...createMockDeps(),
      execAsync,
      withMergeIndex: (use) => use("/private-index"),
    });
    return {
      calls,
      result: service.mergeWithConflictPrevention("/repo", "topic", "HEAD", {
        autoResolveDeleteConflicts: true,
        dryRun,
      }),
    };
  }

  test("a fatal merge error cannot trigger resolution even with unmerged paths", async () => {
    const { calls, result } = scenario({ exitCode: 128 });
    expect(await result).toMatchObject({ merged: false, conflicts: true });
    expect(calls.some((cmd) => cmd.includes(commit))).toBe(false);
  });

  test("a changed working copy prevents removal of a path deleted on our side", async () => {
    const { calls, result } = scenario({
      actual: "DU document\0",
      deletedHere: true,
      fail: "diff --quiet AUTO_MERGE",
    });
    await expect(result).rejects.toThrow(failureMessage);
    expect(calls.some((cmd) => cmd.includes(" rm ") || cmd.includes(commit))).toBe(false);
  });

  test("commit errors propagate without retry or abort", async () => {
    const { calls, result } = scenario({ fail: commit });
    await expect(result).rejects.toThrow(failureMessage);
    expect(calls.filter((cmd) => cmd.includes(commit))).toHaveLength(1);
    expect(calls.some((cmd) => cmd.includes("--abort"))).toBe(false);
  });

  test("leaves staged and working changes untouched on a predicted deletion", async () => {
    for (const before of ["M  unrelated\0", " M document\0"]) {
      const { calls, result } = scenario({ before });
      await expect(result).rejects.toThrow("clean");
      expect(calls.some((cmd) => / merge |restore|commit /.test(cmd))).toBe(false);
    }
  });

  test("a failed index check prevents the merge", async () => {
    const { calls, result } = scenario({ fail: "status" });
    await expect(result).rejects.toThrow(failureMessage);
    expect(calls.some((cmd) => cmd.includes(" merge "))).toBe(false);
  });

  test("a failed ignored-file check stops before attempting a merge", async () => {
    for (const fail of ["ls-files", "merge-tree", "diff --no-relative"]) {
      const { calls, result } = scenario({ ignored: "private\0", fail });
      await expect(result).rejects.toThrow(failureMessage);
      expect(calls.some((cmd) => cmd.includes(" merge "))).toBe(false);
    }
  });

  test("an invalid merge tree cannot authorize overwriting ignored work", async () => {
    const { calls, result } = scenario({ ignored: "private\0", mergeTree: "not a tree" });
    await expect(result).rejects.toThrow("Cannot verify the merge tree");
    expect(calls.some((cmd) => cmd.includes(" merge "))).toBe(false);
  });

  test("an unreadable resolved tree leaves the merge open", async () => {
    const { calls, result } = scenario({ mergeTree: "" });
    await expect(result).rejects.toThrow("Cannot verify the resolved merge tree");
    expect(calls.some((cmd) => cmd.includes(commit))).toBe(false);
  });

  test("preview stops after prediction", async () => {
    const { calls, result } = scenario({ dryRun: true });
    expect(await result).toMatchObject({ merged: false, conflicts: true });
    expect(calls).toEqual(["prediction"]);
  });

  test("a clean merge needs no resolution", async () => {
    const { calls, result } = scenario({ clean: true });
    expect(await result).toMatchObject({ merged: true, conflicts: false });
    expect(calls.some((cmd) => cmd.includes(commit))).toBe(false);
  });

  test("resolves only after Git reports matching unmerged paths", async () => {
    const { calls, result } = scenario();
    expect(await result).toMatchObject({ merged: true, conflicts: false });
    const index = (part: string) => calls.findIndex((cmd) => cmd.includes(part));
    expect(index(" merge ")).toBeGreaterThan(index("prediction"));
    expect(index(stage)).toBeGreaterThan(index(" merge "));
    expect(index(commit)).toBeGreaterThan(index(stage));
  });

  test("mixed or changed conflicts stay open for manual review", async () => {
    for (const actual of [`${conflict}UU code\0`, "DU document\0"]) {
      const { calls, result } = scenario({ actual });
      expect(await result).toMatchObject({ merged: false, conflicts: true });
      expect(calls.some((cmd) => cmd.includes(stage) || cmd.includes(commit))).toBe(false);
    }
  });

  test("failed resolution and verification errors never fall through to commit", async () => {
    for (const fail of [stage, "MERGE_HEAD", "diff --cached", "write-tree", "read-tree"]) {
      const { calls, result } = scenario({ fail });
      await expect(result).rejects.toThrow(failureMessage);
      expect(calls.some((cmd) => cmd.includes(commit))).toBe(false);
    }
  });
});

type ExecAsyncFn = ConflictDetectionDeps["execAsync"];
type GitFetchFn = ConflictDetectionDeps["gitFetchWithTimeout"];

function createMockDeps(): ConflictDetectionDeps & {
  mockExecAsyncImpl: () => Promise<{ stdout: string; stderr: string }>;
  setExecAsyncImpl: (impl: () => Promise<{ stdout: string; stderr: string }>) => void;
} {
  let execAsyncImpl = () => Promise.resolve({ stdout: "", stderr: "" });
  const mockExecAsync = mock((...args: unknown[]) => execAsyncImpl());
  const mockGitFetchWithTimeout = mock(() => Promise.resolve({ stdout: "", stderr: "" }));

  return {
    execAsync: mockExecAsync as unknown as ExecAsyncFn,
    gitFetchWithTimeout: mockGitFetchWithTimeout as unknown as GitFetchFn,
    log: {
      debug: mock(() => {}),
      warn: mock(() => {}),
      error: mock(() => {}),
    },
    mockExecAsyncImpl: () => execAsyncImpl(),
    setExecAsyncImpl: (impl: () => Promise<{ stdout: string; stderr: string }>) => {
      execAsyncImpl = impl;
    },
  };
}

describe("ConflictDetectionService", () => {
  const testRepoPath = "/test/repo";
  const sessionBranch = "session-branch";
  const baseBranch = "main";

  let deps: ReturnType<typeof createMockDeps>;

  beforeEach(() => {
    deps = createMockDeps();
  });

  describe("analyzeBranchDivergence", () => {
    test("should detect when session is ahead of base", async () => {
      // Setup: session has 2 commits ahead, 0 behind
      let callCount = 0;
      deps.setExecAsyncImpl(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve({ stdout: "0\t2", stderr: "" }); // rev-list output: 0 behind, 2 ahead
        }
        if (callCount === 2) {
          return Promise.resolve({ stdout: "abc123", stderr: "" }); // merge-base output
        }
        if (callCount === 3) {
          return Promise.resolve({
            stdout: "commit1\ncommit2",
            stderr: "",
          }); // session commits
        }
        if (callCount === 4) {
          return Promise.resolve({ stdout: "tree-session", stderr: "" }); // session tree
        }
        if (callCount === 5) {
          return Promise.resolve({ stdout: "tree-base", stderr: "" }); // base tree (different)
        }
        return Promise.resolve({ stdout: "", stderr: "" });
      });

      const result = await ConflictDetectionService.analyzeBranchDivergence(
        testRepoPath,
        sessionBranch,
        baseBranch,
        deps
      );

      expect(result).toEqual({
        sessionBranch,
        baseBranch,
        aheadCommits: 2,
        behindCommits: 0,
        lastCommonCommit: "abc123",
        divergenceType: "ahead",
        sessionChangesInBase: false,
        recommendedAction: "none",
      });
    });

    test("should detect when session changes are already in base", async () => {
      // Setup: session changes are already merged to base
      let callCount = 0;
      deps.setExecAsyncImpl(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve({ stdout: "0\t1", stderr: "" }); // rev-list output: 0 behind, 1 ahead
        }
        if (callCount === 2) {
          return Promise.resolve({ stdout: "abc123", stderr: "" }); // merge-base output
        }
        if (callCount === 3) {
          return Promise.resolve({ stdout: "commit1", stderr: "" }); // session commits
        }
        if (callCount === 4) {
          return Promise.resolve({ stdout: "tree1", stderr: "" }); // session tree
        }
        if (callCount === 5) {
          return Promise.resolve({ stdout: "tree1", stderr: "" }); // base tree (same = changes already in base)
        }
        return Promise.resolve({ stdout: "", stderr: "" });
      });

      const result = await ConflictDetectionService.analyzeBranchDivergence(
        testRepoPath,
        sessionBranch,
        baseBranch,
        deps
      );

      expect(result.sessionChangesInBase).toBe(true);
      expect(result.recommendedAction).toBe("skip_update");
    });

    test("should detect when session is behind base", async () => {
      // Setup: session is 1 commit behind base
      let callCount = 0;
      deps.setExecAsyncImpl(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve({ stdout: "1\t0", stderr: "" }); // rev-list output: 1 behind, 0 ahead
        }
        if (callCount === 2) {
          return Promise.resolve({ stdout: "abc123", stderr: "" }); // merge-base output
        }
        return Promise.resolve({ stdout: "", stderr: "" });
      });

      const result = await ConflictDetectionService.analyzeBranchDivergence(
        testRepoPath,
        sessionBranch,
        baseBranch,
        deps
      );

      expect(result.divergenceType).toBe("behind");
      expect(result.recommendedAction).toBe("fast_forward");
    });

    test("should detect when branches have diverged", async () => {
      // Setup: branches have diverged (session has commits, base has different commits)
      let callCount = 0;
      deps.setExecAsyncImpl(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve({ stdout: "2\t3", stderr: "" }); // rev-list output: 2 behind, 3 ahead
        }
        if (callCount === 2) {
          return Promise.resolve({ stdout: "abc123", stderr: "" }); // merge-base output
        }
        return Promise.resolve({ stdout: "", stderr: "" });
      });

      const result = await ConflictDetectionService.analyzeBranchDivergence(
        testRepoPath,
        sessionBranch,
        baseBranch,
        deps
      );

      expect(result.divergenceType).toBe("diverged");
      expect(result.recommendedAction).toBe("skip_update");
    });
  });

  describe("predictConflicts", () => {
    test("should return no conflicts when already merged", async () => {
      // Setup: already merged scenario
      let callCount = 0;
      deps.setExecAsyncImpl(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve({ stdout: "0\t1", stderr: "" }); // rev-list
        }
        if (callCount === 2) {
          return Promise.resolve({ stdout: "abc123", stderr: "" }); // merge-base
        }
        if (callCount === 3) {
          return Promise.resolve({ stdout: "commit1", stderr: "" }); // session commits
        }
        if (callCount === 4) {
          return Promise.resolve({ stdout: "tree1", stderr: "" }); // session tree
        }
        if (callCount === 5) {
          return Promise.resolve({ stdout: "tree1", stderr: "" }); // base tree (same)
        }
        return Promise.resolve({ stdout: "", stderr: "" });
      });

      const result = await ConflictDetectionService.predictConflicts(
        testRepoPath,
        sessionBranch,
        baseBranch,
        deps
      );

      expect(result.hasConflicts).toBe(false);
      expect(result.conflictType).toBe(ConflictType.ALREADY_MERGED);
    });
  });

  describe("mergeWithConflictPrevention — conflict status code coverage (mt#1367)", () => {
    /**
     * Helper that builds a ConflictDetectionService with injected deps where:
     * - the first execAsync call (rev-parse HEAD before merge) returns a hash
     * - the second execAsync call (the merge itself) throws to simulate a conflict
     * - the third execAsync call (git status --porcelain after merge fails) returns statusOutput
     */
    function makeServiceWithStatusOutput(
      statusOutput: string | Error,
      mergeError: Error = new Error("merge failed: conflicts")
    ): ConflictDetectionService {
      let callIndex = 0;
      const mockExecAsync = mock((_cmd: string) => {
        callIndex++;
        if (callIndex === 1) {
          // git rev-parse HEAD (before merge)
          return Promise.resolve({ stdout: "before-hash", stderr: "" });
        }
        if (callIndex === 2) {
          // git merge <branch> — simulate conflict by throwing
          return Promise.reject(mergeError);
        }
        if (callIndex === 3) {
          // git status --porcelain -z
          if (statusOutput instanceof Error) return Promise.reject(statusOutput);
          return Promise.resolve({ stdout: statusOutput, stderr: "" });
        }
        return Promise.resolve({ stdout: "", stderr: "" });
      });

      const mockDeps: ConflictDetectionDeps = {
        execAsync: mockExecAsync as unknown as ExecAsyncFn,
        gitFetchWithTimeout: mock(() =>
          Promise.resolve({ stdout: "", stderr: "" })
        ) as unknown as GitFetchFn,
        log: { debug: mock(() => {}), warn: mock(() => {}), error: mock(() => {}) },
      };

      return new ConflictDetectionService(mockDeps);
    }

    test("a failed merge with no unmerged path rethrows the merge error (mt#5745)", async () => {
      const mergeError = new Error("merge refused");
      const service = makeServiceWithStatusOutput(" M src/dirty.ts\0", mergeError);

      await expect(
        service.mergeWithConflictPrevention(testRepoPath, "origin/main", sessionBranch, {
          skipConflictCheck: true,
        })
      ).rejects.toBe(mergeError);
    });

    test("keeps the merge error if reading the index also fails", async () => {
      const refusal = new Error("merge refused");
      const service = makeServiceWithStatusOutput(new Error("status failed"), refusal);

      await expect(
        service.mergeWithConflictPrevention(testRepoPath, "origin/main", sessionBranch, {
          skipConflictCheck: true,
        })
      ).rejects.toBe(refusal);
    });

    test("reports DD and AA but skips staged entries and the origin of a copy", async () => {
      const service = makeServiceWithStatusOutput(
        "M  staged\0C  copy\0UU origin\0DD both gone\0AA a\nb\0"
      );

      const result = await service.mergeWithConflictPrevention(
        testRepoPath,
        "origin/main",
        sessionBranch,
        {
          skipConflictCheck: true,
        }
      );

      expect(result.conflictedFiles).toEqual(["both gone", "a\nb"]);
    });

    test("AU status code surfaces as hasConflicts=true with correct file path", async () => {
      const service = makeServiceWithStatusOutput("AU src/added-by-us.ts\0");
      const result = await service.mergeWithConflictPrevention(
        testRepoPath,
        "origin/main",
        sessionBranch,
        { skipConflictCheck: true }
      );

      expect(result.conflicts).toBe(true);
      expect(result.conflictedFiles).toContain("src/added-by-us.ts");
    });

    test("UA status code surfaces as hasConflicts=true with correct file path", async () => {
      const service = makeServiceWithStatusOutput("UA src/added-by-them.ts\0");
      const result = await service.mergeWithConflictPrevention(
        testRepoPath,
        "origin/main",
        sessionBranch,
        { skipConflictCheck: true }
      );

      expect(result.conflicts).toBe(true);
      expect(result.conflictedFiles).toContain("src/added-by-them.ts");
    });

    test("DU status code surfaces as hasConflicts=true with correct file path", async () => {
      const service = makeServiceWithStatusOutput("DU src/deleted-by-us.ts\0");
      const result = await service.mergeWithConflictPrevention(
        testRepoPath,
        "origin/main",
        sessionBranch,
        { skipConflictCheck: true }
      );

      expect(result.conflicts).toBe(true);
      expect(result.conflictedFiles).toContain("src/deleted-by-us.ts");
    });

    test("UD status code surfaces as hasConflicts=true with correct file path", async () => {
      const service = makeServiceWithStatusOutput("UD src/deleted-by-them.ts\0");
      const result = await service.mergeWithConflictPrevention(
        testRepoPath,
        "origin/main",
        sessionBranch,
        { skipConflictCheck: true }
      );

      expect(result.conflicts).toBe(true);
      expect(result.conflictedFiles).toContain("src/deleted-by-them.ts");
    });

    test("UU status code continues to surface as hasConflicts=true", async () => {
      const service = makeServiceWithStatusOutput("UU src/both-modified.ts\0");
      const result = await service.mergeWithConflictPrevention(
        testRepoPath,
        "origin/main",
        sessionBranch,
        { skipConflictCheck: true }
      );

      expect(result.conflicts).toBe(true);
      expect(result.conflictedFiles).toContain("src/both-modified.ts");
    });

    test("mixed AU and UU status codes all appear in conflictedFiles", async () => {
      const service = makeServiceWithStatusOutput(
        "UU src/content.ts\0AU src/added.ts\0UA src/theirs.ts\0"
      );
      const result = await service.mergeWithConflictPrevention(
        testRepoPath,
        "origin/main",
        sessionBranch,
        { skipConflictCheck: true }
      );

      expect(result.conflicts).toBe(true);
      expect(result.conflictedFiles).toContain("src/content.ts");
      expect(result.conflictedFiles).toContain("src/added.ts");
      expect(result.conflictedFiles).toContain("src/theirs.ts");
      expect(result.conflictedFiles).toHaveLength(3);
    });

    test("path with spaces remains literal", async () => {
      const service = makeServiceWithStatusOutput("UU src/path with spaces.ts\0");
      const result = await service.mergeWithConflictPrevention(
        testRepoPath,
        "origin/main",
        sessionBranch,
        { skipConflictCheck: true }
      );

      expect(result.conflicts).toBe(true);
      expect(result.conflictedFiles).toContain("src/path with spaces.ts");
    });

    test("a rename origin is skipped and the unmerged destination is reported", async () => {
      const service = makeServiceWithStatusOutput(
        "R  staged\0UU src/old-name.ts\0UU src/new-name.ts\0"
      );
      const result = await service.mergeWithConflictPrevention(
        testRepoPath,
        "origin/main",
        sessionBranch,
        { skipConflictCheck: true }
      );

      expect(result.conflicts).toBe(true);
      expect(result.conflictedFiles).toContain("src/new-name.ts");
      // The old path must NOT appear in the list
      expect(result.conflictedFiles).not.toContain("src/old-name.ts");
    });
  });

  describe("smartSessionUpdate (mt#990 regression)", () => {
    const CALL_EXEC_ASYNC = "execAsync";
    const CALL_GIT_FETCH = "gitFetchWithTimeout";

    test("fetches base branch before analyzing divergence", async () => {
      // Regression for mt#990: without an explicit fetch before divergence analysis,
      // a stale local origin/<baseBranch> ref causes smartSessionUpdate to silently
      // no-op even when the remote has new commits. The fix: fetch first, then analyze.

      // Record call order by tagging both mocks.
      const callOrder: string[] = [];
      const mockExecAsync = mock(() => {
        callOrder.push(CALL_EXEC_ASYNC);
        return Promise.resolve({ stdout: "0\t0", stderr: "" });
      });
      const mockGitFetchWithTimeout = mock(() => {
        callOrder.push(CALL_GIT_FETCH);
        return Promise.resolve({ stdout: "", stderr: "" });
      });

      const instrumentedDeps: ConflictDetectionDeps = {
        execAsync: mockExecAsync as unknown as ExecAsyncFn,
        gitFetchWithTimeout: mockGitFetchWithTimeout as unknown as GitFetchFn,
        log: { debug: mock(() => {}), warn: mock(() => {}), error: mock(() => {}) },
      };

      await ConflictDetectionService.smartSessionUpdate(
        testRepoPath,
        sessionBranch,
        baseBranch,
        undefined,
        instrumentedDeps
      );

      // Fetch must happen, and it must happen before any execAsync call that
      // reads tracking refs (rev-list / merge-base / etc. during divergence analysis).
      expect(mockGitFetchWithTimeout).toHaveBeenCalled();
      const firstFetchIdx = callOrder.indexOf(CALL_GIT_FETCH);
      const firstExecIdx = callOrder.indexOf(CALL_EXEC_ASYNC);
      expect(firstFetchIdx).toBeGreaterThanOrEqual(0);
      if (firstExecIdx >= 0) {
        expect(firstFetchIdx).toBeLessThan(firstExecIdx);
      }
    });

    test("fetch is invoked with correct remote and base branch", async () => {
      const mockGitFetchWithTimeout = mock(() => Promise.resolve({ stdout: "", stderr: "" }));
      const instrumentedDeps: ConflictDetectionDeps = {
        execAsync: mock(() =>
          Promise.resolve({ stdout: "0\t0", stderr: "" })
        ) as unknown as ExecAsyncFn,
        gitFetchWithTimeout: mockGitFetchWithTimeout as unknown as GitFetchFn,
        log: { debug: mock(() => {}), warn: mock(() => {}), error: mock(() => {}) },
      };

      await ConflictDetectionService.smartSessionUpdate(
        testRepoPath,
        sessionBranch,
        baseBranch,
        undefined,
        instrumentedDeps
      );

      // A tag must never satisfy the request for a deleted branch.
      expect(mockGitFetchWithTimeout).toHaveBeenCalledWith("origin", `refs/heads/${baseBranch}`, {
        workdir: testRepoPath,
      });
    });
  });
});

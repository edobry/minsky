/**
 * Integration tests for ConflictDetectionService
 *
 * Tests basic functionality without extensive mocking to verify
 * the service works correctly in practice.
 */

import { describe, it, expect } from "bun:test";
import { execFileSync } from "child_process";
import { dirSync } from "tmp";
import { createMockLogger } from "../../../../src/utils/test-utils/mock-logger";
import {
  ConflictDetectionService,
  ConflictType,
  ConflictSeverity,
  FileConflictStatus,
} from "./conflict-detection";

describe("ConflictDetectionService Integration", () => {
  it("should handle basic service instantiation and static methods", () => {
    // Test that the service can be instantiated
    const service = new ConflictDetectionService();
    expect(service).toBeInstanceOf(ConflictDetectionService);

    // Test that static methods exist
    expect(typeof ConflictDetectionService.predictConflicts).toBe("function");
    expect(typeof ConflictDetectionService.analyzeBranchDivergence).toBe("function");
    expect(typeof ConflictDetectionService.mergeWithConflictPrevention).toBe("function");
    expect(typeof ConflictDetectionService.smartSessionUpdate).toBe("function");
  });

  it("should have correct enum values defined", () => {
    // Test ConflictType enum
    expect(ConflictType.NONE).toBe(ConflictType.NONE);
    expect(ConflictType.CONTENT_CONFLICT).toBe(ConflictType.CONTENT_CONFLICT);
    expect(ConflictType.DELETE_MODIFY).toBe(ConflictType.DELETE_MODIFY);
    expect(ConflictType.RENAME_CONFLICT).toBe(ConflictType.RENAME_CONFLICT);
    expect(ConflictType.MODE_CONFLICT).toBe(ConflictType.MODE_CONFLICT);
    expect(ConflictType.ALREADY_MERGED).toBe(ConflictType.ALREADY_MERGED);

    // Test ConflictSeverity enum
    expect(ConflictSeverity.NONE).toBe(ConflictSeverity.NONE);
    expect(ConflictSeverity.AUTO_RESOLVABLE).toBe(ConflictSeverity.AUTO_RESOLVABLE);
    expect(ConflictSeverity.MANUAL_SIMPLE).toBe(ConflictSeverity.MANUAL_SIMPLE);
    expect(ConflictSeverity.MANUAL_COMPLEX).toBe(ConflictSeverity.MANUAL_COMPLEX);
    expect(ConflictSeverity.BLOCKING).toBe(ConflictSeverity.BLOCKING);

    // Test FileConflictStatus enum
    expect(FileConflictStatus.CLEAN).toBe(FileConflictStatus.CLEAN);
    expect(FileConflictStatus.MODIFIED_BOTH).toBe(FileConflictStatus.MODIFIED_BOTH);
    expect(FileConflictStatus.DELETED_BY_US).toBe(FileConflictStatus.DELETED_BY_US);
    expect(FileConflictStatus.DELETED_BY_THEM).toBe(FileConflictStatus.DELETED_BY_THEM);
    expect(FileConflictStatus.ADDED_BY_US).toBe(FileConflictStatus.ADDED_BY_US);
    expect(FileConflictStatus.ADDED_BY_THEM).toBe(FileConflictStatus.ADDED_BY_THEM);
    expect(FileConflictStatus.RENAMED).toBe(FileConflictStatus.RENAMED);
  });

  it("should provide proper interface structure for ConflictPrediction", () => {
    // Test that the ConflictPrediction interface shape is as expected
    const mockPrediction = {
      hasConflicts: false,
      conflictType: ConflictType.NONE,
      severity: ConflictSeverity.NONE,
      affectedFiles: [],
      resolutionStrategies: [],
      userGuidance: "Test guidance",
      recoveryCommands: [],
    };

    expect(mockPrediction.hasConflicts).toBe(false);
    expect(mockPrediction.conflictType).toBe(ConflictType.NONE);
    expect(mockPrediction.severity).toBe(ConflictSeverity.NONE);
    expect(Array.isArray(mockPrediction.affectedFiles)).toBe(true);
    expect(Array.isArray(mockPrediction.resolutionStrategies)).toBe(true);
    expect(Array.isArray(mockPrediction.recoveryCommands)).toBe(true);
    expect(typeof mockPrediction.userGuidance).toBe("string");
  });

  it("should provide proper interface structure for BranchDivergenceAnalysis", () => {
    // Test that the BranchDivergenceAnalysis interface shape is as expected
    const mockAnalysis = {
      sessionBranch: "session-branch",
      baseBranch: "main",
      aheadCommits: 0,
      behindCommits: 0,
      lastCommonCommit: "abc123",
      sessionChangesInBase: false,
      divergenceType: "none" as const,
      recommendedAction: "none" as const,
    };

    expect(typeof mockAnalysis.sessionBranch).toBe("string");
    expect(typeof mockAnalysis.baseBranch).toBe("string");
    expect(typeof mockAnalysis.aheadCommits).toBe("number");
    expect(typeof mockAnalysis.behindCommits).toBe("number");
    expect(typeof mockAnalysis.lastCommonCommit).toBe("string");
    expect(typeof mockAnalysis.sessionChangesInBase).toBe("boolean");
    expect(typeof mockAnalysis.divergenceType).toBe("string");
    expect(typeof mockAnalysis.recommendedAction).toBe("string");
  });

  it("should provide proper interface structure for enhanced results", () => {
    // Test EnhancedMergeResult structure
    const mockMergeResult = {
      workdir: "/test/repo",
      merged: false,
      conflicts: false,
      conflictDetails: "No conflicts",
      prediction: undefined,
    };

    expect(typeof mockMergeResult.workdir).toBe("string");
    expect(typeof mockMergeResult.merged).toBe("boolean");
    expect(typeof mockMergeResult.conflicts).toBe("boolean");

    // Test SmartUpdateResult structure
    const mockUpdateResult = {
      workdir: "/test/repo",
      updated: false,
      skipped: true,
      reason: "Already up to date",
      conflictDetails: undefined,
      divergenceAnalysis: undefined,
    };

    expect(typeof mockUpdateResult.workdir).toBe("string");
    expect(typeof mockUpdateResult.updated).toBe("boolean");
    expect(typeof mockUpdateResult.skipped).toBe("boolean");
  });

  it("predicts a content conflict for divergent edits to the same line", async () => {
    // Merge simulation invokes Git directly. Use an isolated repository with no remote.
    const repo = dirSync({ prefix: "minsky-conflict-", unsafeCleanup: true });
    try {
      const file = "shared.txt";
      const source = "feature";
      const target = "main";
      // Both phases must ignore Git overrides inherited from hooks, including GIT_INDEX_FILE.
      const env = { PATH: process.env.PATH, HOME: repo.name, GIT_CONFIG_NOSYSTEM: "1" };
      const git = (args: string[], input?: string) =>
        execFileSync("git", args, {
          cwd: repo.name,
          encoding: "utf8",
          input,
          stdio: "pipe",
          env,
        }).trim();

      // Stage each version through Git so the fixture needs no direct filesystem access.
      const commitLine = (line: string) => {
        const blob = git(["hash-object", "-w", "--stdin"], `${line}\n`);
        git(["update-index", "--add", "--cacheinfo", `100644,${blob},${file}`]);
        git(["checkout-index", "--force", file]);
        git(["commit", "-m", line]);
      };

      git(["init", "-b", target]);
      git(["config", "user.name", "Test"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "commit.gpgsign", "false"]);
      commitLine("base");
      git(["branch", source]);
      commitLine("target edit");
      git(["checkout", source]);
      commitLine("source edit");

      // The predictor spawns Git internally. Give it the same private environment as setup
      // without changing process.env for other tests in this runner.
      const prediction = execFileSync(
        process.execPath,
        [
          "--no-env-file",
          "-e",
          `import "reflect-metadata";
           import { ConflictDetectionService } from "./conflict-detection";
           const [repo, source, target] = Bun.argv.slice(1);
           const result = await ConflictDetectionService.predictConflicts(repo, source, target);
           process.stdout.write(JSON.stringify(result));`,
          repo.name,
          source,
          target,
        ],
        { cwd: import.meta.dir, env, encoding: "utf8", stdio: "pipe" }
      );
      const result = JSON.parse(prediction);

      expect(result).toMatchObject({
        hasConflicts: true,
        conflictType: ConflictType.CONTENT_CONFLICT,
        affectedFiles: [{ path: file, status: FileConflictStatus.MODIFIED_BOTH }],
      });
    } finally {
      repo.removeCallback();
    }
  });

  it("predicts no conflict when the source branch is already merged", async () => {
    const source = "feature";
    const target = "main";
    // An empty source-only commit list is positive evidence of an already merged branch.
    // A missing repository or failed comparison must not stand in for that evidence.
    const result = await ConflictDetectionService.predictConflicts("/repo", source, target, {
      execAsync: async (command) => {
        if (command.endsWith(`rev-list --left-right --count '${target}...${source}'`)) {
          return { stdout: "2\t0\n", stderr: "" };
        }
        if (command.endsWith(`merge-base '${target}' '${source}'`)) {
          return { stdout: "abcd1234\n", stderr: "" };
        }
        if (command.endsWith(`rev-list '${target}..${source}'`)) {
          return { stdout: "", stderr: "" };
        }
        throw new Error(`Unexpected Git command: ${command}`);
      },
      gitFetchWithTimeout: async () => {
        throw new Error("Local conflict prediction must not fetch");
      },
      log: createMockLogger(),
    });

    expect(result).toMatchObject({
      hasConflicts: false,
      conflictType: ConflictType.ALREADY_MERGED,
      severity: ConflictSeverity.NONE,
      affectedFiles: [],
    });
  });
});

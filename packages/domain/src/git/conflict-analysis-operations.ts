/**
 * Conflict Analysis Operations
 *
 * Operations for analyzing conflict files, regions, and resolution strategies.
 * Extracted from ConflictDetectionService to improve modularity.
 */
import { execAsync, safeShellQuote } from "@minsky/shared/exec";
import { doubleDeletionRecovery } from "./conflict-resolution-strategies";
import { readUnmergedFiles } from "./unmerged-files";
import { execGitWithTimeout } from "../utils/git-exec";
import { readFile } from "fs/promises";
import { join } from "path";
import { log } from "@minsky/shared/logger";
import {
  ConflictFile,
  ConflictRegion,
  DeletionInfo,
  FileConflictStatus,
  ConflictType,
  ConflictSeverity,
} from "./conflict-detection-types";

/**
 * Analyzes conflict files in a repository
 */
export async function analyzeConflictFiles(repoPath: string): Promise<ConflictFile[]> {
  try {
    const conflictFiles = await readUnmergedFiles(execAsync, { cwd: repoPath, timeout: 30_000 });
    for (const file of conflictFiles) {
      if (file.status === FileConflictStatus.DELETED_BY_US) {
        file.deletionInfo = await analyzeDeletion(repoPath, file.path, "us");
      } else if (file.status === FileConflictStatus.DELETED_BY_THEM) {
        file.deletionInfo = await analyzeDeletion(repoPath, file.path, "them");
      } else if (
        file.status === FileConflictStatus.MODIFIED_BOTH ||
        file.status === FileConflictStatus.ADDED_BOTH
      ) {
        file.conflictRegions = await analyzeConflictRegions(repoPath, file.path);
      }
    }
    return conflictFiles;
  } catch (error) {
    log.error("Error analyzing conflict files", { error, repoPath });
    throw error;
  }
}

/**
 * Analyzes deletion conflicts to determine context and resolution options
 */
export async function analyzeDeletion(
  repoPath: string,
  filePath: string,
  deletedBy: "us" | "them"
): Promise<DeletionInfo> {
  try {
    // Get the last commit that touched this file
    const { stdout: lastCommit } = await execGitWithTimeout(
      "analyze-deletion-last-commit",
      `log -n 1 --format=%H -- ${safeShellQuote(filePath)}`,
      { workdir: repoPath }
    );

    return {
      deletedInBranch: deletedBy === "us" ? "session" : "main",
      modifiedInBranch: deletedBy === "us" ? "main" : "session",
      lastCommitHash: lastCommit.toString().trim(),
      canAutoResolve: true, // Deletions are generally auto-resolvable
    };
  } catch (error) {
    log.warn("Could not analyze deletion", { error, filePath });
    return {
      deletedInBranch: deletedBy === "us" ? "session" : "main",
      modifiedInBranch: deletedBy === "us" ? "main" : "session",
      lastCommitHash: "unknown",
      canAutoResolve: false,
    };
  }
}

/**
 * Analyzes conflict regions within a file to understand the scope of conflicts
 */
export async function analyzeConflictRegions(
  repoPath: string,
  filePath: string
): Promise<ConflictRegion[]> {
  try {
    const fileContent = (await readFile(join(repoPath, filePath), "utf-8")) as string;
    const lines = fileContent.split("\n");

    const regions: ConflictRegion[] = [];
    let inConflict = false;
    let startLine = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (!line) continue;

      if (line.startsWith("<<<<<<<")) {
        inConflict = true;
        startLine = i + 1;
      } else if (line.startsWith(">>>>>>>") && inConflict) {
        regions.push({
          startLine,
          endLine: i + 1,
          type: "content",
          description: `Content conflict in lines ${startLine}-${i + 1}`,
        });
        inConflict = false;
      }
    }

    return regions;
  } catch (error) {
    log.warn("Could not analyze conflict regions", { error, filePath });
    return [];
  }
}

/**
 * Checks if session changes are already incorporated in the base branch
 */
export async function checkSessionChangesInBase(
  repoPath: string,
  sessionBranch: string,
  baseBranch: string,
  exec: typeof execAsync = execAsync
): Promise<boolean> {
  const qRepoPath = safeShellQuote(repoPath);
  try {
    // Get session commits not in base
    const { stdout: sessionCommits } = await exec(
      `git -C ${qRepoPath} rev-list ${safeShellQuote(`${baseBranch}..${sessionBranch}`)}`
    );

    if (!sessionCommits.toString().trim()) {
      return true; // No session commits not in base
    }

    // Check if the content changes are already in base by comparing trees
    const { stdout: sessionTree } = await exec(
      `git -C ${qRepoPath} rev-parse ${safeShellQuote(`${sessionBranch}^{tree}`)}`
    );

    const { stdout: baseTree } = await exec(
      `git -C ${qRepoPath} rev-parse ${safeShellQuote(`${baseBranch}^{tree}`)}`
    );

    return sessionTree.toString().trim() === baseTree.toString().trim();
  } catch (error) {
    log.warn("Could not check session changes in base", { error });
    return false;
  }
}

/**
 * Keep our side of a complete set of predicted delete/modify conflicts.
 * A merge commit cannot be path-limited. Check all other staged entries
 * against Git's AUTO_MERGE tree, which includes legitimate clean merges.
 * Missing merge metadata or a changed index leaves the merge open.
 */
export async function autoResolveDeleteConflicts(
  repoPath: string,
  predicted: ConflictFile[],
  run: typeof execAsync = execAsync,
  env?: Record<string, string>
): Promise<boolean> {
  const options = { cwd: repoPath, env: { ...process.env, ...env } };
  const actual = await readUnmergedFiles(run, options);
  const eligible = predicted.filter(
    (file) =>
      file.deletionInfo?.canAutoResolve &&
      (file.status === FileConflictStatus.DELETED_BY_US ||
        file.status === FileConflictStatus.DELETED_BY_THEM)
  );
  const expected = new Map(eligible.map((file) => [file.path, file.status]));
  if (
    !actual.length ||
    expected.size !== predicted.length ||
    actual.length !== expected.size ||
    actual.some((file) => expected.get(file.path) !== file.status)
  ) {
    return false;
  }

  await run("git rev-parse --verify MERGE_HEAD", options);
  const names = actual.map(({ path }) => safeShellQuote(path)).join(" ");
  const excludes = actual
    .map(({ path }) => safeShellQuote(`:(top,literal,exclude)${path}`))
    .join(" ");
  const verifyOtherEntries = () =>
    run(`git diff --cached --quiet AUTO_MERGE -- ${excludes}`, options);
  await verifyOtherEntries();

  // Never stage local edits. Preserve the working copy for files we keep.
  // Only remove files deleted on our side if Git's merge copy is unchanged.
  const removed = actual.filter((file) => file.status === FileConflictStatus.DELETED_BY_US);
  if (removed.length) {
    const paths = removed.map(({ path }) => safeShellQuote(path)).join(" ");
    await run(`git --literal-pathspecs diff --quiet AUTO_MERGE -- ${paths}`, options);
    await run(`git --literal-pathspecs rm -- ${paths}`, options);
  }
  const kept = actual.filter((file) => file.status === FileConflictStatus.DELETED_BY_THEM);
  if (kept.length) {
    const paths = kept.map(({ path }) => safeShellQuote(path)).join(" ");
    await run(`git --literal-pathspecs restore --staged --source=HEAD -- ${paths}`, options);
  }
  await verifyOtherEntries();
  await run(`git --literal-pathspecs diff --cached --quiet HEAD -- ${names}`, options);
  await run("git commit --no-edit", options);
  return true;
}

/**
 * Analyzes the severity of conflicts based on file analysis
 */
export function analyzeConflictSeverity(conflictFiles: ConflictFile[]): {
  conflictType: ConflictType;
  severity: ConflictSeverity;
} {
  if (conflictFiles.length === 0) {
    return {
      conflictType: ConflictType.NONE,
      severity: ConflictSeverity.NONE,
    };
  }

  if (conflictFiles.some((file) => file.status === FileConflictStatus.DELETED_BOTH)) {
    return { conflictType: ConflictType.BOTH_DELETED, severity: ConflictSeverity.MANUAL_COMPLEX };
  }

  const hasContentConflicts = conflictFiles.some(
    (f) =>
      f.status === FileConflictStatus.MODIFIED_BOTH || f.status === FileConflictStatus.ADDED_BOTH
  );
  const hasDeleteConflicts = conflictFiles.some(
    (f) =>
      f.status === FileConflictStatus.DELETED_BY_US ||
      f.status === FileConflictStatus.DELETED_BY_THEM
  );
  const hasRenameConflicts = conflictFiles.some((f) => f.status === FileConflictStatus.RENAMED);

  let conflictType: ConflictType;
  let severity: ConflictSeverity;

  if (hasRenameConflicts) {
    conflictType = ConflictType.RENAME_CONFLICT;
    severity = ConflictSeverity.MANUAL_COMPLEX;
  } else if (hasContentConflicts && hasDeleteConflicts) {
    conflictType = ConflictType.CONTENT_CONFLICT;
    severity = ConflictSeverity.MANUAL_COMPLEX;
  } else if (hasDeleteConflicts) {
    conflictType = ConflictType.DELETE_MODIFY;
    // Check if all deletions are auto-resolvable
    const allAutoResolvable = conflictFiles
      .filter((f) => f.deletionInfo)
      .every((f) => f.deletionInfo?.canAutoResolve);
    severity = allAutoResolvable
      ? ConflictSeverity.AUTO_RESOLVABLE
      : ConflictSeverity.MANUAL_SIMPLE;
  } else if (hasContentConflicts) {
    conflictType = ConflictType.CONTENT_CONFLICT;
    // Analyze content conflict complexity
    const totalRegions = conflictFiles.reduce(
      (sum, f) => sum + (f.conflictRegions?.length || 0),
      0
    );
    severity = totalRegions <= 3 ? ConflictSeverity.MANUAL_SIMPLE : ConflictSeverity.MANUAL_COMPLEX;
  } else {
    conflictType = ConflictType.CONTENT_CONFLICT;
    severity = ConflictSeverity.MANUAL_SIMPLE;
  }

  return { conflictType, severity };
}

/**
 * Parses merge conflict output to extract conflicting file paths
 */
export function parseMergeConflictOutput(output: string): string[] {
  const files: string[] = [];
  const regex = /CONFLICT \((.+?)\): Merge conflict in (.+)/g;
  let match;
  while ((match = regex.exec(output)) !== null) {
    if (match[2]) files.push(match[2]);
  }
  return files;
}

/**
 * Generates recovery commands for resolving conflicts
 */
export function generateRecoveryCommands(
  conflictFiles: ConflictFile[],
  conflictType: ConflictType
): string[] {
  const deletion = doubleDeletionRecovery(conflictFiles);
  if (deletion) return deletion.commands;

  const commands: string[] = [];

  if (conflictType === ConflictType.DELETE_MODIFY) {
    commands.push("# Accept file deletions (recommended)");
    conflictFiles
      .filter((f) => f.deletionInfo)
      .forEach((f) => commands.push(`git rm -- ${safeShellQuote(f.path)}`));
    commands.push('git commit -m "resolve conflicts: accept file deletions"');
  } else {
    commands.push("# Check conflict status");
    commands.push("git status");
    commands.push("");
    commands.push("# Edit each conflicted file to resolve <<<<<<< ======= >>>>>>> markers");
    conflictFiles.forEach((f) => commands.push(`# Edit: ${f.path.replace(/[\r\n]/g, " ")}`));
    commands.push("");
    commands.push("# After editing, add resolved files");
    commands.push("git add .");
    commands.push('git commit -m "resolve merge conflicts"');
  }

  return commands;
}

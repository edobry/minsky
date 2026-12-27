/**
 * Conflict Analysis Operations
 *
 * Operations for analyzing conflict files, regions, and resolution strategies.
 * Extracted from ConflictDetectionService to improve modularity.
 */
import { classifyExecFailure, execAsync, safeShellQuote } from "@minsky/shared/exec";
import { doubleDeletionRecovery } from "./conflict-resolution-strategies";
import { readUnmergedFiles } from "./unmerged-files";
import { execGitWithTimeout } from "../utils/git-exec";
import { mkdtemp, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import { join, resolve } from "path";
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

type GitRunOptions = Parameters<typeof execAsync>[1];
const TREE_ID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export type WithMergeIndex = (use: (path: string) => Promise<void>) => Promise<void>;

const withTemporaryMergeIndex: WithMergeIndex = async (use) => {
  const directory = await mkdtemp(resolve(tmpdir(), "minsky-merge-index-"));
  try {
    await use(join(directory, "index"));
  } finally {
    // A cleanup error must not disguise a completed commit or mask a Git failure.
    await rm(directory, { recursive: true, force: true }).catch((error: unknown) => {
      log.warn("Could not remove the temporary merge index", { directory, error });
    });
  }
};

/** Only the pathspecs we supply should decide which files these commands see. */
function explicitPathspecs(options: GitRunOptions) {
  const env = { ...process.env, ...options?.env };
  // Literal mode disables :(top,literal), while icase can hide a staged case
  // variant from an exclusion and then restore or remove both names.
  delete env.GIT_LITERAL_PATHSPECS;
  delete env.GIT_GLOB_PATHSPECS;
  delete env.GIT_NOGLOB_PATHSPECS;
  delete env.GIT_ICASE_PATHSPECS;
  return { ...options, env };
}

/** File/directory replacements can destroy ignored work on either side of a slash. */
function overlapsPath(paths: Set<string>, path: string): boolean {
  for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
    if (paths.has(path.slice(0, end))) return true;
  }
  return false;
}

/**
 * --no-overwrite-ignore protects fast-forwards, but the ort strategy can still
 * overwrite ignored files. Compare the proposed tree (including conflict paths)
 * with ignored work before letting a real merge touch the index or worktree.
 */
export async function checkIgnoredMergePaths(
  sourceBranch: string,
  run: typeof execAsync,
  callerOptions: GitRunOptions
): Promise<void> {
  const options = explicitPathspecs(callerOptions);
  const ignored = await run(
    "git ls-files --others --ignored --exclude-standard --directory --full-name -z -- :/",
    options
  );
  if (!ignored.stdout) return;

  const merge = `git merge-tree --write-tree --name-only -- HEAD ${safeShellQuote(sourceBranch)}`;
  const { stdout } = await run(merge, options).catch((error: unknown) => {
    // Even on a conflict (exit 1), merge-tree prints the resulting tree first.
    const failure = classifyExecFailure(error);
    if (
      failure.kind !== "exit" ||
      failure.exitCode !== 1 ||
      failure.signal ||
      !(error instanceof Error) ||
      !("stdout" in error) ||
      typeof error.stdout !== "string"
    ) {
      throw error;
    }
    return { stdout: error.stdout };
  });
  const tree = stdout.split("\n", 1)[0];
  if (!tree || !TREE_ID.test(tree)) {
    throw new Error("Cannot verify the merge tree for ignored files. No merge attempted.");
  }

  const added = await run(
    `git diff --no-relative --name-only --diff-filter=A --no-renames -z HEAD ${tree} -- :/`,
    options
  );
  // Fold names conservatively for case-insensitive, normalizing filesystems.
  const pathKey = (path: string) => path.replace(/\/$/, "").normalize().toLowerCase();
  const incoming = new Set(added.stdout.split("\0").filter(Boolean).map(pathKey));
  if (!incoming.size) return;

  // --directory keeps unrelated build and dependency trees out of the output.
  // An incoming file can safely share a directory with an ignored sibling.
  const parents = new Set<string>();
  for (const path of incoming) {
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      parents.add(path.slice(0, i));
    }
  }
  const local = ignored.stdout.split("\0").filter(Boolean);
  const expand = local.filter((path) => path.endsWith("/") && parents.has(pathKey(path)));
  if (expand.length) {
    const dirs = expand.map((dir) => safeShellQuote(`:(top,literal)${dir}`)).join(" ");
    const files = await run(
      `git ls-files --others --ignored --exclude-standard --full-name -z -- ${dirs}`,
      options
    );
    for (const file of files.stdout.split("\0")) {
      if (file) local.push(file);
    }
  }

  for (const path of local) {
    const key = pathKey(path);
    if (overlapsPath(incoming, key) || (!path.endsWith("/") && parents.has(key))) {
      throw new Error(
        `The merge may overwrite ignored work at ${JSON.stringify(path)}. Move it before retrying.`
      );
    }
  }
}

/**
 * Keep our side of a complete set of predicted delete/modify conflicts.
 * A merge commit cannot be path-limited. Check all other staged entries
 * against Git's AUTO_MERGE tree, which includes legitimate clean merges.
 * Verify and commit one private snapshot. Later staging remains in the caller's index.
 */
export async function autoResolveDeleteConflicts(
  repoPath: string,
  predicted: ConflictFile[],
  run: typeof execAsync = execAsync,
  env?: Record<string, string>,
  withMergeIndex: WithMergeIndex = withTemporaryMergeIndex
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
  const pathOptions = explicitPathspecs(options);
  // Porcelain paths start at the repository root, even when the caller
  // selected a subdirectory. Use the same literal paths for checks and writes.
  const paths = (files: ConflictFile[]) =>
    files.map(({ path }) => safeShellQuote(`:(top,literal)${path}`)).join(" ");
  const excludes = actual
    .map(({ path }) => safeShellQuote(`:(top,literal,exclude)${path}`))
    .join(" ");
  // diff.relative can hide changes outside the selected subdirectory even
  // with a top-level pathspec. Verify the entire index before committing.
  const diff = "git -c diff.relative=false diff";
  const verifyOtherEntries = (target: GitRunOptions) =>
    run(`${diff} --cached --quiet AUTO_MERGE -- :/ ${excludes}`, target);
  await verifyOtherEntries(pathOptions);

  // Never stage local edits. Preserve the working copy for files we keep.
  // Only remove files deleted on our side if Git's merge copy is unchanged.
  const removed = actual.filter((file) => file.status === FileConflictStatus.DELETED_BY_US);
  if (removed.length) {
    const names = paths(removed);
    await run(`${diff} --quiet AUTO_MERGE -- ${names}`, pathOptions);
    await run(`git rm -- ${names}`, pathOptions);
  }
  const kept = actual.filter((file) => file.status === FileConflictStatus.DELETED_BY_THEM);
  if (kept.length) {
    await run(`git restore --staged --source=HEAD -- ${paths(kept)}`, pathOptions);
  }

  // Snapshot the resolved entries before either final check. Keep Git's normal
  // merge parents and commit hooks, but never copy this index back over new work.
  const tree = (await run("git write-tree", options)).stdout.trim();
  if (!TREE_ID.test(tree)) {
    throw new Error(
      "Cannot verify the resolved merge tree. Review the open merge before committing."
    );
  }
  await withMergeIndex(async (index) => {
    const isolated = { cwd: repoPath, env: { ...pathOptions.env, GIT_INDEX_FILE: index } };
    await run(`git read-tree ${tree}`, isolated);
    await verifyOtherEntries(isolated);
    await run(`${diff} --cached --quiet HEAD -- ${paths(actual)}`, isolated);
    await run("git commit --no-edit", isolated);
  });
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

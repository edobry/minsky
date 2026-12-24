import { mkdtemp, rmdir } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { classifyExecFailure, execAsync, safeShellQuote } from "@minsky/shared/exec";
import { log } from "@minsky/shared/logger";
import { getErrorMessage } from "../errors/index";
import { analyzeConflictFiles } from "./conflict-analysis-operations";
import type { ConflictFile } from "./conflict-detection-types";

interface MergeSimulationOptions {
  analyzeConflictFiles?: typeof analyzeConflictFiles;
  tempRoot?: string;
  exec?: typeof execAsync;
}

// These overrides take precedence over git -C. Even a detached worktree
// can write conflict stages into a caller's explicitly selected index.
const WORKTREE_OVERRIDES = ["GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_DIR", "GIT_COMMON_DIR"];

// `worktree add` runs the caller's post-checkout hook inside the new worktree. A hook that changes
// tracked files there (one that regenerates committed files, for example) makes git refuse the
// trial merge. The prediction is about the committed trees, so neither the checkout nor the trial
// merge (which would still run post-index-change) runs hooks.
const NO_HOOKS = "-c core.hooksPath=/dev/null";

// Resolve both inputs in the caller. In particular, HEAD in the disposable
// worktree will refer to the target even when the caller is detached.
async function resolveCommit(repo: string, ref: string, exec: typeof execAsync): Promise<string> {
  const revision = safeShellQuote(`${ref}^{commit}`);
  const { stdout } = await exec(`${repo} rev-parse --verify --end-of-options ${revision}`);
  return stdout.trim();
}

async function removeSimulation(
  repo: string,
  path: string,
  added: boolean,
  exec: typeof execAsync
): Promise<void> {
  if (!added) {
    // Git may have failed before registering the worktree, or removed it
    // itself. A late failure (e.g. a timeout during the checkout) can leave it
    // populated.
    try {
      await rmdir(path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (code !== "ENOTEMPTY") throw error;
    }
  }

  // A simulated merge deliberately leaves a dirty index, including on success.
  // Only remove the unique directory allocated for this invocation.
  await exec(`${repo} worktree remove --force ${safeShellQuote(path)}`);
}

/**
 * Predict conflicts without switching branches or writing the caller's index.
 * Even if cleanup fails, the simulation has no branch that a later push can publish.
 */
export async function simulateMergeImpl(
  repoPath: string,
  sourceBranch: string,
  targetBranch: string,
  {
    analyzeConflictFiles: analyze = analyzeConflictFiles,
    tempRoot = tmpdir(),
    exec = execAsync,
  }: MergeSimulationOptions = {}
): Promise<ConflictFile[]> {
  log.debug("Simulating merge", { repoPath, sourceBranch, targetBranch });

  const override = WORKTREE_OVERRIDES.find((key) => process.env[key] !== undefined);
  if (override) {
    throw new Error(`Cannot isolate merge simulation while ${override} is set`);
  }

  const repo = `git -C ${safeShellQuote(repoPath)}`;
  const source = await resolveCommit(repo, sourceBranch, exec);
  const target = await resolveCommit(repo, targetBranch, exec);
  const path = await mkdtemp(join(tempRoot, "minsky-merge-"));
  const worktree = safeShellQuote(path);
  let added = false;
  let result: { conflicts: ConflictFile[] } | { error: unknown };

  try {
    await exec(`${repo} ${NO_HOOKS} worktree add --detach ${worktree} ${safeShellQuote(target)}`);
    added = true;
    try {
      const merge = `merge --no-commit --no-ff ${safeShellQuote(source)}`;
      await exec(`git -C ${worktree} ${NO_HOOKS} ${merge}`);
      result = { conflicts: [] };
    } catch (error) {
      // Git reports unresolved conflicts with exit 1. An execution error
      // (e.g. a timeout) must not be mistaken for a clean prediction.
      const failure = classifyExecFailure(error);
      // A timeout or signal is thrown as it is: wrapping it would hide from
      // classifyExecFailure how the command ended.
      if (failure.kind !== "exit") throw error;
      // Any other exit is git refusing to merge. Its advice (commit or stash)
      // is about the disposable worktree, so say that before quoting it.
      if (failure.exitCode !== 1) {
        throw new Error(
          "The merge prediction could not run in its temporary worktree. " +
            `The caller's workspace was not changed. Git said: ${getErrorMessage(error)}`,
          { cause: error }
        );
      }
      result = { conflicts: await analyze(path) };
    }
  } catch (error) {
    result = { error };
  }

  try {
    await removeSimulation(repo, path, added, exec);
  } catch (cleanupError) {
    const message = `Failed to remove detached merge worktree ${path}: ${getErrorMessage(cleanupError)}`;
    if ("error" in result) {
      throw new AggregateError(
        [result.error, cleanupError],
        `${getErrorMessage(result.error)}. ${message}`,
        { cause: result.error }
      );
    }
    throw new Error(message, { cause: cleanupError });
  }
  if ("error" in result) throw result.error;
  return result.conflicts;
}

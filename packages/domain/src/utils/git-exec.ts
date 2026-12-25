/**
 * Git Execution Utility
 *
 * This module provides git command execution with timeout handling and contextual error messages
 * for the specific scenarios identified in Task 223.
 */

import { FileConflictStatus } from "../git/conflict-detection-types";
import { doubleDeletionRecovery } from "../git/conflict-resolution-strategies";
import { readUnmergedFiles } from "../git/unmerged-files";
import { existsSync } from "fs";
import { dirname, join } from "path";
import { safeShellQuote, execAsync } from "@minsky/shared/exec";
import {
  createGitTimeoutErrorMessage,
  createMergeConflictErrorMessage,
} from "../errors/enhanced-error-templates";
import { GitOperationTimeoutError, MinskyError, getErrorMessage } from "../errors/index";

/**
 * Check whether `startDir` is inside a git work tree by walking up the
 * directory tree looking for a `.git` entry (directory for normal checkouts,
 * file for worktrees/submodules — both count).
 *
 * Pure filesystem check — no subprocess. Exists so callers can avoid spawning
 * `git remote get-url origin` (which leaks `fatal: not a git repository` to
 * the parent's stderr and costs a process) when the answer is knowably "no"
 * (mt#1428).
 */
export function isInsideGitWorkTree(startDir: string): boolean {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, ".git"))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * mt#4342: does this process hold the capability that DEFINES a local (as
 * opposed to hosted) MCP server — a usable `git` AND a work tree to use it on?
 *
 * ## Why BOTH signals
 *
 * `src/cli-discriminators.ts`'s `isHostedMcpServer` consumes this to decide
 * whether to enter hosted mode, and that decision must fail CLOSED:
 * `docs/architecture/hosted-vs-local-mcp-capabilities.md` (mt#1601) records that
 * "a false _allow_ reaches the raw `git: not found`, the exact bad UX this guard
 * removes; a false _block_ only returns a clean 'use the local server' message."
 *
 * The hosted image fails each signal independently, so neither is load-bearing
 * alone: `.dockerignore` excludes `.git` from the build context and the root
 * `Dockerfile` COPYs only named source paths, so there is no work tree; and
 * nothing installs a git binary (the runtime-git removal being the deliberate
 * bundling decision `docs/architecture/bundling.md` records). An image that
 * later gained `git` would still classify hosted, having no work tree.
 *
 * ## Why it lives here rather than beside the predicate
 *
 * It delegates the work-tree half to {@link isInsideGitWorkTree}, which already
 * ASCENDS to find `.git` and already counts the worktree/submodule file form.
 * PR #3233 R1 (BLOCKING) caught the first draft checking only `<repoPath>/.git`
 * — a server started from a subdirectory of a repo was misclassified hosted,
 * which is the same defect class mt#4342 exists to fix, one level in.
 *
 * `cli-discriminators.ts` is deliberately light (`cli.ts` imports it at
 * preAction to SKIP eager DI init, and cold start is measured by
 * `scripts/measure-mcp-start-cold-start.ts`), so it must not pull this module's
 * `@minsky/shared/exec` and error-template imports. Hence: pure predicate there,
 * capability probe here, composed at the `start-command.ts` call site.
 */
export function hasLocalGitCapability(
  startDir: string,
  deps: {
    whichGit?: (cmd: string) => string | null;
    insideWorkTree?: (dir: string) => boolean;
  } = {}
): boolean {
  const whichGit = deps.whichGit ?? ((cmd: string) => Bun.which(cmd));
  const insideWorkTree = deps.insideWorkTree ?? isInsideGitWorkTree;
  try {
    if (whichGit("git") === null) return false;
    return insideWorkTree(startDir);
  } catch {
    // intentional-swallow: a probe that cannot complete must not WIDEN the
    // guard. Failing closed classifies the server hosted, which costs a clean
    // "use the local server" message; the opposite error reaches the raw
    // `git: not found` the guard exists to remove.
    return false;
  }
}

/**
 * Enhanced git execution options
 */
export interface GitExecOptions {
  /** Working directory for the git command */
  workdir?: string;
  /** Timeout in milliseconds (default: 30000ms / 30 seconds) */
  timeout?: number;
  /** Additional context information for error messages */
  context?: Array<{ label: string; value: string }>;
}

/**
 * Result of git command execution
 */
export interface GitExecResult {
  stdout: string;
  stderr: string;
  command: string;
  workdir?: string;
  executionTimeMs: number;
}

/**
 * Execute a git command with enhanced timeout handling and error messages
 */
export async function execGitWithTimeout(
  operation: string,
  command: string,
  options: GitExecOptions = {}
): Promise<GitExecResult> {
  const {
    workdir,
    timeout = 30000, // Default 30 second timeout
    context = [],
  } = options;

  const startTime = Date.now();
  // eslint-disable-next-line custom/no-unquoted-git-argument -- `command` is the rest of a command line: its arguments are quoted where it is built
  const fullCommand = workdir ? `git -C ${safeShellQuote(workdir)} ${command}` : `git ${command}`;

  try {
    const { stdout, stderr } = await execAsync(fullCommand, {
      timeout,
      ...(workdir && { cwd: workdir }),
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0", // Disable git interactive prompts
        GIT_ASKPASS: "echo", // Prevent password prompts
        HUSKY: "0", // Disable husky hooks during automated operations
      },
    });

    const executionTimeMs = Date.now() - startTime;

    return {
      stdout,
      stderr,
      command: fullCommand,
      workdir,
      executionTimeMs,
    };
  } catch (error: unknown) {
    const executionTimeMs = Date.now() - startTime;

    // Node.js exec errors have additional properties beyond standard Error
    const execError = error as {
      killed?: boolean;
      signal?: string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };

    // Handle timeout errors with enhanced error messages
    if (execError?.killed && execError?.signal === "SIGTERM") {
      const errorMessage = createGitTimeoutErrorMessage(operation, timeout, workdir, [
        ...context,
        { label: "Command", value: fullCommand },
        { label: "Execution time", value: `${executionTimeMs}ms` },
      ]);
      throw new GitOperationTimeoutError(
        errorMessage,
        operation,
        timeout,
        fullCommand,
        workdir,
        executionTimeMs
      );
    }

    // Handle merge conflicts with enhanced error messages
    if (
      (execError?.stdout && execError.stdout.includes("CONFLICT")) ||
      (execError?.stderr && execError.stderr.includes("CONFLICT"))
    ) {
      // Calling execGitWithTimeout again here could recurse on a failing status.
      const files = await readUnmergedFiles(execAsync, { cwd: workdir, timeout }).catch(() => {
        // intentional-swallow: preserve the original command failure below.
        return [];
      });
      if (files.length > 0) {
        const errorMessage = createMergeConflictErrorMessage(
          operation,
          files.map((file) => file.path),
          Object.fromEntries(files.map((file) => [file.path, conflictType(file.status)])),
          workdir,
          [
            ...context,
            { label: "Command", value: fullCommand },
            { label: "Execution time", value: `${executionTimeMs}ms` },
          ],
          doubleDeletionRecovery(files)?.commands
        );
        throw new MinskyError(errorMessage);
      }
    }

    // Re-throw other errors with additional context
    const errorMessage = getErrorMessage(error) || "Unknown git command error";
    const enhancedError = new MinskyError(
      `Git ${operation} failed: ${errorMessage}\n\nCommand: ${fullCommand}\nWorking directory: ${workdir || process.cwd()}\nExecution time: ${executionTimeMs}ms`
    );

    throw enhancedError;
  }
}

function conflictType(
  status: FileConflictStatus
): "modify/modify" | "add/add" | "delete/modify" | "other" {
  switch (status) {
    case FileConflictStatus.MODIFIED_BOTH:
      return "modify/modify";
    case FileConflictStatus.ADDED_BOTH:
      return "add/add";
    case FileConflictStatus.DELETED_BY_US:
    case FileConflictStatus.DELETED_BY_THEM:
      return "delete/modify";
    default:
      return "other";
  }
}

/**
 * Convenience functions for common git operations with timeout handling
 */

export async function gitCloneWithTimeout(
  repoUrl: string,
  targetDir: string,
  options: GitExecOptions = {}
): Promise<GitExecResult> {
  return execGitWithTimeout(
    "clone",
    `clone ${safeShellQuote(repoUrl)} ${safeShellQuote(targetDir)}`,
    {
      ...options,
      context: [
        ...(options.context || []),
        { label: "Repository URL", value: repoUrl },
        { label: "Target directory", value: targetDir },
      ],
    }
  );
}

export async function gitFetchWithTimeout(
  remote: string = "origin",
  branch?: string,
  options: GitExecOptions = {}
): Promise<GitExecResult> {
  const command = branch
    ? `fetch ${safeShellQuote(remote)} ${safeShellQuote(branch)}`
    : `fetch ${safeShellQuote(remote)}`;
  return execGitWithTimeout("fetch", command, {
    ...options,
    context: [
      ...(options.context || []),
      { label: "Remote", value: remote },
      ...(branch ? [{ label: "Branch", value: branch }] : []),
    ],
  });
}

export async function gitPushWithTimeout(
  remote: string = "origin",
  branch?: string,
  options: GitExecOptions = {}
): Promise<GitExecResult> {
  const command = branch
    ? `push ${safeShellQuote(remote)} ${safeShellQuote(branch)}`
    : `push ${safeShellQuote(remote)}`;
  return execGitWithTimeout("push", command, {
    ...options,
    context: [
      ...(options.context || []),
      { label: "Remote", value: remote },
      ...(branch ? [{ label: "Branch", value: branch }] : []),
    ],
  });
}

export async function gitPullWithTimeout(
  remote: string = "origin",
  branch?: string,
  options: GitExecOptions = {}
): Promise<GitExecResult> {
  const command = branch
    ? `pull ${safeShellQuote(remote)} ${safeShellQuote(branch)}`
    : `pull ${safeShellQuote(remote)}`;
  return execGitWithTimeout("pull", command, {
    ...options,
    context: [
      ...(options.context || []),
      { label: "Remote", value: remote },
      ...(branch ? [{ label: "Branch", value: branch }] : []),
    ],
  });
}

export async function gitMergeWithTimeout(
  branch: string,
  options: GitExecOptions = {}
): Promise<GitExecResult> {
  return execGitWithTimeout("merge", `merge ${safeShellQuote(branch)}`, {
    ...options,
    context: [...(options.context || []), { label: "Branch to merge", value: branch }],
  });
}

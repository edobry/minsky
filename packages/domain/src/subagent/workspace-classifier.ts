/**
 * Workspace outcome classifier for subagent sessions.
 *
 * Inspects a subagent's session workspace (git status, handoff.md, GitHub PR)
 * and maps the observed state to one of the 6 outcome classes defined in the
 * mt#1005 spec:
 *
 *   - completed-with-pr
 *   - committed-no-pr
 *   - partial-committed-handoff-written
 *   - partial-uncommitted-no-handoff
 *   - crashed-no-output
 *   - rate-limited
 *
 * NOTE: `rate-limited` detection requires error-class signals not present in
 * the SubagentStop hook payload. It is deferred to a follow-up task (mt#1739).
 * The classifier currently returns `crashed-no-output` for workspaces with no
 * commits or transport errors.
 *
 * @see mt#1005 — Persist subagent execution history (parent epic)
 * @see mt#1737 — This file
 */

import { existsSync, lstatSync } from "fs";
import { join } from "path";
import type { TerminalSubagentInvocationOutcome } from "../storage/schemas/subagent-invocations-schema";
import { log } from "@minsky/shared/logger";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface WorkspaceClassification {
  /**
   * One of the 6 TERMINAL outcome classes from the mt#1005 spec.
   *
   * Deliberately excludes `pending` (mt#1770): that is the dispatcher's placeholder for
   * "no outcome observed yet," and this classifier only runs once an outcome HAS been
   * observed. The narrowed type makes that a compile error rather than a convention.
   */
  outcome: TerminalSubagentInvocationOutcome;
  /** URL of the open/recent PR for the task, if found. */
  prUrl?: string;
  /** SHA of the last commit in the workspace, if any. */
  lastCommitHash?: string;
  /** Whether a note was written during this worker's launch window. */
  handoffWritten: boolean;
}

/** Result type for sub-process runners (subset of Bun.spawnSync result). */
export interface SubprocessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Dependency-injection options for testing. Tests can override the git/gh
 * runners to avoid needing real binaries or live GitHub auth.
 *
 * `Bun.spawnSync` cannot be mocked at the global level — its property
 * descriptor is non-writable, so `Bun.spawnSync = fn` is a silent no-op
 * in tests. DI is the correct seam.
 */
export interface ClassifierOptions {
  remainingMs?: () => number;
  launch?: { workspaceId: string; startedAtMs: number; stoppedAtMs: number };
  isDirectory?: (path: string) => boolean;
  noteModifiedAt?: (path: string) => number | undefined;
  /** Override the `gh` command runner (for tests). */
  ghRunner?: WorkspaceRunner;
  /** Override the `git` command runner (for tests). */
  gitRunner?: WorkspaceRunner;
}

// ---------------------------------------------------------------------------
// Sync exec helper (mirrors types.ts pattern)
// ---------------------------------------------------------------------------

/**
 * Crash-safe `Bun.spawnSync` wrapper (mt#3089, mirrors the mt#2810 fix in
 * `.minsky/hooks/types.ts`'s `safeSpawnSync`).
 *
 * `Bun.spawnSync` THROWS synchronously when the binary cannot be resolved
 * (ENOENT) instead of returning a non-zero result — verified for `git`/`gh`
 * the same way mt#2810 verified it for the hook-layer git calls. This
 * classifier's `defaultRunGit`/`defaultRunGh` called `Bun.spawnSync` directly
 * with no try/catch, so when a `SubagentStop` hook process (which does not
 * necessarily inherit the interactive-shell PATH the main agent has — see
 * mt#2810's root-cause finding in `.minsky/hooks/types.ts`) cannot resolve
 * `git`, THIS call throws, uncaught, all the way up through
 * `classifyWorkspaceOutcome` -> `recordInvocation` -> the hook's outer
 * try/catch, which logs "unexpected top-level error" to stderr (never
 * persisted anywhere) and exits 0 per the fail-safe contract — so the
 * SubagentStop write silently never lands, indistinguishable from the hook
 * never having fired at all. mt#3089's diagnosis: EVERY closed
 * `subagent_invocations` row's `summary` field traced to
 * `tasks.dispatch-recover` (a server-side path with a different, safe
 * environment), never to this hook — i.e. this hook's own completion has
 * never been observed to land in production, exactly the signature this
 * throw produces.
 *
 * Degrading to a synthetic non-zero result (rather than crashing) is safe
 * here specifically because every caller already handles a non-zero
 * git/gh exit gracefully (git status failure -> `crashed-no-output`; gh
 * failure -> `{}`, no PR found) — this makes an unresolvable binary behave
 * exactly like "the command ran and failed," which the classifier was
 * already designed to tolerate.
 */
export function safeSpawnSync(
  cmd: string[],
  options: { cwd?: string; timeout?: number }
): { exitCode: number; stdout: string; stderr: string } {
  try {
    const result = Bun.spawnSync(cmd, {
      ...options,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env["PATH"] ?? ""}`,
      },
    });
    return {
      exitCode: result.exitCode ?? 1,
      stdout: result.stdout.toString().trim(),
      stderr: result.stderr.toString().trim(),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Loud, structured degradation signal (mt#3089 "make any swallow loud").
    // Routed through the structured logger rather than a bare command-line
    // `console.error` per mt#1960; the caller (classifyWorkspaceOutcome)
    // still treats the returned non-zero result the same way it treats a
    // real command failure, so the classification itself degrades
    // gracefully instead of this throw aborting the entire SubagentStop
    // recording silently.
    log.error("[workspace-classifier] DEGRADED: failed to spawn binary", {
      command: cmd.join(" "),
      error: message,
    });
    return { exitCode: 127, stdout: "", stderr: `spawn failed: ${message}` };
  }
}

type WorkspaceRunner = (args: string[], cwd: string, timeout?: number) => SubprocessResult;

const defaultRunGit: WorkspaceRunner = (args, cwd, timeout) =>
  safeSpawnSync(["git", ...args], { cwd, timeout });

const defaultRunGh: WorkspaceRunner = (args, cwd, timeout) =>
  safeSpawnSync(["gh", ...args], { cwd, timeout });

// ---------------------------------------------------------------------------
// Handoff note lookup
// ---------------------------------------------------------------------------

const HANDOFF_FILENAME = "handoff.md";

function isRealDirectory(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

function noteModifiedAt(path: string): number | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() ? stat.mtimeMs : undefined;
}

function hasWorkerNote(workspace: string, options: ClassifierOptions): boolean {
  const { launch, noteModifiedAt: modifiedAt = noteModifiedAt } = options;
  if (!launch) return false;
  const { workspaceId, startedAtMs, stoppedAtMs } = launch;
  const isDirectory = options.isDirectory ?? isRealDirectory;
  if (!/^[\w-][\w.#-]*$/.test(workspaceId)) return false;
  return [[".minsky", "sessions", workspaceId], []].some((parts) => {
    let path = workspace;
    try {
      for (const part of parts) {
        path = join(path, part);
        if (!isDirectory(path)) return false;
      }
      const time = modifiedAt(join(path, HANDOFF_FILENAME));
      return time !== undefined && time >= startedAtMs && time <= stoppedAtMs;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        log.warn("workspace-classifier: could not inspect handoff", { path, code });
      }
      return false;
    }
  });
}

// ---------------------------------------------------------------------------
// Core classifier
// ---------------------------------------------------------------------------

/**
 * Classify the outcome of a subagent workspace.
 *
 * Classification algorithm:
 *  1. Workspace missing → `crashed-no-output`
 *  2. No git repo in workspace → `crashed-no-output`
 *  3. No commits in workspace → `crashed-no-output`
 *  4. GitHub PR open/merged for `task/<id>` branch → `completed-with-pr`
 *  5. Clean workspace (no uncommitted changes) + commits → `committed-no-pr`
 *  6. Uncommitted residue + current handoff.md → `partial-committed-handoff-written`
 *  7. Uncommitted residue + no handoff.md → `partial-uncommitted-no-handoff`
 *
 * @param workspace  Absolute path to the subagent's session workspace.
 * @param taskId     Minsky task ID (e.g., "mt#1735"). Used to construct
 *                   the branch name for the PR query.
 */
export async function classifyWorkspaceOutcome(
  workspace: string,
  taskId: string,
  options: ClassifierOptions = {}
): Promise<WorkspaceClassification> {
  // A synchronous child blocks the hook's deadline timer. Bound each call separately.
  const run = (runner: WorkspaceRunner, args: string[]): SubprocessResult => {
    const timeout = options.remainingMs?.();
    if (timeout !== undefined && timeout <= 0) {
      return { exitCode: 1, stdout: "", stderr: "stop deadline reached" };
    }
    return runner(args, workspace, timeout);
  };
  const runGit = (args: string[]) => run(options.gitRunner ?? defaultRunGit, args);
  const runGh = (args: string[]) => run(options.ghRunner ?? defaultRunGh, args);

  // 1. Workspace exists?
  if (!existsSync(workspace)) {
    return { outcome: "crashed-no-output", handoffWritten: false };
  }

  // 2. Is it a git repo with commits?
  const gitStatusResult = runGit(["status", "--porcelain"]);
  if (gitStatusResult.exitCode !== 0) {
    // Not a git repo or git error — treat as crashed
    return { outcome: "crashed-no-output", handoffWritten: false };
  }

  // 3. Get last commit hash (empty if no commits)
  const logResult = runGit(["log", "-1", "--format=%H"]);
  const lastCommitHash =
    logResult.exitCode === 0 && logResult.stdout ? logResult.stdout : undefined;

  if (!lastCommitHash) {
    // No commits → crashed / never started real work
    return { outcome: "crashed-no-output", handoffWritten: false };
  }

  // 4. A previous worker's note is not evidence for this exit.
  const handoffWritten = hasWorkerNote(workspace, options);

  // 5. Detect uncommitted changes
  const hasUncommittedChanges = gitStatusResult.stdout.trim().length > 0;

  // 6. Query GitHub for an open or recently merged PR on the task branch
  const { prUrl } = await queryGitHubPr(taskId, runGh);

  // 7. Classify
  if (prUrl) {
    return { outcome: "completed-with-pr", prUrl, lastCommitHash, handoffWritten };
  }

  if (!hasUncommittedChanges) {
    // Clean workspace, commits present, no PR
    return { outcome: "committed-no-pr", lastCommitHash, handoffWritten };
  }

  // Uncommitted changes present
  if (handoffWritten) {
    return {
      outcome: "partial-committed-handoff-written",
      lastCommitHash,
      handoffWritten: true,
    };
  }

  return { outcome: "partial-uncommitted-no-handoff", lastCommitHash, handoffWritten: false };
}

// ---------------------------------------------------------------------------
// GitHub PR query
// ---------------------------------------------------------------------------

/**
 * Query GitHub for an open or recently-closed PR on the task branch.
 *
 * Uses `gh pr list --head task/<id> --state all --limit 1 --json url`.
 * Fails open: returns `{}` on any gh error so classification continues.
 *
 * Branch naming convention: `task/mt-<digits>` (matching how Minsky creates
 * session branches) is checked first; plain `task/<taskId>` is the fallback.
 */
async function queryGitHubPr(
  taskId: string,
  runGhFn: (args: string[]) => SubprocessResult
): Promise<{ prUrl?: string }> {
  // Normalise task ID to the branch convention (mt#1735 → task/mt-1735)
  const branchName = taskId.replace(/^mt#/, "task/mt-").replace(/^#/, "task/mt-");

  try {
    const result = runGhFn([
      "pr",
      "list",
      "--head",
      branchName,
      "--state",
      "all",
      "--limit",
      "1",
      "--json",
      "url",
    ]);

    if (result.exitCode !== 0 || !result.stdout) {
      return {};
    }

    // Parse JSON output: [{url: "..."}] or []
    const parsed = JSON.parse(result.stdout) as Array<{ url?: string }>;
    const firstPr = parsed[0];
    if (firstPr?.url) {
      return { prUrl: firstPr.url };
    }
    return {};
  } catch {
    // Fail open — gh not available, network error, parse error
    return {};
  }
}

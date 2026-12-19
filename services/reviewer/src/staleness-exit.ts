/**
 * Restart onto new code, for a reviewer run from a git checkout.
 *
 * A reviewer on an operator's machine serves whatever code was on disk when it
 * started. The supervisor that runs it (the cockpit tray app) respawns it
 * whenever the process exits, and respawns a clean exit at once without
 * counting a crash. So the reviewer picks up a merged change by exiting: once
 * the checkout's HEAD has moved since startup AND the commits in between touch
 * the reviewer's deploy surface, it waits until no review is in flight and
 * exits 0. The respawned process runs the updated checkout.
 *
 * "Touches the reviewer's deploy surface" is decided by `findAffectedServices`,
 * the predicate the post-merge deploy check uses to decide that a merge must be
 * verified against the reviewer. The two have to agree: that check passes only
 * when the reviewer STARTED after the merge, so a merge it attributes to the
 * reviewer but that did not restart the reviewer could never be verified. One
 * predicate for both makes "must be verified" imply "will restart", including
 * for a change that only touches tests or configuration. The cost is a restart
 * the running code did not strictly need, taken while idle.
 *
 * This is the reviewer's counterpart of the MCP daemon's staleness detector
 * (`src/mcp/staleness-detector.ts`) and the cockpit daemon's tray watcher
 * (`cockpit-tray/src-tauri/src/watcher_backend.rs`). It lives in the reviewer
 * rather than the tray because the tray is an installed binary: a watcher
 * there reaches the operator only after a reinstall.
 *
 * Not covered: a merge that changes dependencies restarts the reviewer but
 * still needs an install in the checkout; nothing here runs one.
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findAffectedServices } from "@minsky/domain/deployment/deploy-surface";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { readGitHead } from "./runtime-identity";

/** How often the checkout's HEAD is re-read while nothing is pending. */
const DEFAULT_CHECK_INTERVAL_MS = 60_000;

/** How often the in-flight count is re-read once an exit is pending. */
const DEFAULT_IDLE_POLL_MS = 2_000;

/**
 * The longest a pending exit waits for an idle moment. Reviews take minutes
 * and a busy stretch can chain several, so the wait is generous; past it the
 * exit proceeds through the graceful drain, which lets the reviews then in
 * flight finish (bounded by the drain timeout) while refusing new ones.
 */
const DEFAULT_BUSY_CAP_MS = 30 * 60_000;

/** Set to `1` or `true` to keep a stale reviewer running (a hand-run instance with no supervisor). */
export const DISABLE_ENV_VAR = "REVIEWER_DISABLE_STALENESS_EXIT";

const GIT_TIMEOUT_MS = 5_000;

/** This service's name in `services/<name>/deploy.config.ts` and in the deploy-surface map. */
const SERVICE_NAME = "reviewer";

/**
 * Source of any workspace package, named in the deploy-surface map or not. The
 * map lists the packages by name, and the reviewer loads whatever `@minsky/*`
 * resolves to; a package added later would be loaded before anyone listed it,
 * and the only sign would be a reviewer serving old code.
 */
const WORKSPACE_PACKAGE_SOURCE = /^packages\/[^/]+\/src\//;

/**
 * The changed files that make a running reviewer stale: everything the deploy
 * surface attributes to the reviewer, plus any workspace package's source.
 */
export function filesThatStaleTheReviewer(changedFiles: readonly string[]): string[] {
  return changedFiles.filter(
    (file) =>
      WORKSPACE_PACKAGE_SOURCE.test(file) ||
      findAffectedServices([file], [SERVICE_NAME]).services.length > 0
  );
}

/**
 * Every file that differs between two commits, repository-relative, or null
 * when git could not answer (a commit that is not in the checkout, no git
 * binary, a timeout).
 */
export type ChangedFilesFn = (repoRoot: string, from: string, to: string) => string[] | null;

/** Runs git with an argument vector (no shell). Null when it could not run at all. */
export type GitRunner = (
  args: readonly string[],
  cwd: string
) => { exitCode: number; stdout: string } | null;

const runGit: GitRunner = (args, cwd) => {
  try {
    const res = Bun.spawnSync(["git", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      timeout: GIT_TIMEOUT_MS,
    });
    return { exitCode: res.exitCode ?? 1, stdout: res.stdout.toString() };
  } catch {
    // intentional-swallow: a git that cannot be spawned is "cannot tell", reported as null.
    return null;
  }
};

/**
 * The whole tree is compared, with no pathspec and with rename detection off,
 * so a deleted or moved file is reported under the path it had: a package
 * removed by the update still counts, which a diff limited to the directories
 * that exist after the update would miss.
 */
export function makeGitChangedFiles(run: GitRunner = runGit): ChangedFilesFn {
  return (repoRoot, from, to) => {
    const res = run(["diff", "--name-only", "--no-renames", from, to, "--"], repoRoot);
    if (res === null || res.exitCode !== 0) return null;
    return res.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
  };
}

export const gitChangedFiles: ChangedFilesFn = makeGitChangedFiles();

/** Why the reviewer is exiting to restart. */
export interface StaleExitRequest {
  /** `idle`: no review was in flight. `busy_cap`: the wait for an idle moment ran out. */
  reason: "idle" | "busy_cap";
  startCommit: string;
  currentCommit: string;
  /** Up to ten of the changed files that made the process stale. */
  changedFiles: string[];
  changedFileCount: number;
  /** How long the exit waited for reviews to finish. */
  waitedMs: number;
  inflightCount: number;
}

export interface StalenessExitLog {
  info(message: string, fields: Record<string, unknown>): void;
  warn(message: string, fields: Record<string, unknown>): void;
}

export interface StalenessExitOptions {
  /** Git HEAD the process started on; null (no checkout) disables the watcher. */
  startCommit: string | null;
  /** Reviews and other tracked work in flight right now. */
  inflightCount: () => number;
  /** Shut down gracefully and exit 0. Called at most once. */
  requestExit: (request: StaleExitRequest) => void;
  log: StalenessExitLog;
  repoRoot?: string;
  env?: Record<string, string | undefined>;
  readHead?: (cwd: string) => string | null;
  changedFiles?: ChangedFilesFn;
  now?: () => number;
  checkIntervalMs?: number;
  idlePollMs?: number;
  busyCapMs?: number;
}

type State =
  | { kind: "watching" }
  | {
      kind: "pending";
      since: number;
      currentCommit: string;
      changedFiles: string[];
      changedFileCount: number;
    }
  | { kind: "exiting" };

const MAX_REPORTED_FILES = 10;

/** The repository root, from this module's place in it (`services/reviewer/src`). */
function defaultRepoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

function isDisabled(env: Record<string, string | undefined>): boolean {
  const value = (env[DISABLE_ENV_VAR] ?? "").trim().toLowerCase();
  return value === "1" || value === "true";
}

/**
 * Watches the checkout and asks for an exit once the running code is stale and
 * no review is in flight.
 *
 * `tick()` is one step of the decision and takes no time of its own beyond two
 * short git calls; `start()` runs it on a timer. Every failure inside a tick
 * reads as "not stale": this runs beside live reviews and must never be the
 * reason one fails.
 */
export class StalenessExit {
  private state: State = { kind: "watching" };
  private lastHeadCheckAt: number | null = null;
  /** A HEAD already compared with the start commit and found not to touch the reviewer. */
  private lastIrrelevantHead: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  private readonly repoRoot: string;
  private readonly env: Record<string, string | undefined>;
  private readonly readHead: (cwd: string) => string | null;
  private readonly changedFiles: ChangedFilesFn;
  private readonly now: () => number;
  private readonly checkIntervalMs: number;
  private readonly idlePollMs: number;
  private readonly busyCapMs: number;

  constructor(private readonly options: StalenessExitOptions) {
    this.repoRoot = options.repoRoot ?? defaultRepoRoot();
    this.env = options.env ?? (process.env as Record<string, string | undefined>);
    this.readHead = options.readHead ?? readGitHead;
    this.changedFiles = options.changedFiles ?? gitChangedFiles;
    this.now = options.now ?? (() => Date.now());
    this.checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    this.idlePollMs = options.idlePollMs ?? DEFAULT_IDLE_POLL_MS;
    this.busyCapMs = options.busyCapMs ?? DEFAULT_BUSY_CAP_MS;
  }

  /** Why the watcher will not run, or null when it will. */
  disabledReason(): string | null {
    if (isDisabled(this.env)) return `${DISABLE_ENV_VAR} is set`;
    if (this.options.startCommit === null) {
      return "the process did not start from a git checkout";
    }
    return null;
  }

  /** Whether an exit is waiting for the reviewer to go idle. */
  isPending(): boolean {
    return this.state.kind === "pending";
  }

  /**
   * Begin watching. Returns false, and starts no timer, when the watcher is
   * disabled. The timer is unref'ed so it never keeps a shutting-down process
   * alive.
   */
  start(): boolean {
    const reason = this.disabledReason();
    if (reason !== null) {
      this.options.log.info("staleness_exit.disabled", {
        event: "staleness_exit.disabled",
        reason,
      });
      return false;
    }
    if (this.timer !== null) return true;
    this.timer = setInterval(() => this.tick(), this.idlePollMs);
    this.timer.unref?.();
    this.options.log.info("staleness_exit.watching", {
      event: "staleness_exit.watching",
      startCommit: this.options.startCommit,
      checkIntervalMs: this.checkIntervalMs,
    });
    return true;
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** One step: look for staleness, or, once stale, for the moment to exit. */
  tick(): void {
    try {
      if (this.state.kind === "watching") this.checkForStaleness();
      if (this.state.kind === "pending") this.exitWhenIdle(this.state);
    } catch (err: unknown) {
      // A tick must never throw into the timer: an unhandled error there would
      // take the reviewer down through its uncaughtException handler.
      this.options.log.warn("staleness_exit.tick_error", {
        event: "staleness_exit.tick_error",
        error: getLoggableErrorSummary(err),
      });
    }
  }

  private checkForStaleness(): void {
    const startCommit = this.options.startCommit;
    if (startCommit === null || this.disabledReason() !== null) return;

    const now = this.now();
    if (this.lastHeadCheckAt !== null && now - this.lastHeadCheckAt < this.checkIntervalMs) return;
    this.lastHeadCheckAt = now;

    const head = this.readHead(this.repoRoot);
    if (head === null || head === startCommit || head === this.lastIrrelevantHead) return;

    const changed = this.changedFiles(this.repoRoot, startCommit, head);
    // Null is "git could not tell": leave it for the next check rather than
    // remembering this HEAD as harmless.
    if (changed === null) return;

    const relevant = filesThatStaleTheReviewer(changed);
    if (relevant.length === 0) {
      this.lastIrrelevantHead = head;
      return;
    }

    this.state = {
      kind: "pending",
      since: now,
      currentCommit: head,
      changedFiles: relevant.slice(0, MAX_REPORTED_FILES),
      changedFileCount: relevant.length,
    };
    this.options.log.info("staleness_exit.pending", {
      event: "staleness_exit.pending",
      startCommit,
      currentCommit: head,
      changedFileCount: relevant.length,
      changedFiles: relevant.slice(0, MAX_REPORTED_FILES),
      inflightCount: this.options.inflightCount(),
    });
  }

  private exitWhenIdle(pending: Extract<State, { kind: "pending" }>): void {
    const startCommit = this.options.startCommit;
    if (startCommit === null) return;

    const inflightCount = this.options.inflightCount();
    const waitedMs = this.now() - pending.since;
    const idle = inflightCount === 0;
    if (!idle && waitedMs < this.busyCapMs) return;

    this.state = { kind: "exiting" };
    this.stop();
    this.options.requestExit({
      reason: idle ? "idle" : "busy_cap",
      startCommit,
      currentCommit: pending.currentCommit,
      changedFiles: pending.changedFiles,
      changedFileCount: pending.changedFileCount,
      waitedMs,
      inflightCount,
    });
  }
}

export interface ExitForRestartDeps {
  /** The server's graceful shutdown: refuse new work, let in-flight reviews finish, stop listening. */
  gracefulShutdown: () => Promise<void>;
  exit: (code: number) => void;
  log: StalenessExitLog & { error(message: string, fields: Record<string, unknown>): void };
}

/**
 * Carry out a requested exit: log why, shut down gracefully, exit.
 *
 * Exit code 0 is what makes the supervisor treat this as a tidy stop and
 * respawn at once without counting a crash. A shutdown that throws exits 1
 * instead: the process is still replaced, and the supervisor's crash
 * accounting sees that something went wrong on the way out.
 */
export async function exitForRestart(
  request: StaleExitRequest,
  deps: ExitForRestartDeps
): Promise<void> {
  deps.log.warn("staleness_exit.exiting", {
    event: "staleness_exit.exiting",
    ...request,
    message:
      "The checkout has moved to commits that touch the reviewer; exiting so the supervisor " +
      `restarts it. Set ${DISABLE_ENV_VAR}=1 to keep a stale reviewer running.`,
  });
  let code = 0;
  try {
    await deps.gracefulShutdown();
  } catch (err: unknown) {
    code = 1;
    deps.log.error("staleness_exit.shutdown_error", {
      event: "staleness_exit.shutdown_error",
      error: getLoggableErrorSummary(err),
    });
  }
  deps.exit(code);
}

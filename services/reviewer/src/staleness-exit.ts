/**
 * Restart onto new code, for a reviewer run from a git checkout.
 *
 * A reviewer on an operator's machine serves whatever code was on disk when it
 * started. The supervisor that runs it (the cockpit tray app) respawns it
 * whenever the process exits, and respawns a clean exit at once without
 * counting a crash. So the reviewer picks up a merged change by exiting: once
 * the checkout's HEAD has moved since startup AND the commits in between change
 * a file the reviewer loads, it starts no more reviews, lets the running ones
 * finish and exits 0. The respawned process runs the updated checkout and
 * starts the reviews that were requested meanwhile.
 *
 * ## Why it stops starting reviews (mt#5914)
 *
 * It used to go on starting reviews while it waited for a moment without any.
 * With many pull requests that moment did not come, and after 30 minutes the
 * exit cut off everything that ran: 17 of 18 reviews on 2026-12-22. Now the
 * wait ends when the reviews that run already have ended, usually within
 * minutes, and a request that arrives meanwhile waits that long at most.
 *
 * Letting an old and a new process run side by side would avoid that wait.
 * Against it: only one process may renew the ChatGPT sign-in
 * (`openai-subscription-auth.ts`), and both the tray and `local-start.ts` own
 * one process and one port.
 *
 * Which files count is decided by what the reviewer loads, by the rule in
 * `packages/domain/src/deployment/restart-rule.ts`. The cockpit's
 * Reviewer card and the check after a merge use that rule too. They have to
 * agree: that check passes only when the reviewer STARTED after the merge, so a
 * merge it named the reviewer for without a restart could never be verified.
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
import type { RestartWait } from "@minsky/domain/deployment/reported-runtime";
import { filesThatRestartInSlices } from "@minsky/domain/deployment/restart-rule";
import { StaleDecision, type StaleFilesFn } from "@minsky/domain/deployment/stale-decision";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { readGitHead } from "./runtime-identity";

/** The changed files the reviewer loads, worked out beside its other work. */
const staleFilesOfTheReviewer: StaleFilesFn = (changedFiles, repoRoot) =>
  filesThatRestartInSlices("reviewer", changedFiles, repoRoot);

/** How often the checkout's HEAD is re-read while nothing is pending. */
const DEFAULT_CHECK_INTERVAL_MS = 60_000;

/** How often the in-flight count is re-read once an exit is pending. */
const DEFAULT_IDLE_POLL_MS = 2_000;

/**
 * The longest a pending exit waits for the running reviews. As long as one Claude
 * run may take (`CLAUDE_CLI_REVIEW_TIMEOUT_MS`), and the graceful drain that
 * follows adds its own time, so a review that is still working is not cut off:
 * its own limit ends it first. Measured on 2026-12-22, half of the Claude runs
 * took up to 190 seconds, 95 of 100 up to 378, and the longest 774.
 */
const DEFAULT_BUSY_CAP_MS = 30 * 60_000;

/** Set to `1` or `true` to keep a stale reviewer running (a hand-run instance with no supervisor). */
export const DISABLE_ENV_VAR = "REVIEWER_DISABLE_STALENESS_EXIT";

const GIT_TIMEOUT_MS = 5_000;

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
 * that exist after the update would miss. `-z`, so a path with non-ASCII
 * characters arrives as it is rather than quoted.
 */
export function makeGitChangedFiles(run: GitRunner = runGit): ChangedFilesFn {
  return (repoRoot, from, to) => {
    const res = run(["diff", "--name-only", "--no-renames", "-z", from, to, "--"], repoRoot);
    if (res === null || res.exitCode !== 0) return null;
    return res.stdout.split("\0").filter((path) => path !== "");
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
  /** A restart is due: start no more reviews. Called once, before the wait for the running ones. */
  onPending: () => void;
  /** Shut down gracefully and exit 0. Called at most once. */
  requestExit: (request: StaleExitRequest) => void;
  log: StalenessExitLog;
  repoRoot?: string;
  env?: Record<string, string | undefined>;
  readHead?: (cwd: string) => string | null;
  changedFiles?: ChangedFilesFn;
  /** Which of the changed files make the reviewer stale. */
  staleFiles?: StaleFilesFn;
  now?: () => number;
  checkIntervalMs?: number;
  idlePollMs?: number;
  busyCapMs?: number;
  /** The longest `requestExit`'s graceful shutdown waits for running work. */
  drainTimeoutMs?: number;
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
  | { kind: "exiting"; since: number };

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
 * `tick()` is one step; `start()` runs it on a timer. A step takes two short git
 * calls. Working out what the reviewer loads reads some 400 files, so that runs
 * in slices beside the other work and a later step acts on the result.
 *
 * When git cannot answer, the next check asks again. When the rule cannot, the
 * reviewer counts as stale. Neither ever throws into the timer: this runs beside
 * live reviews and must never be the reason one fails.
 */
export class StalenessExit {
  private state: State = { kind: "watching" };
  private lastHeadCheckAt: number | null = null;
  /** A HEAD already compared with the start commit and found not to touch the reviewer. */
  private lastIrrelevantHead: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly decision: StaleDecision;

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
    this.decision = new StaleDecision(options.staleFiles ?? staleFilesOfTheReviewer, (err) =>
      options.log.warn("staleness_exit.decision_error", {
        event: "staleness_exit.decision_error",
        error: getLoggableErrorSummary(err),
      })
    );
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
   * What `/health` says while running work holds the restart (mt#5830): how
   * long it has held, and the longest it can, which is the wait for an idle
   * moment plus the drain that follows. Null when nothing is being held.
   */
  restartWait(): RestartWait | null {
    if (this.state.kind === "watching" || this.options.inflightCount() === 0) return null;
    return {
      waitsFor: "running-work",
      waitedSeconds: Math.max(0, this.now() - this.state.since) / 1000,
      maxWaitSeconds: (this.busyCapMs + (this.options.drainTimeoutMs ?? 0)) / 1000,
    };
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
    if (this.decision.isRunning()) return;

    const now = this.now();
    if (this.lastHeadCheckAt !== null && now - this.lastHeadCheckAt < this.checkIntervalMs) return;
    this.lastHeadCheckAt = now;

    const head = this.readHead(this.repoRoot);
    if (head === null || head === startCommit || head === this.lastIrrelevantHead) return;

    const changed = this.changedFiles(this.repoRoot, startCommit, head);
    // Null is "git could not tell": leave it for the next check rather than
    // remembering this HEAD as harmless.
    if (changed === null) return;

    this.decision.decide(changed, this.repoRoot, (relevant) => {
      if (relevant.length === 0) this.lastIrrelevantHead = head;
      else this.waitForRunningReviews(startCommit, head, relevant);
    });
  }

  /** Resolves once no decision is being made. */
  async settled(): Promise<void> {
    await this.decision.settled();
  }

  private waitForRunningReviews(
    startCommit: string,
    head: string,
    relevant: readonly string[]
  ): void {
    this.state = {
      kind: "pending",
      since: this.now(),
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
    this.options.onPending();
  }

  private exitWhenIdle(pending: Extract<State, { kind: "pending" }>): void {
    const startCommit = this.options.startCommit;
    if (startCommit === null) return;

    const inflightCount = this.options.inflightCount();
    const waitedMs = this.now() - pending.since;
    const idle = inflightCount === 0;
    if (!idle && waitedMs < this.busyCapMs) return;

    this.state = { kind: "exiting", since: pending.since };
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

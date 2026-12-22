/**
 * Restart onto new code, for the ops daemon run from a git checkout (mt#5508).
 *
 * The ops daemon runs whatever code was on disk when it started. The tray app
 * that supervises it respawns it whenever it exits, and respawns a clean exit
 * at once without counting a crash. So the daemon picks up a merged change by
 * exiting: once the checkout's HEAD has moved since startup AND the commits in
 * between touch code the daemon loads, it waits until no loop tick is running
 * and exits 0. A restart therefore never interrupts a tick, and because each
 * loop's due time is kept in the state file, a restart between ticks neither
 * reruns nor postpones a loop.
 *
 * This is the ops daemon's counterpart of the reviewer's
 * `services/reviewer/src/staleness-exit.ts`, and follows it step for step. It
 * is a separate module because the reviewer is its own package and decides
 * staleness from the deploy-surface map; the ops daemon is in no entry of that
 * map and decides from the paths below.
 *
 * ## What makes the daemon stale
 *
 * The daemon is started as `bun run src/cli.ts ops start --local-daemon`, so
 * it loads the CLI's whole import closure: `src/` and every workspace
 * package's `src/`. A narrower list (only the loops' own modules) would leave
 * the daemon running old code after a change to anything else the entry point
 * loads. An unneeded restart costs nothing here, since it waits for an idle
 * moment; a missed one is a daemon on old code with nothing to show it.
 * Test files and the cockpit's web frontend are never loaded and are left out.
 *
 * Not covered: a merge that changes dependencies restarts the daemon but still
 * needs an install in the checkout; nothing here runs one.
 */
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import type { RestartWait } from "@minsky/domain/deployment/reported-runtime";

/** How often the checkout's HEAD is re-read while nothing is pending. */
const DEFAULT_CHECK_INTERVAL_MS = 60_000;

/** How often the in-flight count is re-read once an exit is pending. */
const DEFAULT_IDLE_POLL_MS = 2_000;

/**
 * The longest a pending exit waits for an idle moment: the host's own release
 * ceiling for a stuck tick (15 minutes x 3). Past it the exit proceeds; the
 * tick it interrupts is one the host had already given up on.
 */
const DEFAULT_BUSY_CAP_MS = 45 * 60_000;

/** Set to `1` or `true` to keep a stale ops daemon running (a hand-run instance with no supervisor). */
export const DISABLE_ENV_VAR = "OPS_DISABLE_STALENESS_EXIT";

const GIT_TIMEOUT_MS = 5_000;
const MAX_REPORTED_FILES = 10;

const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;

/** The changed files that make a running ops daemon stale. See the module header. */
export function filesThatStaleTheOpsDaemon(changedFiles: readonly string[]): string[] {
  return changedFiles.filter((file) => {
    if (file === "package.json" || file === "bun.lock") return true;
    if (TEST_FILE.test(file)) return false;
    if (file.startsWith("src/cockpit/web/")) return false;
    return file.startsWith("src/") || /^packages\/[^/]+\/src\//.test(file);
  });
}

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

/** The checkout's HEAD commit, or null when git could not say. */
export function readGitHead(cwd: string, run: GitRunner = runGit): string | null {
  const res = run(["rev-parse", "HEAD"], cwd);
  if (res === null || res.exitCode !== 0) return null;
  const head = res.stdout.trim();
  return head === "" ? null : head;
}

/**
 * Every file that differs between two commits, repository-relative, or null
 * when git could not answer. The whole tree is compared with rename detection
 * off, so a deleted or moved file is reported under the path it had. `-z`, so a
 * path with non-ASCII characters arrives as it is rather than quoted.
 */
export function gitChangedFiles(
  repoRoot: string,
  from: string,
  to: string,
  run: GitRunner = runGit
): string[] | null {
  const res = run(["diff", "--name-only", "--no-renames", "-z", from, to, "--"], repoRoot);
  if (res === null || res.exitCode !== 0) return null;
  return res.stdout.split("\0").filter((path) => path !== "");
}

/** Why the ops daemon is exiting to restart. */
export interface StaleExitRequest {
  /** `idle`: no tick was running. `busy_cap`: the wait for an idle moment ran out. */
  reason: "idle" | "busy_cap";
  startCommit: string;
  currentCommit: string;
  /** Up to ten of the changed files that made the process stale. */
  changedFiles: string[];
  changedFileCount: number;
  /** How long the exit waited for ticks to finish. */
  waitedMs: number;
  inflightCount: number;
}

export interface StalenessExitLog {
  info(message: string, fields: Record<string, unknown>): void;
  warn(message: string, fields: Record<string, unknown>): void;
}

export interface OpsStalenessExitOptions {
  /** Git HEAD the process started on; null (no checkout) disables the watcher. */
  startCommit: string | null;
  /** Loop ticks running right now. */
  inflightCount: () => number;
  /** Shut down and exit 0. Called at most once. */
  requestExit: (request: StaleExitRequest) => void;
  log: StalenessExitLog;
  /** The checkout to watch: the daemon's working directory. */
  repoRoot: string;
  env?: Record<string, string | undefined>;
  readHead?: (cwd: string) => string | null;
  changedFiles?: (repoRoot: string, from: string, to: string) => string[] | null;
  now?: () => number;
  checkIntervalMs?: number;
  idlePollMs?: number;
  busyCapMs?: number;
  /** The longest the shutdown behind `requestExit` waits for running ticks. */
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

function isDisabled(env: Record<string, string | undefined>): boolean {
  const value = (env[DISABLE_ENV_VAR] ?? "").trim().toLowerCase();
  return value === "1" || value === "true";
}

/**
 * Watches the checkout and asks for an exit once the running code is stale and
 * no tick is running.
 *
 * `tick()` is one step of the decision; `start()` runs it on a timer. Every
 * failure inside a step reads as "not stale": this runs beside the loops and
 * must never be the reason one fails.
 */
export class OpsStalenessExit {
  private state: State = { kind: "watching" };
  private lastHeadCheckAt: number | null = null;
  /** A HEAD already compared with the start commit and found not to touch the daemon. */
  private lastIrrelevantHead: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  private readonly env: Record<string, string | undefined>;
  private readonly readHead: (cwd: string) => string | null;
  private readonly changedFiles: (repoRoot: string, from: string, to: string) => string[] | null;
  private readonly now: () => number;
  private readonly checkIntervalMs: number;
  private readonly idlePollMs: number;
  private readonly busyCapMs: number;

  constructor(private readonly options: OpsStalenessExitOptions) {
    this.env = options.env ?? (process.env as Record<string, string | undefined>);
    this.readHead = options.readHead ?? ((cwd) => readGitHead(cwd));
    this.changedFiles =
      options.changedFiles ?? ((root, from, to) => gitChangedFiles(root, from, to));
    this.now = options.now ?? (() => Date.now());
    this.checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    this.idlePollMs = options.idlePollMs ?? DEFAULT_IDLE_POLL_MS;
    this.busyCapMs = options.busyCapMs ?? DEFAULT_BUSY_CAP_MS;
  }

  /** Why the watcher will not run, or null when it will. */
  disabledReason(): string | null {
    if (isDisabled(this.env)) return `${DISABLE_ENV_VAR} is set`;
    if (this.options.startCommit === null) return "the process did not start from a git checkout";
    return null;
  }

  /** Whether an exit is waiting for the loops to go idle. */
  isPending(): boolean {
    return this.state.kind === "pending";
  }

  /**
   * What `/health` says while a running loop holds the restart (mt#5830): how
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

  /** Begin watching. Returns false, and starts no timer, when the watcher is disabled. */
  start(): boolean {
    const reason = this.disabledReason();
    if (reason !== null) {
      this.options.log.info("ops_staleness_exit.disabled", {
        event: "ops_staleness_exit.disabled",
        reason,
      });
      return false;
    }
    if (this.timer !== null) return true;
    this.timer = setInterval(() => this.tick(), this.idlePollMs);
    this.timer.unref?.();
    this.options.log.info("ops_staleness_exit.watching", {
      event: "ops_staleness_exit.watching",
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
      // A step must never throw into the timer: that would take the daemon down.
      this.options.log.warn("ops_staleness_exit.tick_error", {
        event: "ops_staleness_exit.tick_error",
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

    const head = this.readHead(this.options.repoRoot);
    if (head === null || head === startCommit || head === this.lastIrrelevantHead) return;

    const changed = this.changedFiles(this.options.repoRoot, startCommit, head);
    // Null is "git could not tell": leave it for the next check, and do not
    // remember this HEAD as harmless.
    if (changed === null) return;

    const relevant = filesThatStaleTheOpsDaemon(changed);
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
    this.options.log.info("ops_staleness_exit.pending", {
      event: "ops_staleness_exit.pending",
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

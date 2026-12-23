/**
 * Deployment adapter for a service run as a process on an operator's machine
 * (`platform: "local"` in `services/<svc>/deploy.config.ts`, mt#5327).
 *
 * There is no platform to ask what was deployed. The running process answers
 * for itself on its health endpoint: `commit` (git HEAD when it started),
 * `startedAt`, `host`. That maps onto a `DeploymentRecord` whose `createdAt` is
 * the process start, so the caller's existing `notBefore` and `expectCommitSha`
 * checks work unchanged.
 *
 * A merge does not reach the process by itself: the checkout must be updated,
 * and a process that restarts itself does so only on that update (the MCP
 * daemon's staleness detector, the reviewer's staleness exit).
 *
 * `waitForLatestDeployment` therefore waits only where waiting can end well.
 * An instance that predates `notBefore`, does not report when it started, or
 * cannot be shown to contain `expectCommitSha` is "not running the change":
 *
 *   - A service WITHOUT `local.selfRestart` is replaced only when someone
 *     restarts it. Reported at once, with the restart command.
 *   - A service WITH it, checked by a caller that a restart cannot end
 *     (`callerOutlivesRestart`, set by the CLI): polled until an instance
 *     running the change answers, for at most the smaller of the caller's
 *     timeout and the service's declared `expectWithinSeconds`.
 *   - A service WITH it, checked from inside a long-lived server (the MCP
 *     daemon): reported at once. The daemon is itself a self-restarting local
 *     service whose restart waits for the calls in flight and then cuts them
 *     off, so a poll held open there delays the restart it is waiting for
 *     (when the daemon is the service being checked) or is cut off by the
 *     daemon's own restart for the same merge (when it is another service).
 *     When the instance that answered IS the process running the check, the
 *     report also says which of the two steps is missing: the checkout is
 *     behind, or the checkout holds the change and the restart follows this
 *     call.
 */

import { injectable } from "tsyringe";
import {
  APPLY_MIGRATIONS_COMMAND,
  CHECK_MIGRATIONS_COMMAND,
} from "../../persistence/schema-status";
import type { CommitContainmentCheck } from "../build-identity";
import { gitCommitContains, readCheckoutHead } from "../commit-containment";
import {
  describeRollout,
  selfRestartOverdueMinutes,
  type DeploymentConfig,
  type LocalRollout,
  type LocalSelfRestart,
  type LocalTargetConfig,
} from "../config";
import { readReportedRuntime, type ReportedSchema } from "../reported-runtime";
import type {
  DeploymentPlatformAdapter,
  DeploymentRecord,
  LogLine,
  LogType,
  RestartCountResult,
  WaitForLatestOptions,
} from "../types";
import {
  createTrayLogReader,
  summarizeTrayRestarts,
  unknownRestartCount,
  type TrayLogRead,
  type TrayLogReader,
} from "./tray-restart-log";

const HEALTH_TIMEOUT_MS = 10_000;
/** The window a restart count covers when the caller names none. */
const DEFAULT_RESTART_WINDOW_HOURS = 24;
const DEFAULT_POLL_INTERVAL_SECONDS = 10;
/**
 * What the last health read of a wait is given. A healthy local health endpoint
 * answers in milliseconds, and the tray app that supervises these services
 * gives the same endpoint 2 seconds before calling it down.
 */
const FINAL_PROBE_MS = 2_000;
/** How often the health endpoint is read inside that last stretch. */
const TAIL_STEP_MS = 500;
/** The least time worth giving a health read; below it the wait is over. */
const MIN_PROBE_MS = 250;
const LATE_QUALIFICATION =
  "The local instance answered, but whether it runs the change could not be established within the time allowed.";

/**
 * The time a waiting caller has, fixed BEFORE the first health read so that
 * read, every later one and the judging of each answer all draw on one bound.
 */
interface WaitBudget {
  allowedSeconds: number;
  allowedMs: number;
  intervalMs: number;
  /** On the host's monotonic clock. */
  deadlineMs: number;
}

/**
 * What the adapter needs to know about the process it runs in. Injectable so
 * tests can describe a self-check, a checkout and the passing of time without
 * a real process, a real repository or a real clock.
 */
export interface LocalAdapterHost {
  /** This process's id, compared with the `pid` an instance reports. */
  pid: number;
  /**
   * HEAD of the checkout this process runs in, or null when git cannot say,
   * including within `timeoutMs` when the caller has only that long.
   */
  checkoutHead(timeoutMs?: number): Promise<string | null>;
  sleep(ms: number): Promise<void>;
  /** A monotonic clock in milliseconds, for measuring how long a wait has run. */
  nowMs(): number;
}

const defaultHost: LocalAdapterHost = {
  pid: process.pid,
  checkoutHead: readCheckoutHead,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nowMs: () => performance.now(),
};

export type HealthFetcher = (
  url: string,
  timeoutMs: number
) => Promise<{ ok: boolean; status: number; body: unknown }>;

const defaultFetchHealth: HealthFetcher = async (url, timeoutMs) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // intentional-swallow: a non-JSON body is reported as a body with no identity fields.
    body = null;
  }
  return { ok: res.ok, status: res.status, body };
};

/**
 * What to do about a local instance that is not running the change, as one
 * line (the CLI prints only the first line of an error).
 *
 * A service that declares `selfRestart` restarts once its checkout holds the
 * change, so the remedy is the checkout and a second look, and asking the
 * operator for a restart is named as the wrong move: that request is what this
 * wording exists to stop. A service's own trigger can be narrower than the
 * files a merge is verified against (the MCP daemon restarts on source, not on
 * a manifest-only change), so the message also says what a restart that never
 * comes means and names the command that forces one. Any other service is
 * replaced only when someone restarts it, unless it declares a `rollout`: then
 * neither a checkout update nor a restart brings the change, and the message
 * names the command that does and who runs it.
 */
export function localRestartRemedy(
  startCommand: string,
  workingDirectory: string,
  selfRestart?: LocalSelfRestart,
  selfCheck?: { checkoutHoldsChange: boolean },
  rollout?: LocalRollout
): string {
  if (rollout !== undefined) {
    return `The deploy is pending, and waiting will not help: ${describeRollout(rollout)}`;
  }
  if (selfRestart === undefined) {
    return (
      "A merge does not reach a local deployment by itself, so waiting will not help: " +
      `update the checkout that holds \`${workingDirectory}\`, then restart it with \`${startCommand}\`.`
    );
  }
  if (selfCheck?.checkoutHoldsChange === true) {
    // The checkout is known to hold the change, so "update it if it is behind"
    // would send the caller to check something already established.
    return (
      `Its checkout already holds the change, so it restarts itself: ${selfRestart.how}. This ` +
      "check was answered by that instance itself, so it cannot wait for its own restart, which " +
      `can only follow this call. Run this check again in about ${selfRestart.expectWithinSeconds} ` +
      "seconds. Do not ask the operator to restart it. If it has still not restarted " +
      `${selfRestartOverdueMinutes(selfRestart)} minutes from now, the change did not touch what ` +
      `triggers its restart or the restart failed; \`${startCommand}\` forces one.`
    );
  }
  if (selfCheck !== undefined) {
    return (
      `This service restarts itself once the checkout that holds \`${workingDirectory}\` contains ` +
      `the change: ${selfRestart.how}. This check was answered by that instance itself, so it ` +
      "cannot wait for its own restart, which can only follow this call. If that checkout is " +
      `behind, update it; then run this check again in about ${selfRestart.expectWithinSeconds} ` +
      "seconds. Do not ask the operator to restart it. If it has still not restarted " +
      `${selfRestartOverdueMinutes(selfRestart)} minutes after its checkout was updated, the ` +
      "change did not touch what triggers its restart or the restart failed; " +
      `\`${startCommand}\` forces one.`
    );
  }
  return (
    `This service restarts itself once the checkout that holds \`${workingDirectory}\` contains ` +
    `the change: ${selfRestart.how}. If that checkout is behind, update it; then run this check ` +
    `again in about ${selfRestart.expectWithinSeconds} seconds. Do not ask the operator to ` +
    `restart it. If it has still not restarted ${selfRestartOverdueMinutes(selfRestart)} minutes ` +
    "after its checkout was updated, the change did not touch what triggers its restart or the " +
    `restart failed; \`${startCommand}\` forces one.`
  );
}

/**
 * The running instance cannot be shown to run the change being verified, and
 * waiting here will not change that (or has been tried for the allowed time).
 * For a service that restarts itself the caller is told to update the checkout
 * and check again, and for any other, to restart it.
 */
export class LocalRestartRequiredError extends Error {
  constructor(
    public readonly reason: string,
    public readonly running: DeploymentRecord,
    public readonly startCommand: string,
    public readonly workingDirectory: string,
    /** Present when the service restarts itself; see {@link localRestartRemedy}. */
    public readonly selfRestart?: LocalSelfRestart,
    /**
     * Present when the instance that answered is the checking process itself.
     * `checkoutHoldsChange` is true only when git showed that the process's
     * checkout contains the expected commit; false means "not shown" (no
     * expected commit was given, or git could not say), never "behind", which
     * is {@link LocalCheckoutBehindError}.
     */
    public readonly selfCheck?: { checkoutHoldsChange: boolean },
    /** Present when a new version does not come from the checkout. */
    rollout?: LocalRollout
  ) {
    super(
      `${reason} ${localRestartRemedy(startCommand, workingDirectory, selfRestart, selfCheck, rollout)}`
    );
    this.name = "LocalRestartRequiredError";
  }
}

/**
 * The instance that answered is the checking process itself, and the checkout
 * it runs from does not contain the change. No restart can bring the change
 * until that checkout is updated, so the caller is told that, and is not told
 * to wait.
 */
export class LocalCheckoutBehindError extends Error {
  constructor(
    public readonly reason: string,
    public readonly running: DeploymentRecord,
    public readonly checkoutHead: string,
    public readonly expectCommitSha: string
  ) {
    super(
      `${reason} The checkout it runs from is at ${checkoutHead}, which does not contain ` +
        `${expectCommitSha}: the checkout is behind, and no restart can bring the change until ` +
        "it is updated. Update that checkout (pull the branch the change was merged to), then " +
        "run this check again; the instance restarts itself once the checkout holds the change. " +
        "Do not ask the operator to restart it."
    );
    this.name = "LocalCheckoutBehindError";
  }
}

/**
 * The instance runs the change, but it has not confirmed that the database it
 * serves from has the migrations that change shipped with. Restarting will not
 * help. `kind` separates the two cases because their remedies differ: `behind`
 * is confirmed drift and is fixed by applying the migrations; `unknown` is an
 * unmade comparison, and applying DDL on it would be acting without evidence.
 */
export class LocalSchemaNotCurrentError extends Error {
  constructor(
    public readonly kind: "behind" | "unknown",
    reason: string,
    public readonly running: DeploymentRecord
  ) {
    super(
      kind === "behind"
        ? `${reason} Nothing applies migrations for a local deployment automatically: run ` +
            `\`${APPLY_MIGRATIONS_COMMAND}\`, then run this check again (the instance re-reads ` +
            "the ledger within about 30 seconds; no restart is needed)."
        : `${reason} That is not evidence of pending migrations, so do not apply any on this ` +
            "alone. Run this check again in about 30 seconds (a freshly started instance needs " +
            `a moment for its first ledger read); if it persists, resolve the reason given, and ` +
            `\`${CHECK_MIGRATIONS_COMMAND}\` shows the comparison by hand.`
    );
    this.name = "LocalSchemaNotCurrentError";
  }
}

interface Observation {
  record: DeploymentRecord;
  /** Null when the instance does not report its schema status. */
  schema: ReportedSchema | null;
  /** False when the instance did not report `startedAt` (or was not reached). */
  startTimeKnown: boolean;
  /** The process id the instance reports, or null when it reports none. */
  pid: number | null;
}

@injectable()
export class LocalDeploymentAdapter implements DeploymentPlatformAdapter {
  constructor(
    private readonly config: LocalTargetConfig,
    private readonly fetchHealth: HealthFetcher = defaultFetchHealth,
    private readonly now: () => Date = () => new Date(),
    private readonly contains: CommitContainmentCheck = gitCommitContains,
    private readonly host: LocalAdapterHost = defaultHost,
    private readonly readTrayLog: TrayLogReader = createTrayLogReader()
  ) {}

  /**
   * Restarts of this service inside the trailing window, from the tray app's
   * log. The count is null with a reason, never zero, when it cannot be
   * established: the config names no tray daemon, the tray on this machine
   * has written no log (a build without one), or the log cannot be read.
   */
  async getRestartCount(
    windowHours: number = DEFAULT_RESTART_WINDOW_HOURS
  ): Promise<RestartCountResult> {
    const nowMs = this.now().getTime();
    const daemon = this.config.local.trayDaemon;
    if (daemon === undefined) {
      return unknownRestartCount(
        windowHours,
        nowMs,
        "the deploy config names no tray daemon (local.trayDaemon) for this service"
      );
    }
    let read: TrayLogRead;
    try {
      read = await this.readTrayLog();
    } catch (err) {
      read = { state: "unreadable", reason: err instanceof Error ? err.message : String(err) };
    }
    if (read.state === "absent") {
      return unknownRestartCount(
        windowHours,
        nowMs,
        "the tray app has written no log on this machine: it is not installed, has not run, or is a build without one"
      );
    }
    if (read.state === "unreadable") {
      return unknownRestartCount(windowHours, nowMs, read.reason);
    }
    return summarizeTrayRestarts(read.text, daemon, windowHours, nowMs);
  }

  async getLatestDeploymentStatus(): Promise<DeploymentRecord> {
    return (await this.observe()).record;
  }

  async waitForLatestDeployment(options: WaitForLatestOptions = {}): Promise<DeploymentRecord> {
    const selfRestart = this.config.local.selfRestart;
    // Only a caller that a restart cannot end, checking a service that
    // restarts itself, gets to wait. Its bound starts here, before the first
    // read, so that read is part of the time allowed and not a prelude to it.
    const budget =
      selfRestart !== undefined && options.callerOutlivesRestart === true
        ? this.startWaitBudget(selfRestart, options)
        : null;

    let observation = await this.observe(
      budget === null ? HEALTH_TIMEOUT_MS : Math.min(HEALTH_TIMEOUT_MS, budget.allowedMs)
    );
    await this.notifyObserved(options, observation.record, budget);

    if (observation.record.status !== "SUCCESS") {
      // An unreachable or failing instance is its own answer, with one
      // exception: a self-restarting service checked by a caller that can wait
      // may simply be between its old process and its new one. That is the
      // same refused connection the poll tolerates on later reads, so it is
      // given the same bounded wait. `UNKNOWN` (no health URL) cannot change.
      if (budget === null || selfRestart === undefined || observation.record.status === "UNKNOWN") {
        return observation.record;
      }
      observation = await this.pollForRestart(observation, null, selfRestart, options, budget);
      if (observation.record.status !== "SUCCESS") return observation.record;
    } else {
      let notRunning = await this.whyNotRunningChange(observation, options, budget);
      if (notRunning === null && budget !== null && this.host.nowMs() > budget.deadlineMs) {
        // Judged to run the change, but only after the time allowed.
        notRunning = LATE_QUALIFICATION;
      }
      if (notRunning !== null) {
        if (selfRestart === undefined) {
          // Replaced only when someone restarts it: nothing to wait for.
          this.restartRequired(notRunning, observation.record);
        }
        if (observation.pid !== null && observation.pid === this.host.pid) {
          // The instance that answered is this process. It cannot wait for its
          // own restart, so say which step is missing instead.
          await this.failSelfCheck(notRunning, observation.record, options.expectCommitSha, budget);
        }
        if (budget === null) {
          // A long-lived server hosts this call and may itself restart for the
          // same merge, cutting the call off. Report at once, as before.
          this.restartRequired(notRunning, observation.record);
        }
        observation = await this.pollForRestart(
          observation,
          notRunning,
          selfRestart,
          options,
          budget
        );
        if (observation.record.status !== "SUCCESS") return observation.record;
      }
    }

    // Last, so a stale instance is told to restart first: its schema report
    // describes the old build's migrations, not the change being verified.
    const { schema, record } = observation;
    if (schema?.state === "behind") {
      const tags = schema.pendingTags;
      throw new LocalSchemaNotCurrentError(
        "behind",
        `The local instance is running, but ${tags.length > 0 ? `${tags.length} ` : ""}` +
          `migration(s) shipped with it are not applied to its database` +
          `${tags.length > 0 ? `: ${tags.join(", ")}` : ""}.`,
        record
      );
    }
    if (schema?.state === "unknown") {
      throw new LocalSchemaNotCurrentError(
        "unknown",
        `The local instance is running, but has not confirmed that its migrations are applied ` +
          `(${schema.reason}).`,
        record
      );
    }
    return record;
  }

  /**
   * Why a reachable instance cannot be shown to run the change being verified,
   * as the first sentence of the error, or null when it can.
   */
  private async whyNotRunningChange(
    { record, startTimeKnown }: Observation,
    options: WaitForLatestOptions,
    budget: WaitBudget | null
  ): Promise<string | null> {
    if (options.notBefore !== undefined) {
      if (!startTimeKnown) {
        return (
          `The local instance does not report when it started, so it cannot be shown to have ` +
          `started after ${options.notBefore}; it predates the health fields that would say.`
        );
      }
      if (Date.parse(record.createdAt) < Date.parse(options.notBefore)) {
        return (
          `The local instance started at ${record.createdAt}` +
          `${record.commitHash ? ` on commit ${record.commitHash}` : ""}, before ` +
          `${options.notBefore}, so it is not running this change` +
          // The check after a merge passes both bounds, and this one answers first.
          `${options.expectCommitSha ? ` (wanted: ${options.expectCommitSha})` : ""}.`
        );
      }
    }

    const expected = options.expectCommitSha;
    if (expected !== undefined) {
      const running = record.commitHash;
      if (running === null) {
        return `The local instance does not report its commit, so it cannot be shown to run ${expected}.`;
      }
      if (!sameCommit(running, expected)) {
        // A waiting caller's containment check gets only the time that caller
        // has left; out of time, it answers "cannot tell" like any other
        // question git could not settle.
        const contained = await this.contains(expected, running, this.timeLeft(budget));
        if (contained === false) {
          return `The local instance runs ${running}, which does not contain ${expected}.`;
        }
        if (contained === null) {
          return (
            `Could not tell whether the local instance's commit ${running} contains ${expected}: ` +
            "git could not answer in this checkout (is one of them not fetched?)."
          );
        }
      }
    }
    return null;
  }

  /**
   * The instance that answered is this process. Say whether its checkout is
   * behind (no restart can help yet) or holds the change (the restart follows
   * this call). When neither can be shown, say only that it cannot wait.
   */
  private async failSelfCheck(
    reason: string,
    record: DeploymentRecord,
    expected: string | undefined,
    budget: WaitBudget | null
  ): Promise<never> {
    let checkoutHoldsChange = false;
    if (expected !== undefined) {
      let head: string | null = null;
      try {
        head = await this.host.checkoutHead(this.timeLeft(budget)?.timeoutMs);
      } catch {
        // intentional-swallow: a checkout that cannot be read is "not shown", reported below.
        head = null;
      }
      if (head !== null) {
        const contained = sameCommit(head, expected)
          ? true
          : await this.contains(expected, head, this.timeLeft(budget));
        if (contained === false) {
          throw new LocalCheckoutBehindError(reason, record, head, expected);
        }
        checkoutHoldsChange = contained === true;
      }
    }
    throw new LocalRestartRequiredError(
      reason,
      record,
      this.config.local.startCommand,
      this.config.local.workingDirectory,
      this.config.local.selfRestart,
      { checkoutHoldsChange }
    );
  }

  /** Fix the time a waiting caller has; see {@link WaitBudget}. */
  private startWaitBudget(
    selfRestart: LocalSelfRestart,
    options: WaitForLatestOptions
  ): WaitBudget {
    const allowedSeconds = Math.min(
      positiveOr(options.timeoutSeconds, selfRestart.expectWithinSeconds),
      selfRestart.expectWithinSeconds
    );
    const allowedMs = allowedSeconds * 1000;
    return {
      allowedSeconds,
      allowedMs,
      intervalMs: positiveOr(options.pollIntervalSeconds, DEFAULT_POLL_INTERVAL_SECONDS) * 1000,
      deadlineMs: this.host.nowMs() + allowedMs,
    };
  }

  /**
   * Poll the health endpoint until an instance running the change answers, or
   * the caller's {@link WaitBudget} runs out. The budget is ELAPSED time on a
   * monotonic clock and was started before the first read: sleeps, health
   * reads and the judging of each answer all count.
   *
   * Returns the observation that satisfied the wait. When the time is up it
   * returns the last conclusive observation if that is an unreachable or
   * failing instance (its own answer, as on a first read), and throws
   * {@link LocalRestartRequiredError} if it is a reachable instance that was
   * not shown to run the change in time.
   *
   * - Every health read is given no more than the time left, so a hung read
   *   cannot carry the wait past its bound. An answer that arrives after the
   *   bound is not counted, and neither is one judged current only after it.
   * - The wait arrives `FINAL_PROBE_MS` before the bound and then reads every
   *   `TAIL_STEP_MS` until no read fits, so an instance that comes up in the
   *   last stretch is still seen.
   * - An instance that is unreachable part-way through is expected (it is
   *   restarting) and does not end the wait early.
   * - A read cut short by the bound itself is inconclusive: it does not turn
   *   the last conclusive observation into "unreachable".
   * - The sleeps are also totalled, and the wait ends once they reach the time
   *   allowed, so a clock that fails to advance cannot keep it going.
   *
   * `firstReason` is null when `first` is an unreachable instance.
   */
  private async pollForRestart(
    first: Observation,
    firstReason: string | null,
    selfRestart: LocalSelfRestart,
    options: WaitForLatestOptions,
    budget: WaitBudget
  ): Promise<Observation> {
    const { allowedSeconds, allowedMs, intervalMs, deadlineMs } = budget;
    let sleptMs = 0;
    let last = first;
    let lastReason = firstReason;

    for (;;) {
      const remainingMs = Math.min(deadlineMs - this.host.nowMs(), allowedMs - sleptMs);
      if (remainingMs <= 0) break;

      // Full intervals while there is room for one plus the last stretch; then
      // one sleep that arrives at the start of the last stretch; then short
      // steps inside it, each leaving room for a read.
      const stepMs =
        remainingMs > intervalMs + FINAL_PROBE_MS
          ? intervalMs
          : remainingMs > FINAL_PROBE_MS
            ? remainingMs - FINAL_PROBE_MS
            : Math.min(TAIL_STEP_MS, remainingMs - MIN_PROBE_MS);
      if (stepMs <= 0) break;

      try {
        options.onProgress?.(
          `Waiting for the local instance to restart on the change ` +
            `(${Math.ceil(remainingMs / 1000)}s of ${allowedSeconds}s left)`
        );
      } catch {
        // intentional-swallow: progress is best-effort by contract (WaitForLatestOptions).
      }
      await this.host.sleep(stepMs);
      sleptMs += stepMs;

      const probeBudgetMs = Math.min(HEALTH_TIMEOUT_MS, deadlineMs - this.host.nowMs());
      if (probeBudgetMs <= 0) break;
      const probeStartedMs = this.host.nowMs();
      const observed = await this.observe(probeBudgetMs);
      // An answer that arrived after the bound is not counted.
      if (this.host.nowMs() > deadlineMs) break;
      // A read that was given less than the normal health timeout, and used
      // all of it without an answer, was cut short by this wait's own bound.
      // That says nothing about the instance, so it does not replace the last
      // conclusive observation. A refusal (which fails fast) still does.
      const cutShortByBound =
        observed.record.status !== "SUCCESS" &&
        probeBudgetMs < HEALTH_TIMEOUT_MS &&
        this.host.nowMs() - probeStartedMs >= probeBudgetMs;
      if (cutShortByBound) continue;

      last = observed;
      await this.notifyObserved(options, last.record, budget);
      if (last.record.status !== "SUCCESS") {
        lastReason = null;
        continue;
      }
      const reason = await this.whyNotRunningChange(last, options, budget);
      if (reason === null) {
        // The containment check is given only the time left, so this cannot
        // normally be late. Checked all the same: success is accepted only if
        // it was established inside the bound.
        if (this.host.nowMs() <= deadlineMs) return last;
        lastReason = LATE_QUALIFICATION;
        break;
      }
      lastReason = reason;
    }

    if (lastReason === null) return last;
    throw new LocalRestartRequiredError(
      `${lastReason} It was given ${allowedSeconds} seconds to restart on the change and did not.`,
      last.record,
      this.config.local.startCommand,
      this.config.local.workingDirectory,
      selfRestart
    );
  }

  /**
   * Tell the caller's observer about a record. Best-effort by contract.
   *
   * With no wait budget the observer is awaited, as it always was. With one it
   * is started and NOT awaited: nothing bounds how long a caller's observer
   * takes, and a bounded wait cannot hand its remaining time to it.
   */
  private async notifyObserved(
    options: WaitForLatestOptions,
    record: DeploymentRecord,
    budget: WaitBudget | null
  ): Promise<void> {
    const observer = options.onStatusObserved;
    if (observer === undefined) return;
    try {
      const pending = Promise.resolve(observer(record));
      if (budget !== null) {
        // intentional-swallow: a late failure of a best-effort observer is not the wait's.
        void pending.catch(() => {});
        return;
      }
      await pending;
    } catch {
      // intentional-swallow: the observer is best-effort by contract (WaitForLatestOptions).
    }
  }

  /**
   * What a time-limited read may use: nothing extra for a caller with no wait
   * budget, and for one with a budget, the time left on it (zero once spent).
   */
  private timeLeft(budget: WaitBudget | null): { timeoutMs: number } | undefined {
    if (budget === null) return undefined;
    return { timeoutMs: Math.max(0, budget.deadlineMs - this.host.nowMs()) };
  }

  async getDeploymentLogs(
    _deploymentId: string,
    _type: LogType,
    _lines?: number
  ): Promise<LogLine[]> {
    throw new Error(
      "A local deployment keeps no log store: its output goes wherever the process running from " +
        `${this.config.local.workingDirectory} writes it, either the terminal that started it or ` +
        "the log file of the service manager that supervises it."
    );
  }

  private restartRequired(reason: string, record: DeploymentRecord): never {
    throw new LocalRestartRequiredError(
      reason,
      record,
      this.config.local.startCommand,
      this.config.local.workingDirectory,
      this.config.local.selfRestart,
      undefined,
      this.config.local.rollout
    );
  }

  private async observe(timeoutMs: number = HEALTH_TIMEOUT_MS): Promise<Observation> {
    const url = this.config.healthUrl;
    const observedAt = this.now().toISOString();
    if (!url) {
      return {
        record: this.record("UNKNOWN", null, observedAt, false),
        startTimeKnown: false,
        schema: null,
        pid: null,
      };
    }
    let response: Awaited<ReturnType<HealthFetcher>>;
    try {
      response = await this.fetchHealth(url, timeoutMs);
    } catch {
      // intentional-swallow: an unreachable instance is reported as CRASHED, which is the finding.
      return {
        record: this.record("CRASHED", null, observedAt, false),
        startTimeKnown: false,
        schema: null,
        pid: null,
      };
    }
    if (!response.ok) {
      return {
        record: this.record("CRASHED", null, observedAt, false),
        startTimeKnown: false,
        schema: null,
        pid: null,
      };
    }
    const { commit, startedAt, schema, pid } = readReportedRuntime(response.body);
    // With no reported start, createdAt is the observation time and the id is
    // `local:unknown`; the wait above refuses to treat that as a fresh start.
    return {
      record: this.record("SUCCESS", commit, startedAt ?? observedAt, startedAt !== null),
      startTimeKnown: startedAt !== null,
      schema,
      pid,
    };
  }

  private record(
    status: DeploymentRecord["status"],
    commitHash: string | null,
    createdAt: string,
    startTimeKnown: boolean
  ): DeploymentRecord {
    return {
      id: startTimeKnown ? `local:${createdAt}` : "local:unknown",
      status,
      commitHash,
      commitMessage: null,
      imageDigest: null,
      createdAt,
      finishedAt: status === "SUCCESS" ? createdAt : null,
      durationMs: status === "SUCCESS" ? 0 : null,
      url: this.config.local.publicUrl,
    };
  }
}

/** `value` when it is a finite number above zero, else `fallback`. */
function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Same commit, allowing either side to be an abbreviated SHA. */
function sameCommit(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.startsWith(y) || y.startsWith(x);
}

/** Adapter factory used by the registry. */
export function localAdapterFactory(config: DeploymentConfig): LocalDeploymentAdapter {
  if (config.platform !== "local") {
    throw new Error(
      `localAdapterFactory invoked with non-local config (platform="${config.platform}")`
    );
  }
  return new LocalDeploymentAdapter(config);
}

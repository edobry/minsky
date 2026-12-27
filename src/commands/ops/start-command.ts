/**
 * `minsky ops start` command.
 *
 * Boots the domain container and runs background loops with direct domain
 * access — no MCP-over-HTTP. This is Phase 2 of the operational topology
 * epic (mt#2097) and the first real consumer of the portable domain
 * bootstrap (mt#2098).
 *
 * ## Architecture
 *
 * The ops service:
 * 1. Boots `createDomainContainer()` + `container.initialize()` — full domain access
 * 2. Starts an HTTP server with a `/health` endpoint reporting loop status
 * 3. Runs registered background loops as `setInterval` with per-loop enable flags
 *    and interval config via env vars
 * 4. Each loop calls domain services directly — no `callMcp()` or HTTP calls
 *
 * ## Loop registration
 *
 * Loops are registered via `registerLoop()`. Each loop has:
 * - A name (used in logs and the health endpoint)
 * - A mode, off, dry-run or live (`./job-settings.ts` and `./README.md`)
 * - An interval (`<NAME>_INTERVAL_MS` env var)
 * - A tick function that receives the domain container
 * - Error isolation: each tick is wrapped in try/catch; errors are logged
 *   but do NOT crash the process or stop other loops
 *
 * ## Health endpoint
 *
 * `GET /health` returns 200 with a JSON body reporting:
 * - service: "minsky-ops"
 * - status: "ok"
 * - loops: array of { name, enabled, mode, source, lastRunAt, lastErrorAt, errorCount }
 * - localSettings: the config file read for job settings, and its problems
 *
 * @see mt#2097 — operational topology epic
 * @see mt#2098 — portable domain bootstrap (DONE, merged PR #1277)
 * @see mt#2101 — this implementation task
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import type { AppContainerInterface } from "@minsky/domain/composition/types";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { PersistenceUnavailableError } from "@minsky/domain/persistence/unconfigured-provider";
import { log } from "@minsky/shared/logger";
import { databaseWasTheReason } from "./database-wait";
import {
  fetchRepoSourceSnapshot,
  checkCallsitesInSnapshot,
  isAdoptionSource,
  isRawAdoptionSource,
  type SymbolKind,
  type SnapshotFetchResult,
} from "./adoption-sweeper-callsite-check";
import { envFlag, parsePositiveIntEnv } from "./env";
import {
  decideOpsJob,
  NO_LOCAL_SETTINGS,
  readOpsLocalSettings,
  unusedLocalSettingProblems,
  type OpsJobMode,
  type OpsJobSource,
  type OpsLocalSettings,
} from "./job-settings";
import {
  createOpsShutdown,
  OpsWork,
  resolveOpsDrainTimeoutMs,
  type OpsShutdownClock,
} from "./shutdown";
import {
  cancelOpsLoops,
  createFileOpsLoopStateStore,
  validateRequiredOpsLoops,
  type LoopTickContext,
} from "./loop-host";
import {
  enableOpsDaemonLogs,
  OPS_LOCAL_DAEMON_PORT,
  resolveOpsDaemonSettings,
  startOpsLocalDaemon,
  type OpsDaemonSettings,
} from "./local-daemon";
import { toilMinerOpsTick } from "./toil-miner-tick";
import { remainderExpiryOpsTick } from "./remainder-expiry-tick";
import { packageLifecycleOpsTick } from "./package-lifecycle-tick";
import { tableWritesOpsTick } from "./table-writes-tick";
import { transcriptCheckOpsTick } from "./transcript-check-tick";

// Kept resolvable from here for existing importers; the reader lives in ./env.
export { parsePositiveIntEnv };

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_OPS_PORT = 8081;
const DEFAULT_OPS_HOST = "0.0.0.0";

// ---------------------------------------------------------------------------
// Loop registry types
// ---------------------------------------------------------------------------

/**
 * A registered background loop.
 */
export interface OpsLoop {
  /** Unique name, used in logs and the health endpoint. */
  name: string;
  /** Whether this loop is currently enabled. */
  enabled: boolean;
  /** Off, planning only or writing. */
  mode: OpsJobMode;
  /** Which kind of setting decided `mode`, and the variables or key that did. */
  source: OpsJobSource;
  sourceDetail: string;
  /** Interval in milliseconds between ticks. */
  intervalMs: number;
  /** ISO timestamp of the last successful tick completion, or null. */
  lastRunAt: string | null;
  /** ISO timestamp of the last error, or null. */
  lastErrorAt: string | null;
  /** Count of errors since process start. */
  errorCount: number;
}

type ScheduleLoop = (callback: () => Promise<void>, intervalMs: number) => () => void;

function scheduleInterval(callback: () => Promise<void>, intervalMs: number): () => void {
  const handle = setInterval(callback, intervalMs);
  return () => clearInterval(handle);
}

interface OpsLoopSlot {
  meta: OpsLoop;
  cancel: (() => void) | null;
  isRunning: boolean;
}

// ---------------------------------------------------------------------------
// Loop runner
// ---------------------------------------------------------------------------

/**
 * Register and start a background loop.
 *
 * The mode comes from `decideOpsJob` in `./job-settings.ts` (default: off).
 * The interval is read from `<NAME_UPPER>_INTERVAL_MS` (default: `defaultIntervalMs`).
 */
function registerLoop(
  container: AppContainerInterface,
  definition: OpsLoopDefinition,
  schedule: ScheduleLoop,
  work: OpsWork,
  local: OpsLocalSettings
): OpsLoopSlot {
  const { name, envPrefix, defaultIntervalMs, tick } = definition;
  const {
    mode,
    source,
    detail: sourceDetail,
  } = decideOpsJob(definition, {
    env: process.env,
    local,
    defaultOn: false,
    // Not the supervised daemon, so a local `live` must not take effect here.
    localLiveAllowed: false,
  });
  const enabled = mode !== "off";
  const intervalMs = parsePositiveIntEnv(`${envPrefix}_INTERVAL_MS`, defaultIntervalMs);

  const slot: OpsLoopSlot = {
    meta: {
      name,
      enabled,
      mode,
      source,
      sourceDetail,
      intervalMs,
      lastRunAt: null,
      lastErrorAt: null,
      errorCount: 0,
    },
    cancel: null,
    isRunning: false,
  };

  if (!enabled) {
    log.info(`ops_loop.disabled`, {
      event: "ops_loop.disabled",
      loop: name,
      envPrefix,
      source,
      message: `Loop "${name}" is off (${sourceDetail}).`,
    });
    return slot;
  }

  log.info(`ops_loop.starting`, {
    event: "ops_loop.starting",
    loop: name,
    intervalMs,
    mode,
    source,
  });

  const run = async () => {
    // An interval callback may already be queued when shutdown cancels it.
    if (slot.cancel === null) return;
    if (slot.isRunning) {
      log.warn(`ops_loop.skip_reentrant`, {
        event: "ops_loop.skip_reentrant",
        loop: name,
        message: `Previous tick still running; skipping this interval.`,
      });
      return;
    }
    slot.isRunning = true;

    try {
      await tick(container, { claimedAtMs: Date.now(), execute: mode === "live" });
      slot.meta.lastRunAt = new Date().toISOString();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      slot.meta.lastErrorAt = new Date().toISOString();
      slot.meta.errorCount++;
      log.error("ops_loop.tick_error", {
        event: "ops_loop.tick_error",
        loop: name,
        error: message,
      });
    } finally {
      slot.isRunning = false;
    }
  };
  slot.cancel = schedule(() => work.track(name, run), intervalMs);

  return slot;
}

// ---------------------------------------------------------------------------
// Callsite check (git grep) — distinguishes found / zero / unavailable
// ---------------------------------------------------------------------------

/** Outcome of a git-grep-based callsite check for a single pattern. */
export type CallsiteCheckResult =
  | { status: "found"; count: number }
  | { status: "zero" }
  | { status: "unavailable"; reason: string };

/**
 * Function signature for the injectable exec dependency used by
 * `checkCallsites` (matches `@minsky/shared/exec`'s `execAsync`).
 */
export type ExecAsyncFn = (command: string) => Promise<{ stdout: string; stderr: string }>;

/**
 * Use Git to select app and package source candidates at `workspaceRoot`.
 * Check symbol references using the archive classifier. Report exactly
 * one of three buckets.
 *
 * This is the mt#3328 fix for the adoption sweeper's "container blindness"
 * bug: the previous implementation appended `2>/dev/null || true` to the
 * shell command, which converted EVERY non-zero exit — including "not a git
 * repository" (e.g. the Railway image, whose `.dockerignore` excludes `.git`)
 * — into a successful, empty-stdout resolution indistinguishable from a
 * genuine zero-match result. That made "the check could not run" and "the
 * check ran and found nothing" the same observable outcome, so a repo
 * missing `.git` entirely would read every adoption signal as unadopted and
 * mass-file bogus follow-up tasks.
 *
 * `git grep -l` exit codes:
 *   - `0`     — one or more files matched (a real result; count = matched files).
 *   - `1`     — the search ran successfully and found nothing (a real,
 *               successful "zero" result — NOT an error).
 *   - other   — the search itself could not run (no such repository, git
 *               binary missing, bad pathspec, timeout, buffer overflow,
 *               etc). `execAsyncFn` rejects with an error carrying `.code`
 *               for these.
 *
 * The resolved (non-throwing) path is expected to always carry `count > 0`
 * per real git's exit-code contract above, but is defensively re-checked
 * rather than trusted blindly: an `execAsyncFn` that resolves with empty
 * stdout instead of rejecting on "no match" (any implementation that
 * doesn't mirror `child_process.exec`'s reject-on-nonzero-exit semantics,
 * including test doubles) is treated as `"zero"`, never as a false
 * `"found"` with `count: 0` (mt#3328 review R1).
 *
 * @param execAsyncFn - Injectable exec function so tests can simulate
 *   failure (missing repo, git absent) without touching the real
 *   filesystem/git.
 * @param workspaceRoot - Repository root to search.
 * @param pattern - Grep pattern (from `buildGrepPattern`).
 * @param safeShellQuoteFn - Shell-quoting helper (from `@minsky/shared/exec`).
 */
export async function checkCallsites(
  execAsyncFn: ExecAsyncFn,
  workspaceRoot: string,
  pattern: string,
  safeShellQuoteFn: (s: string) => string,
  symbolKind?: SymbolKind,
  readSource: (path: string) => Promise<string> = (path) => Bun.file(path).text()
): Promise<CallsiteCheckResult> {
  // Git can skip unreadable inputs and still report matches or a normal miss.
  // Never expose stderr (it can include source paths and task-derived text).
  const incomplete: CallsiteCheckResult = {
    status: "unavailable",
    reason: "Git reported an incomplete source search",
  };
  let stdout: string;
  try {
    // Raw signals and the canary keep their original search over all .ts files in src/.
    const extraPaths = symbolKind
      ? " ':(glob)src/**/*.tsx' ':(glob)packages/*/src/**/*.ts' ':(glob)packages/*/src/**/*.tsx'"
      : "";
    const result = await execAsyncFn(
      `git -C ${safeShellQuoteFn(workspaceRoot)} grep -lz ${symbolKind ? "-F" : "-G"} ` +
        `-e ${safeShellQuoteFn(pattern)} -- ':(glob)src/**/*.ts'${extraPaths}`
    );
    if (result.stderr.trim()) return incomplete;
    stdout = result.stdout;
  } catch (err) {
    if (
      err !== null &&
      typeof err === "object" &&
      "code" in err &&
      err.code === 1 &&
      (!("stderr" in err) || err.stderr === "")
    ) {
      return { status: "zero" };
    }
    return incomplete;
  }

  const paths = stdout.split("\0").filter(symbolKind ? isAdoptionSource : isRawAdoptionSource);
  if (paths.length === 0) return { status: "zero" };
  if (!symbolKind) return { status: "found", count: paths.length };

  const files = new Map<string, string>();
  try {
    for (const path of paths) files.set(path, await readSource(join(workspaceRoot, path)));
  } catch {
    return { status: "unavailable", reason: "Cannot read a matching production source" };
  }
  return checkCallsitesInSnapshot({ files }, pattern, symbolKind);
}

// ---------------------------------------------------------------------------
// Callsite-checker router (mt#3351) — local git grep vs. GitHub-API tarball
// ---------------------------------------------------------------------------

/** A resolved callsite checker for the current tick: check one pattern, get one outcome. */
export type CallsiteChecker = (
  pattern: string,
  symbolKind?: SymbolKind
) => Promise<CallsiteCheckResult>;

export interface ResolveCallsiteCheckerDeps {
  execAsyncFn: ExecAsyncFn;
  safeShellQuoteFn: (s: string) => string;
  workspaceRoot: string;
  /** Test seam: force the local-repo-present/absent routing decision. */
  hasLocalRepoOverride?: boolean;
  /** Test seam: override the GitHub-API tarball-fetch step entirely. */
  fetchRepoSourceSnapshotFn?: () => Promise<SnapshotFetchResult>;
}

/**
 * Resolve, ONCE per tick, which callsite-check mechanism this run uses:
 *
 * - **Local git grep** (the existing fast path) when a `.git` directory is
 *   present at `workspaceRoot` — laptop runs, tests, any checkout with a
 *   real repo.
 * - **GitHub-API tarball snapshot** (mt#3351) when `.git` is absent — the
 *   minsky-ops container, whose image excludes `.git` by design
 *   (`.dockerignore`). The tarball is fetched and extracted EXACTLY ONCE
 *   here; the returned checker closure reuses the same in-memory snapshot
 *   for every subsequent pattern check this tick (positive control + every
 *   per-signal check), so the container path costs exactly one network
 *   fetch per run regardless of how many signals are checked.
 *
 * A tarball-fetch failure (auth, rate limit, network, parse error) does
 * NOT throw here — it resolves to a checker that always returns
 * `{ status: "unavailable", reason }`, so the caller's existing
 * hard-abort-on-unavailable handling (mt#3328) applies uniformly to both
 * mechanisms without the caller needing to know which one is active.
 */
export async function resolveCallsiteChecker(
  deps: ResolveCallsiteCheckerDeps
): Promise<CallsiteChecker> {
  const hasLocalRepo = deps.hasLocalRepoOverride ?? existsSync(join(deps.workspaceRoot, ".git"));

  if (hasLocalRepo) {
    return (pattern, symbolKind) =>
      checkCallsites(
        deps.execAsyncFn,
        deps.workspaceRoot,
        pattern,
        deps.safeShellQuoteFn,
        symbolKind
      );
  }

  const fetchSnapshot = deps.fetchRepoSourceSnapshotFn ?? (() => fetchRepoSourceSnapshot());
  const result = await fetchSnapshot();

  if (result.status === "unavailable") {
    const reason = result.reason;
    return async () => ({ status: "unavailable", reason });
  }

  const snapshot = result.snapshot;
  return (pattern, symbolKind) =>
    Promise.resolve(checkCallsitesInSnapshot(snapshot, pattern, symbolKind));
}

// ---------------------------------------------------------------------------
// Structured-event classification (mt#3629 / mt#3565 §Reframe) — pure cores
// ---------------------------------------------------------------------------
//
// `adoptionSweeperTick` used to build these event payloads inline and hand
// them straight to `log.error`/`log.info`, which meant the only way to test
// the payload SHAPE was to spy on the logger. These two payload builders are
// pure functions of their inputs — asserted directly by return value — and
// `adoptionSweeperTick` forwards the result to an injectable `emitEvent` sink
// (defaulting to the real logger) instead of calling `log` inline, so a test
// can verify the wiring without patching the logger module.

/** Injectable structured-event sink; defaults to routing through the shared logger. */
export type EmitEventFn = (
  level: "info" | "error",
  event: string,
  payload: Record<string, unknown>
) => void;

const defaultEmitEvent: EmitEventFn = (level, event, payload) => log[level](event, payload);

/** Payload shape for the `adoption_sweeper.callsite_check_unavailable` event. */
export interface CallsiteCheckUnavailableEvent {
  event: "adoption_sweeper.callsite_check_unavailable";
  source: "positive_control" | "per_task_signal";
  result: CallsiteCheckResult;
  /**
   * Top-level mirror of `result.reason` when the underlying check result
   * carries one (`result.status === "unavailable"`). Backward-compat shim
   * (reviewer-bot R1/R2, mt#3629 PR #2597): the pre-extraction per-task-signal
   * payload had `reason` at the TOP LEVEL and no `result` field at all — this
   * keeps that field present for any downstream consumer (dashboard, alert,
   * log parser) matching on it, even though the new pure core's canonical
   * shape carries the full result object too.
   */
  reason?: string;
  message?: string;
  taskId?: string;
  signalKind?: string;
  signalName?: string;
  // Index signature so this shape structurally satisfies EmitEventFn's
  // `Record<string, unknown>` payload parameter.
  [key: string]: unknown;
}

/**
 * Pure core: classify the `adoption_sweeper.callsite_check_unavailable` event
 * payload for either the once-per-tick positive control or a per-task-signal
 * check. Only the positive-control source carries the mechanism-broken
 * explanatory message — the per-task-signal source is one of many checks
 * this tick, not a run-aborting condition by itself.
 */
export function classifyCallsiteCheckUnavailable(
  source: "positive_control" | "per_task_signal",
  result: CallsiteCheckResult,
  context?: { taskId: string; signalKind: string; signalName: string }
): CallsiteCheckUnavailableEvent {
  return {
    event: "adoption_sweeper.callsite_check_unavailable",
    source,
    result,
    ...(result.status === "unavailable" ? { reason: result.reason } : {}),
    ...(source === "positive_control"
      ? {
          message:
            "Positive control failed: the callsite-check mechanism did not find its " +
            "own canary signal. Hard-skipping this entire run to avoid mass bogus " +
            "task filing (mt#3328).",
        }
      : {}),
    ...(context ?? {}),
  };
}

/** Payload shape for the `adoption_sweeper.dry_run_proposed_filing` event. */
export interface DryRunProposedFilingEvent {
  event: "adoption_sweeper.dry_run_proposed_filing";
  parentTaskId: string;
  signalKind: string;
  signalName: string;
  proposedTitle: string;
  // Index signature so this shape structurally satisfies EmitEventFn's
  // `Record<string, unknown>` payload parameter.
  [key: string]: unknown;
}

/** Pure core: build the dry-run proposed-filing event payload. */
export function classifyDryRunProposedFiling(
  parentTaskId: string,
  signal: { kind: string; name: string },
  proposedTitle: string
): DryRunProposedFilingEvent {
  return {
    event: "adoption_sweeper.dry_run_proposed_filing",
    parentTaskId,
    signalKind: signal.kind,
    signalName: signal.name,
    proposedTitle,
  };
}

// ---------------------------------------------------------------------------
// Positive control (canary) for the callsite check
// ---------------------------------------------------------------------------

/**
 * Name grepped by the adoption sweeper's positive-control check.
 *
 * Deliberately self-referential: this exact identifier is called immediately
 * below (`adoptionSweeperPositiveControlCanary()`), so `git grep` for this
 * literal name is GUARANTEED to find >= 1 match under `src/` (recursively,
 * `.ts` files) as long as this file exists — independent of any other
 * codebase content. If the canary check ever returns anything other than
 * `{ status: "found", count > 0 }`,
 * the callsite-check mechanism itself (not any particular adoption signal)
 * is broken — e.g. the container has no `.git` directory (mt#3328).
 */
export const ADOPTION_SWEEPER_POSITIVE_CONTROL_SIGNAL_NAME = "adoptionSweeperPositiveControlCanary";

/**
 * Canary target for the positive control. Never remove the call in
 * `runPositiveControlCheck` below — it is what gives this name a real
 * production callsite for the grep to find.
 *
 * Exported (mt#3351 review) so a test can assert
 * `adoptionSweeperPositiveControlCanary.name === ADOPTION_SWEEPER_POSITIVE_CONTROL_SIGNAL_NAME`
 * — the coupling between this function's literal name and the exported
 * string constant is inherently manual (the whole point is that the
 * constant's VALUE textually matches a real, grep-able identifier), so this
 * export exists purely to let a test catch drift if the two are ever
 * renamed out of sync, rather than a test having to re-hardcode the name
 * as a THIRD, independently-driftable copy of the same string.
 */
export function adoptionSweeperPositiveControlCanary(): void {
  // Intentionally empty: exists only to be grepped by name.
}

/**
 * Run the positive-control callsite check: check for a signal known to
 * always be adopted (the canary above) via whichever `CallsiteChecker` this
 * tick resolved (local git grep or the mt#3351 GitHub-API tarball
 * snapshot). A healthy result is `{ status: "found", count > 0 }`; anything
 * else means the callsite-check mechanism itself cannot be trusted this
 * tick (mt#3328) — regardless of which mechanism is active.
 */
async function runPositiveControlCheck(
  callsiteChecker: CallsiteChecker
): Promise<CallsiteCheckResult> {
  adoptionSweeperPositiveControlCanary(); // ensure the canary has a real callsite
  return callsiteChecker(ADOPTION_SWEEPER_POSITIVE_CONTROL_SIGNAL_NAME);
}

// ---------------------------------------------------------------------------
// Adoption sweeper loop (direct domain access — no callMcp())
// ---------------------------------------------------------------------------

/**
 * Run one adoption sweep tick using direct domain service access.
 *
 * Functionally equivalent to `runAdoptionSweep` in
 * `services/reviewer/src/adoption-sweeper.ts`, but uses:
 *   - `taskService.listTasks()` instead of `callMcp("tasks_list", ...)`
 *   - `taskService.getTaskSpecTexts()` instead of `callMcp("tasks_spec_get", ...)`
 *   - `taskService.createTaskFromTitleAndSpec()` instead of `callMcp("tasks_create", ...)`
 *   - `taskService.listTasks()` with a title query for deduplication
 *   - `execAsync("git grep ...")` for repo_search (same approach as repo.search command)
 *
 * Env vars:
 *   ADOPTION_SWEEPER_ENABLED     — set to "true" to activate (default: false)
 *   ADOPTION_SWEEPER_INTERVAL_MS — sweep interval (default: 86_400_000 = 24h)
 *   ADOPTION_SWEEPER_LOOKBACK_DAYS — how many days back (default: 14)
 *   ADOPTION_SWEEPER_EXECUTE     — set to "true"/"1" to actually file follow-up
 *     tasks (mt#3328, per operational-safety-dry-run-first). Default: dry-run —
 *     proposed filings are logged via `adoption_sweeper.dry_run_proposed_filing`
 *     but `createTaskFromTitleAndSpec` is never called. None of the
 *     `ADOPTION_SWEEPER_*` vars are registered in
 *     `environmentMappings`/`HOOK_ONLY_ENV_VARS` — the
 *     `custom/no-unregistered-minsky-env-var` ESLint rule only inspects
 *     names starting with `MINSKY_`, which this family deliberately is not,
 *     for consistency with its existing siblings.
 *
 * ## Container blindness fix (mt#3328) + container-compatible check (mt#3351)
 *
 * The callsite check (`git grep`) used to append `2>/dev/null || true` to
 * the shell command, which converted EVERY non-zero exit — including "not a
 * git repository" (the Railway image's `.dockerignore` excludes `.git`) —
 * into a successful, empty-stdout result indistinguishable from a genuine
 * zero-match. This tick now distinguishes three outcomes for every callsite
 * check: callsites found, genuinely zero callsites, and check-could-not-run.
 * The last is hard-skipped (no task filed, ever) and tracked separately so a
 * degraded run surfaces as a loop error rather than a clean tick. A positive
 * control (a self-referential canary signal guaranteed to have >0
 * callsites) runs first each tick to fail fast if the check mechanism
 * itself is broken.
 *
 * mt#3328 made that failure SAFE but did not make the check WORK inside the
 * container (no `.git` there at all, so `git grep` can never succeed).
 * mt#3351 closes that gap: `resolveCallsiteChecker` picks, once per tick,
 * between local `git grep` (when `.git` is present) and a GitHub-API
 * tarball-fetch-and-scan (when it is absent) — see
 * `./adoption-sweeper-callsite-check.ts` for the API-path implementation
 * and its rationale. Both mechanisms report through the same
 * `CallsiteCheckResult` three-outcome contract, so the positive control and
 * hard-abort logic below apply identically regardless of which is active.
 */
export async function adoptionSweeperTick(
  container: AppContainerInterface,
  deps?: {
    nowMs?: number;
    execAsyncFn?: ExecAsyncFn;
    executeOverride?: boolean;
    /** Test seam: force the local-repo-present/absent routing decision (mt#3351). */
    hasLocalRepoOverride?: boolean;
    /** Test seam: override the GitHub-API tarball-fetch step entirely (mt#3351). */
    fetchRepoSourceSnapshotFn?: () => Promise<SnapshotFetchResult>;
    /**
     * Injectable structured-event sink, defaulting to the shared logger
     * (mt#3629). Tests inject a collector here instead of spying on `log`.
     */
    emitEvent?: EmitEventFn;
  }
): Promise<void> {
  const emitEvent = deps?.emitEvent ?? defaultEmitEvent;
  const lookbackDays = parsePositiveIntEnv("ADOPTION_SWEEPER_LOOKBACK_DAYS", 14);
  const taskService = container.get("taskService");

  // Dynamically import to avoid pulling these into the module at load time.
  const { extractAdoptionSignals, buildGrepPattern } = await import(
    "@minsky/shared/adoption/signal-extraction"
  );
  const { execAsync: realExecAsync, safeShellQuote } = await import("@minsky/shared/exec");
  const execAsyncFn = deps?.execAsyncFn ?? realExecAsync;

  // Dry-run gate (mt#3328): default to dry-run until explicitly set to execute.
  // `deps.executeOverride` lets tests select execute-vs-dry-run directly
  // instead of mutating the process-global `ADOPTION_SWEEPER_EXECUTE` env
  // var (mt#3328 review R1 — avoids any risk of cross-test env interference).
  const dryRun =
    deps?.executeOverride !== undefined
      ? !deps.executeOverride
      : !envFlag("ADOPTION_SWEEPER_EXECUTE");

  const startedAt = new Date().toISOString();
  log.info("adoption_sweeper.run_started", {
    event: "adoption_sweeper.run_started",
    timestamp: startedAt,
    lookbackDays,
    dryRun,
  });

  const workspaceRoot = taskService.getWorkspacePath();

  // Resolve, ONCE per tick, which callsite-check mechanism this run uses
  // (mt#3351): local git grep when `.git` is present (laptop/CI checkouts),
  // or a single GitHub-API tarball fetch reused for every pattern check
  // this tick when it is absent (the minsky-ops container). See
  // `resolveCallsiteChecker`'s doc comment for the full rationale.
  const callsiteChecker = await resolveCallsiteChecker({
    execAsyncFn,
    safeShellQuoteFn: safeShellQuote,
    workspaceRoot,
    hasLocalRepoOverride: deps?.hasLocalRepoOverride,
    fetchRepoSourceSnapshotFn: deps?.fetchRepoSourceSnapshotFn,
  });

  // Positive control (mt#3328): a known-adopted canary signal must resolve
  // to callsites > 0, or the callsite-check mechanism itself is considered
  // unavailable this tick — hard-skip everything rather than trust "zero
  // callsites" results that might really mean "the check never ran."
  let callsiteCheckUnavailableCount = 0;
  const positiveControlResult = await runPositiveControlCheck(callsiteChecker);
  const positiveControlHealthy =
    positiveControlResult.status === "found" && positiveControlResult.count > 0;

  if (!positiveControlHealthy) {
    callsiteCheckUnavailableCount++;
    const unavailableEvent = classifyCallsiteCheckUnavailable(
      "positive_control",
      positiveControlResult
    );
    emitEvent("error", unavailableEvent.event, unavailableEvent);
    // Distinct from "run_completed" (mt#3328 review R1): this run did NOT
    // complete — it aborted before touching any task — and the tick is
    // about to throw. Logging it as "completed" would misleadingly read as
    // a clean, finished run to anything grepping/dashboarding the logs.
    log.info("adoption_sweeper.run_aborted", {
      event: "adoption_sweeper.run_aborted",
      reason: "positive_control_failed",
      startedAt,
      tasksChecked: 0,
      tasksWithSignals: 0,
      totalGapsFiled: 0,
      totalGapsProposed: 0,
      dryRun,
      callsiteCheckUnavailableCount,
    });
    throw new Error(
      "adoption_sweeper: callsite check unavailable (positive control failed) — " +
        "see adoption_sweeper.callsite_check_unavailable logs"
    );
  }

  // Step 1: List DONE tasks updated within the lookback window.
  const sinceMs = (deps?.nowMs ?? Date.now()) - lookbackDays * 24 * 60 * 60 * 1000;
  const sinceIso = new Date(sinceMs).toISOString();

  let tasks;
  try {
    tasks = await taskService.listTasks({ status: "DONE", updatedSince: new Date(sinceMs) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error("adoption_sweeper.list_error", {
      event: "adoption_sweeper.list_error",
      error: message,
    });
    // A failed run, not a finished one, under plain `ops start` too. The local daemon
    // runs it again early when the database was the reason.
    throw err;
  }

  // Post-filter by recency.
  const recentTasks = tasks.filter((t) => {
    // Use updatedAt if available, otherwise include (conservative over-include).
    const ts = (t as Record<string, unknown>)["updatedAt"];
    if (!(ts instanceof Date) && typeof ts !== "string") return true;
    const parsed = ts instanceof Date ? ts.getTime() : Date.parse(ts);
    if (Number.isNaN(parsed)) return true;
    return parsed >= sinceMs;
  });

  log.info("adoption_sweeper.tasks_found", {
    event: "adoption_sweeper.tasks_found",
    count: recentTasks.length,
    sinceIso,
  });

  let specsRead = 0;
  let specsAbsent = 0;
  let specReadFailures = 0;
  let databaseReadFailed = false;
  let tasksWithSignals = 0;
  let totalGapsFiled = 0;
  let totalGapsProposed = 0;
  let followUpLookupUnavailableCount = 0;
  const lookupUnavailableEvent = "adoption_sweeper.follow_up_lookup_unavailable";
  const errors: string[] = [];

  // Resolve all candidate titles together after checking the sources. A failed
  // lookup leaves the whole tick unverified, even across concurrency batches.
  type Candidate = {
    taskId: string;
    signal: ReturnType<typeof extractAdoptionSignals>[number];
    targetTitle: string;
  };
  const candidates: Candidate[] = [];

  // Bound resident spec bodies separately from concurrent source searches.
  const SPEC_BATCH = 100;
  const CONCURRENCY = 3;
  const parents: string[] = [];
  for (const task of recentTasks) {
    const id = task.id ?? (task as Record<string, unknown>)["taskId"];
    if (typeof id === "string" && id) parents.push(id);
    else specReadFailures++;
  }
  for (let i = 0; i < parents.length; i += SPEC_BATCH) {
    const ids = parents.slice(i, i + SPEC_BATCH);
    let texts: Record<string, string>;
    try {
      if (!taskService.getTaskSpecTexts) throw new Error("Bulk spec read unavailable");
      texts = await taskService.getTaskSpecTexts(ids);
    } catch (error) {
      // A failed batch says nothing about whether any member has a spec.
      specReadFailures += ids.length;
      databaseReadFailed ||= databaseWasTheReason(error);
      continue;
    }
    for (let offset = 0; offset < ids.length; offset += CONCURRENCY) {
      const chunk = ids.slice(offset, offset + CONCURRENCY);
      await Promise.all(
        chunk.map(async (taskId) => {
          try {
            const specText = texts[taskId] ?? "";
            if (!specText.trim()) {
              specsAbsent++;
              return;
            }
            specsRead++;

            // Extract adoption signals.
            const signals = extractAdoptionSignals(specText);
            if (signals.length === 0) return;
            tasksWithSignals++;

            for (const signal of signals) {
              try {
                // Count production callsites via whichever checker this tick
                // resolved (local git grep or the mt#3351 GitHub-API tarball
                // snapshot). Either way, checkCallsites/checkCallsitesInSnapshot
                // distinguish found / zero / unavailable (mt#3328) — a check
                // that could not run is hard-skipped, never treated as "zero
                // callsites."
                const pattern = buildGrepPattern(signal);
                const checkResult = await callsiteChecker(
                  pattern,
                  signal.kind === "function" || signal.kind === "class" ? signal.kind : undefined
                );

                if (checkResult.status === "unavailable") {
                  callsiteCheckUnavailableCount++;
                  const unavailableEvent = classifyCallsiteCheckUnavailable(
                    "per_task_signal",
                    checkResult,
                    { taskId, signalKind: signal.kind, signalName: signal.name }
                  );
                  emitEvent("error", unavailableEvent.event, unavailableEvent);
                  continue; // Hard-skip: never file a task on an unavailable check.
                }

                if (checkResult.status === "found") continue; // Already adopted.

                candidates.push({
                  taskId,
                  signal,
                  targetTitle: `${taskId} adoption: ${signal.name}`,
                });
              } catch (signalErr) {
                const msg = signalErr instanceof Error ? signalErr.message : String(signalErr);
                errors.push(`Error processing signal ${signal.name} for ${taskId}: ${msg}`);
              }
            }

            log.info("adoption_sweeper.task_checked", {
              event: "adoption_sweeper.task_checked",
              taskId,
              signalsFound: signals.length,
            });
          } catch (taskErr) {
            const msg = taskErr instanceof Error ? taskErr.message : String(taskErr);
            errors.push(`Error checking task ${taskId}: ${msg}`);
          }
        })
      );
    }
  }

  if (candidates.length) {
    const exactTitles = [...new Set(candidates.map((c) => c.targetTitle.toLowerCase()))];
    const titles = new Map<string, string | null>();
    try {
      for (const { title, id } of await taskService.listTasks({ exactTitles })) {
        if (typeof title === "string") titles.set(title.toLowerCase(), id);
      }
    } catch {
      for (const { taskId, signal } of candidates) {
        followUpLookupUnavailableCount++;
        emitEvent("error", lookupUnavailableEvent, {
          event: lookupUnavailableEvent,
          taskId,
          signalKind: signal.kind,
          signalName: signal.name,
        });
      }
    }
    if (followUpLookupUnavailableCount === 0) {
      for (const { taskId, signal, targetTitle } of candidates) {
        try {
          const titleKey = targetTitle.toLowerCase();
          const existingId = titles.get(titleKey);
          if (existingId === null) continue;
          if (existingId) {
            log.info("adoption_sweeper.gap_already_tracked", {
              event: "adoption_sweeper.gap_already_tracked",
              taskId,
              signalName: signal.name,
              existingFollowUpId: existingId,
            });
            continue;
          }

          // File a new adoption follow-up task — or, in dry-run mode
          // (the default; mt#3328), only log the proposed filing.
          const followUpSpec = buildAdoptionFollowUpSpec(taskId, signal);

          if (dryRun) {
            totalGapsProposed++;
            const proposedEvent = classifyDryRunProposedFiling(taskId, signal, targetTitle);
            emitEvent("info", proposedEvent.event, proposedEvent);
            continue;
          }

          // Reserve before awaiting the write. A lost reply may hide a committed
          // task, so keep its reservation until the next tick can check again.
          titles.set(titleKey, null);
          try {
            const newTask = await taskService.createTaskFromTitleAndSpec(
              targetTitle,
              followUpSpec,
              // mt#5136: an ops loop filing a follow-up is an automated channel.
              { status: "TODO", origin: "automated" }
            );
            titles.set(titleKey, newTask.id);
            totalGapsFiled++;
            log.info("adoption_sweeper.gap_filed", {
              event: "adoption_sweeper.gap_filed",
              parentTaskId: taskId,
              signalKind: signal.kind,
              signalName: signal.name,
              followUpTaskId: newTask.id,
            });
          } catch (createErr) {
            const msg = createErr instanceof Error ? createErr.message : String(createErr);
            errors.push(`Failed to create adoption task for ${taskId}/${signal.name}: ${msg}`);
          }
        } catch (signalErr) {
          const msg = signalErr instanceof Error ? signalErr.message : String(signalErr);
          errors.push(`Error processing signal ${signal.name} for ${taskId}: ${msg}`);
        }
      }
    }
  }

  // Distinct event when degraded (mt#3328 review R2): the sweep did finish
  // processing every task this tick, but a check-unavailable outcome means
  // the tick is about to throw (see below) so the ops loop registry records
  // an error, not a clean tick. Logging this as plain "run_completed" would
  // read as a clean run to anything grepping/dashboarding the logs, right
  // before that same tick surfaces as a loop error.
  const coverage = { tasksFound: recentTasks.length, specsRead, specsAbsent, specReadFailures };
  if (specReadFailures > 0) {
    const event = "adoption_sweeper.spec_read_failed";
    emitEvent("error", event, { event, ...coverage });
  }
  const runCompletedEvent =
    specReadFailures > 0 || callsiteCheckUnavailableCount > 0 || followUpLookupUnavailableCount > 0
      ? "adoption_sweeper.run_completed_degraded"
      : "adoption_sweeper.run_completed";
  log.info(runCompletedEvent, {
    event: runCompletedEvent,
    startedAt,
    ...coverage,
    tasksChecked: specsRead + specsAbsent,
    tasksWithSignals,
    totalGapsFiled,
    totalGapsProposed,
    dryRun,
    errorCount: errors.length + specReadFailures,
    callsiteCheckUnavailableCount,
    followUpLookupUnavailableCount,
  });

  if (errors.length > 0) {
    log.warn("adoption_sweeper.run_errors", {
      event: "adoption_sweeper.run_errors",
      errors,
    });
  }

  // A degraded run (any check-unavailable outcome, including the positive
  // control) must surface as a loop error via the ops loop registry
  // (OpsLoopSlot.errorCount/lastErrorAt), not a clean tick (mt#3328).
  const failures: string[] = [];
  if (specReadFailures > 0) {
    failures.push(
      `spec read failed for ${specReadFailures} task${specReadFailures === 1 ? "" : "s"}`
    );
  }
  if (followUpLookupUnavailableCount > 0) {
    failures.push(
      `follow-up lookup unavailable for ${followUpLookupUnavailableCount} signal(s) this run — ` +
        `see ${lookupUnavailableEvent} logs`
    );
  }
  if (callsiteCheckUnavailableCount > 0) {
    failures.push(
      `callsite check unavailable for ${callsiteCheckUnavailableCount} signal(s) this run — ` +
        "see adoption_sweeper.callsite_check_unavailable logs"
    );
  }
  if (failures.length > 0) {
    const message = `adoption_sweeper: ${failures.join(". ")}`;
    if (databaseReadFailed) throw new PersistenceUnavailableError(message);
    throw new Error(message);
  }
}

/**
 * Build the spec body for an adoption follow-up task.
 * Mirrors `buildFollowUpSpec` in services/reviewer/src/adoption-sweeper.ts.
 */
function buildAdoptionFollowUpSpec(
  parentTaskId: string,
  signal: { kind: string; name: string; sourceLine: number }
): string {
  return [
    `## Summary`,
    ``,
    `Adoption gap detected by post-merge adoption sweeper (mt#1630).`,
    ``,
    `Parent task **${parentTaskId}** introduced a \`${signal.kind}\` artifact named \`${signal.name}\``,
    `(spec line ${signal.sourceLine}), but no production callsites were found in the codebase.`,
    ``,
    `## What to do`,
    ``,
    `1. Confirm that \`${signal.name}\` is actually supposed to have production callers.`,
    `   (Some exports are library-only and adoption is external; those can be closed.)`,
    `2. If adoption is expected: find the callsites that should use \`${signal.name}\` and`,
    `   wire them in.`,
    `3. If the signal was extracted in error (spec prose, not a real export): close this task`,
    `   with a note explaining why.`,
    ``,
    `## Signal details`,
    ``,
    `- **Kind**: \`${signal.kind}\``,
    `- **Name**: \`${signal.name}\``,
    `- **Spec source line**: ${signal.sourceLine}`,
    `- **Parent task**: ${parentTaskId}`,
    `- **Detected by**: mt#1630 adoption sweeper (ops service, mt#2101)`,
    ``,
    `## Cross-references`,
    ``,
    `- Parent task: ${parentTaskId}`,
    `- Sweeper task: mt#1630`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// The loop table
// ---------------------------------------------------------------------------

/** One background loop: its name, its env-var prefix, its cadence and its work. */
export interface OpsLoopDefinition {
  /** Used in logs and the health body. */
  name: string;
  /** `<envPrefix>_ENABLED` and `<envPrefix>_INTERVAL_MS` configure the loop. */
  envPrefix: string;
  /** Cadence when `<envPrefix>_INTERVAL_MS` is unset. */
  defaultIntervalMs: number;
  /** The env var that moves this loop from logging its plan to writing, or null. */
  executeFlag: string | null;
  /** False for a loop whose tick can only write: it runs only when live. */
  hasDryRun?: boolean;
  /** `context.execute` says whether to write. Without a context, only plan. */
  tick: (container: AppContainerInterface, context?: LoopTickContext) => Promise<void>;
}

/**
 * Every minsky-ops loop. Plain `ops start` below reads this table, and so does
 * the host in `./loop-host.ts`, which is how the loops run on a developer
 * machine: in `ops start --local-daemon` (`./local-daemon.ts`). A loop added
 * here runs in both.
 */
export const OPS_LOOP_DEFINITIONS: readonly OpsLoopDefinition[] = [
  // Adoption sweeper: dry-run unless set to live (mt#3328).
  {
    name: "adoption-sweeper",
    envPrefix: "ADOPTION_SWEEPER",
    defaultIntervalMs: 86_400_000, // 24 hours
    executeFlag: "ADOPTION_SWEEPER_EXECUTE",
    tick: (container, context) =>
      adoptionSweeperTick(container, { executeOverride: context?.execute === true }),
  },
  // EngProd toil miner (mt#3330): mines recurring tool-call subsequences
  // from the projection table and files evidence-backed BLOCKED proposal
  // tasks via a deterministic-then-LLM curation gate. Enabling it is an
  // explicit operator step.
  {
    name: "toil-miner",
    envPrefix: "TOIL_MINER",
    defaultIntervalMs: 432_000_000, // 5 days
    // An enabled tick files its proposals, so it runs only when live.
    executeFlag: "TOIL_MINER_EXECUTE",
    hasDryRun: false,
    tick: toilMinerOpsTick,
  },
  // Remainder disposition (mt#5131, RFC 3ae937f0 Phase 1): parks open tasks
  // untouched 90+ days that no live standing pointing matches, and reopens
  // parked tasks a pointing now matches. SHADOW by default
  // (REMAINDER_EXPIRY_EXECUTE unset logs the plan and writes nothing);
  // enablement and the first execute are mt#5138's operator steps.
  {
    name: "remainder-expiry",
    envPrefix: "REMAINDER_EXPIRY",
    defaultIntervalMs: 86_400_000, // 24 hours
    executeFlag: "REMAINDER_EXPIRY_EXECUTE",
    tick: (container, context) =>
      remainderExpiryOpsTick(container, { executeOverride: context?.execute === true }),
  },
  // Package-lifecycle sweep (mt#5132, mt#5122 SC1/SC2/SC4): closes a work
  // package whose every member is terminal and releases a claim whose holder
  // has shown no presence for 24h. SHADOW by default
  // (PACKAGE_LIFECYCLE_EXECUTE unset logs the plan and writes nothing);
  // flipping it to execute is mt#5139's operator step.
  {
    name: "package-lifecycle",
    envPrefix: "PACKAGE_LIFECYCLE",
    defaultIntervalMs: 900_000, // 15 minutes
    executeFlag: "PACKAGE_LIFECYCLE_EXECUTE",
    tick: (container, context) =>
      packageLifecycleOpsTick(container, { executeOverride: context?.execute === true }),
  },
  tableWritesLoop(null),
  transcriptCheckLoop(null),
];

function transcriptCheckLoop(
  stateFile: string | null,
  run: typeof transcriptCheckOpsTick = transcriptCheckOpsTick
): OpsLoopDefinition {
  return {
    name: "transcript-check",
    envPrefix: "TRANSCRIPT_CHECK",
    defaultIntervalMs: 86_400_000, // 24 hours
    executeFlag: "TRANSCRIPT_CHECK_EXECUTE",
    tick: (container, context) => run(container, context?.execute === true, stateFile),
  };
}

/**
 * Table writes (mt#5950): names tables whose rows are written again and again. Reads
 * only; live, it files one task for what it finds. Its last reading lies beside
 * `stateFile` (mt#6136).
 */
function tableWritesLoop(
  stateFile: string | null,
  run: typeof tableWritesOpsTick = tableWritesOpsTick
): OpsLoopDefinition {
  return {
    name: "table-writes",
    envPrefix: "TABLE_WRITES",
    defaultIntervalMs: 86_400_000, // 24 hours
    executeFlag: "TABLE_WRITES_EXECUTE",
    tick: (container, context) => run(container, context?.execute === true, stateFile),
  };
}

/** The table above for a daemon that keeps its record in `stateFile`. */
export function opsLoopDefinitions(
  stateFile: string | null,
  tableWrites: typeof tableWritesOpsTick = tableWritesOpsTick,
  transcriptCheck: typeof transcriptCheckOpsTick = transcriptCheckOpsTick
): OpsLoopDefinition[] {
  return OPS_LOOP_DEFINITIONS.map((loop) => {
    if (loop.name === "table-writes") return tableWritesLoop(stateFile, tableWrites);
    if (loop.name === "transcript-check") return transcriptCheckLoop(stateFile, transcriptCheck);
    return loop;
  });
}

// ---------------------------------------------------------------------------
// HTTP health server
// ---------------------------------------------------------------------------

/**
 * Start a minimal Bun HTTP server serving GET /health.
 *
 * Returns an object with a `stop()` method for clean shutdown.
 */
function startHealthServer(
  port: number,
  host: string,
  loops: OpsLoopSlot[],
  local: OpsLocalSettings
) {
  const server = Bun.serve({
    port,
    hostname: host,
    fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/health") {
        const body = {
          service: "minsky-ops",
          status: "ok",
          timestamp: new Date().toISOString(),
          localSettings: { file: local.file, problems: local.problems },
          loops: loops.map((s) => ({
            name: s.meta.name,
            enabled: s.meta.enabled,
            mode: s.meta.mode,
            source: s.meta.source,
            sourceDetail: s.meta.sourceDetail,
            // scheduled reflects whether the setInterval handle is active.
            // When enabled=true but scheduled=false, the interval was stopped
            // (e.g., during shutdown drain). Exposes actual scheduling state
            // rather than just the configured enabled flag.
            scheduled: s.cancel !== null,
            isRunning: s.isRunning,
            intervalMs: s.meta.intervalMs,
            lastRunAt: s.meta.lastRunAt,
            lastErrorAt: s.meta.lastErrorAt,
            errorCount: s.meta.errorCount,
          })),
        };
        return new Response(JSON.stringify(body, null, 2), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  log.info("ops_server.listening", {
    event: "ops_server.listening",
    port: server.port,
    host,
  });

  return { stop: () => server.stop() };
}

/** Start hosted loops and return the single shutdown handler shared by both signals. */
export function startHostedOps(options: {
  container: AppContainerInterface;
  definitions: readonly OpsLoopDefinition[];
  schedule: ScheduleLoop;
  serve: (loops: OpsLoopSlot[]) => { stop: () => void | Promise<void> };
  timeoutMs: number;
  exit: (code: number) => void;
  clock?: OpsShutdownClock;
  localSettings?: OpsLocalSettings;
}): (reason: string) => Promise<void> {
  const work = new OpsWork();
  const local = options.localSettings ?? NO_LOCAL_SETTINGS;
  const loops = options.definitions.map((definition) =>
    registerLoop(options.container, definition, options.schedule, work, local)
  );
  const server = options.serve(loops);
  return createOpsShutdown({
    scope: "ops_service",
    timeoutMs: options.timeoutMs,
    clock: options.clock,
    stopScheduling() {
      const cancellations = loops.map((slot) => slot.cancel);
      for (const slot of loops) slot.cancel = null;
      cancelOpsLoops(cancellations);
    },
    work,
    stopServer: () => server.stop(),
    close: () => options.container.close(),
    exit: options.exit,
  });
}

/** Add the names that reach no job to the read's problems, and log each one. */
function reportLocalSettings(
  read: OpsLocalSettings,
  jobs: readonly { name: string; fixedSchedule?: boolean }[]
): OpsLocalSettings {
  const problems = [...read.problems, ...unusedLocalSettingProblems(read, jobs)];
  for (const message of problems) {
    log.warn("ops_jobs.local_setting_problem", {
      event: "ops_jobs.local_setting_problem",
      message,
    });
  }
  return { ...read, problems };
}

// ---------------------------------------------------------------------------
// Command factory
// ---------------------------------------------------------------------------

/**
 * Create the `ops start` command.
 *
 * Accepts an optional pre-built container (for testing). When no container
 * is provided, boots one via `createDomainContainer()`.
 */
export function createOpsStartCommand(externalContainer?: AppContainerInterface): Command {
  const startCommand = new Command("start");
  startCommand.description(
    "Start the ops service — boots the domain container and runs background loops"
  );
  startCommand
    .option(
      "--port <port>",
      `HTTP port for the health endpoint (default: ${DEFAULT_OPS_PORT})`,
      DEFAULT_OPS_PORT.toString()
    )
    .option("--host <host>", `HTTP host (default: ${DEFAULT_OPS_HOST})`, DEFAULT_OPS_HOST)
    .option(
      "--local-daemon",
      "Run as the developer-machine ops daemon the tray supervises: loops run when due by the " +
        `state file, health on 127.0.0.1:${OPS_LOCAL_DAEMON_PORT} unless --port is given, and a ` +
        "restart onto new code while no tick is running"
    )
    .option(
      "--state-file <path>",
      "With --local-daemon: keep the loops' record in this file instead of the machine's own. " +
        "Required with a --port other than the daemon's, so a hand-run daemon shares no record " +
        "with the supervised one. For inactive handoff only, compute OPS_REQUIRED_STATE_SHA256 " +
        "from the exact bytes on every launch. Import only settled loops.json into a fresh " +
        "directory. Preserve loops.json.handoff on restart, never copy it on transfer. " +
        "See src/commands/ops/README.md."
    )
    .action(async (options) => {
      const timeoutMs = resolveOpsDrainTimeoutMs();

      // Parse and validate port.
      const port = parseInt(options.port, 10);
      if (isNaN(port) || port < 0 || port > 65535) {
        log.cliError(`Invalid port: ${options.port}. Must be a number between 0 and 65535`);
        process.exit(1);
      }

      let daemonSettings: OpsDaemonSettings | null = null;
      if (options.localDaemon) {
        try {
          // `--port` has a default, so only a port typed on the command line
          // overrides the daemon's own.
          daemonSettings = resolveOpsDaemonSettings({
            portFromCli: startCommand.getOptionValueSource("port") === "cli" ? port : null,
            stateFile: options.stateFile,
          });
        } catch (err) {
          log.cliError(getLoggableErrorSummary(err));
          process.exit(1);
        }
      }

      // Read once, here: a change takes effect at the next start.
      const read = readOpsLocalSettings();
      // A local `live` is for the daemon the tray supervises and no other.
      const localLiveAllowed =
        daemonSettings?.port === OPS_LOCAL_DAEMON_PORT && daemonSettings.statePath === null;
      validateRequiredOpsLoops(
        process.env,
        Boolean(daemonSettings?.statePath?.trim()),
        OPS_LOOP_DEFINITIONS,
        read,
        localLiveAllowed
      );
      if (options.localDaemon) enableOpsDaemonLogs();
      // Boot the domain container.
      let container = externalContainer;
      if (!container) {
        const { createDomainContainer } = await import("@minsky/domain/composition/domain");
        container = await createDomainContainer();
      }

      log.info("ops_service.initializing", {
        event: "ops_service.initializing",
        message: "Initializing domain container...",
      });

      await container.initialize();

      // Capture the fully-initialized container in a const so the shutdown
      // closure has a definitely-non-null reference without non-null assertions.
      const initializedContainer: AppContainerInterface = container;

      log.info("ops_service.initialized", {
        event: "ops_service.initialized",
        message: "Domain container initialized.",
      });

      if (daemonSettings) {
        let daemon: ReturnType<typeof startOpsLocalDaemon>;
        try {
          const { conductorLoops } = await import("./conductor");
          const definitions = [
            ...opsLoopDefinitions(daemonSettings.statePath),
            ...conductorLoops(daemonSettings),
          ];
          daemon = startOpsLocalDaemon({
            definitions,
            localSettings: reportLocalSettings(read, definitions),
            localLiveAllowed,
            container: initializedContainer,
            port: daemonSettings.port,
            stateStore:
              daemonSettings.statePath === null
                ? undefined
                : createFileOpsLoopStateStore(daemonSettings.statePath),
          });
        } catch (err) {
          // The port is taken, most likely by another ops daemon. No loop was
          // scheduled: the port is bound before the host is created.
          log.error("ops_daemon.start_failed", {
            event: "ops_daemon.start_failed",
            port: daemonSettings.port,
            error: getLoggableErrorSummary(err),
          });
          await initializedContainer.close();
          process.exit(1);
        }
        process.on("SIGTERM", () => void daemon.shutdown("SIGTERM"));
        process.on("SIGINT", () => void daemon.shutdown("SIGINT"));
        // Held open for the reason given at the end of this action.
        await new Promise(() => {});
      }

      let hostedLoops: OpsLoopSlot[] = [];
      const local = reportLocalSettings(read, OPS_LOOP_DEFINITIONS);
      const shutdown = startHostedOps({
        container: initializedContainer,
        definitions: OPS_LOOP_DEFINITIONS,
        localSettings: local,
        schedule: scheduleInterval,
        timeoutMs,
        exit: (code) => process.exit(code),
        serve(loops) {
          hostedLoops = loops;
          return startHealthServer(port, options.host, loops, local);
        },
      });

      process.on("SIGTERM", () => void shutdown("SIGTERM"));
      process.on("SIGINT", () => void shutdown("SIGINT"));

      // A supervisor may send SIGTERM as soon as it reads this event.
      log.info("ops_service.started", {
        event: "ops_service.started",
        port: port === 0 ? "(random)" : port,
        host: options.host,
        loopCount: hostedLoops.length,
        enabledLoops: hostedLoops.filter((l) => l.meta.enabled).map((l) => l.meta.name),
      });

      // Hold the action open forever: cli.ts main() calls exit(0) as soon as
      // parseAsync() resolves, so a returning action tears the server down
      // immediately after boot (observed in production as a silent exit-0
      // ~1.5s after "Starting Container", mt#2132). The shutdown handler
      // above owns process exit. Same pattern as `mcp start`
      // (src/commands/mcp/start-command.ts).
      await new Promise(() => {});
    });

  return startCommand;
}

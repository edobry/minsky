/**
 * MCP Server Staleness Detector
 *
 * Detects when the MCP server's loaded code is stale relative to the workspace.
 * Records git HEAD at startup, periodically checks if it moved and whether a file the server
 * loads changed (`packages/domain/src/deployment/restart-rule.ts` decides which those are).
 * Returns a warning message to append to tool responses when stale.
 */

import { execSync } from "child_process";
import { log } from "@minsky/shared/logger";
import type { RestartWait } from "@minsky/domain/deployment/reported-runtime";
import { filesThatRestartInSlices } from "@minsky/domain/deployment/restart-rule";
import { StaleDecision, type StaleFilesFn } from "@minsky/domain/deployment/stale-decision";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";

/** How often to re-check git HEAD (milliseconds) */
const CHECK_INTERVAL_MS = 60_000; // 60 seconds

type ExecFn = (
  cmd: string,
  opts: { cwd: string; timeout: number; stdio: unknown; maxBuffer?: number }
) => Buffer | string;

/** Room for the names of every file in the repository, should a diff ever list them all. */
const DIFF_MAX_BYTES = 32 * 1024 * 1024;

/** The changed files the server loads, worked out beside the tool calls. */
const staleFilesOfTheServer: StaleFilesFn = (changedFiles, workspacePath) =>
  filesThatRestartInSlices("minsky-mcp", changedFiles, workspacePath);

/**
 * Told of each HEAD the detector sees the checkout on, once per HEAD in a row, with the files
 * that differ from the HEAD it saw before (`null`: git could not say). It is told whether or not
 * the move restarts the server, and also while a restart is already waiting.
 */
export type HeadMoveFn = (head: string, changedFiles: string[] | null) => void;

export class StalenessDetector {
  private startupHead: string | null = null;
  private workspacePath: string;
  private isStale = false;
  private staleMessage: string | null = null;
  private lastCheckTime = 0;
  private lastAskedAtMs: number | null = null;
  private exec: ExecFn;
  /** A HEAD whose changes were found not to touch the server. */
  private unaffectedHead: string | null = null;
  private readonly decision: StaleDecision;
  /** The HEAD `onHeadMove` was last told about; the startup HEAD before any move. */
  private lastSeenHead: string | null = null;

  constructor(
    workspacePath: string,
    exec?: ExecFn,
    staleFiles: StaleFilesFn = staleFilesOfTheServer,
    private readonly onHeadMove?: HeadMoveFn
  ) {
    this.decision = new StaleDecision(staleFiles, (err) =>
      log.warn("StalenessDetector: could not tell which files the server loads, so it is stale", {
        error: getLoggableErrorSummary(err),
      })
    );
    this.workspacePath = workspacePath;
    this.exec = exec ?? ((cmd, opts) => execSync(cmd, opts as Parameters<typeof execSync>[1]));
    this.startupHead = this.getGitHead();
    this.lastSeenHead = this.startupHead;
    if (this.startupHead) {
      log.debug(`StalenessDetector: startup HEAD is ${this.startupHead.slice(0, 8)}`);
    }
  }

  /**
   * Get current git HEAD, or null if not a git repo / git not available
   */
  private getGitHead(): string | null {
    try {
      return this.exec("git rev-parse HEAD", {
        cwd: this.workspacePath,
        timeout: 5000,
        stdio: ["pipe", "pipe", "pipe"],
      })
        .toString()
        .trim();
    } catch {
      return null;
    }
  }

  /**
   * Every file that differs between `fromHead` (the startup HEAD unless given) and `currentHead`,
   * or null when git could not say. Rename detection is off, so a moved file is also listed under
   * the path it had; `-z`, because git quotes a path with non-ASCII characters otherwise.
   */
  private changedFiles(
    currentHead: string,
    fromHead: string | null = this.startupHead
  ): string[] | null {
    try {
      return this.exec(`git diff --name-only --no-renames -z ${fromHead} ${currentHead} --`, {
        cwd: this.workspacePath,
        timeout: 5000,
        stdio: ["pipe", "pipe", "pipe"],
        maxBuffer: DIFF_MAX_BYTES,
      })
        .toString()
        .split("\0")
        .filter((path) => path !== "");
    } catch {
      // intentional-swallow: null is the documented answer; the next check asks git again.
      return null;
    }
  }

  /** Tells the listener of a HEAD it was not told of last. Its failure is logged, not thrown. */
  private tellOfHeadMove(currentHead: string): void {
    if (!this.onHeadMove || currentHead === this.lastSeenHead) return;
    const changedFiles = this.changedFiles(currentHead, this.lastSeenHead);
    this.lastSeenHead = currentHead;
    try {
      this.onHeadMove(currentHead, changedFiles);
    } catch (err) {
      log.warn("StalenessDetector: the listener for a moved HEAD failed", {
        error: getLoggableErrorSummary(err),
      });
    }
  }

  private markStale(currentHead: string): void {
    const from = (this.startupHead ?? "").slice(0, 8);
    const to = currentHead.slice(0, 8);
    // The `loaded from commit X … now at Y` shape is parsed by `triggerStaleSignal` in server.ts;
    // keep both anchors intact.
    this.isStale = true;
    this.staleMessage =
      `\n\n⚠️ The Minsky MCP server was loaded from commit ${from} ` +
      `but the workspace is now at ${to}. Source files have changed. ` +
      `Run: /mcp then reconnect minsky`;
    log.info(`StalenessDetector: server is stale (${from} → ${to})`);
  }

  /** Resolves once no decision is being made. */
  async settled(): Promise<void> {
    await this.decision.settled();
  }

  /**
   * Whether the server has been detected as stale (cached result).
   * Distinct from `getStaleWarning()` which does a fresh check on first call.
   */
  isCurrentlyStale(): boolean {
    return this.isStale;
  }

  /**
   * What `/health` says about the wait for a restart (mt#5830): nothing looks
   * for new code until a request does, so report when one last did.
   */
  restartWait(nowMs: number = Date.now()): RestartWait | undefined {
    // The move was already detected. Only a real hold can still explain a delayed exit.
    if (this.isStale) return undefined;
    return {
      waitsFor: "request",
      checkIntervalSeconds: CHECK_INTERVAL_MS / 1000,
      secondsSinceCheck:
        this.lastAskedAtMs === null ? null : Math.max(0, nowMs - this.lastAskedAtMs) / 1000,
    };
  }

  /**
   * Check for staleness (debounced). Call on each tool invocation.
   * Returns a warning string if stale, or null if current or not decided yet.
   *
   * Which files the server loads takes a moment to work out, longer than a tool call may wait. If
   * the server turns out to be stale only after this has returned null, `onStale` is called. The
   * restart must not wait for another tool call, which on a quiet machine may not come.
   */
  getStaleWarning(nowMs: number = Date.now(), onStale?: () => void): string | null {
    // Before every early return, so a detector that cannot detect still counts
    // as asked and its missing restart shows.
    this.lastAskedAtMs = nowMs;

    // Already detected as stale — return cached message. The checkout can still move while the
    // restart waits for running calls, so a listener is told of such a move at the usual pace.
    if (this.isStale) {
      if (this.onHeadMove && nowMs - this.lastCheckTime >= CHECK_INTERVAL_MS) {
        this.lastCheckTime = nowMs;
        const head = this.getGitHead();
        if (head) this.tellOfHeadMove(head);
      }
      return this.staleMessage;
    }

    // No startup HEAD — can't detect staleness
    if (!this.startupHead) {
      return null;
    }

    // Debounce: only check every CHECK_INTERVAL_MS
    if (nowMs - this.lastCheckTime < CHECK_INTERVAL_MS) {
      return null;
    }
    this.lastCheckTime = nowMs;

    // A decision about an earlier move is still being made; the next check looks at this one.
    if (this.decision.isRunning()) return null;

    // Check current HEAD
    const currentHead = this.getGitHead();
    // Before the question whether the move restarts the server: a move that changes only rules
    // restarts nothing and is still one to tell of.
    if (currentHead) this.tellOfHeadMove(currentHead);
    if (!currentHead || currentHead === this.startupHead || currentHead === this.unaffectedHead) {
      return null;
    }

    const changedFiles = this.changedFiles(currentHead);
    if (changedFiles === null || changedFiles.length === 0) return null;
    let returned = false;
    this.decision.decide(changedFiles, this.workspacePath, (relevant) => {
      if (relevant.length === 0) {
        this.unaffectedHead = currentHead;
        return;
      }
      this.markStale(currentHead);
      if (returned) onStale?.();
    });
    returned = true;
    return this.staleMessage;
  }
}

/**
 * The detector of this process's MCP server, for the `/health` body.
 * `MinskyMCPServer` sets it on construction.
 */
let processDetector: StalenessDetector | null = null;

export function setProcessStalenessDetector(detector: StalenessDetector | null): void {
  processDetector = detector;
  processHold = null;
}

/** Since when this process knows it must restart, and when it does so at the latest (mt#5927). */
export interface RestartHold {
  sinceMs: number;
  latestExitMs: number;
}

let processHold: RestartHold | null = null;

/** Called once the server has seen new code and is letting its running calls finish. */
export function setProcessRestartHold(hold: RestartHold): void {
  processHold = hold;
}

/** Undefined in a process that runs no MCP server, so the body omits the field. */
export function processRestartWait(nowMs: number = Date.now()): RestartWait | undefined {
  if (processHold !== null) {
    return {
      waitsFor: "running-work",
      waitedSeconds: Math.max(0, nowMs - processHold.sinceMs) / 1000,
      maxWaitSeconds: (processHold.latestExitMs - processHold.sinceMs) / 1000,
    };
  }
  return processDetector?.restartWait(nowMs);
}

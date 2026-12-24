/**
 * Compiles the checkout the local server runs from when its HEAD moved.
 *
 * The git hooks compile after a pull, a merge or a checkout. This step is the second net below
 * them: it covers a move on which no hook ran (a merge that stopped on a conflict and the commit
 * that finished it, a reset, hooks that are not installed) and a move whose hook compile failed.
 *
 * `StalenessDetector` tells it about each new HEAD it sees, with the files that differ from the
 * HEAD it saw before. The compile itself is the one call of the session operations
 * (`compileCheckout`): a separate process with a time limit, so the server goes on answering and
 * never compiles with code it loaded before the move.
 */

import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { log } from "@minsky/shared/logger";
import { getMinskyStateDirWithOverride } from "@minsky/shared/paths";
import {
  compileCheckout,
  compileWarning,
  compileWithoutThrowing,
  SESSION_COMPILE_LIMIT_MS,
  type CompileCheckout,
} from "@minsky/domain/compile/run-checkout-compile";
import { getLoggableErrorSummary } from "@minsky/domain/errors/index";
import { isCompileCheckInput } from "../hooks/compile-check-inputs";
import type { RunningCall } from "./restart-wait";
import { setProcessStalenessDetector, StalenessDetector } from "./staleness-detector";

/**
 * How long a restart waits for a compile that is running, at most.
 *
 * The compile is stopped by its own limit (`SESSION_COMPILE_LIMIT_MS`, 60 seconds). Around it
 * `compileCheckout` reads `git status` twice, each stopped after 10 seconds, and gives each of the
 * three processes 2 seconds to end once stopped: 86 seconds when all of them hang. Those smaller
 * limits are not exported, so the wait is twice the declared compile limit, which is above their
 * sum. A wait below the compile's own limit would let the restart cut a compile that was still
 * inside it.
 */
export const COMPILE_HOLD_LIMIT_MS = 2 * SESSION_COMPILE_LIMIT_MS;

/** The name under which a running compile is listed among the server's running work. */
export const COMPILE_HOLD_NAME = "compile-on-head-move";

/**
 * Whether a move of HEAD calls for a compile: a compile input changed, or git could not say which
 * files changed (`null`). The git hook decides the same way (`src/hooks/compile-after-move.ts`).
 */
export function moveNeedsCompile(changedFiles: readonly string[] | null): boolean {
  return changedFiles === null || changedFiles.some(isCompileCheckInput);
}

/**
 * Keeps the warning of a failed compile until a tool response has carried it. A compile that
 * fails on a move which also restarts the server ends just before that restart, so the process
 * that failed often answers no further call: the next one reads the warning from here.
 */
export interface CompileWarningStore {
  read: () => string | null;
  write: (warning: string | null) => void;
}

/** One file per checkout in Minsky's state directory. */
export function fileCompileWarningStore(
  root: string,
  dir: string = join(getMinskyStateDirWithOverride(), "compile-warnings")
): CompileWarningStore {
  const path = join(dir, `${createHash("sha1").update(root).digest("hex")}.txt`);
  return {
    read: () => (existsSync(path) ? readFileSync(path, "utf-8") : null),
    write: (warning) => {
      if (warning === null) {
        rmSync(path, { force: true });
        return;
      }
      mkdirSync(dir, { recursive: true });
      writeFileSync(path, warning);
    },
  };
}

/** The server's running work, as a restart waits for it (`restart-wait.ts`). */
type RunningWork = Map<number, RunningCall & { toolName: string }>;

let holds = 0;

/**
 * Lists a running compile among the server's running work, under a key no tool call has (theirs
 * count up from zero), with the longest time a restart waits for it.
 */
export function holdRestartIn(running: RunningWork, nowMs: () => number = Date.now) {
  return (): (() => void) => {
    const key = -++holds;
    running.set(key, {
      toolName: COMPILE_HOLD_NAME,
      startedAtMs: nowMs(),
      limitMs: COMPILE_HOLD_LIMIT_MS,
    });
    return () => void running.delete(key);
  };
}

/**
 * What the server sets up for the checkout it runs from: the detector that looks at HEAD, made the
 * one `/health` reports on, and the compile step that the detector tells of each move.
 */
export function watchHead(
  root: string,
  running: RunningWork
): [StalenessDetector, CompileOnHeadMove] {
  const step = new CompileOnHeadMove(root, { hold: holdRestartIn(running) });
  const detector = step.detector();
  setProcessStalenessDetector(detector);
  return [detector, step];
}

export interface CompileOnHeadMoveDeps {
  compile?: CompileCheckout;
  store?: CompileWarningStore;
  /**
   * Called as a compile starts; what it returns is called as that compile ends. The server lists
   * the compile among its running work with it, so that a restart waits.
   */
  hold?: () => () => void;
  logger?: Pick<typeof log, "debug" | "info" | "warn">;
}

export class CompileOnHeadMove {
  private readonly compile: CompileCheckout;
  private readonly store: CompileWarningStore;
  private readonly hold: () => () => void;
  private readonly logger: Pick<typeof log, "debug" | "info" | "warn">;
  private running: Promise<void> | null = null;
  /** A HEAD seen while a compile ran, to compile once that one has ended. */
  private queuedHead: string | null = null;
  private lastHead: string | null = null;
  private warning: string | null = null;

  constructor(
    private readonly root: string,
    deps: CompileOnHeadMoveDeps = {}
  ) {
    this.compile = deps.compile ?? compileCheckout;
    this.store = deps.store ?? fileCompileWarningStore(root);
    this.hold = deps.hold ?? (() => () => undefined);
    this.logger = deps.logger ?? log;
    this.warning = this.storedWarning();
  }

  /**
   * Called for each HEAD the server sees its checkout on, with the files that differ from the HEAD
   * before it (`null`: git could not say). Returns at once; the compile runs beside the caller.
   * The same HEAD twice in a row does nothing the second time, also after a failed compile: the
   * failure has its warning, and trying again on every look would not repair its cause.
   */
  headMoved(head: string, changedFiles: readonly string[] | null): void {
    if (head === this.lastHead) return;
    this.lastHead = head;
    if (!moveNeedsCompile(changedFiles)) return;
    if (this.running) {
      this.queuedHead = head;
      return;
    }
    this.start(head);
  }

  /** A detector for this checkout that tells this step of each HEAD it sees. */
  detector(): StalenessDetector {
    return new StalenessDetector(this.root, undefined, undefined, (head, changedFiles) =>
      this.headMoved(head, changedFiles)
    );
  }

  /** The warning of `takeWarning` as the blocks to add to a tool response: one, or none. */
  warningBlocks(): Array<{ type: "text"; text: string }> {
    const warning = this.takeWarning();
    return warning === null ? [] : [{ type: "text", text: warning }];
  }

  isRunning(): boolean {
    return this.running !== null;
  }

  /** Resolves once no compile is running or waiting to run. */
  async settled(): Promise<void> {
    while (this.running) await this.running;
  }

  /**
   * The warning of a failed compile that no tool response has carried yet, or null. Taking it
   * hands it over: the next call gets null.
   */
  takeWarning(): string | null {
    const warning = this.warning;
    if (warning === null) return null;
    this.warning = null;
    this.storeWarning(null);
    return warning;
  }

  private start(head: string): void {
    const release = this.hold();
    this.running = this.run(head).finally(() => {
      release();
      this.running = null;
      const next = this.queuedHead;
      this.queuedHead = null;
      if (next !== null) this.start(next);
    });
  }

  private async run(head: string): Promise<void> {
    const at = head.slice(0, 8);
    const outcome = await compileWithoutThrowing(this.root, this.compile);
    if (outcome.status === "skipped") {
      this.logger.debug(`Compile on a moved HEAD (${at}) skipped: ${outcome.reason ?? ""}`);
      return;
    }
    if (outcome.status === "failed") {
      this.warning =
        `⚠️ The checkout this Minsky server runs from (${this.root}) moved to commit ${at}. ` +
        `${outcome.warning ?? compileWarning("")}`;
      this.storeWarning(this.warning);
      this.logger.warn(this.warning, { root: this.root, head });
      return;
    }
    // The outputs are current again, so an earlier failure has nothing left to warn about.
    this.warning = null;
    this.storeWarning(null);
    this.logger.info(`Compiled the checkout after HEAD moved to ${at}`, {
      root: this.root,
      changedFiles: outcome.changedFiles,
      changedFilesUnknown: outcome.changedFilesUnknown,
    });
  }

  private storedWarning(): string | null {
    try {
      return this.store.read();
    } catch (error) {
      this.logger.warn("Could not read the stored compile warning", {
        error: getLoggableErrorSummary(error),
      });
      return null;
    }
  }

  private storeWarning(warning: string | null): void {
    try {
      this.store.write(warning);
    } catch (error) {
      // The warning is still in the log and in this process; only the next process misses it.
      this.logger.warn("Could not store the compile warning", {
        error: getLoggableErrorSummary(error),
      });
    }
  }
}

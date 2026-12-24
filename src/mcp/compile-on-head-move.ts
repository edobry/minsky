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
import { waitForRunningCalls, type RunningCall } from "./restart-wait";
import {
  setProcessRestartHold,
  setProcessStalenessDetector,
  StalenessDetector,
} from "./staleness-detector";

/**
 * How long the step waits after a compile that failed, or that left a source out, before it
 * tries once more.
 *
 * A pull runs git's post-merge hook, which installs and compiles in the same checkout, and the
 * server's look can fall into that. A compile that overlaps it can fail without anything being
 * wrong: the packages are half installed, or both compiles remove the same output. The pull that
 * runs after a merge stops git, and that hook with it, after 17 seconds (`TIME_LIMIT_MS` in
 * `.minsky/hooks/post-merge-pull.ts`), so after this pause that hook has ended.
 */
export const COMPILE_RETRY_PAUSE_MS = 17_000;

/**
 * The longest one attempt takes. The compile is stopped by its own limit
 * (`SESSION_COMPILE_LIMIT_MS`, 60 seconds). Around it `compileCheckout` reads `git status` twice,
 * each stopped after 10 seconds, and gives each of the three processes 2 seconds to end once
 * stopped: 86 seconds when all of them hang. Those smaller limits are not exported, so this is
 * twice the declared compile limit, which is above their sum.
 */
const COMPILE_ATTEMPT_LIMIT_MS = 2 * SESSION_COMPILE_LIMIT_MS;

/**
 * How long a restart waits for a compile that is running, at most: two attempts and the pause
 * between them. A wait below that would let the restart cut a compile that was still inside its
 * own limits. Only the restart waits this long. No tool call's own limit is shortened by it: see
 * `thenWaitForRunningCalls`.
 */
export const COMPILE_HOLD_LIMIT_MS = 2 * COMPILE_ATTEMPT_LIMIT_MS + COMPILE_RETRY_PAUSE_MS;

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

/**
 * What the server sets up for the checkout it runs from: the detector that looks at HEAD, made the
 * one `/health` reports on, and the compile step that the detector tells of each move.
 */
export function watchHead(root: string): [StalenessDetector, CompileOnHeadMove] {
  const step = new CompileOnHeadMove(root);
  const detector = step.detector();
  setProcessStalenessDetector(detector);
  return [detector, step];
}

const pauseFor = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export interface CompileOnHeadMoveDeps {
  compile?: CompileCheckout;
  store?: CompileWarningStore;
  /** The pause before the second attempt, so that a test need not sit through it. */
  pause?: (ms: number) => Promise<void>;
  logger?: Pick<typeof log, "debug" | "info" | "warn">;
}

export class CompileOnHeadMove {
  private readonly compile: CompileCheckout;
  private readonly store: CompileWarningStore;
  private readonly pause: (ms: number) => Promise<void>;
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
    this.pause = deps.pause ?? pauseFor;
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

  /**
   * The restart's wait for running tool calls (`waitForRunningCalls`), begun once no compile runs.
   *
   * The compile is waited for first and apart, for `COMPILE_HOLD_LIMIT_MS` at most, and is never
   * listed among the tool calls. The server still admits calls during that time, and the deadline
   * of the wait that follows is taken from the calls running when it begins. So a call admitted
   * while only the compile was waited for keeps its whole limit, and the compile's shorter one
   * is nobody's deadline but its own. With no compile running this is `waitForRunningCalls`, in
   * the same turn.
   */
  thenWaitForRunningCalls(
    running: ReadonlyMap<unknown, RunningCall>,
    onOver: (waitedMs: number) => void | Promise<void>
  ): void {
    if (!this.running) {
      waitForRunningCalls(running, onOver);
      return;
    }
    const sinceMs = Date.now();
    setProcessRestartHold({ sinceMs, latestExitMs: sinceMs + COMPILE_HOLD_LIMIT_MS });
    let limitTimer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((done) => {
      limitTimer = setTimeout(done, COMPILE_HOLD_LIMIT_MS);
    });
    void Promise.race([this.settled(), limit]).then(() => {
      clearTimeout(limitTimer);
      const compileWaitMs = Date.now() - sinceMs;
      if (this.running) {
        this.logger.warn("Restart for new code: a compile still ran when its wait was over", {
          root: this.root,
          compileWaitMs,
        });
      }
      waitForRunningCalls(running, (waitedMs) => onOver(compileWaitMs + waitedMs));
    });
  }

  private start(head: string): void {
    this.running = this.run(head).finally(() => {
      this.running = null;
      const next = this.queuedHead;
      this.queuedHead = null;
      if (next !== null) this.start(next);
    });
  }

  private async run(head: string): Promise<void> {
    const at = head.slice(0, 8);
    let outcome = await compileWithoutThrowing(this.root, this.compile);
    // A compile that left a source out is tried again like one that failed. The targets catch
    // every error of one source and report it as left out: an import of a `skill.ts` or
    // `agent.ts` that throws (the module, a markdown file it reads while loading, or a package
    // it imports), a file read that fails, frontmatter that does not parse. While git or a
    // pull's hook is still writing files or installing in the same checkout, each of those can
    // happen to a source that is not broken.
    if (outcome.status === "failed" || (outcome.skippedSources?.length ?? 0) > 0) {
      // Once more after the pause: see `COMPILE_RETRY_PAUSE_MS`. Only the second result warns.
      this.logger.info(`Compile after HEAD moved to ${at} did not finish; trying once more`, {
        root: this.root,
        pauseMs: COMPILE_RETRY_PAUSE_MS,
        firstFailure: outcome.warning,
      });
      await this.pause(COMPILE_RETRY_PAUSE_MS);
      outcome = await compileWithoutThrowing(this.root, this.compile);
    }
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
    if (outcome.warning) {
      // Compiled, except the sources it could not read. What that did to their generated files
      // differs by kind and is said in the warning: a rule is gone from every generated file, a
      // skill's or an agent's earlier file is kept.
      this.warning =
        `⚠️ The checkout this Minsky server runs from (${this.root}) moved to commit ${at}. ` +
        `${outcome.warning}`;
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

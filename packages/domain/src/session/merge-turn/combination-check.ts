/**
 * Checks a pull request together with the newest base branch, before the merge makes that
 * combination the base branch.
 *
 * Two pull requests that are green each on their own can break the branch together: one brings a
 * lint rule and the other a file that the rule refuses, or one changes a function and the other a
 * test of how it was.
 */
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { z } from "zod";
import { classifyExecFailure, executeCommand } from "@minsky/shared/exec";
import { CommandStoppedError } from "@minsky/shared/process-tree";
import { getLoggableErrorSummary } from "../../errors/index";
import type { MergeTarget } from "../../repository/index";
import {
  isSwitchedOff,
  PROJECT_CONFIG,
  readUserConfig,
  resolveCheckSettings,
  type CheckSettings,
  type ReadUserConfig,
} from "./check-settings";
import {
  CombinationConflict,
  CombinedTree,
  runGit,
  type CombinedTreeSource,
  type RunGit,
} from "./combined-tree";
import type { MergeClock } from "./patience";

/** One thing that fails in the combination. */
const failureSchema = z.object({
  /** The kind of check, such as `lint` or `tests`. */
  check: z.string(),
  /** What failed, such as a file. */
  what: z.string(),
  /** The names of the failing tests, the messages of the linter. */
  details: z.array(z.string()).default([]),
  /** Commits of the base branch that take part, newest first. */
  baseCommits: z.array(z.string()).default([]),
});
export type CheckFailure = z.infer<typeof failureSchema>;

/** What the command may write to `MERGE_CHECK_RESULT`. */
const resultSchema = z.object({
  failures: z.array(failureSchema).default([]),
  /** Things a reader of a merge should know although they do not stop it. */
  notes: z.array(z.string()).default([]),
  /** Why there is no result, when there is none. */
  problem: z.string().optional(),
});
export type CheckResult = z.input<typeof resultSchema>;

export type Verdict =
  | { outcome: "not-needed"; why: "contains-base" | "switched-off" | "no-command" }
  | { outcome: "passed"; notes: string[] }
  | { outcome: "failed"; failures: CheckFailure[]; notes: string[] }
  | { outcome: "did-not-run"; reason: string };

export type RunCommand = (
  command: string,
  options: { cwd: string; env: Record<string, string>; signal: AbortSignal }
) => Promise<{ stdout: string; stderr: string }>;

export const runCommand: RunCommand = (command, { cwd, env, signal }) =>
  executeCommand(command, { cwd, env, stopSignal: signal });

export interface CombinationCheckDeps {
  clock: MergeClock;
  git: RunGit;
  run: RunCommand;
  readUserConfig: ReadUserConfig;
}

export function combinationCheckDeps(clock: MergeClock): CombinationCheckDeps {
  return { clock, git: runGit, run: runCommand, readUserConfig };
}

export interface CombinationCheckRequest {
  target: MergeTarget;
  source: CombinedTreeSource;
  /** How long everything here may take together. */
  limitMs: number;
  /** Fires when the caller cancels. */
  signal?: AbortSignal;
  /** Takes work that must be done, and that the next merge need not wait for. */
  afterwards: (work: () => Promise<void>) => void;
}

/** Variables that say how to run programs here, and nothing about this server or its owner. */
const HARMLESS_VARIABLES = ["PATH", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TZ"];

/**
 * The environment of the check. It runs the code of the branch, so it gets named variables only: no
 * secret of this server, no address of its database, and a home folder without its configuration.
 */
export function checkEnvironment(
  tree: Pick<CombinedTree, "home" | "resultFile" | "mergeBase">,
  target: MergeTarget,
  own: Record<string, string | undefined> = process.env
): Record<string, string> {
  const env: Record<string, string> = {
    HOME: tree.home,
    // Packages come out of the cache that this machine has. It holds no secrets.
    BUN_INSTALL_CACHE_DIR: own.BUN_INSTALL_CACHE_DIR ?? join(homedir(), ".bun/install/cache"),
    MERGE_CHECK_MERGE_BASE: tree.mergeBase,
    MERGE_CHECK_BASE: target.baseSha,
    MERGE_CHECK_HEAD: target.headSha,
    MERGE_CHECK_RESULT: tree.resultFile,
  };
  for (const name of HARMLESS_VARIABLES) {
    const value = own[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** Never rejects: everything that goes wrong here means that there is no result. */
export async function checkCombination(
  { target, source, limitMs, signal, afterwards }: CombinationCheckRequest,
  deps: CombinationCheckDeps
): Promise<Verdict> {
  const stop = new AbortController();
  let cause = "";
  const stopBecause = (reason: string): void => {
    cause ||= reason;
    stop.abort();
  };
  const limit = (ms: number): (() => void) =>
    deps.clock.after(ms, () => stopBecause(`it took longer than ${Math.round(ms / 1000)} seconds`));
  const onCancel = (): void => stopBecause("the caller cancelled the merge");

  const callOffLimit = limit(limitMs);
  signal?.addEventListener("abort", onCancel, { once: true });
  if (signal?.aborted) onCancel();

  let step = "read the settings";
  try {
    const userConfig = deps.readUserConfig();
    if (isSwitchedOff(userConfig)) return { outcome: "not-needed", why: "switched-off" };

    step = "fetch both commits";
    const tree = await CombinedTree.prepare(source, target, stop.signal, deps.git);
    // Some seconds for a copy with all its packages.
    afterwards(() => tree.remove());
    if (tree.isCheckedAlready) return { outcome: "not-needed", why: "contains-base" };

    step = `read ${PROJECT_CONFIG} of the base branch`;
    const settings = resolveCheckSettings(await tree.readFromBase(PROJECT_CONFIG), userConfig);
    if ("off" in settings) return { outcome: "not-needed", why: settings.off };

    step = "combine both sides";
    await tree.checkOut();

    step = `run \`${settings.command}\``;
    const callOffCommandLimit = limit(settings.timeoutMs);
    try {
      return await runCheck(settings, tree, target, stop.signal, deps);
    } finally {
      callOffCommandLimit();
    }
  } catch (error) {
    if (error instanceof CombinationConflict) {
      const what = error.files.join(", ");
      const details = [
        "Both sides change the same lines. Bring the base branch in and resolve it.",
      ];
      return {
        outcome: "failed",
        failures: [{ check: "merge", what, details, baseCommits: [] }],
        notes: [],
      };
    }
    return {
      outcome: "did-not-run",
      reason: `could not ${step}: ${cause || getLoggableErrorSummary(error)}`,
    };
  } finally {
    callOffLimit();
    signal?.removeEventListener("abort", onCancel);
  }
}

/** @throws when the command was stopped or could not be started. */
async function runCheck(
  { command }: Extract<CheckSettings, { command: string }>,
  tree: CombinedTree,
  target: MergeTarget,
  signal: AbortSignal,
  deps: CombinationCheckDeps
): Promise<Verdict> {
  let exitCode = 0;
  let output = "";
  try {
    await deps.run(command, { cwd: tree.path, env: checkEnvironment(tree, target), signal });
  } catch (error) {
    if (error instanceof CommandStoppedError) throw error;
    const failure = classifyExecFailure(error);
    if (failure.exitCode === undefined) throw error;
    exitCode = failure.exitCode;
    const { stdout, stderr } = error as { stdout?: unknown; stderr?: unknown };
    output = `${stdout ?? ""}\n${stderr ?? ""}`;
  }
  return judge(command, exitCode, output, readResult(tree.resultFile));
}

/** @throws when there is a file that is no result. */
function readResult(path: string): z.infer<typeof resultSchema> | undefined {
  if (!existsSync(path)) return undefined;
  return resultSchema.parse(JSON.parse(readFileSync(path, "utf8") as string));
}

const LAST_LINES = 15;

/** What the exit code and the result say together. They have to agree for a pass. */
export function judge(
  command: string,
  exitCode: number,
  output: string,
  result: z.infer<typeof resultSchema> | undefined
): Verdict {
  const { failures = [], notes = [], problem } = result ?? {};
  const lastLines = output
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-LAST_LINES);

  if (exitCode === 0 && failures.length === 0 && problem === undefined) {
    return { outcome: "passed", notes };
  }
  if (exitCode === 1 && problem === undefined) {
    const unnamed: CheckFailure = {
      check: "check",
      what: command,
      details: lastLines,
      baseCommits: [],
    };
    return { outcome: "failed", failures: failures.length > 0 ? failures : [unnamed], notes };
  }
  const said = problem ?? lastLines.join("\n");
  return {
    outcome: "did-not-run",
    reason: `\`${command}\` ended with exit code ${exitCode}${said ? `: ${said}` : ""}`,
  };
}

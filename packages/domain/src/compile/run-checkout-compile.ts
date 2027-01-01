/**
 * The one compile call that regenerates a checkout's outputs from `.minsky/`: the checkout's own
 * command line (`bun run src/cli.ts compile`), run as a separate process with a time limit, so it
 * is always the code of the commit that is checked out.
 *
 * Two forms of the same call, with the same command, arguments and failure report:
 *
 * - `compileOutputs` waits for the process. The git hooks use it (`src/hooks/compile-after-move.ts`).
 * - `startCompileOutputs` returns a promise and does not block the caller's process. The session
 *   operations use it through `compileCheckout`: they run inside the local server, where a waiting
 *   call would stop every other tool call until the compile ends.
 *
 * Built-in imports only. The git hooks load this file before the dependencies are installed, so
 * an import from a package here would stop them.
 */

import { spawn, spawnSync } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";

/**
 * A source the compile left out because it could not be read, and why. Defined here and not in
 * `./types`, which re-exports it: this file imports built-ins only.
 */
export interface SkippedSource {
  /** What the source is. A skill and a rule may have the same name: the two are two entries. */
  kind: SourceKind;
  /** The source's name: a rule id, the folder name of a skill or an agent, a hook's file name. */
  name: string;
  reason: string;
}

export type SourceKind = "rule" | "skill" | "agent" | "hook";

/** Whether two entries are the same source: the same kind and the same name. */
export function isSameSource(a: SkippedSource, b: Pick<SkippedSource, "kind" | "name">): boolean {
  return a.kind === b.kind && a.name === b.name;
}

/**
 * What leaving a source out does to the files generated from it, by kind. Measured by
 * `skipped-sources.test.ts`, which compiles, breaks the source and compiles again.
 */
export const LEFT_OUT_CONSEQUENCE: Readonly<Record<SourceKind, string>> = {
  rule:
    "While a rule source cannot be read, no file generated from rules is written or removed: " +
    "CLAUDE.md, AGENTS.md and the files under .claude/rules/ and .cursor/rules/ are kept as an " +
    "earlier compile wrote them, so they may be out of date for every rule, also the ones that " +
    "can be read; where there were none, the rules are missing. Chats get the earlier text " +
    "until the source is repaired.",
  skill:
    "The generated file of a skill that is left out is kept as an earlier compile wrote it, so " +
    "it may be out of date; where there was none, the skill is missing.",
  agent:
    "The generated file of an agent that is left out is kept as an earlier compile wrote it, so " +
    "it may be out of date; where there was none, the agent is missing.",
  hook: "The generated file of a hook that is left out was not written by this compile.",
};

export const MANUAL_COMPILE_COMMAND = "bun run src/cli.ts compile";

/**
 * The limit of one compile that a session operation starts (`session_start`, `session_update`,
 * `session_commit`).
 *
 * What bounds those callers is the local server's transport: a tool call that reports nothing for
 * 1,920 seconds is cut (`REQUEST_TIMEOUT_MS` in `src/mcp/shim/client.ts`). The steps that already
 * have a declared limit of their own take most of that:
 *
 * - `session_commit`: 12 minutes for the commit and 15 for the push (`DEFAULT_COMMIT_PHASE_TIMEOUT_MS`
 *   and `DEFAULT_PUSH_PHASE_TIMEOUT_MS` in `../session/session-commands.ts`), which leaves 300
 *   seconds. It compiles once.
 * - `session_update`: 15 minutes for the push and 10 for a dependency install
 *   (`INSTALL_TIMEOUT_MS` in `../utils/package-manager.ts`), which leaves 420 seconds. It compiles
 *   once.
 * - `session_start`: 10 minutes for the install. It compiles once.
 *
 * The limit is a fifth of the smallest remainder (300 seconds), so that the fetch, the merge and
 * the other git steps of the same call keep four fifths of it. A compile of this repository took 0.75 seconds
 * when the limit was set. `run-checkout-compile.test.ts` checks the sums against those sources.
 */
export const SESSION_COMPILE_LIMIT_MS = 60_000;

/** The `name` in `package.json` of Minsky's own repository. */
export const MINSKY_PACKAGE_NAME = "@edobry/minsky";

const GIT_LIMIT_MS = 10_000;
const KILL_GRACE_MS = 2_000;
const OUTPUT_TAIL_LINES = 20;
const OUTPUT_KEPT_CHARS = 64_000;

/**
 * The environment variable through which the call asks the compile for its report: the path of a
 * file to write it to. The compile is another process, and its exit code is 0 also when it left
 * a broken source out, so the list of those sources comes back in this file. A command line that
 * does not know the variable writes nothing, which reads as "no source left out".
 *
 * Not a `MINSKY_` name: those are read as configuration.
 */
export const COMPILE_REPORT_FILE_ENV = "COMPILE_REPORT_FILE";

/**
 * Set by `session_update` for the merge and the dependency install it runs while it holds the
 * user's uncommitted work in a stash. The compile that git's post-merge hook and the install's
 * `prepare` script start (`src/hooks/compile-after-move.ts`) is then left out: a generated file it
 * changed could be one the stash also holds, git would refuse to put the stash back, and the work
 * would stay parked. `session_update` compiles itself once the stash is back.
 */
export const COMPILE_HELD_FOR_STASH_ENV = "COMPILE_AFTER_MOVE_HELD_FOR_STASH";

/** What the compile reports to the process that started it. */
export interface CompileReport {
  /** The sources left out because they could not be read. Empty when there are none. */
  skippedSources: SkippedSource[];
}

/**
 * Writes the report to the file the environment names. The command line calls it after every
 * compile; without the variable it does nothing. Never throws: a report that cannot be written
 * must not fail the compile.
 */
export function writeCompileReport(
  report: CompileReport,
  env: Record<string, string | undefined> = process.env,
  write: (path: string, text: string) => void = writeFileSync
): void {
  const path = env[COMPILE_REPORT_FILE_ENV];
  if (!path) return;
  try {
    write(path, JSON.stringify(report));
  } catch {
    // intentional-swallow: the caller then reads no report, as from an older command line.
  }
}

/** The report in a file's text, or `null` when the text is not one. */
export function parseCompileReport(text: string): CompileReport | null {
  try {
    const sources = (JSON.parse(text) as { skippedSources?: unknown } | null)?.skippedSources;
    if (!Array.isArray(sources)) return null;
    const skippedSources = sources.filter(
      (source): source is SkippedSource =>
        typeof source?.name === "string" &&
        typeof source?.reason === "string" &&
        typeof source?.kind === "string" &&
        source.kind in LEFT_OUT_CONSEQUENCE
    );
    return { skippedSources };
  } catch {
    // intentional-swallow: text that is not a report is no report.
    return null;
  }
}

/** Where one compile's report file is made, read and removed, so that a test can pass its own. */
export interface ReportFiles {
  /** A path for one report, or `null` when none can be made: the compile then runs without. */
  reserve: () => string | null;
  /** The report's text, or `null` when the compile wrote none. */
  read: (path: string) => string | null;
  release: (path: string) => void;
}

const realReports: ReportFiles = {
  reserve: () => {
    try {
      return join(mkdtempSync(join(tmpdir(), "minsky-compile-")), "report.json");
    } catch {
      // intentional-swallow: without a folder for it the compile runs without a report.
      return null;
    }
  },
  read: (path) => {
    try {
      return readFileSync(path, "utf-8");
    } catch {
      // intentional-swallow: no file means the compile wrote no report.
      return null;
    }
  },
  release: (path) => {
    try {
      rmSync(dirname(path), { recursive: true, force: true });
    } catch {
      // intentional-swallow: a leftover folder in the temporary directory harms nothing.
    }
  },
};

export interface CompileResult {
  ok: boolean;
  /** Why it failed, for the message. Empty on success. */
  detail: string;
  /** Set when no compile was started because the packages are not installed. `ok` is then false. */
  notInstalled?: boolean;
  /**
   * The sources a compile that ended without an error left out, because it could not read them.
   * Absent when there are none, and when the compile failed.
   */
  skipped?: SkippedSource[];
}

export interface ProcessResult {
  status: number | null;
  signal: string | null;
  error?: Error;
  stdout: string;
  stderr: string;
  /** Set when more came than is kept, so that the output lacks its beginning. */
  outputTruncated?: boolean;
}

export interface ProcessOptions {
  cwd: string;
  timeout: number;
  /** Variables added to the caller's own environment for this process. */
  env?: Record<string, string>;
}

/** Runs a process and waits for it. */
export type RunProcess = (
  command: string,
  args: string[],
  options: ProcessOptions
) => ProcessResult;

/** Starts a process and resolves when it has ended. Never rejects. */
export type StartProcess = (
  command: string,
  args: string[],
  options: ProcessOptions
) => Promise<ProcessResult>;

export const runProcess: RunProcess = (command, args, options) => {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    timeout: options.timeout,
    env: { ...process.env, ...options.env },
    encoding: "utf-8",
  });
  return {
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
};

function timeoutError(limitMs: number): Error {
  const error: NodeJS.ErrnoException = new Error(`stopped after ${limitMs} ms`);
  // The code `spawnSync` gives a process it stopped, so both forms report a timeout the same way.
  error.code = "ETIMEDOUT";
  return error;
}

export const startProcess: StartProcess = (command, args, options) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let outputTruncated = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const keep = (text: string, chunk: unknown) => {
      const all = `${text}${String(chunk)}`;
      if (all.length > OUTPUT_KEPT_CHARS) outputTruncated = true;
      return all.slice(-OUTPUT_KEPT_CHARS);
    };
    const finish = (result: Pick<ProcessResult, "status" | "signal" | "error">) => {
      if (settled) return;
      settled = true;
      clearTimeout(limitTimer);
      clearTimeout(killTimer);
      resolve({
        ...result,
        ...(timedOut ? { error: timeoutError(options.timeout) } : {}),
        stdout,
        stderr,
        ...(outputTruncated ? { outputTruncated } : {}),
      });
    };

    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const limitTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      // A process that ignores the first signal is killed, and the caller is not kept waiting for
      // output pipes that a process it started may still hold open.
      killTimer = setTimeout(() => {
        child.kill("SIGKILL");
        finish({ status: null, signal: "SIGKILL" });
      }, KILL_GRACE_MS);
    }, options.timeout);

    child.stdout?.on("data", (chunk) => (stdout = keep(stdout, chunk)));
    child.stderr?.on("data", (chunk) => (stderr = keep(stderr, chunk)));
    child.on("error", (error) => finish({ status: null, signal: null, error }));
    child.on("close", (status, signal) => finish({ status, signal }));
  });

function lastLines(text: string): string {
  return text.trim().split("\n").slice(-OUTPUT_TAIL_LINES).join("\n");
}

function compileCommand(): { command: string; args: string[] } {
  const [command = "", ...args] = MANUAL_COMPILE_COMMAND.split(" ");
  return { command, args };
}

function compileOptions(root: string, limitMs: number, reportPath: string | null): ProcessOptions {
  const env = reportPath ? { env: { [COMPILE_REPORT_FILE_ENV]: reportPath } } : {};
  return { cwd: root, timeout: limitMs, ...env };
}

/**
 * What a finished compile process means, with the text of its report where it wrote one. The
 * failure report of both forms.
 */
function compileResultOf(
  result: ProcessResult,
  limitMs: number,
  reportText: string | null
): CompileResult {
  if (result.status === 0 && !result.error) {
    const skipped = reportText ? (parseCompileReport(reportText)?.skippedSources ?? []) : [];
    return { ok: true, detail: "", ...(skipped.length > 0 ? { skipped } : {}) };
  }

  const output = lastLines(`${result.stdout}\n${result.stderr}`);
  if (result.error && (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
    return { ok: false, detail: `stopped after ${limitMs / 1000} seconds\n${output}`.trim() };
  }
  if (result.error) return { ok: false, detail: `could not start: ${result.error.message}` };
  const how = result.status === null ? `signal ${result.signal}` : `exit code ${result.status}`;
  return { ok: false, detail: `${how}\n${output}`.trim() };
}

export const PACKAGES_NOT_INSTALLED =
  "Packages are not installed in this checkout, so nothing was compiled, and the rules, skills, " +
  "agents and hooks in it may be out of date. Run `bun install` there first; it compiles when " +
  "it is done.";

/** What a session operation adds where the sources themselves carry uncommitted changes. */
export const UNCOMPILED_SOURCES_CHANGED =
  "Sources under .minsky/ have uncommitted changes: the generated files do not match them.";

const COMPILE_SOURCE_PATH = /^\.minsky\/(rules|skills|agents|hooks)\//;

/** The checkout that this code runs from, which is not always the project being compiled. */
export const CODE_ROOT = join(import.meta.dir, "..", "..", "..", "..");

/**
 * Check the package that runs the in-process compile. The native CLI embeds its
 * own package.json under Bun's virtual root, with no node_modules directory.
 * An explicit checkout always needs its own check, even from a native caller.
 */
export function codeCheckoutNotInstalled(
  root?: string,
  files: CheckoutFiles = realFiles,
  hasEmbeddedFiles = typeof Bun !== "undefined" && !!Bun.embeddedFiles?.length
): boolean {
  if (root === undefined && hasEmbeddedFiles) return false;
  const checkout = root ?? CODE_ROOT;
  try {
    const manifest: unknown = JSON.parse(files.read(join(checkout, "package.json")));
    if ((manifest as { name?: unknown } | null)?.name !== MINSKY_PACKAGE_NAME) return false;
  } catch {
    // intentional-swallow: without a manifest this is not a checkout that lacks an install.
    return false;
  }
  return packagesNotInstalled(checkout, files);
}

/**
 * Whether `root` declares packages and has no `node_modules` folder, in itself or above. That is
 * the case in which Bun fetches packages from the network while the program runs, at the newest
 * version for every import that no `package.json` of the importing package declares, so that a
 * compile can write other text than an installed one (mt#6358). A folder without a readable
 * `package.json` declares nothing.
 */
export function packagesNotInstalled(root: string, files: CheckoutFiles = realFiles): boolean {
  try {
    const manifest = JSON.parse(files.read(join(root, "package.json"))) as {
      dependencies?: object;
      devDependencies?: object;
    } | null;
    const declared = { ...manifest?.dependencies, ...manifest?.devDependencies };
    if (Object.keys(declared).length === 0) return false;
  } catch {
    // intentional-swallow: without a manifest there is nothing that an install would add.
    return false;
  }
  for (let folder = resolve(root); ; folder = dirname(folder)) {
    if (files.exists(join(folder, "node_modules"))) return false;
    if (dirname(folder) === folder) return true;
  }
}

function notInstalledResult(): CompileResult {
  return { ok: false, notInstalled: true, detail: PACKAGES_NOT_INSTALLED };
}

/**
 * The compile, waited for: `bun run src/cli.ts compile` in `root`, stopped after `limitMs`. No
 * process is started where the packages are not installed.
 */
export function compileOutputs(
  root: string,
  limitMs: number,
  run: RunProcess = runProcess,
  reports: ReportFiles = realReports,
  files: CheckoutFiles = realFiles
): CompileResult {
  if (packagesNotInstalled(root, files)) return notInstalledResult();
  const { command, args } = compileCommand();
  const reportPath = reports.reserve();
  try {
    const ended = run(command, args, compileOptions(root, limitMs, reportPath));
    return compileResultOf(ended, limitMs, reportPath ? reports.read(reportPath) : null);
  } finally {
    if (reportPath) reports.release(reportPath);
  }
}

/** The same compile, without blocking the caller's process while it runs. */
export async function startCompileOutputs(
  root: string,
  limitMs: number,
  start: StartProcess = startProcess,
  reports: ReportFiles = realReports,
  files: CheckoutFiles = realFiles
): Promise<CompileResult> {
  if (packagesNotInstalled(root, files)) return notInstalledResult();
  const { command, args } = compileCommand();
  const reportPath = reports.reserve();
  try {
    const ended = await start(command, args, compileOptions(root, limitMs, reportPath));
    return compileResultOf(ended, limitMs, reportPath ? reports.read(reportPath) : null);
  } finally {
    if (reportPath) reports.release(reportPath);
  }
}

export interface CheckoutFiles {
  exists: (path: string) => boolean;
  /** The file's text. Throws when it cannot be read. */
  read: (path: string) => string;
}

const realFiles: CheckoutFiles = {
  exists: existsSync,
  read: (path) => readFileSync(path, "utf-8"),
};

/** Whether the YAML text has a top-level `compile:` key with a `targets:` key below it. */
function declaresCompileTargets(configText: string): boolean {
  let inCompile = false;
  for (const line of configText.split("\n")) {
    if (/^[^\s#]/.test(line)) inCompile = /^compile\s*:/.test(line);
    else if (inCompile && /^\s+targets\s*:/.test(line)) return true;
  }
  return false;
}

/**
 * Whether `root` is a checkout of Minsky's own source: it has `src/cli.ts`, its package is Minsky
 * itself, and its config declares `compile.targets`. Only there does `bun run src/cli.ts compile`
 * exist. A file that cannot be read counts as "no".
 */
export function isMinskySourceCheckout(root: string, files: CheckoutFiles = realFiles): boolean {
  try {
    if (!files.exists(join(root, "src", "cli.ts"))) return false;
    const manifest: unknown = JSON.parse(files.read(join(root, "package.json")));
    if ((manifest as { name?: unknown } | null)?.name !== MINSKY_PACKAGE_NAME) return false;
    return declaresCompileTargets(files.read(join(root, ".minsky", "config.yaml")));
  } catch {
    // intentional-swallow: a checkout whose files cannot be read is not one to compile.
    return false;
  }
}

/**
 * What the compile step of a session operation did.
 *
 * - `compiled`: the compile ran. `changedFiles` names the files that the operation's compiles
 *   left different from before: by this call, and by a compile that a git hook or the install
 *   ran earlier in the same operation. They are left as they are, neither committed nor
 *   discarded. Empty where the committed outputs matched their sources. When git could not say,
 *   `changedFiles` is absent and `changedFilesUnknown` gives the reason: that is "unknown", never
 *   "none". When the compile left out sources it could not read, `skippedSources` lists them
 *   with the reason of each, and `warning` says so: their outputs are missing or out of date.
 *   The other generated files are current, except that one unreadable rule source keeps every
 *   file generated from rules as it was.
 * - `skipped`: no process was started; `reason` says why. Not a failure. Where the reason is that
 *   the packages are not installed, `warning` carries it too, so that it is shown.
 * - `failed`: `warning` says that the generated files may be out of date and names the command to
 *   run by hand. The session operation itself still succeeds.
 */
export interface CheckoutCompileOutcome {
  status: "compiled" | "skipped" | "failed";
  changedFiles?: string[];
  changedFilesUnknown?: string;
  skippedSources?: SkippedSource[];
  reason?: string;
  warning?: string;
}

/**
 * The files git reports as modified, deleted or untracked in a workspace, each with a fingerprint
 * of its content. Two snapshots tell which files changed in between, also for a file that was
 * modified before and is modified differently now.
 */
export type WorktreeSnapshot = ReadonlyMap<string, string>;

/** A snapshot, or `null` when git could not say. */
export type SnapshotWorktree = (root: string) => Promise<WorktreeSnapshot | null>;

export interface CompileOptions {
  /**
   * The workspace before the first thing in the operation that may have compiled (the install's
   * `prepare` script, a git hook on a merge). The files reported are then those changed since.
   * `null` is a snapshot that failed. Without it the workspace is read just before this compile.
   */
  baseline?: WorktreeSnapshot | null;
}

/** The compile step as the session operations take it, so that a test can pass its own. */
export type CompileCheckout = (
  root: string,
  options?: CompileOptions
) => Promise<CheckoutCompileOutcome>;

export const NOT_A_MINSKY_CHECKOUT =
  "not a Minsky source checkout: `bun run src/cli.ts compile` exists only there";

export const CHANGED_FILES_UNKNOWN =
  "git status could not be read in the workspace, so which files the compile changed is unknown";

/** The warning a caller's result carries after a failed compile. */
export function compileWarning(detail: string): string {
  return (
    "Generating the files compiled from .minsky/ failed. The rules, skills, agents and hooks in " +
    `this workspace may be out of date. Run it by hand in the workspace: ${MANUAL_COMPILE_COMMAND}` +
    `${detail ? `\n${detail}` : ""}`
  );
}

/** The warning a caller's result carries after a compile that left sources out. */
export function skippedSourcesWarning(skipped: readonly SkippedSource[]): string {
  const kinds = [...new Set(skipped.map((source) => source.kind))];
  // One unreadable rule stops every rule file, so "the other sources are current" holds only
  // for the kinds that are written source by source.
  const current = kinds.includes("rule")
    ? "No file generated from rules was written. The files generated from the skills, agents " +
      "and hooks that could be read are current."
    : "The files generated from the other sources are current.";
  return [
    `Generating the files compiled from .minsky/ left out ${skipped.length} source(s) that ` +
      `could not be read. ${current} Repair each ` +
      `source, then run in the workspace: ${MANUAL_COMPILE_COMMAND}`,
    ...skipped.map((source) => `- ${describeSkippedSource(source)}`),
    ...kinds.map((kind) => LEFT_OUT_CONSEQUENCE[kind]),
  ].join("\n");
}

/** One left-out source as a line: its kind, its name and the reason. */
export function describeSkippedSource(source: SkippedSource): string {
  return `${source.kind} ${source.name}: ${source.reason}`;
}

/** What an outcome says about left-out sources, for an outcome that is built from it. */
function leftOutOf(
  outcome: Pick<CheckoutCompileOutcome, "skippedSources" | "warning">
): Pick<CheckoutCompileOutcome, "skippedSources" | "warning"> {
  return {
    ...(outcome.skippedSources ? { skippedSources: outcome.skippedSources } : {}),
    ...(outcome.warning ? { warning: outcome.warning } : {}),
  };
}

export interface CompileCheckoutDeps {
  start?: StartProcess;
  files?: CheckoutFiles;
  limitMs?: number;
  reports?: ReportFiles;
}

function fingerprint(path: string, files: CheckoutFiles): string {
  try {
    return createHash("sha1").update(files.read(path)).digest("hex");
  } catch {
    // intentional-swallow: a deleted file, or a folder, has no content to compare.
    return "absent";
  }
}

/**
 * Reads the workspace as git sees it. `null` when git fails, is stopped, or lists more than is
 * kept: a list without its beginning would name the wrong files. Outside a Minsky source checkout
 * no process is started and the answer is `null`, as nothing is compiled there.
 */
export async function snapshotWorktree(
  root: string,
  deps: Pick<CompileCheckoutDeps, "start" | "files"> = {}
): Promise<WorktreeSnapshot | null> {
  const files = deps.files ?? realFiles;
  if (!isMinskySourceCheckout(root, files)) return null;
  const result = await (deps.start ?? startProcess)(
    "git",
    ["status", "--porcelain", "--no-renames", "--untracked-files=all", "-z"],
    { cwd: root, timeout: GIT_LIMIT_MS }
  );
  if (result.status !== 0 || result.error || result.outputTruncated) return null;
  const snapshot = new Map<string, string>();
  for (const entry of result.stdout.split("\0")) {
    // An entry is "XY path": two status letters, a space, the path.
    const path = entry.slice(3);
    if (path.length > 0) snapshot.set(path, fingerprint(join(root, path), files));
  }
  return snapshot;
}

/** The files that are modified or untracked in `after` and were not so, or not the same, before. */
export function changedBetween(before: WorktreeSnapshot, after: WorktreeSnapshot): string[] {
  return [...after].filter(([path, print]) => before.get(path) !== print).map(([path]) => path);
}

/**
 * The compile step of a session operation: skipped outside a Minsky source checkout, otherwise the
 * one compile call without blocking, and the files changed since the baseline. Never throws and
 * never fails the caller: a failure comes back as a warning.
 */
export async function compileCheckout(
  root: string,
  options: CompileOptions & CompileCheckoutDeps = {}
): Promise<CheckoutCompileOutcome> {
  const start = options.start ?? startProcess;
  const files = options.files ?? realFiles;
  try {
    if (!isMinskySourceCheckout(root, files)) {
      return { status: "skipped", reason: NOT_A_MINSKY_CHECKOUT };
    }
    const baseline =
      options.baseline !== undefined
        ? options.baseline
        : await snapshotWorktree(root, { start, files });
    const limitMs = options.limitMs ?? SESSION_COMPILE_LIMIT_MS;
    const result = await startCompileOutputs(root, limitMs, start, options.reports, files);
    if (result.notInstalled) {
      const edited = [...(baseline?.keys() ?? [])].some((path) => COMPILE_SOURCE_PATH.test(path));
      const warning = edited ? `${result.detail}\n${UNCOMPILED_SOURCES_CHANGED}` : result.detail;
      return { status: "skipped", reason: result.detail, warning };
    }
    if (!result.ok) return { status: "failed", warning: compileWarning(result.detail) };
    const leftOut = result.skipped
      ? { skippedSources: result.skipped, warning: skippedSourcesWarning(result.skipped) }
      : {};

    const after = await snapshotWorktree(root, { start, files });
    if (!baseline || !after) {
      return { status: "compiled", changedFilesUnknown: CHANGED_FILES_UNKNOWN, ...leftOut };
    }
    return { status: "compiled", changedFiles: changedBetween(baseline, after), ...leftOut };
  } catch (error) {
    // intentional-swallow: reported to the caller as a warning; this step must not fail it.
    return {
      status: "failed",
      warning: compileWarning(error instanceof Error ? error.message : String(error)),
    };
  }
}

/**
 * The compile step as a session operation calls it: with the caller's own compile where one was
 * passed in, and with a thrown error turned into the same warning as a failed compile.
 */
export async function compileWithoutThrowing(
  root: string,
  compile: CompileCheckout = compileCheckout,
  options: CompileOptions = {}
): Promise<CheckoutCompileOutcome> {
  try {
    return await compile(root, options);
  } catch (error) {
    // intentional-swallow: carried on the caller's result as a warning instead.
    return {
      status: "failed",
      warning: compileWarning(error instanceof Error ? error.message : String(error)),
    };
  }
}

/**
 * A snapshot for a caller that must go on whatever happens: `null` when taking it throws.
 */
export async function snapshotWithoutThrowing(
  root: string,
  snapshot: SnapshotWorktree = snapshotWorktree
): Promise<WorktreeSnapshot | null> {
  try {
    return await snapshot(root);
  } catch {
    // intentional-swallow: an unknown snapshot is reported as unknown changed files.
    return null;
  }
}

/**
 * Adds to a compile's outcome the files that an earlier compile in the same operation had already
 * changed (`null`: that could not be read). They are still changed, whatever this compile did.
 */
export function withEarlierChanges(
  outcome: CheckoutCompileOutcome,
  earlier: string[] | null
): CheckoutCompileOutcome {
  if (outcome.status !== "compiled") return outcome;
  if (earlier === null || !outcome.changedFiles) {
    return {
      status: "compiled",
      changedFilesUnknown: CHANGED_FILES_UNKNOWN,
      ...leftOutOf(outcome),
    };
  }
  return { ...outcome, changedFiles: [...new Set([...earlier, ...outcome.changedFiles])] };
}

/**
 * The warning line of a compile outcome: for a compile that failed, and for one that left out
 * sources it could not read. None for the rest.
 */
export function describeCompileWarning(outcome: CheckoutCompileOutcome | undefined): string[] {
  if (outcome?.status === "failed") return [`Warning: ${outcome.warning ?? compileWarning("")}`];
  return outcome?.warning ? [`Warning: ${outcome.warning}`] : [];
}

/** The lines that say a compile outcome which needs saying. None for the rest. */
export function describeCompileOutcome(outcome: CheckoutCompileOutcome | undefined): string[] {
  const warning = describeCompileWarning(outcome);
  if (outcome?.status === "failed") return warning;
  if (outcome?.changedFilesUnknown) {
    return [
      ...warning,
      `The files compiled from .minsky/ were generated. ${outcome.changedFilesUnknown}.`,
    ];
  }
  const changed = outcome?.changedFiles ?? [];
  if (changed.length === 0) return warning;
  return [
    ...warning,
    `Generating the files compiled from .minsky/ changed ${changed.length} file(s). ` +
      `They are left uncommitted: ${changed.join(", ")}`,
  ];
}

/** The outcomes that `addCompileOutcomeToError` gave to errors. */
const outcomeByError = new WeakMap<Error, CheckoutCompileOutcome>();

/**
 * Gives a compile outcome to an error that is about to replace the result which would have carried
 * it. What needs saying goes into the message, and the outcome itself can be read back with
 * `compileOutcomeOfError`, also when it says nothing. The error stays the error.
 */
export function addCompileOutcomeToError(
  error: unknown,
  outcome: CheckoutCompileOutcome | undefined
): void {
  if (!(error instanceof Error) || !outcome) return;
  outcomeByError.set(error, outcome);
  const lines = describeCompileOutcome(outcome);
  if (lines.length > 0) error.message += `\n\n${lines.join("\n")}`;
}

/**
 * The outcome that `addCompileOutcomeToError` gave to this error or to one it was made from
 * (`cause`), for a caller that goes on after the error and has a result of its own.
 */
export function compileOutcomeOfError(error: unknown): CheckoutCompileOutcome | undefined {
  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    const outcome = outcomeByError.get(current);
    if (outcome) return outcome;
    seen.add(current);
    current = current.cause;
  }
  return undefined;
}

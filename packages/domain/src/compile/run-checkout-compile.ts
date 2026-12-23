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
import { existsSync, readFileSync } from "fs";
import { join } from "path";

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
 *   at most twice.
 * - `session_start`: 10 minutes for the install. It compiles once.
 *
 * The limit is a fifth of the smallest remainder (300 seconds), so that the fetch, the merge and
 * the other git steps of the same call keep four fifths of it, and the two compiles of
 * `session_update` use 120 of its 420 seconds. A compile of this repository took 0.75 seconds
 * when the limit was set. `run-checkout-compile.test.ts` checks the sums against those sources.
 */
export const SESSION_COMPILE_LIMIT_MS = 60_000;

/** The `name` in `package.json` of Minsky's own repository. */
export const MINSKY_PACKAGE_NAME = "@edobry/minsky";

const GIT_LIMIT_MS = 10_000;
const KILL_GRACE_MS = 2_000;
const OUTPUT_TAIL_LINES = 20;
const OUTPUT_KEPT_CHARS = 64_000;

export interface CompileResult {
  ok: boolean;
  /** Why it failed, for the message. Empty on success. */
  detail: string;
}

export interface ProcessResult {
  status: number | null;
  signal: string | null;
  error?: Error;
  stdout: string;
  stderr: string;
}

export interface ProcessOptions {
  cwd: string;
  timeout: number;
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
  const result = spawnSync(command, args, { ...options, encoding: "utf-8" });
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
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const keep = (text: string, chunk: unknown) =>
      `${text}${String(chunk)}`.slice(-OUTPUT_KEPT_CHARS);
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
      });
    };

    const child = spawn(command, args, { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] });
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

/** What a finished compile process means. The failure report of both forms. */
function compileResultOf(result: ProcessResult, limitMs: number): CompileResult {
  if (result.status === 0 && !result.error) return { ok: true, detail: "" };

  const output = lastLines(`${result.stdout}\n${result.stderr}`);
  if (result.error && (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
    return { ok: false, detail: `stopped after ${limitMs / 1000} seconds\n${output}`.trim() };
  }
  if (result.error) return { ok: false, detail: `could not start: ${result.error.message}` };
  const how = result.status === null ? `signal ${result.signal}` : `exit code ${result.status}`;
  return { ok: false, detail: `${how}\n${output}`.trim() };
}

/** The compile, waited for: `bun run src/cli.ts compile` in `root`, stopped after `limitMs`. */
export function compileOutputs(
  root: string,
  limitMs: number,
  run: RunProcess = runProcess
): CompileResult {
  const { command, args } = compileCommand();
  return compileResultOf(run(command, args, { cwd: root, timeout: limitMs }), limitMs);
}

/** The same compile, without blocking the caller's process while it runs. */
export async function startCompileOutputs(
  root: string,
  limitMs: number,
  start: StartProcess = startProcess
): Promise<CompileResult> {
  const { command, args } = compileCommand();
  return compileResultOf(await start(command, args, { cwd: root, timeout: limitMs }), limitMs);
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
 * - `compiled`: the compile ran. `changedFiles` names what it changed; they are left as they are,
 *   neither committed nor discarded. Empty where the committed outputs matched their sources.
 * - `skipped`: no process was started; `reason` says why. Not a failure.
 * - `failed`: `warning` says that the generated files may be out of date and names the command to
 *   run by hand. The session operation itself still succeeds.
 */
export interface CheckoutCompileOutcome {
  status: "compiled" | "skipped" | "failed";
  changedFiles?: string[];
  reason?: string;
  warning?: string;
}

/** The compile step as the session operations take it, so that a test can pass its own. */
export type CompileCheckout = (root: string) => Promise<CheckoutCompileOutcome>;

export const NOT_A_MINSKY_CHECKOUT =
  "not a Minsky source checkout: `bun run src/cli.ts compile` exists only there";

/** The warning a caller's result carries after a failed compile. */
export function compileWarning(detail: string): string {
  return (
    "Generating the files compiled from .minsky/ failed. The rules, skills, agents and hooks in " +
    `this workspace may be out of date. Run it by hand in the workspace: ${MANUAL_COMPILE_COMMAND}` +
    `${detail ? `\n${detail}` : ""}`
  );
}

export interface CompileCheckoutDeps {
  start?: StartProcess;
  files?: CheckoutFiles;
  limitMs?: number;
}

/** The entries of `git status`, or `undefined` when git cannot say. */
async function statusEntries(root: string, start: StartProcess): Promise<string[] | undefined> {
  const result = await start("git", ["status", "--porcelain", "--no-renames", "-z"], {
    cwd: root,
    timeout: GIT_LIMIT_MS,
  });
  if (result.status !== 0 || result.error) return undefined;
  return result.stdout.split("\0").filter((entry) => entry.length > 0);
}

/**
 * The compile step of a session operation: skipped outside a Minsky source checkout, otherwise the
 * one compile call without blocking, and the files it changed. Never throws and never fails the
 * caller: a failure comes back as a warning.
 */
export async function compileCheckout(
  root: string,
  deps: CompileCheckoutDeps = {}
): Promise<CheckoutCompileOutcome> {
  const start = deps.start ?? startProcess;
  try {
    if (!isMinskySourceCheckout(root, deps.files ?? realFiles)) {
      return { status: "skipped", reason: NOT_A_MINSKY_CHECKOUT };
    }
    const before = await statusEntries(root, start);
    const result = await startCompileOutputs(root, deps.limitMs ?? SESSION_COMPILE_LIMIT_MS, start);
    if (!result.ok) return { status: "failed", warning: compileWarning(result.detail) };

    const after = await statusEntries(root, start);
    const known = new Set(before ?? []);
    // An entry is "XY path": two status letters, a space, the path.
    const changedFiles = (after ?? [])
      .filter((entry) => !known.has(entry))
      .map((entry) => entry.slice(3));
    return { status: "compiled", changedFiles };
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
  compile: CompileCheckout = compileCheckout
): Promise<CheckoutCompileOutcome> {
  try {
    return await compile(root);
  } catch (error) {
    // intentional-swallow: carried on the caller's result as a warning instead.
    return {
      status: "failed",
      warning: compileWarning(error instanceof Error ? error.message : String(error)),
    };
  }
}

/**
 * One outcome for a caller that compiled twice: the later one, with the files of both, because
 * what the first compile changed is still changed after the second.
 */
export function laterCompileOutcome(
  first: CheckoutCompileOutcome | undefined,
  second: CheckoutCompileOutcome
): CheckoutCompileOutcome {
  if (second.status !== "compiled" || !first?.changedFiles?.length) return second;
  return {
    ...second,
    changedFiles: [...new Set([...first.changedFiles, ...(second.changedFiles ?? [])])],
  };
}

/** The lines a command line prints for a compile outcome that needs saying. None for the rest. */
export function describeCompileOutcome(outcome: CheckoutCompileOutcome | undefined): string[] {
  if (outcome?.status === "failed") return [`Warning: ${outcome.warning ?? compileWarning("")}`];
  const changed = outcome?.changedFiles ?? [];
  if (changed.length === 0) return [];
  return [
    `The compile changed ${changed.length} file(s). They are left uncommitted: ${changed.join(", ")}`,
  ];
}

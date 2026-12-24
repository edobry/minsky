#!/usr/bin/env bun
/**
 * Chat-start repair of the files compiled from `.minsky/`.
 *
 * `.claude/settings.json` names this script on `SessionStart`. It lives outside every generated
 * tree, so it is there when the generated hooks are not. It looks at two folders:
 *
 * - the checkout this script is in, which is where the chat takes its settings and hooks from;
 * - the checkout around `cwd` from the hook input, which is where the chat works. In a worktree
 *   chat of the desktop app these differ: hooks come from the main checkout, `CLAUDE.md` and
 *   `.claude/rules/` from the worktree.
 *
 * Where generated files are missing it runs the one compile call
 * (`packages/domain/src/compile/run-checkout-compile.ts`) and says what it did, as hook context
 * for the model, as a warning for the person, and on stderr. It always exits 0: on `SessionStart`
 * any other exit code keeps the text from the model.
 *
 * Built-in imports only, plus the compile call, which has the same limit: this runs before the
 * dependencies are installed.
 *
 * Page: docs/architecture/hooks/ensure-compiled.md
 */

import { spawnSync } from "child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import {
  compileOutputs,
  isMinskySourceCheckout,
  MANUAL_COMPILE_COMMAND,
  SESSION_COMPILE_LIMIT_MS,
  runProcess,
  type CompileResult,
  type RunProcess,
} from "../packages/domain/src/compile/run-checkout-compile";

/** Generated files a Claude chat reads. */
export const GENERATED_FILES = ["CLAUDE.md", "AGENTS.md"] as const;

/** Generated folders a Claude chat reads. An empty folder counts as missing. */
export const GENERATED_FOLDERS = [
  ".claude/rules",
  ".claude/agents",
  ".claude/skills",
  ".claude/hooks",
] as const;

const CODEX_HOOK_LIST = ".codex/hooks.json";
const SESSION_START_HOOK = ".claude/hooks/session-start.ts";
const INSTALL_COMMAND = "bun install";
const NOT_LOADED_NOTE =
  "Rules that are read when a chat starts (CLAUDE.md, .claude/rules/) may not be loaded in " +
  "this chat. Start a new chat, or read CLAUDE.md now.";

/** The limit of one compile. The same as a session operation's, which is where it is derived. */
export const CHAT_START_COMPILE_LIMIT_MS = SESSION_COMPILE_LIMIT_MS;

/** The limit of the run of `session-start.ts` that follows a repair of the hooks tree. */
export const FOLLOW_LIMIT_MS = 10_000;

const START_MARGIN_MS = 5_000;

/**
 * The `timeout` of this hook in `.claude/settings.json`, in seconds: two folders compiled, the
 * follow run, and a margin for starting the processes. A smaller value would cut a compile that
 * is still inside its own limit. `ensure-compiled.test.ts` compares it with the settings file.
 */
export const CHAT_START_HOOK_TIMEOUT_SECONDS =
  (2 * CHAT_START_COMPILE_LIMIT_MS + FOLLOW_LIMIT_MS + START_MARGIN_MS) / 1000;

/**
 * A line the compile prints for a source it left out. A broken rule, skill or agent source does
 * not fail the compile: it is skipped, and the compile exits 0 without its output.
 */
const SKIPPED_SOURCE = /^\[compile\] \[compile:[^\]]+\] skipping "([^"]+)": (.*)$/;

/** A compile's result, with the sources it left out where it ended without an error. */
export interface CheckedCompile extends CompileResult {
  /** Set when the compile itself succeeded and skipped these: `name: reason`. */
  skipped?: string[];
}

/** The sources a compile left out, each once, as `name: reason`. */
export function skippedSources(output: string): string[] {
  const reasons = new Map<string, string>();
  for (const line of output.split("\n")) {
    const [, name, reason] = line.match(SKIPPED_SOURCE) ?? [];
    if (name && !reasons.has(name)) reasons.set(name, reason ?? "");
  }
  return [...reasons].map(([name, reason]) => `${name}: ${reason}`);
}

/**
 * The one compile call, with a compile that left out a source counted as failed. The call itself
 * reports only the exit code, so the process's output is read here on its way through.
 */
export function compileAndCheck(
  root: string,
  limitMs: number,
  run: RunProcess = runProcess
): CheckedCompile {
  let output = "";
  const result = compileOutputs(root, limitMs, (command, args, options) => {
    const ended = run(command, args, options);
    output = `${ended.stdout}\n${ended.stderr}`;
    return ended;
  });
  if (!result.ok) return result;
  const skipped = skippedSources(output);
  if (skipped.length === 0) return result;
  return {
    ok: false,
    detail: `the compile left out ${skipped.length} source(s) it could not read:\n${skipped.join("\n")}`,
    skipped,
  };
}

export interface ChatStartFiles {
  exists: (path: string) => boolean;
  /** The names in a folder. Empty when it is absent or not a folder. */
  list: (path: string) => string[];
  /** The file's text, or `null` when it cannot be read. */
  read: (path: string) => string | null;
}

export interface RepairDeps {
  files: ChatStartFiles;
  /** The one compile call, waited for. */
  compile: (root: string) => CheckedCompile;
  isCheckout: (root: string) => boolean;
}

export interface RootReport {
  root: string;
  /** What was missing before anything was done. Empty: nothing was done. */
  missing: string[];
  /** `incomplete`: generated, except the outputs of sources the compile could not read. */
  status: "present" | "generated" | "incomplete" | "failed";
  /** Why it failed. */
  reason?: string;
  /** The sources left out, for `incomplete`: `name: reason`. */
  skipped?: string[];
  /** `.codex/hooks.json` is not the same text as before the compile. */
  codexHookListChanged?: boolean;
}

/** The generated files and folders that `root` lacks. */
export function missingOutputs(root: string, files: ChatStartFiles): string[] {
  return [
    ...GENERATED_FILES.filter((path) => !files.exists(join(root, path))),
    ...GENERATED_FOLDERS.filter((path) => files.list(join(root, path)).length === 0),
  ];
}

/** The nearest folder at or above `start` that is a Minsky source checkout, or `null`. */
export function findCheckoutRoot(
  start: string,
  isCheckout: (root: string) => boolean
): string | null {
  let dir = resolve(start);
  for (;;) {
    if (isCheckout(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Generates what `root` lacks and reports it. Never throws. */
export function repairRoot(root: string, deps: RepairDeps): RootReport {
  const missing = missingOutputs(root, deps.files);
  if (missing.length === 0) return { root, missing, status: "present" };

  const listPath = join(root, CODEX_HOOK_LIST);
  const listBefore = deps.files.read(listPath);
  let result: CheckedCompile;
  try {
    result = deps.compile(root);
  } catch (error) {
    // intentional-swallow: reported in the message; a chat-start hook must not crash.
    result = { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
  const listAfter = deps.files.read(listPath);
  const codexHookListChanged = listAfter !== null && listAfter !== listBefore;

  const skipped = result.skipped ?? [];
  if (!result.ok && skipped.length === 0) {
    return { root, missing, status: "failed", reason: result.detail, codexHookListChanged };
  }
  // A compile can end without an error and without having written anything.
  const still = missingOutputs(root, deps.files);
  if (still.length > 0) {
    const reason = `the compile ended without an error, but these are still missing: ${still.join(", ")}`;
    return { root, missing, status: "failed", reason, codexHookListChanged };
  }
  if (skipped.length > 0) {
    return { root, missing, status: "incomplete", skipped, codexHookListChanged };
  }
  return { root, missing, status: "generated", codexHookListChanged };
}

export interface ChatStartFolders {
  /** The checkout the settings and hooks come from. */
  hooksRoot: string;
  /** `cwd` of the hook input: where the chat works. */
  cwd?: string;
}

/** Repairs the hooks checkout and, where it is another one, the checkout the chat works in. */
export function repairAtChatStart(folders: ChatStartFolders, deps: RepairDeps): RootReport[] {
  const roots = [resolve(folders.hooksRoot)];
  const workRoot = folders.cwd ? findCheckoutRoot(folders.cwd, deps.isCheckout) : null;
  if (workRoot && !roots.includes(workRoot)) roots.push(workRoot);
  return roots.map((root) => repairRoot(root, deps));
}

function codexLines(reports: RootReport[]): string[] {
  return reports
    .filter((report) => report.codexHookListChanged)
    .map(
      (report) =>
        `${join(report.root, CODEX_HOOK_LIST)} is not the same as before the compile. Codex runs ` +
        "a hook entry only after it was approved, so entries that changed are off in Codex until " +
        "they are approved again with /hooks."
    );
}

/** What to say about the repairs, or `null` when nothing was missing anywhere. */
export function describeReports(reports: RootReport[]): string | null {
  const failed = reports.filter((report) => report.status === "failed");
  const incomplete = reports.filter((report) => report.status === "incomplete");
  const generated = reports.filter((report) => report.status === "generated");
  if (failed.length + incomplete.length + generated.length === 0) return null;

  const lines: string[] = [];
  if (failed.length > 0) {
    lines.push(
      "Minsky's rules and guards are NOT active here: files compiled from .minsky/ were missing " +
        "and generating them failed."
    );
    for (const report of failed) {
      lines.push(`- ${report.root}`, `  was missing: ${report.missing.join(", ")}`);
      lines.push(`  reason: ${(report.reason ?? "unknown").split("\n").join("\n    ")}`);
    }
    lines.push(
      "Run in each folder named above, then start a new chat:",
      `  ${INSTALL_COMMAND}`,
      `  ${MANUAL_COMPILE_COMMAND}`,
      "Until then, a call behind a gate whose script is missing (a merge, a shell command) is " +
        "refused, and every other guard does not run."
    );
  }
  if (incomplete.length > 0) {
    lines.push(
      "Minsky generated the files compiled from .minsky/ when this chat started, but NOT all of " +
        "them: the compile left out sources it could not read. Their outputs are missing here; " +
        "the other rules and guards are in place."
    );
    for (const report of incomplete) {
      lines.push(`- ${report.root}`, `  was missing: ${report.missing.join(", ")}`, "  left out:");
      lines.push(...(report.skipped ?? []).map((source) => `    ${source}`));
    }
    lines.push(
      "Repair the sources named above, run this in that folder, then start a new chat:",
      `  ${MANUAL_COMPILE_COMMAND}`,
      NOT_LOADED_NOTE
    );
  }
  if (generated.length > 0) {
    lines.push(
      "Minsky generated the files compiled from .minsky/ when this chat started, because they " +
        "were missing."
    );
    for (const report of generated) {
      lines.push(`- ${report.root}`, `  was missing: ${report.missing.join(", ")}`);
    }
    lines.push(NOT_LOADED_NOTE);
  }
  lines.push(...codexLines(reports));
  return lines.join("\n");
}

/** The hook's stdout: context for the model and a warning for the person. */
export function hookOutput(message: string): string {
  return JSON.stringify({
    systemMessage: message,
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: message },
  });
}

/** `cwd` of a hook input, or `undefined` when the input is not JSON or has none. */
export function cwdOfHookInput(raw: string): string | undefined {
  try {
    const cwd = (JSON.parse(raw) as { cwd?: unknown } | null)?.cwd;
    return typeof cwd === "string" && cwd.length > 0 ? cwd : undefined;
  } catch {
    // intentional-swallow: without a readable input only the hooks checkout is looked at.
    return undefined;
  }
}

const realFiles: ChatStartFiles = {
  exists: existsSync,
  list: (path) => {
    try {
      return readdirSync(path);
    } catch {
      // intentional-swallow: an absent folder has no names.
      return [];
    }
  },
  read: (path) => {
    try {
      return readFileSync(path, "utf-8");
    } catch {
      // intentional-swallow: an absent file has no text to compare.
      return null;
    }
  },
};

const realDeps: RepairDeps = {
  files: realFiles,
  compile: (root) => compileAndCheck(root, CHAT_START_COMPILE_LIMIT_MS),
  isCheckout: (root) => isMinskySourceCheckout(root),
};

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // intentional-swallow: a path that cannot be resolved is used as it was given.
    return resolve(path);
  }
}

function readStdin(): string {
  if (process.stdin.isTTY) return "";
  try {
    return readFileSync(0, "utf-8");
  } catch {
    // intentional-swallow: no input means only the hooks checkout is looked at.
    return "";
  }
}

/**
 * Runs `session-start.ts` with the same input. Only after a repair that made it: the settings
 * file starts it next to this script, and when it was missing that start has already failed.
 */
function followSessionStart(hooksRoot: string, input: string): void {
  const hook = join(hooksRoot, SESSION_START_HOOK);
  if (!existsSync(hook)) return;
  spawnSync(process.execPath, [hook], {
    cwd: hooksRoot,
    input,
    timeout: FOLLOW_LIMIT_MS,
    stdio: ["pipe", "ignore", "inherit"],
  });
}

function main(): void {
  const input = readStdin();
  const hooksRoot = realPath(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  const hadSessionStart = existsSync(join(hooksRoot, SESSION_START_HOOK));
  const cwd = cwdOfHookInput(input);

  const reports = repairAtChatStart({ hooksRoot, cwd: cwd ? realPath(cwd) : undefined }, realDeps);
  const message = describeReports(reports);
  if (message) {
    process.stderr.write(`${message}\n`);
    process.stdout.write(`${hookOutput(message)}\n`);
  }
  // A cloud chat's start script installs for minutes; that path is not built here.
  if (!hadSessionStart && process.env.CLAUDE_CODE_REMOTE !== "true") {
    followSessionStart(hooksRoot, input);
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const message =
      "Minsky could not check at chat start whether the files compiled from .minsky/ are " +
      `there: ${reason}\nIf rules or guards seem missing, run: ${MANUAL_COMPILE_COMMAND}`;
    process.stderr.write(`${message}\n`);
    process.stdout.write(`${hookOutput(message)}\n`);
  }
  process.exit(0);
}

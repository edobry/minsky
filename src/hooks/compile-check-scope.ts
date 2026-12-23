/**
 * When the commit hook runs the compile check, and how it checks every target with one process
 * (mt#5934).
 *
 * The check is skipped when the commit stages nothing it reads. The list names whole folders, so
 * it can be checked by reading, and `compile-check-scope.test.ts` compares it with what the
 * compile command really loads: a new import from outside the list fails there. Nothing is
 * remembered between commits.
 */

import type { execAsync } from "@minsky/shared/exec";
import { log } from "@minsky/shared/logger";

/**
 * What `compile --check` compares (the sources and the outputs), the code that compiles, and the
 * files that decide how that code is loaded. An entry ending in `/` stands for everything below.
 *
 * The outputs are listed because a hand-edited output is out of date too.
 */
export const COMPILE_CHECK_INPUTS = [
  ".minsky/",
  ".claude/",
  ".cursor/",
  ".codex/",
  "CLAUDE.md",
  "AGENTS.md",
  "packages/",
  "src/commands/compile/",
  "src/adapters/shared/commands/compile/",
  "package.json",
  "bun.lock",
  "tsconfig.json",
];

export function isCompileCheckInput(path: string): boolean {
  return COMPILE_CHECK_INPUTS.some((input) =>
    input.endsWith("/") ? path.startsWith(input) : path === input
  );
}

/**
 * Whether the staged files can change the result of the compile check. True when git cannot be
 * read, so that the check then runs.
 *
 * No `--diff-filter` and no rename detection: deleting a source makes its output out of date,
 * and a moved file has to count under its old folder as well.
 */
export async function commitCanChangeOutputs(
  runGit: (args: string[]) => Promise<string>
): Promise<boolean> {
  try {
    const names = await runGit(["diff", "--cached", "--name-only", "--no-renames", "-z"]);
    return names.split("\0").some(isCompileCheckInput);
  } catch (error) {
    log.cli(`ℹ️ Could not read the staged files (${String(error)}); running the compile check.`);
    return true;
  }
}

/**
 * Whether one `compile --check` run finds every one of `targets` up to date.
 *
 * True only when the run exits 0 AND its output names each target. Anything else (a stale
 * output, a size limit, a crash, a timeout, a target the run left out) is false, and the caller
 * then checks target by target, which is what decides about the commit and words the refusal.
 */
export async function allTargetsUpToDate(
  targets: string[],
  projectRoot: string,
  exec: typeof execAsync,
  timeout: number
): Promise<boolean> {
  try {
    const { stdout } = await exec("bun run src/cli.ts compile --check", {
      cwd: projectRoot,
      timeout,
    });
    const lines = stdout.toString().split("\n");
    return targets.every((target) =>
      lines.some((line) => line.startsWith(`[compile] Target "${target}": `))
    );
  } catch (error) {
    log.cli(`ℹ️ Not every compile output is confirmed (${String(error).split("\n")[0]}).`);
    return false;
  }
}

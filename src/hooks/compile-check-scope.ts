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

import { isCompileCheckInput } from "./compile-check-inputs";

// The list lives in a module without imports, which a git hook loads before the install.
export { COMPILE_CHECK_INPUTS, isCompileCheckInput } from "./compile-check-inputs";

const CODEX_SKILLS = "codex-skills";
const LOCAL_SKILLS = ".agents/skills/";

/** The compiler reads the checkout. For staged Codex outputs, establish that
 * the bytes it checks also represent the index. Git's unstaged diff does not
 * include a file left untracked by an index-only deletion. */
async function checkStagedSkills(
  inspect: (path: string) => Promise<unknown>,
  runGit: (args: string[]) => Promise<string>
): Promise<boolean> {
  const paths = ["--no-renames", "-z", "--", LOCAL_SKILLS];
  const staged = await runGit(["diff", "--cached", "--name-status", ...paths]);
  if (!staged) return false;
  const changed = new Set((await runGit(["diff", "--name-only", ...paths])).split("\0"));
  const fields = staged.split("\0");
  for (let i = 0; i < fields.length - 1; i += 2) {
    const path = fields[i + 1];
    if (!path?.startsWith(LOCAL_SKILLS)) throw new Error("Cannot identify staged Codex output");
    if (fields[i] === "D") {
      try {
        await inspect(path);
      } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") continue;
        throw error;
      }
    } else if (!changed.has(path)) continue;
    throw new Error(
      `The staged Codex output is stale or unverifiable at ${path}. Reconcile the staged and working copies before committing.`
    );
  }
  return true;
}

/** Only the commit gate exempts a never-built ignored tree. A bare compile
 * still produces it, and a recovery copy means it has existed before. */
export async function commitCompileTargets(
  targets: string[],
  inspect: (path: string) => Promise<unknown>,
  runGit: (args: string[]) => Promise<string>
): Promise<string[]> {
  if (!targets.includes(CODEX_SKILLS)) return targets;
  if (await checkStagedSkills(inspect, runGit)) return targets;
  for (const path of [".agents/skills", ".agents/.minsky-skills"]) {
    try {
      await inspect(path);
      return targets;
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") return targets;
    }
  }
  try {
    if ((await runGit(["check-ignore", "--", LOCAL_SKILLS])).trim() !== LOCAL_SKILLS)
      return targets;
    if (await runGit(["ls-files", "--cached", "--", LOCAL_SKILLS])) return targets;
  } catch {
    // A non-ignored directory also returns nonzero. Keep the check on any uncertainty.
    return targets;
  }
  log.cli("Skipping the absent, ignored Codex skills tree. Run minsky compile to populate it.");
  return targets.filter((target) => target !== CODEX_SKILLS);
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

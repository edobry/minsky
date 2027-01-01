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

/**
 * Compile inputs whose staged bytes must match the working tree before
 * `runCompileCheck` compiles untracked outputs from disk (mt#7032).
 */
const RULE_AGENT_INPUT_SPECS = [".minsky/rules/", ".minsky/agents/", ".minsky/config.yaml"];

/**
 * Rules and agent targets whose outputs may be untracked + gitignored and
 * therefore compiled in place on disk during pre-commit rather than required
 * to be staged. Every probe checks BOTH ignore status and absence from the
 * git index so force-staged outputs stay on the strict `--check` path.
 */
const IN_PLACE_TARGET_PROBES: Readonly<
  Record<string, { ignoreProbe: string; trackedSpec: string }>
> = {
  "claude.md": { ignoreProbe: "CLAUDE.md", trackedSpec: "CLAUDE.md" },
  "agents.md": { ignoreProbe: "AGENTS.md", trackedSpec: "AGENTS.md" },
  "claude-rules": {
    ignoreProbe: ".claude/rules/_minsky-probe.md",
    trackedSpec: ".claude/rules/",
  },
  "cursor-rules-ts": {
    ignoreProbe: ".cursor/rules/_minsky-probe.mdc",
    trackedSpec: ".cursor/rules/*.mdc",
  },
  "claude-agents": {
    ignoreProbe: ".claude/agents/_minsky-probe.md",
    trackedSpec: ".claude/agents/",
  },
};

/**
 * Reject partially staged rule/agent/config inputs before compiling from the
 * working tree (mt#7032). Because `minsky compile` reads disk rather than the
 * git index, an unstaged fix to a staged rule (or an unstaged trim to a
 * sibling rule) would otherwise mask a broken or oversized staged commit.
 */
export async function assertStagedCompileInputsMatchWorktree(
  inspect: (path: string) => Promise<unknown>,
  runGit: (args: string[]) => Promise<string>
): Promise<void> {
  const pathArgs = ["--no-renames", "-z", "--", ...RULE_AGENT_INPUT_SPECS];
  const staged = await runGit(["diff", "--cached", "--name-status", ...pathArgs]);
  const changed = (await runGit(["diff", "--name-only", ...pathArgs])).split("\0").filter(Boolean);
  const changedSet = new Set(changed);
  const fields = staged.split("\0");
  for (let i = 0; i < fields.length - 1; i += 2) {
    const status = fields[i];
    const filePath = fields[i + 1];
    if (!status || !filePath) continue;
    if (status === "D") {
      try {
        await inspect(filePath);
      } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") continue;
        throw error;
      }
      throw new Error(
        `Staged compile input deletion at ${filePath} still exists in the working tree. ` +
          `Reconcile the staged and working copies before committing.`
      );
    }
    if (changedSet.has(filePath)) {
      throw new Error(
        `Staged compile input ${filePath} differs from the working tree. ` +
          `Stage or discard the unstaged change before committing.`
      );
    }
  }
  // Reject ANY unstaged working-tree edits under .minsky/rules/, .minsky/agents/, or
  // .minsky/config.yaml whenever a compile-affecting commit runs: working-tree config or
  // sibling rule/agent edits can alter target selection, rule selection, or aggregate
  // budgets and mask a broken or oversized staged input (mt#7032).
  if (changed.length > 0) {
    const firstUnstaged = changed[0];
    throw new Error(
      `Unstaged compile input change at ${firstUnstaged} differs from the index. ` +
        `Stage or discard it before committing.`
    );
  }
  const untrackedConfig = (
    await runGit(["ls-files", "--others", "--exclude-standard", "-z", "--", ".minsky/config.yaml"])
  )
    .split("\0")
    .filter(Boolean);
  if (untrackedConfig.length > 0) {
    throw new Error(
      `Untracked .minsky/config.yaml differs from the index and would alter compile target selection. ` +
        `Stage or remove it before committing.`
    );
  }
}

/**
 * Split compile targets into `inPlaceTargets` (outputs are gitignored and
 * absent from the git index, so pre-commit regenerates them on disk without
 * staging) and `checkedTargets` (still tracked, verified with `--check` only).
 * Preserves input ordering so `claude.md` remains ahead of `claude-rules`.
 */
export async function partitionIgnoredUntrackedTargets(
  targets: readonly string[],
  runGit: (args: string[]) => Promise<string>
): Promise<{ inPlaceTargets: string[]; checkedTargets: string[] }> {
  const inPlaceTargets: string[] = [];
  const checkedTargets: string[] = [];
  for (const target of targets) {
    const probe = IN_PLACE_TARGET_PROBES[target];
    if (!probe) {
      checkedTargets.push(target);
      continue;
    }
    try {
      const ignored = (await runGit(["check-ignore", "--", probe.ignoreProbe])).trim();
      if (ignored !== probe.ignoreProbe) {
        checkedTargets.push(target);
        continue;
      }
      const tracked = (await runGit(["ls-files", "--cached", "--", probe.trackedSpec])).trim();
      if (tracked.length > 0) {
        checkedTargets.push(target);
        continue;
      }
      inPlaceTargets.push(target);
    } catch {
      // intentional-swallow: non-ignored paths return exit 1 from `git check-ignore`;
      // on any uncertainty keep strict `--check` enforcement.
      checkedTargets.push(target);
    }
  }
  return { inPlaceTargets, checkedTargets };
}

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

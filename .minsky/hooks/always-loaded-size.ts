// The size of the always-loaded text (`CLAUDE.md`) at a commit, measured by compiling that
// commit's rule sources into a temporary folder.
//
// The growth gate read this size from the committed `CLAUDE.md` on GitHub. Once the generated
// files are no longer committed there is no such file to read, so the size comes from the
// sources: what the `claude.md` target reads (`.minsky/rules/` and the project's
// `.minsky/config.yaml`, which selects rules) is exported from the commit with `git archive`
// and compiled with the compiler of the checkout the gate runs in. The config file is only
// handed to the compile; nothing of it is printed. Nothing is written into a checkout: the
// export, the compiled file and the compile's report all live under one temporary folder,
// which is removed afterwards.
//
// One compiler measures both sides, so the difference is what the rule sources changed. A
// pull request that changes how the compiler assembles the file is not priced here.
//
// A measurement that fails is reported as a failure with its reason. It is never a size.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execWithPath } from "./types";
import type { ExecResult } from "./types";

/** The generated file whose size is measured. */
export const ALWAYS_LOADED_FILE = "CLAUDE.md";

/** The folder of rule sources, relative to the repository root. */
export const RULE_SOURCE_DIR = ".minsky/rules";

/** The project's config file, relative to the repository root. The compile reads its rule selection. */
export const PROJECT_CONFIG_FILE = ".minsky/config.yaml";

/** Everything the `claude.md` target reads from a checkout. */
const COMPILE_INPUTS = [RULE_SOURCE_DIR, PROJECT_CONFIG_FILE];

/** The compile target that writes {@link ALWAYS_LOADED_FILE}. */
const COMPILE_TARGET = "claude.md";

/** The variable the compile command reads for the path of its report of left-out sources. */
const COMPILE_REPORT_FILE_ENV = "COMPILE_REPORT_FILE";

/**
 * Limit for both sides together, the lookup of the repository root included. The hook is
 * registered with 90s. The limits of what runs before the measurement add up to 56s: the git
 * lookups that resolve the target and the repository (2 x 3s, 3 x 5s), the pull request (10s)
 * and its file list (15s), and the merge-base (10s). With this limit the sum is 76s, so a
 * measurement that runs out of time still answers with a denial instead of being ended. A second
 * ask of GitHub adds up to 10s: the gate then shortens the asks after it.
 */
export const MEASURE_LIMIT_MS = 20_000;

const GIT_STEP_LIMIT_MS = 5_000;
const GIT_FETCH_LIMIT_MS = 8_000;
const COMPILE_STEP_LIMIT_MS = 10_000;

/** A rule over the per-rule ceiling, as the compile reports it. */
export interface PerRuleViolation {
  id: string;
  size: number;
}

export interface CommandOptions {
  cwd: string;
  timeout: number;
  env?: Record<string, string>;
}

export type RunCommand = (cmd: string[], options: CommandOptions) => ExecResult;

/** Runs a command and never throws: a spawn failure is a failed result with the message. */
export const runCommand: RunCommand = (cmd, { cwd, timeout, env }) => {
  try {
    const result = Bun.spawnSync(cmd, {
      cwd,
      timeout,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    });
    return {
      exitCode: result.exitCode ?? 1,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      timedOut: result.exitCode === null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, stdout: "", stderr: message, timedOut: false };
  }
};

const runGit: RunCommand = (cmd, { cwd, timeout }) => execWithPath(cmd, { cwd, timeout });

export interface MeasureDeps {
  /** Runs `git`. */
  git: RunCommand;
  /** Runs the compiler and `tar`. */
  run: RunCommand;
  nowMs: () => number;
  /** The folder the temporary folder is made in. */
  tempParent: string;
}

export const realMeasureDeps: MeasureDeps = {
  git: runGit,
  run: runCommand,
  nowMs: () => Date.now(),
  tempParent: tmpdir(),
};

export interface SideSize {
  bytes: number;
  perRuleViolations: PerRuleViolation[];
}

export type GrowthMeasurement =
  | { ok: true; head: SideSize; base: SideSize; elapsedMs: number }
  | { ok: false; reason: string; elapsedMs: number };

export interface MeasureRequest {
  /**
   * A folder inside a checkout of the repository that holds both commits, or can fetch them
   * from `origin`. It may be a subfolder: the checkout's top-level folder is looked up.
   */
  repoDir: string;
  /** The checkout whose compiler (`src/cli.ts`) does the compiling. Default: that top-level folder. */
  compilerDir?: string;
  headSha: string;
  baseSha: string;
  limitMs?: number;
}

/** The compile's per-rule violations in its printed result, or `null` when there is no such result. */
export function parsePerRuleViolations(stdout: string): PerRuleViolation[] | null {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.slice(start, end + 1));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const raw = (parsed as { perRuleViolations?: unknown }).perRuleViolations;
  if (!Array.isArray(raw)) return null;
  const violations: PerRuleViolation[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object") continue;
    const { id, size } = entry as { id?: unknown; size?: unknown };
    if (typeof id === "string" && id.length > 0 && typeof size === "number") {
      violations.push({ id, size });
    }
  }
  return violations;
}

export interface LeftOutSource {
  name: string;
  /** What is wrong with the source, as the compile says it. Empty when it gave none. */
  reason: string;
}

/** The sources the compile left out, or `null` when the report cannot be read. */
export function readSkippedSources(reportPath: string): LeftOutSource[] | null {
  let text: string;
  try {
    text = readFileSync(reportPath, "utf-8");
  } catch {
    return null;
  }
  try {
    const sources = (JSON.parse(text) as { skippedSources?: unknown } | null)?.skippedSources;
    if (!Array.isArray(sources)) return null;
    return sources.map((source) => {
      const { name, reason } = (source ?? {}) as { name?: unknown; reason?: unknown };
      return {
        name: typeof name === "string" ? name : "(unnamed)",
        reason: typeof reason === "string" ? reason : "",
      };
    });
  } catch {
    return null;
  }
}

class MeasureFailure extends Error {}

function lastLines(text: string): string {
  return text.trim().split("\n").slice(-3).join(" | ");
}

/**
 * Measure the compiled size of the always-loaded file at two commits. Both sides are measured
 * the same way, whether or not the generated file is committed at either.
 */
export function measureGrowth(
  request: MeasureRequest,
  deps: MeasureDeps = realMeasureDeps
): GrowthMeasurement {
  const { headSha, baseSha, limitMs = MEASURE_LIMIT_MS } = request;
  // Set first thing in the `try` below; every git call and the default compiler use it.
  let repoDir = request.repoDir;
  let compilerDir = request.compilerDir ?? request.repoDir;
  const startMs = deps.nowMs();
  const elapsed = () => deps.nowMs() - startMs;

  const step = (what: string, stepLimitMs: number): number => {
    const remaining = limitMs - elapsed();
    if (remaining <= 0) {
      throw new MeasureFailure(`the time limit of ${limitMs} ms ran out before ${what}`);
    }
    return Math.min(stepLimitMs, remaining);
  };

  const mustSucceed = (what: string, result: ExecResult): ExecResult => {
    if (result.timedOut) throw new MeasureFailure(`${what} ran into its time limit`);
    if (result.exitCode !== 0) {
      throw new MeasureFailure(
        `${what} failed (exit ${result.exitCode}): ${lastLines(result.stderr || result.stdout)}`
      );
    }
    return result;
  };

  const hasCommit = (sha: string): boolean =>
    deps.git(["git", "cat-file", "-e", `${sha}^{commit}`], {
      cwd: repoDir,
      timeout: step(`looking up commit ${sha}`, GIT_STEP_LIMIT_MS),
    }).exitCode === 0;

  const measureSide = (side: "head" | "base", sha: string, root: string): SideSize => {
    const label = `${side} (${sha.slice(0, 12)})`;
    if (!hasCommit(sha)) {
      const fetched = deps.git(["git", "fetch", "--no-tags", "--quiet", "origin", sha], {
        cwd: repoDir,
        timeout: step(`fetching commit ${sha}`, GIT_FETCH_LIMIT_MS),
      });
      if (!hasCommit(sha)) {
        throw new MeasureFailure(
          `commit ${sha} of ${side} is not in ${repoDir} and could not be fetched from origin` +
            `${fetched.timedOut ? " (time limit)" : ""}: ${lastLines(fetched.stderr)}`
        );
      }
    }

    const sideDir = join(root, side);
    const sourceDir = join(sideDir, "src");
    const outDir = join(sideDir, "out");
    mkdirSync(join(sourceDir, RULE_SOURCE_DIR), { recursive: true });
    mkdirSync(outDir, { recursive: true });

    const listed = mustSucceed(
      `listing the compile's inputs at ${label}`,
      deps.git(["git", "ls-tree", "--name-only", sha, "--", ...COMPILE_INPUTS], {
        cwd: repoDir,
        timeout: step(`listing the compile's inputs at ${label}`, GIT_STEP_LIMIT_MS),
      })
    );
    // Only what the commit holds is exported: `git archive` fails on a path that is not there.
    // A commit without the rules folder has no rules: the empty folder made above is compiled.
    const present = COMPILE_INPUTS.filter((path) => listed.stdout.split("\n").includes(path));
    if (present.length > 0) {
      const tarPath = join(sideDir, "inputs.tar");
      mustSucceed(
        `exporting the compile's inputs at ${label}`,
        deps.git(["git", "archive", "--format=tar", "-o", tarPath, sha, "--", ...present], {
          cwd: repoDir,
          timeout: step(`exporting the compile's inputs at ${label}`, GIT_STEP_LIMIT_MS),
        })
      );
      mustSucceed(
        `unpacking the compile's inputs of ${label}`,
        deps.run(["tar", "-xf", tarPath, "-C", sourceDir], {
          cwd: sideDir,
          timeout: step(`unpacking the compile's inputs of ${label}`, GIT_STEP_LIMIT_MS),
        })
      );
    }

    const outPath = join(outDir, ALWAYS_LOADED_FILE);
    const reportPath = join(sideDir, "report.json");
    const compiled = mustSucceed(
      `the compile of ${label}`,
      deps.run(
        [
          process.execPath,
          "run",
          join(compilerDir, "src", "cli.ts"),
          "compile",
          "--target",
          COMPILE_TARGET,
          "--output",
          outPath,
        ],
        {
          cwd: sourceDir,
          timeout: step(`the compile of ${label}`, COMPILE_STEP_LIMIT_MS),
          env: { [COMPILE_REPORT_FILE_ENV]: reportPath },
        }
      )
    );

    // The compile exits 0 when it leaves a broken source out. Its report says which.
    const skipped = readSkippedSources(reportPath);
    if (skipped === null) {
      throw new MeasureFailure(`the compile of ${label} wrote no report of left-out sources`);
    }
    if (skipped.length > 0) {
      const named = skipped.map(({ name, reason }) =>
        reason ? `"${name}" (${lastLines(reason)})` : `"${name}"`
      );
      throw new MeasureFailure(`rule source ${named.join(", ")} cannot be read at ${label}`);
    }
    if (!existsSync(outPath)) {
      throw new MeasureFailure(`the compile of ${label} wrote no ${ALWAYS_LOADED_FILE}`);
    }
    const perRuleViolations = parsePerRuleViolations(compiled.stdout);
    if (perRuleViolations === null) {
      throw new MeasureFailure(`the compile of ${label} printed no per-rule sizes`);
    }
    return { bytes: statSync(outPath).size, perRuleViolations };
  };

  let root: string | null = null;
  try {
    // The call may come from a subfolder: git pathspecs and `src/cli.ts` are relative to the
    // checkout's top-level folder.
    const topLevel = mustSucceed(
      `looking up the repository root of ${request.repoDir}`,
      deps.git(["git", "rev-parse", "--show-toplevel"], {
        cwd: request.repoDir,
        timeout: step("looking up the repository root", GIT_STEP_LIMIT_MS),
      })
    ).stdout.trim();
    if (topLevel.length === 0) {
      throw new MeasureFailure(`git gave no repository root for ${request.repoDir}`);
    }
    repoDir = topLevel;
    compilerDir = request.compilerDir ?? topLevel;
    root = mkdtempSync(join(deps.tempParent, "minsky-always-loaded-"));
    const head = measureSide("head", headSha, root);
    const base = measureSide("base", baseSha, root);
    return { ok: true, head, base, elapsedMs: elapsed() };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, reason, elapsedMs: elapsed() };
  } finally {
    if (root !== null) {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // intentional-swallow: a leftover temporary folder does not change the measurement.
      }
    }
  }
}

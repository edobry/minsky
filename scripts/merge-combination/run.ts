/** Selects the checks for a combination, runs them and works out what is wrong with it. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CheckResult } from "@minsky/domain/session/merge-turn/combination-check";
// By path, and a file with built-in imports only: as the git hooks load it.
import {
  COMPILE_REPORT_FILE_ENV,
  MANUAL_COMPILE_COMMAND,
  describeSkippedSource,
  parseCompileReport,
} from "../../packages/domain/src/compile/run-checkout-compile";
import { machineLintPlaces, runInLintPlace, type LintPlaces } from "../../src/utils/machine-slots";
import { listTypecheckProjects } from "../../src/utils/typecheck-projects";
import { checkFormat, checkTypes, lint, NO_END, planTestRuns, runTests } from "./checks";
import { compareWithBase, joinOutcomes, runJobs } from "./compare";
import { Dependencies } from "./dependencies";
import {
  exec as execHere,
  installPackages,
  say,
  type Exec,
  type Finding,
  type Outcome,
} from "./install";
import { selectForFormat, selectForLint, selectTests, type Sides } from "./selection";

/** Other chats work on this machine at the same time. */
const MOST_PROCESSES = Math.max(2, Math.min(4, Math.floor(availableParallelism() / 2)));
/** For more findings than this, nobody reads which commits take part in each. */
const MOST_EXPLAINED = 10;

async function gitLines(exec: Exec, root: string, ...args: string[]): Promise<string[]> {
  const { exitCode, stdout, stderr } = await exec(["git", ...args], root);
  if (exitCode !== 0) throw new Error(`git ${args[0]} failed: ${stderr.trim()}`);
  return stdout.split("\n").filter(Boolean);
}

export const GENERATE = MANUAL_COMPILE_COMMAND.split(" ");

/**
 * The compile with the place for its report in front. `Exec` takes no variables, and the programs
 * of a push check get a cleaned environment, so the variable is set by `env` for this one command.
 */
export function generateCommand(reportPath: string): string[] {
  return ["/usr/bin/env", `${COMPILE_REPORT_FILE_ENV}=${reportPath}`, ...GENERATE];
}

/**
 * Writes the files that are compiled from `.minsky/` into `root` (`CLAUDE.md`, `AGENTS.md`, the
 * folders under `.claude/`, `.cursor/rules/`), from the sources and with the code of that tree.
 * Tests read those files, so this runs after the installation and before any check.
 *
 * The installation runs the same compile through `prepare`. That is not relied on here: outside
 * CI a compile that fails there does not fail the installation, and a tree that keeps its
 * packages (`push-check/tree.ts`) gets no installation at all.
 *
 * Exit code 0 is not enough. A compile that cannot read a source leaves it out and still exits 0,
 * and while one rule source cannot be read it writes no file generated from rules at all: the
 * files are then missing, or those of the commit checked before. So the compile's own report is
 * read (the protocol of `run-checkout-compile.ts`), and a source it left out is a problem that
 * names it. A compile that writes no report is one from before the report existed: as in that
 * protocol, it counts as having left nothing out.
 */
export async function generateFiles(exec: Exec, root: string): Promise<Outcome> {
  const folder = mkdtempSync(join(tmpdir(), "generate-files-"));
  const reportPath = join(folder, "report.json");
  try {
    const { exitCode, stdout, stderr } = await exec(generateCommand(reportPath), root);
    if (exitCode !== 0) {
      const lines = `${stdout}\n${stderr}`.split("\n").filter((line) => line.trim() !== "");
      const problem =
        `generating the files compiled from .minsky/ failed (exit code ${exitCode}): ` +
        `${lines.slice(-5).join("\n")}`;
      return { findings: [], problem };
    }
    const report = existsSync(reportPath)
      ? parseCompileReport(String(readFileSync(reportPath)))
      : null;
    const leftOut = report?.skippedSources ?? [];
    if (leftOut.length === 0) return { findings: [] };
    const problem =
      `generating the files compiled from .minsky/ left out ${leftOut.length} source(s) that ` +
      `cannot be read, so their files are missing or those of an earlier commit: ` +
      `${leftOut.map(describeSkippedSource).join("; ")}`;
    return { findings: [], problem };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function typeCheckJobs(exec: Exec, root: string): Promise<(() => Promise<Outcome>)[]> {
  const { projects } = await listTypecheckProjects(root);
  return projects.map(
    ({ tsconfig }) =>
      () =>
        checkTypes(exec, root, tsconfig)
  );
}

/** Projects with packages of their own, such as `infra`, are not checked. Says so if it matters. */
async function noteSkippedProjects(root: string, sides: Sides): Promise<string[]> {
  const { skipped } = await listTypecheckProjects(root);
  const changed = [...sides.pullRequest, ...sides.base];
  return skipped
    .filter(({ project }) => changed.some((file) => file.startsWith(`${dirname(project)}/`)))
    .map(({ project }) => `the types of ${project} were not checked: it needs its own packages`);
}

export interface Commits {
  mergeBase: string;
  base: string;
  head: string;
}

/** Only a full merge check asks for priority. Push checks share lint(), but not this wrapper. */
export async function mergeLint(
  exec: Exec,
  root: string,
  files: string[] | undefined,
  places: () => LintPlaces
): Promise<Outcome> {
  if (files !== undefined) return lint(exec, root, files);
  const { result, waitedForPlaceMs, ranWithoutPlace, priorityUnavailable } = await runInLintPlace(
    places(),
    () => lint(exec, root),
    undefined,
    () => say("waiting for a full ESLint place on this machine"),
    "merge"
  );
  if (priorityUnavailable) say("ESLint merge priority unavailable, using ordinary admission");
  if (ranWithoutPlace) {
    say(`ESLint ran without a place (${ranWithoutPlace}) after ${waitedForPlaceMs} ms`);
  } else if (waitedForPlaceMs > 0) {
    say(`ESLint waited ${waitedForPlaceMs} ms for a place`);
  }
  return result;
}

/** Runs everything that the combination needs, in `root`. */
async function checkTree(
  exec: Exec,
  root: string,
  tests: string[],
  files: string[],
  sides: Sides,
  places: () => LintPlaces
) {
  const forLint = selectForLint(files, sides);
  const forFormat = selectForFormat(files, sides);
  const name = (selected?: string[]): string => (selected ? `${selected.length} files` : "all");
  say(`tests: ${tests.length} files, lint: ${name(forLint)}, format: ${name(forFormat)}`);

  const weights: Record<string, number> = JSON.parse(
    readFileSync(join(root, "scripts/ci/test-shard-weights.json"), "utf8") as string
  );
  const suspects: Finding[] = [];
  const testJobs = planTestRuns(tests, weights, MOST_PROCESSES).map(
    (part) => async (): Promise<Outcome> => {
      suspects.push(...(await runTests(exec, root, part)).failed);
      return { findings: [] };
    }
  );
  const outcomes = await runJobs(
    [
      // The longest first, so that nothing long is left for the end.
      ...testJobs,
      () => mergeLint(exec, root, forLint, places),
      () => checkFormat(exec, root, forFormat),
      ...(await typeCheckJobs(exec, root)),
    ],
    MOST_PROCESSES
  );
  return { ...joinOutcomes(outcomes), suspects };
}

/** Runs the test files again, each in a process of its own. */
export async function repeatAlone(exec: Exec, root: string, files: string[]): Promise<Finding[]> {
  const jobs = files.map((file) => async () => (await runTests(exec, root, [file])).failed);
  return (await runJobs(jobs, MOST_PROCESSES)).flat();
}

/**
 * The same faults, looked for in the base branch alone.
 *
 * @param tests Runs the failing test files that the base has too, in `folder`. Another one where
 *   it matters how they run, such as in which time zone each of them failed.
 */
export async function lookInBase(
  exec: Exec,
  root: string,
  folder: string,
  base: string,
  findings: Finding[],
  tests: (folder: string, files: string[]) => Promise<Finding[]> = (there, files) =>
    repeatAlone(exec, there, files)
): Promise<{ findings: Finding[]; problems: string[] }> {
  await gitLines(exec, root, "worktree", "add", "--quiet", "--detach", folder, base);
  const installed = await installPackages(folder, exec);
  if (installed.problem !== undefined) return { findings: [], problems: [installed.problem] };
  // Also when it is the base itself that has a source which cannot be read: what its checks
  // would read is then missing or old, so there is nothing sound to compare with, and no pass.
  const generated = await generateFiles(exec, folder);
  if (generated.problem !== undefined) return { findings: [], problems: [generated.problem] };

  const there = new Set(await gitLines(exec, folder, "ls-files"));
  const filesOf = (check: Finding["check"]): string[] =>
    findings.filter((f) => f.check === check && there.has(f.file)).map((f) => f.file);
  const outcomes = await runJobs<Outcome>(
    [
      async () => ({ findings: await tests(folder, filesOf("tests")) }),
      () => lint(exec, folder, filesOf("lint")),
      () => checkFormat(exec, folder, filesOf("format")),
      ...(filesOf("types").length > 0 ? await typeCheckJobs(exec, folder) : []),
    ],
    MOST_PROCESSES
  );
  return joinOutcomes([installed, ...outcomes]);
}

/** Commits that the base got since the pull request had all of it, and that this fault involves. */
async function explain(
  exec: Exec,
  root: string,
  { file, check }: Finding,
  { mergeBase, base }: Commits,
  sides: Sides,
  dependencies: Dependencies
): Promise<string[]> {
  const rules = check === "lint" ? sides.base.filter((f) => /^eslint/.test(f)) : [];
  const involved = [...new Set([...dependencies.partOf(file, sides.base), ...rules])];
  if (involved.length === 0) return [];
  const format = ["--first-parent", "--format=%h %s"];
  return gitLines(exec, root, "log", ...format, `${mergeBase}..${base}`, "--", ...involved);
}

/**
 * @param root The combined files, with their packages. The generated files are written here.
 * @param installed What the installation of those packages found.
 * @param folder Where the base branch alone can be put. It must not exist yet.
 */
export async function checkCombinedTree(
  root: string,
  installed: Outcome,
  folder: string,
  commits: Commits,
  exec: Exec = execHere,
  places: () => LintPlaces = machineLintPlaces
): Promise<CheckResult> {
  const { mergeBase, base, head } = commits;
  const generated = await generateFiles(exec, root);
  if (generated.problem !== undefined) return { problem: generated.problem };
  const changedBy = (side: string, ...filter: string[]): Promise<string[]> =>
    gitLines(exec, root, "diff", "--name-only", "--no-renames", ...filter, mergeBase, side);
  const sides: Sides = { pullRequest: await changedBy(head), base: await changedBy(base) };
  const removed = [
    ...(await changedBy(head, "--diff-filter=D")),
    ...(await changedBy(base, "--diff-filter=D")),
  ];
  say(`the pull request changes ${sides.pullRequest.length} files, the base ${sides.base.length}`);

  const files = await gitLines(exec, root, "ls-files");
  const dependencies = Dependencies.read(root, files, removed);
  const read = (file: string): string => String(readFileSync(join(root, file)));
  const tests = selectTests(files, sides, dependencies, read);
  const { findings, problems, suspects } = await checkTree(exec, root, tests, files, sides, places);
  if (problems.length > 0) return { problem: problems.join("\n") };
  findings.push(...installed.findings);
  say(`first run: ${findings.length + suspects.length} files with a fault`);

  const notes = await noteSkippedProjects(root, sides);
  if (suspects.length > 0) {
    const suspected = [...new Set(suspects.map(({ file }) => file))];
    const failedAgain = await repeatAlone(exec, root, suspected);
    findings.push(...failedAgain);
    const random = suspected.filter((file) => !failedAgain.some((f) => f.file === file));
    notes.push(...random.map((file) => `${file} failed once and passed alone: a random failure`));
    say(`repeated ${suspected.length} test files, ${random.length} passed`);
  }
  if (findings.length === 0) return { notes };

  const before = await lookInBase(exec, root, folder, base, findings);
  if (before.problems.length > 0) {
    return { problem: `could not look at the base alone: ${before.problems.join("\n")}` };
  }
  const { own, inherited } = compareWithBase(findings, before.findings);
  // Two processes that died say nothing about the base. This machine may be out of memory.
  const unclear = inherited.filter(({ details }) => details.some(({ id }) => id === NO_END));
  if (unclear.length > 0) {
    const names = unclear.map(({ file, details }) => `${file} ${details[0]?.text}`);
    return { problem: `tests without a result, on the base alone too: ${names.join("\n")}` };
  }
  notes.push(
    ...inherited.map(
      ({ check: name, file }) =>
        `${name} of ${file} fails on the base branch already (${base.slice(0, 9)}), so this pull ` +
        `request is not the cause`
    )
  );
  say(`compared with the base: ${own.length} new, ${inherited.length} were there before`);

  const failures = own.map(({ check: name, file, details }) => ({
    check: name,
    what: file,
    details: details.map(({ text }) => text),
    baseCommits: [] as string[],
  }));
  for (const [index, finding] of own.slice(0, MOST_EXPLAINED).entries()) {
    const baseCommits = await explain(exec, root, finding, commits, sides, dependencies);
    Object.assign(failures[index] ?? {}, { baseCommits });
  }
  return { failures, notes };
}

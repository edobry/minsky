/** Selects the checks for a pushed commit, runs them side by side and says how long each took. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { listTypecheckProjects } from "../../src/utils/typecheck-projects";
import {
  checkFormat,
  checkTypes,
  lint,
  NO_END,
  planTestRuns,
  runTests,
  type TypeChecker,
} from "../merge-combination/checks";
import { compareWithBase, joinOutcomes, runJobs } from "../merge-combination/compare";
import { Dependencies } from "../merge-combination/dependencies";
import type { Exec, Finding, Outcome } from "../merge-combination/install";
import { lookInBase, repeatAlone } from "../merge-combination/run";
import { runsAlways, selectForFormat, selectForLint } from "../merge-combination/selection";
import { realFs, type FsLike } from "../find-related-tests";
import type { Programs } from "./environment";
import { FactsCache } from "./facts";
import { selectForPush, type PushSelection } from "./selection";
import type { TreeState } from "./tree";

/** The zone of CI's main run, and the one of its second run: as far from it as a zone can be. */
export const TIME_ZONES: readonly string[] = ["UTC", "Pacific/Kiritimati"];

export interface PartTime {
  part: string;
  /** From the start of its first program to the end of its last. */
  ms: number;
  /** All its programs added up. More than `ms` when they ran side by side. */
  busyMs: number;
  programs: number;
}

export interface PushCheckResult {
  verdict: "pass" | "fail" | "no-result";
  /** `steps`: for a failing test, over how many imports it reaches the change. */
  failures: { check: string; file: string; details: string[]; steps?: number }[];
  notes: string[];
  /** Why there is no result. */
  problem?: string;
  parts: PartTime[];
  selection: {
    /** Why every test ran. Empty when the selection was used. */
    everything: string[];
    tests: string[];
    reached: number;
    always: number;
    /** See `PushSelection.bySteps`. */
    bySteps: number[];
    lint: number | "all";
    format: number | "all";
    /** Files that had to be read for the dependency map. The others were known. */
    filesRead: number;
  };
}

type Job = () => Promise<Outcome>;

export interface SuiteContext {
  root: string;
  tree: TreeState;
  selection: PushSelection;
  programs: Programs;
  processes: number;
  types: TypeChecker;
}

/**
 * One kind of check. To add one, for example the Python tests of a folder, write its programs here
 * and put it into {@link SUITES}: its time and its findings then show up like those of the others.
 */
export interface Suite {
  name: string;
  /** One entry for each program. They are started in the order of the suites, the longest first. */
  jobs(context: SuiteContext): Promise<Job[]> | Job[];
}

const testSuite = (timeZone: string): Suite => ({
  name: `tests ${timeZone}`,
  jobs({ root, selection, programs, processes }) {
    const weights: Record<string, number> = JSON.parse(
      String(readFileSync(join(root, "scripts/ci/test-shard-weights.json")))
    );
    const exec = programs.with({ TZ: timeZone });
    const mostParts = Math.max(1, Math.floor(processes / TIME_ZONES.length));
    return planTestRuns(selection.tests, weights, mostParts).map((part) => async () => ({
      findings: (await runTests(exec, root, part)).failed,
    }));
  },
});

const changedOnly = (tree: TreeState) => ({ pullRequest: tree.changed, base: [] });

export const SUITES: readonly Suite[] = [
  ...TIME_ZONES.map(testSuite),
  {
    name: "lint",
    // The linter of the whole repository starts helpers of its own. They count too.
    jobs: ({ root, tree, programs, processes }) => [
      () => lint(programs.exec, root, selectForLint(tree.files, changedOnly(tree)), processes),
    ],
  },
  {
    name: "format",
    jobs: ({ root, tree, programs }) => [
      () => checkFormat(programs.exec, root, selectForFormat(tree.files, changedOnly(tree))),
    ],
  },
  {
    name: "types",
    async jobs({ root, programs, types }) {
      const { projects } = await listTypecheckProjects(root);
      return projects.map(
        ({ tsconfig }) =>
          () =>
            checkTypes(programs.exec, root, tsconfig, types)
      );
    },
  },
];

class Stopwatch {
  readonly parts: PartTime[] = [];
  constructor(private readonly now: () => number) {}

  async time<T>(part: string, work: () => Promise<T>): Promise<T> {
    const startedAt = this.now();
    try {
      return await work();
    } finally {
      this.parts.push({
        part,
        ms: this.now() - startedAt,
        busyMs: this.now() - startedAt,
        programs: 0,
      });
    }
  }

  /** Wraps the programs of one part, so that they can run among those of other parts. */
  programs(part: string, jobs: Job[]): Job[] {
    let first: number | undefined;
    const entry: PartTime = { part, ms: 0, busyMs: 0, programs: jobs.length };
    this.parts.push(entry);
    return jobs.map((job) => async () => {
      const startedAt = this.now();
      first ??= startedAt;
      try {
        return await job();
      } finally {
        entry.busyMs += this.now() - startedAt;
        entry.ms = this.now() - first;
      }
    });
  }
}

/** A deleted file still counts as there, so that what imports it is found and fails. */
function withRemoved(root: string, removed: readonly string[], fs: FsLike): FsLike {
  const gone = new Set(removed.map((file) => `${root}/${file}`));
  return {
    ...fs,
    statSync: (path) =>
      gone.has(path) ? { isFile: () => true, isDirectory: () => false } : fs.statSync(path),
  };
}

export function readDependencies(
  root: string,
  tree: TreeState,
  cache: FactsCache,
  fs: FsLike = realFs
): Dependencies {
  return Dependencies.read(root, tree.files, tree.removed, withRemoved(root, tree.removed, fs), {
    factsOf: cache.factsOf,
    dataPathsInAllCode: true,
  });
}

export function select(root: string, tree: TreeState, cache: FactsCache): PushSelection {
  const dependencies = readDependencies(root, tree, cache);
  const always = (test: string): boolean =>
    cache.flag(test, "always", () => runsAlways(test, String(readFileSync(join(root, test)))));
  return selectForPush(tree.files, tree, dependencies, always);
}

export interface PushCheckInput {
  /** The files of the pushed commit, with their packages. */
  root: string;
  /** The newest commit that the push and the base branch both have. */
  mergeBase: string;
  tree: TreeState;
  programs: Programs;
  /** The most programs at once. */
  processes: number;
  types?: TypeChecker;
  /** Where the facts about files are kept between checks. */
  cachePath?: string;
  /** Where the base alone can be put when something fails. It must not exist. */
  baseFolder: string;
  now?: () => number;
  suites?: readonly Suite[];
}

const TEST_SUITE = /^tests /;

/** Test files that failed are run once more alone, in the zone they failed in. */
async function repeatTests(
  input: PushCheckInput,
  byZone: Map<string, Finding[]>
): Promise<{ failed: Finding[]; notes: string[] }> {
  const failed: Finding[] = [];
  const notes: string[] = [];
  for (const [zone, suspects] of byZone) {
    const files = [...new Set(suspects.map(({ file }) => file))];
    const exec = input.programs.with({ TZ: zone });
    const again = await repeatAlone(exec, input.root, files);
    failed.push(...again);
    const random = files.filter((file) => !again.some((finding) => finding.file === file));
    notes.push(...random.map((file) => `${file} failed once and passed alone (${zone})`));
  }
  return { failed, notes };
}

async function removeBase(exec: Exec, root: string, folder: string): Promise<void> {
  await exec(["git", "worktree", "remove", "--force", folder], root);
}

export async function checkPush(input: PushCheckInput): Promise<PushCheckResult> {
  const { root, tree, programs, processes, mergeBase } = input;
  const watch = new Stopwatch(input.now ?? (() => performance.now()));
  const cache = new FactsCache(input.cachePath, tree.contentOf);
  const selection = await watch.time("selection", async () => select(root, tree, cache));
  cache.save();

  const forLint = selectForLint(tree.files, changedOnly(tree));
  const forFormat = selectForFormat(tree.files, changedOnly(tree));
  const result: PushCheckResult = {
    verdict: "no-result",
    failures: [],
    notes: [],
    parts: watch.parts,
    selection: {
      everything: selection.everything,
      tests: selection.tests,
      reached: selection.reached,
      always: selection.always,
      bySteps: selection.bySteps,
      lint: forLint?.length ?? "all",
      format: forFormat?.length ?? "all",
      filesRead: cache.misses,
    },
  };

  const context: SuiteContext = {
    ...{ root, tree, selection, programs, processes },
    types: input.types ?? "tsgo",
  };
  const suspects = new Map<string, Finding[]>();
  const jobs: Job[] = [];
  for (const suite of input.suites ?? SUITES) {
    const own = await suite.jobs(context);
    const zone = TEST_SUITE.test(suite.name) ? suite.name.replace(TEST_SUITE, "") : undefined;
    const kept = own.map((job) => async (): Promise<Outcome> => {
      const outcome = await job();
      if (zone === undefined) return outcome;
      suspects.set(zone, [...(suspects.get(zone) ?? []), ...outcome.findings]);
      return { findings: [], problem: outcome.problem };
    });
    jobs.push(...watch.programs(suite.name, kept));
  }
  const { findings, problems } = joinOutcomes(await runJobs(jobs, processes));
  if (problems.length > 0) return { ...result, problem: problems.join("\n") };

  if ([...suspects.values()].some((found) => found.length > 0)) {
    const again = await watch.time("failing tests again", () => repeatTests(input, suspects));
    findings.push(...joinOutcomes([{ findings: again.failed }]).findings);
    result.notes.push(...again.notes);
  }
  if (findings.length === 0) return { ...result, verdict: "pass" };

  // The base branch may be broken already. Then this push is not the cause.
  const before = await watch.time("the same on the base", async () => {
    try {
      return await lookInBase(programs.exec, root, input.baseFolder, mergeBase, findings);
    } finally {
      await removeBase(programs.exec, root, input.baseFolder);
    }
  });
  if (before.problems.length > 0) {
    return {
      ...result,
      problem: `could not look at the base alone: ${before.problems.join("\n")}`,
    };
  }
  const { own, inherited } = compareWithBase(findings, before.findings);
  const unclear = inherited.filter(({ details }) => details.some(({ id }) => id === NO_END));
  if (unclear.length > 0) {
    const names = unclear.map(({ file }) => file).join(", ");
    return { ...result, problem: `tests without a result, on the base alone too: ${names}` };
  }
  result.notes.push(
    ...inherited.map(
      ({ check, file }) =>
        `${check} of ${file} fails on the base already (${mergeBase.slice(0, 9)})`
    )
  );
  const failures = own.map(({ check, file, details }) => ({
    check,
    file,
    details: details.map(({ text }) => text),
    ...(check === "tests" ? { steps: selection.stepsTo(file) } : {}),
  }));
  return { ...result, verdict: failures.length > 0 ? "fail" : "pass", failures };
}

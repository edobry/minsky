/**
 * Selects the checks for a pushed commit, runs them side by side and says how long each took.
 *
 * In two steps, see `./steps`: what gives the first verdict starts first, and the check tells of it
 * as soon as it is there. Everything else runs after it, for the final verdict.
 */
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
import { HOOKS_DIR } from "../run-tests-hooks";
import { ROOTS, shouldExclude } from "../run-tests-main";
import type { Programs } from "./environment";
import { FactsCache } from "./facts";
import { selectForPush, type Edge, type PushSelection } from "./selection";
import {
  dealNearestFirst,
  failuresAsTheyHappen,
  FIRST_STEP,
  splitSteps,
  type FirstStep,
  type FirstVerdict,
  type Steps,
} from "./steps";
import type { TreeState } from "./tree";

/** The zone of CI's main run, and the one of its second run: as far from it as a zone can be. */
export const TIME_ZONES: readonly string[] = ["UTC", "Pacific/Kiritimati"];

const MAIN_FOLDERS = ROOTS.map((root) => `${root.replace(/^\.\//, "")}/`);

/**
 * Whether CI runs this test file in its second zone too. There it runs the main list
 * (`run-tests-main.ts`) and the hooks, and not the suites of the web app, the services and the
 * lint rules. So does this check: a test that nobody ever ran in that zone would fail here for a
 * reason that is no fault of the push.
 */
export function inSecondZone(file: string): boolean {
  if (file.startsWith(`${HOOKS_DIR}/`)) return true;
  const inMainList = MAIN_FOLDERS.some((folder) => file.startsWith(folder));
  return inMainList && file.endsWith(".test.ts") && !shouldExclude(file);
}

export function testsIn(zone: string, tests: readonly string[]): string[] {
  return zone === TIME_ZONES[0] ? [...tests] : tests.filter(inSecondZone);
}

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
  /**
   * For a failing test, `steps`: over how many imports it reaches the change. `atLoad`: whether it
   * loads a changed file whenever it runs, see `PushSelection.atLoad`. `step`: 1 when step 1 ran
   * it and it failed there, so the first verdict had it; 2 when only step 2 found it. `edge`: how
   * it comes to depend on the change, see {@link Edge}. A test of step 2 with the edge `load`
   * failed in a zone that step 1 does not run it in.
   */
  failures: {
    check: string;
    file: string;
    details: string[];
    steps?: number;
    atLoad?: boolean;
    step?: 1 | 2;
    edge?: Edge;
  }[];
  notes: string[];
  /** Why there is no result. */
  problem?: string;
  /** None when the check ended before step 1 did. */
  first?: FirstVerdict;
  /** Only step 1 ran, because that was asked for. Then `verdict` is `no-result`: see `first`. */
  firstOnly?: true;
  parts: PartTime[];
  selection: {
    /** Why every test ran. Empty when the selection was used. */
    everything: string[];
    tests: string[];
    reached: number;
    always: number;
    /** See `PushSelection.bySteps`. */
    bySteps: number[];
    /** See `PushSelection.atLoad`. */
    atLoad: number;
    lint: number | "all";
    format: number | "all";
    /** Files that had to be read for the dependency map. The others were known. */
    filesRead: number;
  };
}

type Job = () => Promise<Outcome>;

/** What the check tells while it runs. Times are from its start, in milliseconds. */
export type CheckEvent =
  | { kind: "failure"; step: 1 | 2; zone: string; file: string; test: string; ms: number }
  /**
   * `left`: how many test files step 2 still runs, all zones together. `everything`: why every
   * test runs, when the selection was not used.
   */
  | { kind: "first"; first: FirstVerdict; left: number; everything: string[] };

export interface SuiteContext {
  root: string;
  tree: TreeState;
  selection: PushSelection;
  /** The selected tests by step and zone. */
  steps: Steps;
  programs: Programs;
  processes: number;
  types: TypeChecker;
  /** Tells of a failing test at the moment it fails. */
  failing(step: 1 | 2, zone: string): (file: string, test: string) => void;
}

/**
 * One kind of check. To add one, for example the Python tests of a folder, write its programs here
 * and put it into {@link SUITES}: its time and its findings then show up like those of the others.
 */
export interface Suite {
  name: string;
  /**
   * 1: it takes part in the first verdict, which waits for it. 2: it runs after everything of
   * step 1 has started.
   */
  step: 1 | 2;
  /** One entry for each program. They are started in the order of the suites, the longest first. */
  jobs(context: SuiteContext): Promise<Job[]> | Job[];
}

/**
 * The parts of the tests have names of their own for each step. `tests <zone>` was the name when
 * the check had one step and that part was every test of the zone: a time of today under that name
 * would be counted with those in the report, and would be another thing.
 */
const testSuite = (timeZone: string, step: 1 | 2): Suite => ({
  name: `${step === 1 ? "first tests" : "other tests"} ${timeZone}`,
  step,
  jobs({ root, steps, programs, processes, failing }) {
    const weights: Record<string, number> = JSON.parse(
      String(readFileSync(join(root, "scripts/ci/test-shard-weights.json")))
    );
    const tests = (step === 1 ? steps.first : steps.second)[timeZone] ?? [];
    const runs =
      step === 1
        ? // One group for each kind of program, then the nearest first. Half the programs: the
          // type checks, lint and format belong to the first verdict too.
          dealNearestFirst(
            tests,
            planTestRuns(tests, weights, 1),
            Math.max(1, Math.floor(processes / 2))
          )
        : planTestRuns(tests, weights, Math.max(1, Math.floor(processes / TIME_ZONES.length)));
    const tell = failing(step, timeZone);
    return runs.map((part) => async () => {
      const told = new Set<string>();
      const exec = programs.with(
        { TZ: timeZone },
        failuresAsTheyHappen(part, (file, test) => {
          told.add(file);
          tell(file, test);
        })
      );
      const { failed } = await runTests(exec, root, part);
      // A file that failed without a line of its own, such as one whose program died.
      for (const { file, details } of failed) {
        if (!told.has(file)) tell(file, details[0]?.text ?? "");
      }
      return { findings: failed };
    });
  },
});

const changedOnly = (tree: TreeState) => ({ pullRequest: tree.changed, base: [] });

/** In the order they start in: what the first verdict waits for, then the rest. */
export const SUITES: readonly Suite[] = [
  ...TIME_ZONES.map((zone) => testSuite(zone, 1)),
  {
    name: "lint",
    step: 1,
    // The linter of the whole repository starts helpers of its own. They count too.
    jobs: ({ root, tree, programs, processes }) => [
      () => lint(programs.exec, root, selectForLint(tree.files, changedOnly(tree)), processes),
    ],
  },
  {
    name: "format",
    step: 1,
    jobs: ({ root, tree, programs }) => [
      () => checkFormat(programs.exec, root, selectForFormat(tree.files, changedOnly(tree))),
    ],
  },
  {
    name: "types",
    step: 1,
    async jobs({ root, programs, types }) {
      const { projects } = await listTypecheckProjects(root);
      return projects.map(
        ({ tsconfig }) =>
          () =>
            checkTypes(programs.exec, root, tsconfig, types)
      );
    },
  },
  ...TIME_ZONES.map((zone) => testSuite(zone, 2)),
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
    foldersInQuotes: true,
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
  /** What the installation of the packages found: a `bun.lock` that does not fit. */
  installed?: Finding[];
  now?: () => number;
  suites?: readonly Suite[];
  /** What step 1 takes beside the tests that load a changed file. Another one to measure it. */
  firstStep?: FirstStep;
  /** Ends after step 1, with the first verdict and no final one. */
  firstOnly?: boolean;
  /** Told of every failing test as it fails, and of the first verdict. */
  onEvent?: (event: CheckEvent) => void;
  /** When the whole check began, by `now`: the first verdict counts from there. Default: now. */
  startedAt?: number;
}

const TEST_SUITE = /^(first|other) tests /;

type ByZone = Map<string, Finding[]>;

const filesOf = (findings: Finding[]): string[] => [...new Set(findings.map(({ file }) => file))];
const joined = (findings: Finding[]): Finding[] => joinOutcomes([{ findings }]).findings;

/** Test files that failed are run once more alone, in the zone they failed in. */
async function repeatTests(
  input: PushCheckInput,
  suspects: ByZone
): Promise<{ failed: ByZone; notes: string[] }> {
  const failed: ByZone = new Map();
  const notes: string[] = [];
  for (const [zone, suspected] of suspects) {
    const files = filesOf(suspected);
    if (files.length === 0) continue;
    const again = joined(await repeatAlone(input.programs.with({ TZ: zone }), input.root, files));
    if (again.length > 0) failed.set(zone, again);
    const random = files.filter((file) => !again.some((finding) => finding.file === file));
    notes.push(...random.map((file) => `${file} failed once and passed alone (${zone})`));
  }
  return { failed, notes };
}

/**
 * The failing tests on the base, each in the zone it failed in here: a test that the base breaks
 * in one zone only must not excuse, or be blamed for, what happens in the other.
 */
async function testsOnBase(
  programs: Programs,
  folder: string,
  there: string[],
  failed: ByZone
): Promise<ByZone> {
  const before: ByZone = new Map();
  for (const [zone, findings] of failed) {
    const files = filesOf(findings).filter((file) => there.includes(file));
    before.set(zone, joined(await repeatAlone(programs.with({ TZ: zone }), folder, files)));
  }
  return before;
}

/** One finding for each test file, and behind a fault the zone when it is not there in all. */
function acrossZones(byZone: ByZone): Finding[] {
  const all = [...byZone].flatMap(([zone, findings]) =>
    findings.map((finding) => {
      const everywhere = [...byZone.values()].every((others) =>
        others.some(({ file }) => file === finding.file)
      );
      if (everywhere && byZone.size === TIME_ZONES.length) return finding;
      const details = finding.details.map(({ id, text }) => ({ id, text: `${text} (${zone})` }));
      return { ...finding, details };
    })
  );
  return joined(all);
}

async function removeBase(exec: Exec, root: string, folder: string): Promise<void> {
  try {
    await exec(["git", "worktree", "remove", "--force", folder], root);
  } catch {
    // intentional-swallow: the check was stopped, and its programs start nothing any more. What
    // went wrong before this is what the caller has to hear. The next check clears the folder.
  }
}

const count = (byZone: Record<string, string[]>): number =>
  Object.values(byZone).reduce((sum, tests) => sum + tests.length, 0);

export async function checkPush(input: PushCheckInput): Promise<PushCheckResult> {
  const { root, tree, programs, processes, mergeBase } = input;
  const now = input.now ?? (() => performance.now());
  const startedAt = input.startedAt ?? now();
  const watch = new Stopwatch(now);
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
      atLoad: selection.atLoad,
      lint: forLint?.length ?? "all",
      format: forFormat?.length ?? "all",
      filesRead: cache.misses,
    },
  };

  const steps = splitSteps(selection, TIME_ZONES, testsIn, input.firstStep ?? FIRST_STEP);
  const context: SuiteContext = {
    ...{ root, tree, selection, steps, programs, processes },
    types: input.types ?? "tsgo",
    failing: (step, zone) => (file, test) =>
      input.onEvent?.({ kind: "failure", step, zone, file, test, ms: now() - startedAt }),
  };
  const suspects = new Map<string, Finding[]>();
  // The first verdict: from what step 1 found, as it found it.
  const inFirst: Outcome[] = [{ findings: input.installed ?? [] }];
  let firstLeft = 0;
  const sayFirst = (): void => {
    const { findings: found, problems } = joinOutcomes(inFirst);
    const failed = found.map(({ check, file, details }) => ({
      ...{ check, file },
      details: details.map(({ text }) => text),
    }));
    const verdict = problems.length > 0 ? "no-result" : failed.length > 0 ? "fail" : "pass";
    result.first = {
      ...{ verdict, ms: now() - startedAt, testFiles: count(steps.first), failed },
      ...(problems.length > 0 ? { problem: problems.join("\n") } : {}),
    };
    const left = input.firstOnly ? 0 : count(steps.second);
    input.onEvent?.({ kind: "first", first: result.first, left, everything: selection.everything });
  };
  const jobs: Job[] = [];
  for (const suite of input.suites ?? SUITES) {
    if (input.firstOnly && suite.step === 2) continue;
    const own = await suite.jobs(context);
    // A part without programs is left out: a time of nothing would count as a quick one.
    if (own.length === 0) continue;
    const zone = TEST_SUITE.test(suite.name) ? suite.name.replace(TEST_SUITE, "") : undefined;
    if (suite.step === 1) firstLeft += own.length;
    const kept = own.map((job) => async (): Promise<Outcome> => {
      const outcome = await job();
      if (zone !== undefined) {
        suspects.set(zone, [...(suspects.get(zone) ?? []), ...outcome.findings]);
      }
      if (suite.step === 1) {
        inFirst.push(outcome);
        firstLeft -= 1;
        if (firstLeft === 0) sayFirst();
      }
      return zone === undefined ? outcome : { findings: [], problem: outcome.problem };
    });
    jobs.push(...watch.programs(suite.name, kept));
  }
  // Nothing belongs to step 1: then its verdict is there at once, and says nothing.
  if (firstLeft === 0) sayFirst();
  const ran = joinOutcomes(await runJobs(jobs, processes));
  if (input.firstOnly) return { ...result, firstOnly: true, problem: result.first?.problem };
  if (ran.problems.length > 0) return { ...result, problem: ran.problems.join("\n") };
  const findings = joinOutcomes([
    { findings: [...(input.installed ?? []), ...ran.findings] },
  ]).findings;

  let failedTests: ByZone = new Map();
  if ([...suspects.values()].some((found) => found.length > 0)) {
    const again = await watch.time("failing tests again", () => repeatTests(input, suspects));
    failedTests = again.failed;
    result.notes.push(...again.notes);
  }
  if (findings.length === 0 && failedTests.size === 0) return { ...result, verdict: "pass" };

  // The base branch may be broken already. Then this push is not the cause.
  let testsBefore: ByZone = new Map();
  const all = [...findings, ...[...failedTests.values()].flat()];
  const before = await watch.time("the same on the base", async () => {
    try {
      return await lookInBase(
        ...([programs.exec, root, input.baseFolder, mergeBase, all] as const),
        async (folder, there) => {
          testsBefore = await testsOnBase(programs, folder, there, failedTests);
          return [];
        }
      );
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
  const others = compareWithBase(findings, before.findings);
  const ownTests: ByZone = new Map();
  const inheritedTests: Finding[] = [];
  for (const [zone, failed] of failedTests) {
    const compared = compareWithBase(failed, testsBefore.get(zone) ?? []);
    if (compared.own.length > 0) ownTests.set(zone, compared.own);
    inheritedTests.push(
      ...compared.inherited.map((finding) => ({ ...finding, file: `${finding.file} (${zone})` }))
    );
  }
  const own = [...others.own, ...acrossZones(ownTests)];
  const inherited = [...others.inherited, ...inheritedTests];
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
  // Step 1 had it: it ran the file in a zone where the file fails.
  const foundInFirst = (file: string): boolean =>
    [...ownTests].some(
      ([zone, found]) =>
        (steps.first[zone] ?? []).includes(file) && found.some((finding) => finding.file === file)
    );
  const failures = own.map(({ check, file, details }) => {
    const edge = check === "tests" ? selection.edgeTo(file) : undefined;
    return {
      check,
      file,
      details: details.map(({ text }) => text),
      ...(check === "tests"
        ? { steps: selection.stepsTo(file), atLoad: selection.loads(file) }
        : {}),
      // Not for the tests of a suite that the selection does not know.
      ...(edge === undefined
        ? {}
        : { step: foundInFirst(file) ? (1 as const) : (2 as const), edge }),
    };
  });
  return { ...result, verdict: failures.length > 0 ? "fail" : "pass", failures };
}

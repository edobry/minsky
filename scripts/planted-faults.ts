#!/usr/bin/env bun
/**
 * Plants faults on purpose and records whether the tests that are selected for a change find them.
 *
 * Compare the retired quick check's selection with the current pre-push gate
 * (`run-tests-gated.ts`). For each fault of `planted-faults.list.ts` this puts
 * the fault into a scratch copy of the repository, asks both which tests they would run, and runs
 * those until one fails. When none does, it runs the other tests that name the file. What the
 * results say and what this cannot see: docs/planted-faults.md.
 *
 *   bun scripts/planted-faults.ts                     every fault, then the comparison with the
 *                                                     table in docs/planted-faults.md
 *   bun scripts/planted-faults.ts --only <id>,<id>    some faults
 *   bun scripts/planted-faults.ts --full              test each miss separately with every test
 *   bun scripts/planted-faults.ts --full --write             put the new table into the document
 *
 * Scratch copies live in a fresh temp folder. With `--work <folder>`, results.json survives
 * cleanup. Pass `--resume` to continue an earlier run from that file.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readTextFileSync } from "@minsky/shared/fs";
import { NO_END, planTestRuns, runTests } from "./merge-combination/checks";
import { TEST_FILE } from "./merge-combination/dependencies";
import type { Exec, Finding } from "./merge-combination/install";
import { generateFiles } from "./merge-combination/run";
import { NOT_HERE } from "./merge-combination/selection";
import { FAULTS, type PlantedFault } from "./planted-faults.list";
import { cleanEnvironment, startPrograms, type Programs } from "./push-check/environment";
import { FactsCache } from "./push-check/facts";
import { inSecondZone, select } from "./push-check/run";
import { gitWith, readTree, type Git } from "./push-check/tree";
import {
  bunReportArgs,
  selectGateTests,
  readBunRunReport,
  selectedNothing,
} from "./run-tests-gated";
import { HOOKS_DIR } from "./run-tests-hooks";

// ---------------------------------------------------------------------------
// What is asked of a scratch copy, and what comes out
// ---------------------------------------------------------------------------

export const CHECKS = ["quick", "gate"] as const;
export type Check = (typeof CHECKS)[number];

export interface Selected {
  /** Every test file that the check would run. */
  tests: string[];
  /** Those that depend on the change or look at whole folders, the nearest first. */
  likely: string[];
  /** Why the check runs every test. Empty when it trusts its selection. */
  everything: string[];
}
export type Selections = Record<Check, Selected>;

/** Preserve the gate's full-list decision even when Bun selected only a subset. */
export function gateSelection(
  main: string[],
  selected: string[],
  selection: ReturnType<typeof selectGateTests>,
  nearest: (a: string, b: string) => number
): Selected {
  const full = selection.plan.base === null;
  const tests = full ? main : [...new Set([...selected, ...selection.folderTests])];
  return {
    tests,
    likely: tests.toSorted(nearest),
    everything: full ? [selection.plan.reason] : [],
  };
}

/** A copy of the repository that a fault can be planted in. */
export interface Scratch {
  /** False when the text to replace is not there exactly once: the fault is out of date. */
  plant(faults: readonly PlantedFault[]): Promise<boolean>;
  restore(): Promise<void>;
  select(): Promise<Selections>;
  /** The tests that name the changed file, wherever they are. */
  naming(fault: PlantedFault): string[];
  /** Runs these test files and returns those that fail. */
  run(tests: readonly string[]): Promise<string[]>;
  allTests(): string[];
}

export interface Result {
  id: string;
  /** Its text is not in the repository any more: nothing was measured. */
  outOfDate?: true;
  selections: Selections;
  /** For each check the first test of its selection that fails because of the fault. */
  caught: Partial<Record<Check, string>>;
  /** A test that fails because of the fault and that a check without a catch did not select. */
  elsewhere?: string;
  /** Every test ran, on this fault alone, and none failed because of it. */
  everyTestRan?: true;
  /**
   * Tests beside the file, or that name it, which fail in the copy without the fault too. One of
   * them may be the test that knows it.
   */
  blind?: string[];
  /** See `PlantedFault.harmless`. */
  harmless?: true;
  /** Until both checks had a failing test or nothing was left to run. */
  seconds: number;
}

export type Verdict =
  | "caught"
  /** A test fails that the check runs for other changes, and it did not select it. */
  | "selection fault"
  /** The only failing test found is in a suite that the check never runs. */
  | "suite not run"
  | "no test fails"
  /** The code behaves as before, because nothing can reach the changed case. */
  | "no fault"
  /** The tests that name the file pass, and the others did not run or could not. */
  | "not determined"
  | "out of date";

const inMainList = (file: string): boolean =>
  inSecondZone(file) && !file.startsWith(`${HOOKS_DIR}/`);

/** Whether a check runs this test for any change at all. */
export function everRuns(check: Check, test: string): boolean {
  return check === "gate" ? inMainList(test) : !NOT_HERE.some((folder) => test.startsWith(folder));
}

export function verdictOf(result: Result, check: Check): Verdict {
  if (result.outOfDate) return "out of date";
  if (result.caught[check] !== undefined) return "caught";
  if (failingTest(result) === undefined) {
    if (result.harmless) return "no fault";
    return result.everyTestRan && !result.blind?.length ? "no test fails" : "not determined";
  }
  return missedInReach(result, check) ? "selection fault" : "suite not run";
}

/** A test that the fault makes fail, whoever selected it. */
export function failingTest({ caught, elsewhere }: Result): string | undefined {
  return caught.gate ?? caught.quick ?? elsewhere;
}

/** Whether a failing test is known that the check runs for other changes. */
function missedInReach({ caught, elsewhere }: Result, check: Check): boolean {
  const failing = [caught.gate, caught.quick, elsewhere];
  return failing.some((test) => test !== undefined && everRuns(check, test));
}

// ---------------------------------------------------------------------------
// One fault
// ---------------------------------------------------------------------------

const NOTHING: Selected = { tests: [], likely: [], everything: [] };
/** The first tests are few, because most faults are found by a test beside the changed file. */
const BATCHES = [40, 160, 400];

/** Remembers which tests fail in the copy without any fault: they say nothing about one. */
export type Clean = Map<string, boolean>;

/** See {@link Result.blind}. */
function blindFor(fault: PlantedFault, named: readonly string[], clean: Clean): string[] {
  const near = (test: string): boolean =>
    named.includes(test) || test.startsWith(`${fault.folder}/`);
  return [...clean].flatMap(([test, passes]) => (!passes && near(test) ? [test] : []));
}

/** The first of `failed` that fails again alone, and does not fail without the fault. */
async function firstCausedBy(
  faults: readonly PlantedFault[],
  failed: readonly string[],
  scratch: Scratch,
  clean: Clean
): Promise<string | undefined> {
  for (const test of failed) {
    if ((await scratch.run([test])).length === 0) continue;
    if (!clean.has(test)) {
      await scratch.restore();
      clean.set(test, (await scratch.run([test])).length === 0);
      await scratch.plant(faults);
    }
    if (clean.get(test)) return test;
  }
  return undefined;
}

export async function judge(
  fault: PlantedFault,
  scratch: Scratch,
  clean: Clean = new Map(),
  now: () => number = () => performance.now()
): Promise<Result> {
  const startedAt = now();
  const result: Result = {
    id: fault.id,
    selections: { quick: NOTHING, gate: NOTHING },
    caught: {},
    seconds: 0,
    ...(fault.harmless === undefined ? {} : { harmless: true }),
  };
  try {
    if (!(await scratch.plant([fault]))) return { ...result, outOfDate: true };
    result.selections = await scratch.select();
    const named = scratch.naming(fault);
    const ran = new Set<string>();
    const open = (): Check[] => CHECKS.filter((check) => result.caught[check] === undefined);
    /** What a check that has caught nothing yet would still run, the likely ones first. */
    const left = (): string[] => {
      const wanted = open().flatMap((check) => {
        const { likely, tests } = result.selections[check];
        const selected = new Set(tests);
        return [...likely.filter((test) => selected.has(test)), ...tests];
      });
      const near = wanted.filter((test) => named.includes(test));
      return [...new Set([...near, ...wanted])].filter((test) => !ran.has(test));
    };
    for (let round = 0; open().length > 0 && left().length > 0; round += 1) {
      const batch = left().slice(0, BATCHES[round] ?? BATCHES.at(-1));
      for (const test of batch) ran.add(test);
      const failed = await scratch.run(batch);
      for (const check of open()) {
        // A test that one check has caught it with counts for the other too, when it selects it.
        const known = failingTest(result);
        const selected = new Set(result.selections[check].tests);
        const own = failed.filter((test) => selected.has(test));
        result.caught[check] =
          known !== undefined && own.includes(known)
            ? known
            : await firstCausedBy([fault], own, scratch, clean);
      }
    }
    // Also when the only failing test is of a suite that a check never runs: one that it does run
    // for other changes may fail as well.
    const unexplained = open().filter((check) => !missedInReach(result, check));
    if (unexplained.length > 0) {
      const wanted = (test: string): boolean =>
        failingTest(result) === undefined || unexplained.some((check) => everRuns(check, test));
      const others = named.filter((test) => !ran.has(test) && wanted(test));
      const failed = await scratch.run(others);
      result.elsewhere = await firstCausedBy([fault], failed, scratch, clean);
      noteElsewhere(result);
    }
    if (failingTest(result) === undefined) result.blind = blindFor(fault, named, clean);
  } finally {
    await scratch.restore();
    result.seconds = Math.round((now() - startedAt) / 1000);
  }
  return result;
}

/** A check that runs every test has selected the one that was found elsewhere. */
function noteElsewhere(result: Result): void {
  const { elsewhere } = result;
  if (elsewhere === undefined) return;
  for (const check of CHECKS) {
    if (result.selections[check].tests.includes(elsewhere)) result.caught[check] ??= elsewhere;
  }
}

export function needsFull(result: Result): boolean {
  return (
    !result.outOfDate &&
    !result.everyTestRan &&
    !result.harmless &&
    CHECKS.some((check) => result.caught[check] === undefined)
  );
}

/** A passing combination cannot rule out two faults masking each other. */
export async function judgeWithEveryTest(
  faults: readonly PlantedFault[],
  results: readonly Result[],
  scratch: Scratch,
  clean: Clean = new Map()
): Promise<Result[]> {
  const judged: Result[] = [];
  for (const fault of faults) {
    const before = results.find(({ id }) => id === fault.id);
    if (before === undefined) continue;
    try {
      if (!(await scratch.plant([fault]))) throw new Error(`Cannot plant ${fault.id}`);
      const failed = await scratch.run(scratch.allTests());
      const after = { ...before, caught: { ...before.caught }, everyTestRan: true as const };
      // A main-suite witness demonstrates a miss even for the narrower gate.
      const ordered = failed.toSorted((a, b) => Number(inMainList(b)) - Number(inMainList(a)));
      const witness = await firstCausedBy([fault], ordered, scratch, clean);
      if (witness !== undefined) after.elsewhere = witness;
      noteElsewhere(after);
      after.blind = blindFor(fault, scratch.naming(fault), clean);
      judged.push(after);
    } finally {
      await scratch.restore();
    }
  }
  return judged;
}

// ---------------------------------------------------------------------------
// The scratch copy
// ---------------------------------------------------------------------------

/** What the copy lacks: these tests would be selected for every file that the list names. */
const OWN_FILES = /^planted-faults/;
/** Tests that need a database, Docker or programs of their own. No run here can have them. */
const NEED_MORE = ["tests/integration/", "infra/", ".claude/", ".codex/", "cockpit-"];
/** What `package.json` puts before the tests of these suites. */
const MORE_PRELOADS: Record<string, string> = {
  "evals/feasibility/vercel/": "keychain-stub.ts",
  "evals/feasibility/vercel_harbor/": "ci-adapter-stub.mjs",
};
/**
 * Loaded before the tests in place of what they contain, so that a run with bun's own selection
 * says which files it selects, and takes no time for it.
 */
const EMPTY_TESTS = `Bun.plugin({
  name: "empty tests",
  setup(build) {
    build.onLoad({ filter: /\\.test\\.ts$/ }, () => ({
      contents: 'import { test } from "bun:test"; test("selected", () => {});',
      loader: "ts",
    }));
  },
});
`;

export function confirmedFailures(failed: Finding[]): Set<string> {
  for (const { file, details } of failed) {
    if (details.some(({ id }) => id === NO_END)) {
      throw new Error(`Incomplete test run for ${file}`);
    }
  }
  return new Set(failed.map(({ file }) => file));
}

export class ScratchTree implements Scratch {
  private readonly git: Git;
  private readonly original = new Map<string, string>();
  private readonly weights: Record<string, number>;
  private files: string[] = [];
  private texts: Map<string, string> | undefined;
  private base = "";

  private constructor(
    private readonly root: string,
    private readonly programs: Programs,
    private readonly processes: number
  ) {
    this.git = gitWith(programs.exec);
    this.weights = JSON.parse(this.read("scripts/ci/test-shard-weights.json"));
  }

  /** Copies the files of `source` to `root`, packages included, as a repository of one commit. */
  static async make(
    source: string,
    root: string,
    programs: Programs,
    processes: number
  ): Promise<ScratchTree> {
    mkdirSync(root);
    const entries = readdirSync(source).filter((name) => name !== ".git");
    // Shares the blocks of the originals where the file system can, so that it is quick and small.
    const copy = process.platform === "darwin" ? ["cp", "-cR"] : ["cp", "-R", "--reflink=auto"];
    await succeed(
      programs.exec,
      [...copy, ...entries.map((name) => join(source, name)), root],
      root
    );
    // As `ci.yml` does it: these packages are not among those of the repository.
    const install = ["bun", "install", "--cwd", "deploy/minikube", "--frozen-lockfile"];
    await succeed(programs.exec, [...install, "--ignore-scripts", "--no-progress"], root);
    for (const name of readdirSync(join(root, "scripts"))) {
      if (OWN_FILES.test(name)) rmSync(join(root, "scripts", name));
    }
    const tree = new ScratchTree(root, programs, processes);
    const author = ["-c", "user.name=planted", "-c", "user.email=planted@example.invalid"];
    await tree.git(root, "init", "--quiet", "--initial-branch=main");
    await tree.git(root, "add", "--all");
    await tree.git(root, ...author, "commit", "--quiet", "--no-verify", "--message=base");
    // Both checks compare with the newest main that they know of.
    await tree.git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    tree.base = (await tree.git(root, "rev-parse", "HEAD")).trim();
    tree.files = (await tree.git(root, "ls-files")).split("\n").filter(Boolean);
    return tree;
  }

  private read(file: string): string {
    return readTextFileSync(join(this.root, file));
  }

  /** The hooks and rules that programs read are compiled from these sources. */
  private async compile(files: Iterable<string>): Promise<void> {
    if (![...files].some((file) => file.startsWith(".minsky/"))) return;
    const { problem } = await generateFiles(this.programs.exec, this.root);
    if (problem !== undefined) throw new Error(problem);
  }

  async plant(faults: readonly PlantedFault[]): Promise<boolean> {
    for (const { folder, name, find, replace } of faults) {
      const file = `${folder}/${name}`;
      const text = existsSync(join(this.root, file)) ? this.read(file) : "";
      if (text.split(find).length !== 2) return false;
      if (!this.original.has(file)) this.original.set(file, text);
      writeFileSync(
        join(this.root, file),
        text.replace(find, () => replace)
      );
    }
    await this.compile(this.original.keys());
    return true;
  }

  async restore(): Promise<void> {
    const planted = [...this.original];
    for (const [file, text] of planted) writeFileSync(join(this.root, file), text);
    this.original.clear();
    // What a test left behind, tracked files included.
    await this.git(this.root, "checkout", "--quiet", "--force", "HEAD");
    await this.git(this.root, "clean", "--quiet", "-fd");
    await this.compile(planted.map(([file]) => file));
  }

  async select(): Promise<Selections> {
    const state = await readTree(this.git, this.root, this.base);
    const cache = new FactsCache(`${this.root}.facts.json`, state.contentOf);
    const quick = select(this.root, state, cache);
    cache.save();
    const reached = quick.tests.filter((test) => quick.edgeTo(test) !== "none");
    const mainList = this.files.filter(inMainList);
    const selection = selectGateTests(
      { base: this.base, reason: "scratch comparison" },
      state.changed,
      mainList,
      { root: this.root }
    );
    const selected = selection.plan.base === null ? [] : await this.selectedByBun();
    // Bun does not say how near a test is, and the other selection does.
    const order = new Map(quick.first.map((test, at) => [test, at]));
    const nearest = (a: string, b: string): number =>
      (order.get(a) ?? order.size) - (order.get(b) ?? order.size);
    return {
      quick: {
        tests: quick.tests,
        likely: [...new Set([...quick.first, ...reached, ...quick.folderTests])],
        everything: quick.everything,
      },
      gate: gateSelection(mainList, selected, selection, nearest),
    };
  }

  /** What the main step of the gate runs: `bun test --changed`, over the main list. */
  private async selectedByBun(): Promise<string[]> {
    const [preload, report] = [`${this.root}.empty-tests.ts`, `${this.root}.selected.xml`];
    writeFileSync(preload, EMPTY_TESTS);
    rmSync(report, { force: true });
    const main = ["bun", "scripts/run-tests-main.ts", `--changed=${this.base}`];
    const { exitCode, stdout, stderr } = await this.programs.exec(
      [...main, `--preload=${preload}`, ...bunReportArgs(report)],
      this.root
    );
    const files = readBunRunReport(report)?.files;
    if (exitCode === 0 && files !== undefined) return files;
    if (exitCode === 0 && selectedNothing(`${stdout}\n${stderr}`)) return [];
    throw new Error(`bun did not say which tests it selects (exit code ${exitCode}): ${stderr}`);
  }

  allTests(): string[] {
    return this.files.filter(
      (file) => TEST_FILE.test(file) && !NEED_MORE.some((folder) => file.startsWith(folder))
    );
  }

  naming({ name }: PlantedFault): string[] {
    this.texts ??= new Map(this.allTests().map((test) => [test, this.read(test)]));
    const stem = basename(name).replace(/\.\w+$/, "");
    // `./index` says nothing: every folder has one.
    if (stem === "index") return [];
    const named = new RegExp(`(?<![\\w-])${RegExp.escape(stem)}(?![\\w-])`);
    return [...this.texts].flatMap(([test, text]) => (named.test(text) ? [test] : []));
  }

  async run(tests: readonly string[]): Promise<string[]> {
    const suites = Object.keys(MORE_PRELOADS);
    const suiteOf = (test: string) => suites.find((folder) => test.startsWith(folder)) ?? "";
    const bySuite = Map.groupBy(tests, suiteOf);
    const jobs = [...bySuite].flatMap(([suite, own]) =>
      planTestRuns(own, this.weights, this.processes).map((part) => {
        const preload = MORE_PRELOADS[suite];
        const more = preload === undefined ? [] : ["--preload", `./${suite}${preload}`];
        const exec: Exec = ([bun = "", test = "", ...rest], cwd) =>
          this.programs.exec([bun, test, ...more, ...rest], cwd);
        return runTests(exec, this.root, part);
      })
    );
    const failed = (await Promise.all(jobs)).flatMap((outcome) => outcome.failed);
    const files = confirmedFailures(failed);
    return tests.filter((test) => files.has(test));
  }
}

async function succeed(exec: Exec, command: string[], cwd: string): Promise<void> {
  const { exitCode, stderr } = await exec(command, cwd);
  if (exitCode !== 0) throw new Error(`${command[0]} failed: ${stderr.trim()}`);
}

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

const HEAD = ["Fault", "File", "What goes wrong", "Source", "Quick check", "Gate", "Failing test"];
const DOCUMENT = "docs/planted-faults.md";
const TABLE = /(<!-- table: written by scripts\/planted-faults\.ts -->\n)[\s\S]*?(<!-- end -->)/;

const row = (cells: readonly string[]): string =>
  `| ${cells.map((cell) => cell.replaceAll("|", "\\|")).join(" | ")} |`;

function cellOf(result: Result, check: Check): string {
  const { tests, everything } = result.selections[check];
  const count = everything.length > 0 ? `all ${tests.length}` : String(tests.length);
  return result.outOfDate ? "out of date" : `${verdictOf(result, check)} (${count})`;
}

/** @param sources Whether to name the repair or the finding, which a document may not do. */
export function tableOf(
  faults: readonly PlantedFault[],
  results: readonly Result[],
  sources = false
): string {
  const lines = faults.flatMap((fault) => {
    const result = results.find(({ id }) => id === fault.id);
    if (result === undefined) return [];
    const source = sources ? fault.source : (fault.source.split(":")[0] ?? "");
    const test = failingTest(result);
    const cells = [fault.id, `\`${fault.folder}/${fault.name}\``, fault.effect, source];
    const verdicts = CHECKS.map((check) => cellOf(result, check));
    return [row([...cells, ...verdicts, test === undefined ? "none" : `\`${test}\``])];
  });
  return [row(HEAD), row(HEAD.map(() => "---")), ...lines].join("\n");
}

type Known = Record<Check, string>;

/** The verdicts in a table of {@link tableOf}, by fault. */
export function readTable(text: string): Map<string, Known> {
  const known = new Map<string, Known>();
  for (const line of text.split("\n")) {
    const cells = line.split(/(?<!\\)\|/).map((cell) => cell.trim());
    const [, id = "", , , , quick = "", gate = ""] = cells;
    if (cells.length !== HEAD.length + 2 || id === HEAD[0] || /^-+$/.test(id)) continue;
    const verdict = (cell: string): string => cell.replace(/ \([^)]*\)$/, "");
    known.set(id, { quick: verdict(quick), gate: verdict(gate) });
  }
  return known;
}

/** What is different from an earlier table. The counts are not compared: they change every day. */
export function compareWith(before: Map<string, Known>, results: readonly Result[]): string[] {
  return results.flatMap((result) => {
    const last = before.get(result.id);
    if (last === undefined) return [`${result.id}: new`];
    return CHECKS.flatMap((check) => {
      const verdict = verdictOf(result, check);
      return last[check] === verdict
        ? []
        : [`${result.id}, ${check}: ${last[check]} -> ${verdict}`];
    });
  });
}

/** How many of the faults that some test finds are found by the selection of each check. */
export function rateOf(results: readonly Result[]): string[] {
  const findable = results.filter((result) => failingTest(result) !== undefined);
  return CHECKS.map((check) => {
    const caught = findable.filter((result) => verdictOf(result, check) === "caught").length;
    const inReach = findable.filter((result) => verdictOf(result, check) !== "suite not run");
    return (
      `${check}: caught ${caught} of ${findable.length} that some test finds; ` +
      `${caught} of ${inReach.length} without those in suites it never runs`
    );
  });
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

interface SavedRun {
  snapshot: string;
  results: Result[];
}

export function resumeResults(data: SavedRun, snapshot: string): Result[] {
  if (data.snapshot !== snapshot || !Array.isArray(data.results)) {
    throw new Error("The results belong to another source snapshot.");
  }
  return data.results;
}

export function checkRun(
  options: { resume: boolean; write: boolean; full?: boolean },
  saved: boolean,
  partial: boolean
): void {
  if (saved && !options.resume) throw new Error("Use --resume or a new results folder.");
  if (partial && options.write) throw new Error("Cannot replace the table with --only.");
  if (options.write && !options.full) throw new Error("Publishing requires --full.");
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      only: { type: "string" },
      full: { type: "boolean", default: false },
      write: { type: "boolean", default: false },
      resume: { type: "boolean", default: false },
      work: { type: "string" },
      copies: { type: "string", default: "2" },
      processes: { type: "string", default: "4" },
    },
  });
  const ids = values.only?.split(",");
  const unknown = ids?.filter((id) => !FAULTS.some((fault) => fault.id === id)) ?? [];
  if (unknown.length > 0) {
    console.error(`No such fault: ${unknown.join(", ")}`);
    return 2;
  }
  const faults = FAULTS.filter(({ id }) => ids?.includes(id) ?? true);
  const source = process.cwd();
  const folder = values.work === undefined ? undefined : resolve(values.work);
  const saved = folder !== undefined && existsSync(join(folder, "results.json"));
  checkRun(values, saved, ids !== undefined);
  if (folder !== undefined) mkdirSync(folder, { recursive: true });
  // Only results.json belongs in the caller's folder. Cleanup owns this fresh directory.
  const work = mkdtempSync(join(tmpdir(), "planted-faults-"));
  const temp = join(work, "tmp");
  const home = join(work, "home");
  for (const folder of [temp, home]) mkdirSync(folder, { recursive: true });
  // The reports of the test runs are written by this process, so it needs the folder too.
  process.env.TMPDIR = temp;
  const environment = {
    ...cleanEnvironment(home),
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(work, "transpiled"),
  };
  const processes = Math.max(1, Number(values.processes) || 1);
  const file = join(folder ?? work, "results.json");
  const git = gitWith(startPrograms(environment).exec);
  const snapshot = (await git(source, "rev-parse", "HEAD")).trim();
  if (folder && (await git(source, "status", "--porcelain")).trim()) {
    throw new Error("Saved measurements require a clean checkout.");
  }
  const results: Result[] = saved
    ? resumeResults(JSON.parse(readTextFileSync(file)), snapshot)
    : [];
  const note = (result: Result): void => {
    const at = results.findIndex(({ id }) => id === result.id);
    results.splice(at < 0 ? results.length : at, 1, result);
    writeFileSync(file, JSON.stringify({ snapshot, results }));
    const verdicts = CHECKS.map((check) => `${check} ${cellOf(result, check)}`).join(", ");
    console.log(`${result.id}: ${verdicts}, ${result.seconds} s, ${failingTest(result) ?? "-"}`);
  };

  const all: Programs[] = [];
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => all.forEach((programs) => programs.stopAll()));
  }
  const clean: Clean = new Map();
  const queue = faults.filter(({ id }) => !results.some((result) => result.id === id));
  const copies = Math.min(Math.max(1, Number(values.copies) || 1), Math.max(1, queue.length));
  try {
    const trees = await Promise.all(
      Array.from({ length: copies }, (_, at) => {
        const programs = startPrograms(environment);
        programs.atMost(processes);
        all.push(programs);
        return ScratchTree.make(source, join(work, `tree-${at + 1}`), programs, processes);
      })
    );
    await Promise.all(
      trees.map(async (tree) => {
        for (let fault = queue.shift(); fault !== undefined; fault = queue.shift()) {
          note(await judge(fault, tree, clean));
        }
      })
    );
    const [tree] = trees;
    if (values.full && tree !== undefined) {
      const open = faults.filter(({ id }) =>
        results.some((result) => result.id === id && needsFull(result))
      );
      const files = tree.allTests().length;
      for (const fault of open) {
        console.log(`Every test (${files} files) on ${fault.id}`);
        for (const result of await judgeWithEveryTest([fault], results, tree, clean)) note(result);
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  const shown = results.filter(({ id }) => faults.some((fault) => fault.id === id));
  console.log(`\n${tableOf(faults, shown, true)}\n\n${rateOf(shown).join("\n")}`);
  const blind = [...clean].flatMap(([test, passes]) => (passes ? [] : [test]));
  // They would have failed for a fault as well, and nobody could tell.
  console.log(`\nFail here without any fault, so they say nothing: ${blind.join(", ") || "none"}`);
  const document = join(source, DOCUMENT);
  const text = existsSync(document) ? readTextFileSync(document) : "";
  const changes = compareWith(readTable(TABLE.exec(text)?.[0] ?? ""), shown);
  console.log(`\nAgainst the table in ${DOCUMENT}: ${changes.join("\n  ") || "the same verdicts"}`);
  if (values.write) {
    const table = tableOf(FAULTS, results);
    writeFileSync(
      document,
      text.replace(TABLE, (_whole, start: string, end: string) => `${start}\n${table}\n\n${end}`)
    );
    await succeed(
      startPrograms(environment).exec,
      ["bunx", "prettier", "--write", DOCUMENT],
      source
    );
  }
  return 0;
}

if (import.meta.main) process.exit(await main());

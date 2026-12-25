/**
 * Looks back: what the two steps of the quick check take on commits that are merged already, and
 * whether step 1 would have run the tests that failed in CI.
 *
 * Times are measured by running the check, never estimated, and every measurement has the load of
 * the machine beside it.
 */
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { NOT_HERE } from "../merge-combination/selection";
import type { CommitCheck } from "./commit";
import { quantile, WHY_LATE } from "./report";
import type { PushSelection } from "./selection";
import type { FirstStep, Steps } from "./steps";
import type { Git } from "./tree";

/**
 * Whether two paths are one folder, however they are written: with a slash at the end, from
 * another folder, or through a link.
 */
export function sameFolder(one: string, other: string): boolean {
  const real = (path: string): string => {
    const whole = resolve(path);
    return existsSync(whole) ? realpathSync(whole) : whole;
  };
  return real(one) === real(other);
}

/** The ways to run step 1 that are measured, by name. */
export const WAYS: Readonly<Record<string, FirstStep>> = {
  "the tests that load a changed file": { folderTests: false, secondZone: false },
  "with the tests of whole folders": { folderTests: true, secondZone: false },
  "with those and the second zone": { folderTests: true, secondZone: true },
  "the tests that load a changed file, in both zones": { folderTests: false, secondZone: true },
};

/** One measured run. Durations are milliseconds from the start of the check. */
export interface Measured {
  head: string;
  /** `whole`: both steps. Otherwise a name of {@link WAYS}, and only step 1 ran. */
  way: string;
  loadAtStart: number;
  loadAtEnd: number;
  /** To the first verdict. None when the check had no result before it. */
  firstMs?: number;
  first?: "pass" | "fail" | "no-result";
  /** What the first verdict had found, as `check file`. */
  firstFailed?: string[];
  /** What the final verdict found, the same way. */
  failed?: string[];
  /** To the end. For a run of step 1 alone, that is its end. */
  wholeMs: number;
  /** The final verdict. None for a run of step 1 alone. */
  verdict?: CommitCheck["verdict"];
  everything: boolean;
  testFiles: number;
  firstTestFiles?: number;
  problem?: string;
}

export function measured(
  check: CommitCheck,
  way: string,
  wholeMs: number,
  load: { atStart: number; atEnd: number }
): Measured {
  return {
    ...{ head: check.head, way, loadAtStart: load.atStart, loadAtEnd: load.atEnd, wholeMs },
    ...(check.first === undefined
      ? {}
      : {
          firstMs: check.first.ms,
          first: check.first.verdict,
          firstTestFiles: check.first.testFiles,
          firstFailed: check.first.failed.map(({ check: name, file }) => `${name} ${file}`),
        }),
    ...(check.firstOnly
      ? {}
      : {
          verdict: check.verdict,
          failed: check.failures.map(({ check: name, file }) => `${name} ${file}`),
        }),
    everything: check.selection.everything.length > 0,
    testFiles: check.selection.tests.length,
    ...(check.problem === undefined ? {} : { problem: check.problem }),
  };
}

/**
 * Whether a run measured something. A run whose program died has a time too, and it is no
 * measurement: it is left out of every table, and measured again.
 */
export function hasResult({ way, verdict, first }: Measured): boolean {
  if (first === undefined || first === "no-result") return false;
  return way !== "whole" || (verdict !== undefined && verdict !== "no-result");
}

const seconds = (value: number | undefined): string =>
  value === undefined ? "none" : `${(value / 1000).toFixed(1)} s`;
const middle = (numbers: readonly number[]): number | undefined => quantile(numbers, 0.5);
const slowest = (numbers: readonly number[]): number | undefined => quantile(numbers, 0.9);
const range = (numbers: readonly number[]): string =>
  numbers.length === 0
    ? "none"
    : `${Math.min(...numbers).toFixed(0)} to ${Math.max(...numbers).toFixed(0)}`;

/** The measured times as Markdown: the whole check, and step 1 alone in each way. */
export function renderTimes(runs: readonly Measured[], cores: number): string {
  const whole = runs.filter((run) => run.way === "whole" && hasResult(run));
  const noResult = runs.filter((run) => run.way === "whole" && !hasResult(run));
  const withFirst = whole.flatMap((run) => (run.firstMs === undefined ? [] : [run.firstMs]));
  const same = whole.filter(({ first, verdict }) => first === verdict).length;
  const lines = [
    "# What the two steps take on merged commits",
    "",
    `${whole.length} commits of \`main\`, each checked against the commit before it, on a ` +
      `machine with ${cores} cores whose load average was ` +
      `${range(whole.map(({ loadAtStart }) => loadAtStart))} when a check began. ` +
      `Every test ran for ${whole.filter(({ everything }) => everything).length} of them.${
        noResult.length > 0 ? ` ${noResult.length} more had no result and are left out.` : ""
      }`,
    "",
    "| | Commits | Middle case | Slowest tenth from |",
    "| --- | --- | --- | --- |",
    `| To the first verdict | ${withFirst.length} | ${seconds(middle(withFirst))} | ${seconds(slowest(withFirst))} |`,
    `| The whole check | ${whole.length} | ${seconds(middle(whole.map((run) => run.wholeMs)))} | ` +
      `${seconds(slowest(whole.map((run) => run.wholeMs)))} |`,
    "",
    `Test files in the middle case: ${middle(whole.map((run) => run.firstTestFiles ?? 0)) ?? "none"} ` +
      `in step 1, ${middle(whole.map((run) => run.testFiles)) ?? "none"} in all. ` +
      `The first verdict was the final one for ${same} of ${whole.length}.`,
    "",
  ];
  const inWays = runs.filter(({ way }) => way in WAYS);
  const leftOut = inWays.filter((run) => !hasResult(run)).length;
  const alone = Object.keys(WAYS).flatMap((way) => {
    const own = inWays.filter((run) => run.way === way && hasResult(run));
    if (own.length === 0) return [];
    const times = own.map((run) => run.firstMs ?? 0);
    return [
      `| ${way} | ${own.length} | ${middle(own.map((run) => run.firstTestFiles ?? 0))} | ` +
        `${seconds(middle(times))} | ${seconds(slowest(times))} | ` +
        `${range(own.map(({ loadAtStart }) => loadAtStart))} |`,
    ];
  });
  if (alone.length > 0) {
    lines.push(
      "## Step 1 alone, and what it could take",
      "",
      "Only step 1 ran, with the type checks, lint and format. The time is to the first verdict.",
      "",
      "| Step 1 | Commits | Test files, middle case | Middle case | Slowest tenth from | Load |",
      "| --- | --- | --- | --- | --- | --- |",
      ...alone,
      "",
      ...(leftOut > 0 ? [`${leftOut} runs of step 1 had no result and are left out.`, ""] : [])
    );
  }
  return lines.join("\n");
}

/**
 * The commit to compare a pushed commit with, as it was when the push was made.
 *
 * For a commit that is merged, the base branch has it now, so the two have no difference left.
 * Then the base is taken as it was just before the merge.
 */
export async function baseBefore(
  git: Git,
  mirror: string,
  head: string,
  baseBranch = "main"
): Promise<string> {
  const base = `refs/heads/${baseBranch}`;
  const mergeBase = (await git(mirror, "merge-base", base, head)).trim();
  const full = (await git(mirror, "rev-parse", head)).trim();
  if (mergeBase !== full) return mergeBase;
  // The commits of the base branch's own line that came after `head` and have it: the oldest is
  // the one that merged it. Git cannot ask for both at once: on the base branch's own line alone
  // it finds no way to a commit that came in through a merge, except to the newest of its branch.
  const range = `${head}..${base}`;
  const lines = async (...args: string[]): Promise<string[]> =>
    (await git(mirror, "rev-list", ...args, range)).split("\n").filter(Boolean);
  const after = new Set(await lines("--ancestry-path"));
  const merge = (await lines("--first-parent")).filter((commit) => after.has(commit)).at(-1);
  const before =
    merge === undefined ? full : (await git(mirror, "merge-base", `${merge}~1`, head)).trim();
  // Still itself: it is a commit of the base branch's own line. Compare with the one before it.
  return before === full ? (await git(mirror, "rev-parse", `${head}~1`)).trim() : before;
}

/** A test that failed in a job of CI. */
export interface CiFailure {
  /** The commit that CI ran for: the newest of the pull request at that time. */
  commit: string;
  /** The branch of the pull request. */
  branch?: string;
  file: string;
  /**
   * The test file that the log named before `file`, when a program had ended between the name of
   * `file` and the test's line. A test can start `bun test` itself on a file that it writes: when
   * the commit has no file named `file`, the failing test is one of this file.
   */
  fileBefore?: string;
  test?: string;
  /** It failed in the job of CI's second time zone and passed in the first. */
  secondZoneOnly?: boolean;
  /** The name of the job, and where to read it. */
  job?: string;
  url?: string;
}

export interface Judged extends CiFailure {
  /** Whether step 1 would have run the test file for that commit, in the zone it failed in. */
  caught: boolean;
  /** Why, with the distance where there is one. */
  why: string;
  /** The same without the distance: failures with one reason are counted together. */
  reason: string;
  /** The other ways to run step 1 ({@link WAYS}) that would have run it. */
  caughtWith: string[];
  /**
   * There is no answer: the commit could not be fetched or selected for, or it has no file of
   * that name, as when a test starts `bun test` itself and CI's log has the output of both. That
   * is no "no", and is counted apart.
   */
  noAnswer?: true;
}

/** A failure for whose commit there is no answer, and why not. */
export function unanswered(failure: CiFailure, problem: string): Judged {
  const why = `no answer: ${problem}`;
  return { ...failure, caught: false, why, reason: "no answer", caughtWith: [], noAnswer: true };
}

const NOT_SELECTED = "the quick check does not run it for this change at all, in either step";
/**
 * Not a matter of the selection: CI runs such a test in a suite of its own, and the quick check
 * has no such suite. It would not run the test for any change.
 */
const LEFT_OUT = "the quick check never runs the tests of its folder, whatever changed";
const notRun = ({ caught, reason }: Judged): boolean =>
  !caught && (reason === NOT_SELECTED || reason === LEFT_OUT);

/**
 * Whether step 1 runs the file of a failure, and why not. The same question the check answers when
 * it marks a failing test as found late.
 */
export function judge(
  failure: CiFailure,
  files: readonly string[],
  selection: Pick<PushSelection, "tests" | "edgeTo" | "stepsTo" | "everything">,
  steps: Steps,
  zones: readonly string[],
  otherWays: Readonly<Record<string, Steps>> = {}
): Judged {
  // A name that the commit has no file of came from a program that a test started. A test whose
  // line stood after the end of that program is one of the file named before it.
  const file = [failure.file, failure.fileBefore].find(
    (name) => name !== undefined && files.includes(name)
  );
  if (file === undefined) return unanswered(failure, "the commit has no file of that name");
  const [firstZone = "", secondZone = ""] = zones;
  const zone = failure.secondZoneOnly ? secondZone : firstZone;
  const runsIt = (way: Steps): boolean => (way.first[zone] ?? []).includes(file);
  const caughtWith = Object.keys(otherWays).filter((name) => runsIt(otherWays[name] ?? steps));
  const no = (reason: string, more = ""): Judged => ({
    ...failure,
    ...{ file, caught: false, why: `${reason}${more}`, reason, caughtWith },
  });
  if (runsIt(steps)) {
    const reason = "step 1 runs it";
    return { ...failure, file, caught: true, why: reason, reason, caughtWith };
  }
  if (!selection.tests.includes(file)) {
    return no(NOT_HERE.some((folder) => file.startsWith(folder)) ? LEFT_OUT : NOT_SELECTED);
  }
  if ((steps.first[firstZone] ?? []).includes(file)) {
    return no("step 1 runs it in the first zone, and it failed in the second zone alone");
  }
  const edge = selection.edgeTo(file);
  const far = selection.stepsTo(file);
  const distance = far === undefined ? "" : `, ${far} imports from the change`;
  const all = selection.everything.length > 0 ? " (every test ran)" : "";
  const reason = edge === undefined || edge === "load" ? "step 2 runs it" : WHY_LATE[edge];
  return no(reason, `${distance}${all}`);
}

const capital = (text: string): string => `${text[0]?.toUpperCase() ?? ""}${text.slice(1)}`;
const count = <T>(some: readonly T[], is: (one: T) => boolean): number => some.filter(is).length;

/** The tests that failed on one branch alone: that points at the branch's change. */
function ofOneBranch(judged: readonly Judged[]): Judged[] {
  const branchesOf = new Map<string, Set<string>>();
  const key = ({ file, test }: Judged): string => `${file}\n${test}`;
  for (const one of judged) {
    branchesOf.set(key(one), (branchesOf.get(key(one)) ?? new Set()).add(one.branch ?? one.commit));
  }
  return judged.filter((one) => branchesOf.get(key(one))?.size === 1);
}

/** The misses by test file and reason, the most frequent first. */
function missesByFile(missed: readonly Judged[]): string[] {
  const groups = new Map<string, Judged[]>();
  for (const one of missed) {
    const key = `${one.file}\n${one.reason}`;
    groups.set(key, [...(groups.get(key) ?? []), one]);
  }
  return [...groups.values()]
    .toSorted((a, b) => b.length - a.length)
    .map((group) => {
      const [{ file = "", reason = "" } = {}] = group;
      const branches = new Set(group.map((one) => one.branch ?? one.commit)).size;
      return `| ${file} | ${capital(reason)} | ${group.length} | ${branches} |`;
    });
}

export function renderFailures(all: readonly Judged[]): string {
  const judged = all.filter((one) => !one.noAnswer);
  const open = all.filter((one) => one.noAnswer);
  const caught = judged.filter((one) => one.caught);
  const missed = judged.filter((one) => !one.caught);
  // A test that failed on several branches points at the base or at chance, not at one change.
  const alone = ofOneBranch(judged);
  const reasons = [...new Set(missed.map(({ reason }) => reason))]
    .map((reason) => ({ reason, tests: count(missed, (one) => one.reason === reason) }))
    .toSorted((a, b) => b.tests - a.tests);
  const commits = (some: readonly Judged[]): number => new Set(some.map((one) => one.commit)).size;
  const inStepTwo = (some: readonly Judged[]): number =>
    count(some, (one) => !one.caught && !notRun(one));
  const leftOut = (some: readonly Judged[]): string =>
    ` ${count(some, (one) => one.reason === LEFT_OUT)} of these ${count(some, notRun)} are in a ` +
    `folder whose tests it never runs.`;
  const aloneCaught = count(alone, (one) => one.caught);
  const line = ({ commit, file, test, why, url }: Judged): string =>
    `- ${commit.slice(0, 9)} ${file}${test === undefined ? "" : `: ${test}`}. ` +
    `${capital(why)}.${url === undefined ? "" : ` ${url}`}`;
  return [
    "# Would step 1 have run the tests that failed in CI?",
    "",
    `${judged.length} failing tests of ${commits(judged)} commits: step 1 would have run ` +
      `${caught.length} (of ${commits(caught)} commits), and not ${missed.length}.` +
      `${open.length > 0 ? ` For ${open.length} more there is no answer; they are not counted.` : ""}`,
    "",
    `Of those ${missed.length}, step 2 runs ${inStepTwo(judged)}, and ` +
      `${missed.length - inStepTwo(judged)} the quick check does not run at all for that change.` +
      `${leftOut(judged)}`,
    "",
    `${alone.length} of the ${judged.length} are tests that failed on one branch alone, which ` +
      `points at that branch's change: step 1 would have run ${aloneCaught} of them, step 2 ` +
      `${inStepTwo(alone)}, and neither ${alone.length - aloneCaught - inStepTwo(alone)}.` +
      `${leftOut(alone)}`,
    "",
    ...[...new Set(judged.flatMap((one) => one.caughtWith))].map(
      (way) =>
        `As "${way}", step 1 would have run ` +
        `${count(judged, (one) => one.caughtWith.includes(way))}, and ` +
        `${count(alone, (one) => one.caughtWith.includes(way))} of those of one branch.`
    ),
    "",
    "| Why step 1 would not have run it | Tests | Of one branch |",
    "| --- | --- | --- |",
    ...reasons.map(
      ({ reason, tests }) =>
        `| ${capital(reason)} | ${tests} | ${count(alone, (one) => !one.caught && one.reason === reason)} |`
    ),
    "",
    "## The misses by test file",
    "",
    "| Test file | Why step 1 would not have run it | Tests | Branches |",
    "| --- | --- | --- | --- |",
    ...missesByFile(missed),
    "",
    `## Not in step 1: ${missed.length}`,
    "",
    ...(missed.length > 0 ? missed.map(line) : ["None."]),
    "",
    ...(open.length > 0 ? [`## No answer: ${open.length}`, "", ...open.map(line), ""] : []),
    `## In step 1: ${caught.length}`,
    "",
    ...(caught.length > 0 ? caught.map(line) : ["None."]),
    "",
  ].join("\n");
}

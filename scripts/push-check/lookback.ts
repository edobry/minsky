/**
 * Looks back: what the two steps of the quick check take on commits that are merged already, and
 * whether step 1 would have run the tests that failed in CI.
 *
 * Times are measured by running the check, never estimated, and every measurement has the load of
 * the machine beside it.
 */
import type { CommitCheck } from "./commit";
import { quantile, WHY_LATE } from "./report";
import type { PushSelection } from "./selection";
import type { FirstStep, Steps } from "./steps";
import type { Git } from "./tree";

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
  const whole = runs.filter(({ way, verdict }) => way === "whole" && verdict !== "no-result");
  const noResult = runs.filter(({ way, verdict }) => way === "whole" && verdict === "no-result");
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
  const alone = Object.keys(WAYS).flatMap((way) => {
    const own = runs.filter((run) => run.way === way && run.firstMs !== undefined);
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
      ""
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
  // The commits of the base branch itself that came after `head` and have it: the last line is
  // the one that merged it.
  const range = `${head}..${base}`;
  const since = await git(mirror, "rev-list", "--first-parent", "--ancestry-path", range);
  const merge = since.split("\n").filter(Boolean).at(-1);
  const before =
    merge === undefined ? full : (await git(mirror, "merge-base", `${merge}~1`, head)).trim();
  // Still itself: it is a commit of the base branch's own line. Compare with the one before it.
  return before === full ? (await git(mirror, "rev-parse", `${head}~1`)).trim() : before;
}

/** A test that failed in a job of CI. */
export interface CiFailure {
  /** The commit that CI ran for: the newest of the pull request at that time. */
  commit: string;
  file: string;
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
  why: string;
  /** The other ways to run step 1 ({@link WAYS}) that would have run it. */
  caughtWith: string[];
}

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
  const { file } = failure;
  const [firstZone = "", secondZone = ""] = zones;
  const zone = failure.secondZoneOnly ? secondZone : firstZone;
  const runsIt = (way: Steps): boolean => (way.first[zone] ?? []).includes(file);
  const caughtWith = Object.keys(otherWays).filter((name) => runsIt(otherWays[name] ?? steps));
  const no = (why: string): Judged => ({ ...failure, caught: false, why, caughtWith });
  if (!files.includes(file)) return no("the commit has no such file");
  if (runsIt(steps)) return { ...failure, caught: true, why: "step 1 runs it", caughtWith };
  if (!selection.tests.includes(file)) {
    return no("the quick check does not run it for this change at all, in either step");
  }
  if ((steps.first[firstZone] ?? []).includes(file)) {
    return no("step 1 runs it in the first zone, and it failed in the second zone alone");
  }
  const edge = selection.edgeTo(file);
  const far = selection.stepsTo(file);
  const distance = far === undefined ? "" : `, ${far} imports from the change`;
  const all = selection.everything.length > 0 ? " (every test ran)" : "";
  const reason = edge === undefined || edge === "load" ? "step 2 runs it" : WHY_LATE[edge];
  return no(`${reason}${distance}${all}`);
}

export function renderFailures(judged: readonly Judged[]): string {
  const caught = judged.filter((one) => one.caught);
  const missed = judged.filter((one) => !one.caught);
  const line = ({ commit, file, test, why, url }: Judged): string =>
    `- ${commit.slice(0, 9)} ${file}${test === undefined ? "" : `: ${test}`}. ` +
    `${why[0]?.toUpperCase() ?? ""}${why.slice(1)}.${url === undefined ? "" : ` ${url}`}`;
  return [
    "# Would step 1 have run the tests that failed in CI?",
    "",
    `${judged.length} failing tests: step 1 would have run ${caught.length}, and not ${missed.length}.`,
    "",
    ...[...new Set(judged.flatMap((one) => one.caughtWith))].map(
      (way) =>
        `As "${way}", step 1 would have run ` +
        `${judged.filter((one) => one.caughtWith.includes(way)).length}.`
    ),
    "",
    `## Not in step 1: ${missed.length}`,
    "",
    ...(missed.length > 0 ? missed.map(line) : ["None."]),
    "",
    `## In step 1: ${caught.length}`,
    "",
    ...(caught.length > 0 ? caught.map(line) : ["None."]),
    "",
  ].join("\n");
}

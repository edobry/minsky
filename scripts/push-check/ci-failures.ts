/**
 * Collects the tests that failed in CI on pull requests, for the look back of the quick check
 * (`./lookback`): from the list of failed runs and the logs of their jobs to one entry for each
 * failing test.
 *
 * The list of runs is public. The logs of the jobs are not: they come from
 * `minsky forge ci_run_view_log <run> --failed-only`, which `scripts/push-check-lookback.ts
 * collect` starts for every run it has no log of.
 */
import type { CiFailure } from "./lookback";
import { failuresAsTheyHappen } from "./steps";

/** A job of CI that did not succeed, with what it wrote. */
export interface FailedJob {
  name: string;
  log: string;
}

/** A run of CI that failed, with its jobs that did not succeed. */
export interface FailedRun {
  id: number;
  commit: string;
  /** The branch of the pull request. */
  branch: string;
  url: string;
  jobs: FailedJob[];
}

/** A run as the list of runs has it, before its logs are read. */
export type ListedRun = Omit<FailedRun, "jobs">;

const STAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z /;
const COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const GROUP = /^##\[group\]/;

/** A failing test as a log has it. */
export interface Found {
  file: string;
  test: string;
  /**
   * Set when a program had ended between the name of `file` and the test's line. Then `file` may
   * be the file of a program that a test started, and the test one of this file, which was named
   * before it. Who knows the files of the commit can tell.
   */
  fileBefore?: string;
}

/**
 * The failing tests in the log of one job, each once, with the file that `bun test` named above
 * it. The list of failures at the end of a run names no files and is not counted again.
 */
export function failingTests(log: string): Found[] {
  const found: Found[] = [];
  const take = failuresAsTheyHappen([], (file, test, { before, afterEnd }) =>
    found.push({ file, test, ...(afterEnd && before !== undefined ? { fileBefore: before } : {}) })
  );
  for (const line of log.split("\n")) {
    take(`${line.replace(STAMP, "").replace(COLOR, "").replace(GROUP, "").trimEnd()}\n`);
  }
  return found;
}

const SPOOLED = /spooled to: (\S+\.log)/;

/**
 * Reads what `minsky forge ci_run_view_log <run> --failed-only` printed: the jobs that did not
 * succeed. A log that was too large for the answer lies in a file that the answer names.
 *
 * @returns Nothing when the text is not such an answer, for example because the command failed.
 */
export function readForgeLogs(
  text: string,
  readFile: (path: string) => string | undefined
): FailedJob[] | undefined {
  const start = text.indexOf("jobs:\n");
  const end = text.indexOf("\n  ]\n", start);
  if (start < 0 || end < 0) return undefined;
  let jobs: { name?: unknown; logs?: unknown }[];
  try {
    jobs = JSON.parse(text.slice(start + "jobs:\n".length, end + "\n  ]".length));
  } catch {
    // intentional-swallow: not the answer of the command. The caller counts the run as one
    // without logs, and names it.
    return undefined;
  }
  return jobs.map(({ name, logs }) => {
    const inline = typeof logs === "string" ? logs : "";
    const [, spooled] = SPOOLED.exec(inline.slice(0, 2000)) ?? [];
    const whole = spooled === undefined ? undefined : readFile(spooled);
    return { name: String(name), log: whole ?? inline };
  });
}

/** A test that is known to fail by chance, by the end of its file's name or a part of its name. */
export interface Flake {
  file?: string;
  test?: string;
}

/** Left out of the look back: they fail without a change that causes it. */
export const KNOWN_FLAKES: readonly Flake[] = [
  { file: "exec-in-repository-real-git.test.ts" },
  { test: "asks again until it has them, then stops" },
];

const isFlake = (file: string, test: string, flakes: readonly Flake[]): boolean =>
  flakes.some(
    (flake) =>
      (flake.file !== undefined && file.endsWith(flake.file)) ||
      (flake.test !== undefined && test.includes(flake.test))
  );

const SECOND_ZONE = "the second zone";

/** Where a job of CI runs its tests, by its name. */
const kindOf = (job: string): string =>
  /forced-tz/.test(job) ? SECOND_ZONE : /suites/.test(job) ? "the other suites" : "the first zone";

export interface Collected {
  failures: CiFailure[];
  /** Runs of which the logs were read. */
  runs: number;
  /** Of those, the runs in which a test failed that is no known flake. */
  runsWithFailingTests: number;
  /** Failing tests that were left out as known flakes. */
  flakes: number;
}

/**
 * One entry for each failing test of each run. A test that failed in several jobs of one run is
 * one entry, and says in which kinds of job. It counts as a failure of the second zone alone when
 * no other job of the run has it.
 */
export function collectFailures(
  runs: readonly FailedRun[],
  flakes: readonly Flake[] = KNOWN_FLAKES
): Collected {
  const failures: CiFailure[] = [];
  let leftOut = 0;
  let runsWithFailingTests = 0;
  for (const run of runs) {
    const byTest = new Map<string, Found & { kinds: Set<string> }>();
    for (const job of run.jobs) {
      for (const found of failingTests(job.log)) {
        const key = `${found.file}\n${found.test}`;
        const entry = byTest.get(key) ?? { ...found, kinds: new Set<string>() };
        entry.kinds.add(kindOf(job.name));
        byTest.set(key, entry);
      }
    }
    let own = 0;
    for (const { file, test, fileBefore, kinds } of byTest.values()) {
      if (isFlake(file, test, flakes)) {
        leftOut += 1;
        continue;
      }
      own += 1;
      failures.push({
        ...{ commit: run.commit, branch: run.branch, file, test },
        ...(fileBefore === undefined ? {} : { fileBefore }),
        job: [...kinds].toSorted().join(" and "),
        url: run.url,
        ...(kinds.size === 1 && kinds.has(SECOND_ZONE) ? { secondZoneOnly: true } : {}),
      });
    }
    if (own > 0) runsWithFailingTests += 1;
  }
  return { failures, runs: runs.length, runsWithFailingTests, flakes: leftOut };
}

const PAGE = 100;
/** GitHub gives no more than 1,000 results for one search. */
const MOST_PAGES = 10;

/**
 * The runs of `ci.yml` on pull requests that failed since a day, newest first.
 *
 * @param get Fetches a URL of the GitHub API and gives its JSON.
 * @param repository As `owner/name`.
 * @param since A day, as `2026-12-09`.
 */
export async function listFailedRuns(
  get: (url: string) => Promise<unknown>,
  repository: string,
  since: string
): Promise<ListedRun[]> {
  const runs: ListedRun[] = [];
  for (let page = 1; page <= MOST_PAGES; page += 1) {
    const address =
      `https://api.github.com/repos/${repository}/actions/workflows/ci.yml/runs` +
      `?event=pull_request&status=failure&created=${encodeURIComponent(`>=${since}`)}` +
      `&per_page=${PAGE}&page=${page}`;
    const answer = (await get(address)) as { workflow_runs?: unknown };
    if (!Array.isArray(answer.workflow_runs)) {
      throw new Error(`no list of runs in the answer for page ${page}`);
    }
    const listed: { id: number; head_sha: string; head_branch: string; html_url: string }[] =
      answer.workflow_runs;
    runs.push(
      ...listed.map(({ id, head_sha: commit, head_branch: branch, html_url: url }) => ({
        ...{ id, commit, branch, url },
      }))
    );
    if (listed.length < PAGE) return runs;
  }
  throw new Error(`more than ${MOST_PAGES * PAGE} failed runs since ${since}: take a later day`);
}

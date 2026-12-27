/** From the logs of CI's failed runs to one entry for each failing test. */
import { describe, expect, test } from "bun:test";
import { collectFailures, failingTests, listFailedRuns, readForgeLogs } from "./ci-failures";

/** A test file that starts `bun test` itself, on a file that it writes. */
const OUTER = "src/outer.test.ts";
const ESC = String.fromCharCode(27);
const stamped = (lines: string[]): string =>
  lines.map((line) => `2026-12-23T03:41:25.1498275Z ${line}`).join("\n");

/** As a job of CI writes it: a time before every line, colours, and groups for the hooks. */
const LOG = stamped([
  "Current runner version: '2.338.2'",
  "src/quiet.test.ts:",
  "",
  "src/broken.test.ts:",
  "error: expect(received).toBe(expected)",
  `${ESC}[0m${ESC}[31m(fail)${ESC}[0m widget > opens ${ESC}[2m[1.20ms]${ESC}[0m`,
  "(fail) widget > closes [0.40ms]",
  "",
  "##[group].minsky/hooks/guard.test.ts:",
  "(fail) guard > denies [2.58ms]",
  "##[endgroup]",
  "##[group].minsky/hooks/last.test.ts:",
  "##[endgroup]",
  "",
  "3 tests failed:",
  "(fail) widget > opens [1.20ms]",
  "(fail) widget > closes [0.40ms]",
  "(fail) guard > denies [2.58ms]",
  "",
  " 7301 pass",
  " 3 fail",
]);

describe("the failing tests in the log of a job", () => {
  test("each with its file, without the time, the colours and the group mark", () => {
    expect(failingTests(LOG)).toEqual([
      { file: "src/broken.test.ts", test: "widget > opens" },
      { file: "src/broken.test.ts", test: "widget > closes" },
      { file: ".minsky/hooks/guard.test.ts", test: "guard > denies" },
    ]);
  });

  test("the list at the end is not counted for the file that ran last", () => {
    const files = failingTests(LOG).map(({ file }) => file);
    expect(files).not.toContain(".minsky/hooks/last.test.ts");
    expect(failingTests(LOG)).toHaveLength(3);
  });

  test("a test that starts `bun test` itself: what fails after that program is told apart", () => {
    const log = stamped([
      "src/first.test.ts:",
      `${OUTER}:`,
      "error: expect(received).toBe(expected)",
      // What the program that the test started wrote, shown by the failing test.
      "case.test.ts:",
      "(fail) report [5001.05ms]",
      " 0 pass",
      " 1 fail",
      "Ran 1 test across 1 file. [6.68s]",
      "Expected: 0",
      "(fail) the run > keeps the settings out [6714.64ms]",
      // The next test of the same file starts such a program again.
      "case.test.ts:",
      "Ran 1 test across 1 file. [1.10s]",
      "(fail) the run > and once more [1200.00ms]",
      "src/next.test.ts:",
      "(fail) next > fails [1.00ms]",
    ]);
    expect(failingTests(log)).toEqual([
      // A test of the written file: the commit has no such file, and nothing says whose it is.
      { file: "case.test.ts", test: "report" },
      // After that program's end: a test of the file named before, for who knows the files.
      {
        ...{ file: "case.test.ts", test: "the run > keeps the settings out" },
        fileBefore: OUTER,
      },
      {
        ...{ file: "case.test.ts", test: "the run > and once more" },
        fileBefore: OUTER,
      },
      { file: "src/next.test.ts", test: "next > fails" },
    ]);
  });

  test("and when that program ends with a list of its own, the test that started it is not lost", () => {
    const inner = "(fail) report [1.00ms]";
    const log = stamped([
      `${OUTER}:`,
      "case.test.ts:",
      inner,
      "",
      "1 tests failed:",
      inner,
      "",
      " 0 pass",
      " 1 fail",
      "Ran 1 test across 1 file. [1.10s]",
      "(fail) the run > keeps the settings out [1200.00ms]",
      "",
      "2 tests failed:",
      "(fail) the run > keeps the settings out [1200.00ms]",
      inner,
    ]);
    expect(failingTests(log)).toEqual([
      { file: "case.test.ts", test: "report" },
      { file: "case.test.ts", test: "the run > keeps the settings out", fileBefore: OUTER },
    ]);
  });

  test("a log without a failing test has none", () => {
    expect(failingTests(stamped(["src/quiet.test.ts:", " 12 pass", " 0 fail"]))).toEqual([]);
  });
});

/** What `minsky forge ci_run_view_log <run> --failed-only` prints. */
const answer = (jobs: unknown[]): string =>
  `✅ Success\njobs:\n${JSON.stringify(jobs, null, 2)
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n")}\njobCount: ${jobs.length}\nrunId: 7\n`;

describe("the answer of the forge command", () => {
  test("gives the jobs that did not succeed, with their logs", () => {
    const text = answer([
      { id: 1, name: "test-unit-part (1/1)", conclusion: "failure", logs: LOG },
    ]);
    expect(readForgeLogs(text, () => undefined)).toEqual([
      { name: "test-unit-part (1/1)", log: LOG },
    ]);
  });

  test("a log that was too large is read from the file that the answer names", () => {
    const pointer =
      "[TRUNCATED: job-2 is 5594989 bytes. Full content spooled to: /state/job-2-1-ab.log\n" +
      "Narrow the fetch with jobId.]\n\n--- preview ---\nCurrent runner version";
    const text = answer([{ id: 2, name: "build", conclusion: "failure", logs: pointer }]);
    const asked: string[] = [];
    const jobs = readForgeLogs(text, (path) => {
      asked.push(path);
      return LOG;
    });
    expect(asked).toEqual(["/state/job-2-1-ab.log"]);
    expect(jobs).toEqual([{ name: "build", log: LOG }]);
    // The file is gone: then what the answer has of it.
    expect(readForgeLogs(text, () => undefined)).toEqual([{ name: "build", log: pointer }]);
  });

  test("what is no such answer gives nothing, so the run counts as one without logs", () => {
    expect(readForgeLogs("", () => undefined)).toBeUndefined();
    expect(readForgeLogs("Validation error: not initialized", () => undefined)).toBeUndefined();
    expect(readForgeLogs("jobs:\n  [ not json\n  ]\n", () => undefined)).toBeUndefined();
  });
});

describe("one entry for each failing test of each run", () => {
  const run = (id: number, jobs: { name: string; log: string }[]) => ({
    ...{ id, commit: String(id).repeat(40).slice(0, 40), branch: `task/${id}`, jobs },
    url: `https://github.com/edobry/minsky/actions/runs/${id}`,
  });
  const failing = (file: string, name: string): string =>
    stamped([`${file}:`, `(fail) ${name} [1.00ms]`]);

  test("a test that failed in both zones is one entry, and names both", () => {
    const log = failing("src/a.test.ts", "a > fails");
    const { failures, runsWithFailingTests } = collectFailures([
      run(1, [
        { name: "test-unit-part (1/2)", log },
        { name: "test-forced-tz-part (1/2)", log },
        { name: "build", log: stamped(["Process completed with exit code 1."]) },
      ]),
    ]);
    expect(failures).toEqual([
      {
        ...{ commit: "1".repeat(40), branch: "task/1", file: "src/a.test.ts" },
        test: "a > fails",
        job: "the first zone and the second zone",
        url: "https://github.com/edobry/minsky/actions/runs/1",
      },
    ]);
    expect(runsWithFailingTests).toBe(1);
  });

  test("the file named before goes into the entry, for a test that started a program", () => {
    const log = stamped([
      `${OUTER}:`,
      "case.test.ts:",
      "Ran 1 test across 1 file. [6.68s]",
      "(fail) the run > keeps the settings out [6714.64ms]",
    ]);
    const { failures } = collectFailures([run(6, [{ name: "test-unit-part (1/1)", log }])]);
    expect(failures).toMatchObject([{ file: "case.test.ts", fileBefore: OUTER }]);
  });

  test("one that failed in the second zone alone says so", () => {
    const { failures } = collectFailures([
      run(2, [
        { name: "test-unit-part (1/1)", log: failing("src/b.test.ts", "b > fails") },
        { name: "test-forced-tz-part (1/1)", log: failing("src/c.test.ts", "c > fails") },
        { name: "test-suites", log: failing("src/d.test.tsx", "d > fails") },
      ]),
    ]);
    expect(failures.map(({ file, job, secondZoneOnly }) => [file, job, secondZoneOnly])).toEqual([
      ["src/b.test.ts", "the first zone", undefined],
      ["src/c.test.ts", "the second zone", true],
      ["src/d.test.tsx", "the other suites", undefined],
    ]);
  });

  test("the known flakes are left out and counted, and a run with nothing else has no test", () => {
    const flaky = failing(
      "packages/domain/src/git/exec-in-repository-real-git.test.ts",
      "execInRepository > reports a check that runs out of time as not deletable"
    );
    const other = failing(
      "src/cockpit/web/pages/InterceptorDetailPage.test.tsx",
      "figures missing > asks again until it has them, then stops"
    );
    const collected = collectFailures([
      run(3, [{ name: "test-forced-tz-part (1/1)", log: flaky }]),
      run(4, [
        { name: "test-suites", log: other },
        { name: "test-unit-part (1/1)", log: failing("src/e.test.ts", "e > fails") },
      ]),
      run(5, [{ name: "lint", log: stamped(["1 problem"]) }]),
    ]);
    expect(collected.failures.map(({ file }) => file)).toEqual(["src/e.test.ts"]);
    expect(collected).toMatchObject({ runs: 3, runsWithFailingTests: 1, flakes: 2 });
  });
});

describe("the list of failed runs", () => {
  const listed = (from: number, count: number) => ({
    workflow_runs: Array.from({ length: count }, (_, index) => ({
      id: from + index,
      head_sha: "a".repeat(40),
      head_branch: "task/one",
      html_url: `https://github.com/edobry/minsky/actions/runs/${from + index}`,
    })),
  });

  test("is read page by page until a page is not full, for failed runs on pull requests", async () => {
    const asked: string[] = [];
    const runs = await listFailedRuns(
      async (url) => {
        asked.push(url);
        return asked.length === 1 ? listed(1, 100) : listed(101, 3);
      },
      "edobry/minsky",
      "2026-12-09"
    );
    expect(runs).toHaveLength(103);
    expect(runs.at(-1)).toEqual({
      id: 103,
      commit: "a".repeat(40),
      branch: "task/one",
      url: "https://github.com/edobry/minsky/actions/runs/103",
    });
    expect(asked).toEqual([
      "https://api.github.com/repos/edobry/minsky/actions/workflows/ci.yml/runs" +
        "?event=pull_request&status=failure&created=%3E%3D2026-12-09&per_page=100&page=1",
      "https://api.github.com/repos/edobry/minsky/actions/workflows/ci.yml/runs" +
        "?event=pull_request&status=failure&created=%3E%3D2026-12-09&per_page=100&page=2",
    ]);
  });

  test("an answer without a list is an error, not an empty list", async () => {
    const refused = async () => ({ message: "API rate limit exceeded" });
    await expect(listFailedRuns(refused, "edobry/minsky", "2026-12-09")).rejects.toThrow(
      "no list of runs in the answer for page 1"
    );
  });
});

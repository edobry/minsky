/**
 * The look back at merged commits and at failures of CI: what a measurement says, with what a
 * merged commit is compared (real git, in a repository that the test makes), and whether step 1
 * would have run a failing test.
 */
/* eslint-disable custom/no-real-fs-in-tests -- git works on real folders */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import kept from "./ci-failures-2026-12.json";
import type { CommitCheck } from "./commit";
import { cleanEnvironment, startPrograms } from "./environment";
import {
  baseBefore,
  hasResult,
  judge,
  measured,
  renderFailures,
  renderTimes,
  sameFolder,
  unanswered,
  type CiFailure,
  type Measured,
} from "./lookback";
import type { Edge } from "./selection";
import { gitWith, type Git } from "./tree";

describe("with what a commit is compared", () => {
  let folder: string;
  let git: Git;
  let repository: string;

  async function commit(file: string): Promise<string> {
    const who = ["-c", "user.name=Test", "-c", "user.email=test@localhost"];
    writeFileSync(join(repository, file), file);
    await git(repository, "add", "--all");
    await git(repository, ...who, "commit", "--quiet", "--no-verify", "-m", file);
    return (await git(repository, "rev-parse", "HEAD")).trim();
  }
  const merge = async (branch: string): Promise<void> => {
    const who = ["-c", "user.name=Test", "-c", "user.email=test@localhost"];
    await git(repository, ...who, "merge", "--quiet", "--no-ff", "--no-verify", "-m", "m", branch);
  };

  beforeEach(async () => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), "push-check-lookback-test-")));
    repository = join(folder, "repository");
    mkdirSync(join(folder, "home"));
    mkdirSync(repository);
    git = gitWith(startPrograms(cleanEnvironment(join(folder, "home"))).exec);
    await git(repository, "init", "--quiet", "--initial-branch=main");
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  test("a branch that is not merged: where it left the base branch", async () => {
    const left = await commit("one");
    await git(repository, "checkout", "--quiet", "-b", "task/a");
    const head = await commit("a");
    await git(repository, "checkout", "--quiet", "main");
    await commit("two");
    expect(await baseBefore(git, repository, head)).toBe(left);
  });

  test("a branch that is merged: where it left the base branch, not itself", async () => {
    const left = await commit("one");
    await git(repository, "checkout", "--quiet", "-b", "task/a");
    const first = await commit("a");
    const second = await commit("a1");
    await git(repository, "checkout", "--quiet", "main");
    const moved = await commit("two");
    // The branch takes the newer base in, as a pull request does before its merge.
    await git(repository, "checkout", "--quiet", "task/a");
    await merge("main");
    const head = await commit("a2");
    await git(repository, "checkout", "--quiet", "main");
    await merge("task/a");
    await commit("three");
    expect(await baseBefore(git, repository, head)).toBe(moved);
    // An older push of the same branch, from before the base moved, too: it is compared with
    // where the branch left the base, not with the commit before it on its own branch.
    expect(await baseBefore(git, repository, second)).toBe(left);
    expect(await baseBefore(git, repository, first)).toBe(left);
  });

  test("a commit of the base branch itself: the one before it", async () => {
    const before = await commit("one");
    const head = await commit("two");
    await commit("three");
    expect(await baseBefore(git, repository, head)).toBe(before);
  });
});

const NEAR = "src/near.test.ts";
const LAZY = "src/lazy.test.ts";
const OTHER = "src/other.test.ts";

describe("the kept list of tests that failed in CI", () => {
  test("every entry names a commit and a test file, as the look back reads them", () => {
    const list: CiFailure[] = kept;
    expect(list.length).toBeGreaterThan(0);
    for (const { commit, file, test: name, secondZoneOnly } of list) {
      expect(commit).toMatch(/^[0-9a-f]{40}$/);
      expect(file).toMatch(/\.test\.tsx?$/);
      expect(name).not.toBe("");
      expect([undefined, true]).toContain(secondZoneOnly);
    }
  });
});

describe("whether step 1 would have run a test that failed in CI", () => {
  const files = [NEAR, LAZY, OTHER, "tests/db.test.ts"];
  const edges: Record<string, Edge> = { [NEAR]: "load", [LAZY]: "lazy" };
  const selection = {
    everything: [],
    tests: [NEAR, LAZY],
    edgeTo: (test: string) => edges[test],
    stepsTo: (test: string) => (test in edges ? 4 : undefined),
  };
  const steps = {
    first: { UTC: [NEAR], Far: [] },
    second: { UTC: [LAZY], Far: [NEAR, LAZY] },
  };
  const others = {
    "with the second zone": { first: { UTC: [NEAR], Far: [NEAR] }, second: { UTC: [], Far: [] } },
  };
  const ZONES = ["UTC", "Far"];
  const ask = (file: string, secondZoneOnly = false) =>
    judge({ commit: "c".repeat(40), file, secondZoneOnly }, files, selection, steps, ZONES, others);

  test("yes for a test that loads a changed file", () => {
    expect(ask(NEAR)).toMatchObject({ caught: true, why: "step 1 runs it" });
  });

  test("no for one that reaches the change through an import(), with its distance", () => {
    expect(ask(LAZY)).toMatchObject({
      caught: false,
      why: "an `import()` or a `require()` on its way to the change, 4 imports from the change",
    });
  });

  test("no for one that the quick check does not run for this change in either step", () => {
    expect(ask(OTHER).why).toContain("does not run it for this change at all");
    // A name that the commit has no file of is no answer, not a miss.
    expect(ask("case.test.ts")).toMatchObject({
      caught: false,
      noAnswer: true,
      why: "no answer: the commit has no file of that name",
    });
  });

  test("no for one in a folder whose tests the quick check never runs, and that is said apart", () => {
    const leftOut = "evals/suite/unit.test.ts";
    const inFolder = (file: string) =>
      judge({ commit: "c".repeat(40), file }, [...files, leftOut], selection, steps, ZONES, others);
    expect(inFolder(leftOut)).toMatchObject({
      caught: false,
      why: "the quick check never runs the tests of its folder, whatever changed",
    });
    const text = renderFailures(
      [OTHER, leftOut].map((file) => ({ ...inFolder(file), test: "a > b" }))
    );
    // Both are tests that the quick check does not run, and the count says how many are which.
    expect(text).toContain(
      "Of those 2, step 2 runs 0, and 2 the quick check does not run at all for that change. " +
        "1 of these 2 are in a folder whose tests it never runs."
    );
    expect(text).toContain(
      "step 1 would have run 0 of them, step 2 0, and neither 2. 1 of these 2 are in a folder " +
        "whose tests it never runs."
    );
    expect(text).toContain(
      "| The quick check never runs the tests of its folder, whatever changed | 1 | 1 |"
    );
  });

  test("no for one that step 1 runs when it failed in the second zone alone", () => {
    expect(ask(NEAR, true)).toMatchObject({
      caught: false,
      why: "step 1 runs it in the first zone, and it failed in the second zone alone",
      // Another way to run step 1 would have had it.
      caughtWith: ["with the second zone"],
    });
    expect(ask(LAZY, true).caughtWith).toEqual([]);
  });

  test("the report counts both and names every miss with its reason", () => {
    const text = renderFailures(
      [NEAR, LAZY, OTHER].map((file) => ({
        ...ask(file),
        test: "a > b",
        url: "https://github.com/edobry/minsky/actions/runs/1",
      }))
    );
    expect(text).toContain(
      "3 failing tests of 1 commits: step 1 would have run 1 (of 1 commits), and not 2."
    );
    // The reasons are counted, without the distance.
    expect(text).toContain("| An `import()` or a `require()` on its way to the change | 1 | 1 |");
    expect(text).toContain(
      "| The quick check does not run it for this change at all, in either step | 1 | 1 |"
    );
    // And by test file, with the count of branches it failed on.
    expect(text).toContain(
      "| src/lazy.test.ts | An `import()` or a `require()` on its way to the change | 1 | 1 |"
    );
    expect(text).not.toContain("No answer");
    expect(text).toContain(
      'As "with the second zone", step 1 would have run 1, and 1 of those of one branch.'
    );
    expect(text).toContain(
      "- ccccccccc src/lazy.test.ts: a > b. An `import()` or a `require()` on its way to the " +
        "change, 4 imports from the change. https://github.com/edobry/minsky/actions/runs/1"
    );
  });

  test("tests that failed on one branch alone are counted by themselves", () => {
    const on = (file: string, branch: string) => ({ ...ask(file), test: "a > b", branch });
    const text = renderFailures([
      on(NEAR, "task/one"),
      on(LAZY, "task/one"),
      // On two branches: that points at the base, not at either change.
      on(OTHER, "task/one"),
      on(OTHER, "task/two"),
    ]);
    expect(text).toContain(
      "Of those 3, step 2 runs 1, and 2 the quick check does not run at all for that change."
    );
    expect(text).toContain(
      "| src/other.test.ts | The quick check does not run it for this change at all, in either " +
        "step | 2 | 2 |"
    );
    // Of the two that are not selected, none is of one branch alone.
    expect(text).toContain(
      "| The quick check does not run it for this change at all, in either step | 2 | 0 |"
    );
    expect(text).toContain(
      "2 of the 4 are tests that failed on one branch alone, which points at that branch's " +
        "change: step 1 would have run 1 of them, step 2 1, and neither 0."
    );
  });

  test("a test that started `bun test` itself is judged by its own file, not by the one it wrote", () => {
    const after = { commit: "c".repeat(40), file: "case.test.ts", test: "a > b" };
    const judged = (failure: CiFailure) => judge(failure, files, selection, steps, ZONES, others);
    // The line stood after the end of the program that named `case.test.ts`: a test of NEAR.
    expect(judged({ ...after, fileBefore: NEAR })).toMatchObject({
      ...{ file: NEAR, caught: true, why: "step 1 runs it" },
    });
    expect(judged({ ...after, fileBefore: LAZY })).toMatchObject({ file: LAZY, caught: false });
    // A file of the commit is not replaced, whatever was named before it.
    expect(judged({ ...after, file: LAZY, fileBefore: NEAR })).toMatchObject({ file: LAZY });
    // And when neither is a file of the commit, there is no answer.
    expect(judged({ ...after, fileBefore: "other-case.test.ts" }).noAnswer).toBe(true);
  });

  test("a commit that could not be looked at is no miss: it is counted apart", () => {
    const failure = { commit: "d".repeat(40), file: NEAR, test: "a > b" };
    const text = renderFailures([ask(NEAR), ask(LAZY), unanswered(failure, "git fetch failed")]);
    expect(text).toContain(
      "2 failing tests of 1 commits: step 1 would have run 1 (of 1 commits), and not 1. " +
        "For 1 more there is no answer; they are not counted."
    );
    expect(text).toContain("## Not in step 1: 1");
    expect(text).toContain("## No answer: 1");
    expect(text).toContain("- ddddddddd src/near.test.ts: a > b. No answer: git fetch failed.");
  });
});

describe("the folder of the trial is told from another, however it is written", () => {
  let folder: string;
  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), "push-check-folder-")));
    mkdirSync(join(folder, "state"));
    symlinkSync(join(folder, "state"), join(folder, "link"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  test("with a slash at the end, with steps back and forth, and through a link", () => {
    const state = join(folder, "state");
    expect(sameFolder(`${state}/`, state)).toBe(true);
    expect(sameFolder(`${folder}/other/../state`, state)).toBe(true);
    expect(sameFolder(join(folder, "link"), state)).toBe(true);
    expect(sameFolder(join(folder, "other"), state)).toBe(false);
    // Neither is there yet: then the names decide.
    expect(sameFolder(`${folder}/new/`, join(folder, "new"))).toBe(true);
  });
});

describe("the measured times", () => {
  const PLAIN = "the tests that load a changed file";
  const run = (head: string, way: string, firstMs: number, wholeMs: number): Measured => ({
    ...{ head, way, loadAtStart: 12, loadAtEnd: 14, firstMs, first: "pass", wholeMs },
    ...(way === "whole" ? { verdict: "pass" as const } : {}),
    ...{ everything: false, testFiles: 300, firstTestFiles: 30 },
  });

  test("one measurement has the times, the load and both verdicts of a check", () => {
    const check: CommitCheck = {
      ...{ head: "a".repeat(40), verdict: "fail", notes: [], parts: [] },
      failures: [{ check: "tests", file: "src/late.test.ts", details: ["x"], step: 2 }],
      first: { verdict: "pass", ms: 12_000, testFiles: 30, failed: [] },
      selection: {
        ...{ everything: ["bun.lock changed"], tests: ["a.test.ts"], reached: 0, always: 0 },
        ...{ bySteps: [], atLoad: 0, lint: 1, format: 1, filesRead: 0 },
      },
    };
    expect(measured(check, "whole", 90_000, { atStart: 12, atEnd: 14 })).toEqual({
      ...{ head: "a".repeat(40), way: "whole", loadAtStart: 12, loadAtEnd: 14, wholeMs: 90_000 },
      ...{ firstMs: 12_000, first: "pass", firstTestFiles: 30, firstFailed: [] },
      ...{ verdict: "fail", failed: ["tests src/late.test.ts"] },
      ...{ everything: true, testFiles: 1 },
    });
    // Step 1 alone has no final verdict.
    const only = measured({ ...check, firstOnly: true }, PLAIN, 13_000, {
      atStart: 1,
      atEnd: 1,
    });
    expect("verdict" in only).toBe(false);
  });

  test("the middle case and the slowest tenth of both verdicts, with the load beside them", () => {
    const runs = [
      run("a", "whole", 10_000, 100_000),
      run("b", "whole", 20_000, 200_000),
      { ...run("c", "whole", 30_000, 300_000), verdict: "fail" as const, loadAtStart: 33 },
      { ...run("d", "whole", 0, 5_000), verdict: "no-result" as const, firstMs: undefined },
    ];
    const text = renderTimes(runs, 16);
    expect(text).toContain("3 commits of `main`");
    expect(text).toContain("16 cores whose load average was 12 to 33 when a check began");
    expect(text).toContain("1 more had no result and are left out.");
    expect(text).toContain("| To the first verdict | 3 | 20.0 s | 30.0 s |");
    expect(text).toContain("| The whole check | 3 | 200.0 s | 300.0 s |");
    expect(text).toContain("The first verdict was the final one for 2 of 3.");
    expect(text).not.toContain("Step 1 alone");
  });

  test("a run of step 1 whose program died is no measurement, and is said to be left out", () => {
    const died = { ...run("c", PLAIN, 300, 400), first: "no-result" as const };
    expect(hasResult(died)).toBe(false);
    expect(hasResult(run("a", PLAIN, 10_000, 11_000))).toBe(true);
    expect(hasResult({ ...run("a", "whole", 1, 2), verdict: "no-result" })).toBe(false);
    const text = renderTimes(
      [run("a", PLAIN, 10_000, 11_000), run("b", PLAIN, 14_000, 15_000), died],
      16
    );
    // Not three runs with a middle of 10 seconds.
    expect(text).toContain(`| ${PLAIN} | 2 | 30 | 14.0 s | 14.0 s | 12 to 12 |`);
    expect(text).toContain("1 runs of step 1 had no result and are left out.");
  });

  test("step 1 alone, for each way it was measured in", () => {
    const text = renderTimes(
      [
        run("a", PLAIN, 10_000, 11_000),
        run("b", PLAIN, 14_000, 15_000),
        run("a", "with the tests of whole folders", 40_000, 41_000),
      ],
      16
    );
    expect(text).toContain(`| ${PLAIN} | 2 | 30 | 14.0 s | 14.0 s | 12 to 12 |`);
    expect(text).toContain(
      "| with the tests of whole folders | 1 | 30 | 40.0 s | 40.0 s | 12 to 12 |"
    );
    expect(text).not.toContain("with those and the second zone");
  });
});

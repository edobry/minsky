/**
 * The look back at merged commits and at failures of CI: what a measurement says, with what a
 * merged commit is compared (real git, in a repository that the test makes), and whether step 1
 * would have run a failing test.
 */
/* eslint-disable custom/no-real-fs-in-tests -- git works on real folders */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import kept from "./ci-failures-2026-12.json";
import type { CommitCheck } from "./commit";
import { cleanEnvironment, startPrograms } from "./environment";
import {
  baseBefore,
  judge,
  measured,
  renderFailures,
  renderTimes,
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
    // An older commit of the same branch, pushed before the base moved, too.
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
    expect(ask("src/gone.test.ts").why).toBe("the commit has no such file");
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
    expect(text).toContain("3 failing tests: step 1 would have run 1, and not 2.");
    expect(text).toContain('As "with the second zone", step 1 would have run 1.');
    expect(text).toContain(
      "- ccccccccc src/lazy.test.ts: a > b. An `import()` or a `require()` on its way to the " +
        "change, 4 imports from the change. https://github.com/edobry/minsky/actions/runs/1"
    );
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

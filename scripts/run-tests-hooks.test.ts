import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { COMPONENT_SUITE } from "./run-tests-components";
import {
  discoverTests,
  HOOK_SUITE,
  HOOKS_DIR,
  parseSuiteArgs,
  planProcesses,
  selectFiles,
} from "./run-tests-hooks";

const hook = (name: string) => `${HOOKS_DIR}/${name}.test.ts`;
const A = hook("a");
const AB = hook("ab");
const C = hook("c");

describe.each([HOOK_SUITE, COMPONENT_SUITE])("planProcesses, $dir", (suite) => {
  it.each([1, 2, 3, 4, 7])("splits the real suite over %i processes", (shardCount) => {
    const files = discoverTests(suite);
    const { runTogether } = suite;

    const shards = planProcesses(files, runTogether, shardCount);

    expect(shards).toHaveLength(shardCount);
    expect(shards.flat().sort()).toEqual(files);
    // The files of a group are in one process, in the group's order.
    const groupsKept = runTogether.map((group) =>
      shards.map((shard) => shard.filter((file) => group.includes(file))).filter((s) => s.length)
    );
    expect(groupsKept).toEqual(runTogether.map((group) => [group]));
  });

  // As runFolderSuite does for `--part`: over the machines first, then over each one's processes.
  it.each([2, 3])("splits it over %i machines without breaking up a group", (partCount) => {
    const files = discoverTests(suite);
    const { runTogether } = suite;

    const processes = planProcesses(files, runTogether, partCount).flatMap((own) =>
      planProcesses(own, runTogether, 2)
    );

    expect(processes).toHaveLength(partCount * 2);
    expect(processes.flat().sort()).toEqual(files);
    for (const group of runTogether) {
      expect(processes.map((p) => p.filter((file) => group.includes(file)))).toContainEqual(group);
    }
  });
});

describe("planProcesses", () => {
  it("balances a group by the sum of its files", () => {
    const group = [hook("g1"), hook("g2")];
    const weights = { [A]: 50, [C]: 40, ...Object.fromEntries(group.map((file) => [file, 30])) };

    expect(planProcesses([A, C, ...group], [group], 2, weights)).toEqual([group, [A, C]]);
  });

  it("starts no process without files", () => {
    expect(planProcesses([A], [], 4)).toEqual([[A]]);
  });
});

describe("selectFiles", () => {
  const files = [A, AB, C];

  it("takes a part of the name, a path or an absolute path", () => {
    expect(selectFiles(HOOKS_DIR, files, ["ab"])).toEqual([AB]);
    expect(selectFiles(HOOKS_DIR, files, [`./${A}`])).toEqual([A]);
    expect(selectFiles(HOOKS_DIR, files, [resolve(A), "c.test"])).toEqual([A, C]);
    expect(selectFiles(HOOKS_DIR, files, [`./${HOOKS_DIR}/`])).toEqual(files);
    expect(selectFiles(HOOKS_DIR, files, [])).toEqual(files);
  });

  it("refuses a name that no file has, also beside one that matches", () => {
    expect(() => selectFiles(HOOKS_DIR, files, ["ab", "typo"])).toThrow(
      `no test file in ${HOOKS_DIR} matches "typo"`
    );
  });
});

describe("parseSuiteArgs", () => {
  it("separates files, the number of processes and flags for bun", () => {
    expect(parseSuiteArgs(["post-merge", "--shards=2", "-t", "a name", "--only-failures"])).toEqual(
      {
        selectors: ["post-merge"],
        shards: 2,
        part: undefined,
        testArgs: ["-t", "a name", "--only-failures"],
      }
    );
    expect(parseSuiteArgs(["--part=2/3", "--shards=1"])).toEqual({
      selectors: [],
      shards: 1,
      part: { index: 2, count: 3 },
      testArgs: [],
    });
  });

  it.each(["--shards=0", "--shards=two", "--shards=1.5", "--shards="])("refuses %s", (arg) => {
    expect(() => parseSuiteArgs([arg])).toThrow("--shards must be a positive integer");
  });
});

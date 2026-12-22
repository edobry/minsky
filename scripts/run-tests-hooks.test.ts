import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { readTextFileSync } from "@minsky/shared/fs";
import {
  discoverHookTests,
  HOOKS_DIR,
  parseHookArgs,
  planHookShards,
  RUN_TOGETHER,
  selectFiles,
} from "./run-tests-hooks";

const hook = (name: string) => `${HOOKS_DIR}/${name}.test.ts`;
const A = hook("a");
const AB = hook("ab");
const C = hook("c");

describe("planHookShards", () => {
  it.each([1, 2, 3, 4, 7])("splits the real suite over %i processes", (shardCount) => {
    const files = discoverHookTests();

    const shards = planHookShards(files, shardCount);

    expect(shards).toHaveLength(shardCount);
    expect(shards.flat().sort()).toEqual(files);
    // Both files of a group are in the one process, in the group's order.
    const groupsKept = RUN_TOGETHER.map((group) =>
      shards.map((shard) => shard.filter((file) => group.includes(file))).filter((s) => s.length)
    );
    expect(groupsKept).toEqual(RUN_TOGETHER.map((group) => [group]));
  });

  it("balances a group by the sum of its files", () => {
    const [group = []] = RUN_TOGETHER;
    const weights = { [A]: 50, [C]: 40, ...Object.fromEntries(group.map((file) => [file, 30])) };

    expect(planHookShards([A, C, ...group], 2, weights)).toEqual([group, [A, C]]);
  });

  it("starts no process without files", () => {
    expect(planHookShards([A], 4)).toEqual([[A]]);
  });
});

describe("RUN_TOGETHER", () => {
  // In a process of its own, the importing file would run the imported file's tests a second time.
  it("lists every hook test that imports another one, the imported file first", () => {
    const imports = discoverHookTests().flatMap((file) =>
      [
        ...readTextFileSync(file).matchAll(
          /(?:\bfrom\s*|\bimport\s*\(?\s*)["']\.\/([^"']+)\.test(?:\.ts)?["']/g
        ),
      ].map(([, name = ""]) => [hook(name), file])
    );

    expect(imports).toEqual([[hook("self-containment"), hook("hook-module-inventory")]]);
    expect(RUN_TOGETHER).toEqual(expect.arrayContaining(imports));
  });
});

describe("selectFiles", () => {
  const files = [A, AB, C];

  it("takes a part of the name, a path or an absolute path", () => {
    expect(selectFiles(files, ["ab"])).toEqual([AB]);
    expect(selectFiles(files, [`./${A}`])).toEqual([A]);
    expect(selectFiles(files, [resolve(A), "c.test"])).toEqual([A, C]);
    expect(selectFiles(files, [`./${HOOKS_DIR}/`])).toEqual(files);
    expect(selectFiles(files, [])).toEqual(files);
  });

  it("refuses a name that no file has, also beside one that matches", () => {
    expect(() => selectFiles(files, ["ab", "typo"])).toThrow('matches "typo"');
  });
});

describe("parseHookArgs", () => {
  it("separates files, the number of processes and flags for bun", () => {
    expect(parseHookArgs(["post-merge", "--shards=2", "-t", "a name", "--only-failures"])).toEqual({
      selectors: ["post-merge"],
      shards: 2,
      testArgs: ["-t", "a name", "--only-failures"],
    });
  });

  it.each(["--shards=0", "--shards=two", "--shards=1.5", "--shards="])("refuses %s", (arg) => {
    expect(() => parseHookArgs([arg])).toThrow("--shards must be a positive integer");
  });
});

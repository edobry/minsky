/** Which of the selected tests give the first verdict, and that the two steps drop none. */
/* eslint-disable custom/no-real-fs-in-tests -- two tests start a real program: one to see that
   its output arrives while it still runs, one to see in which order `bun test` runs files */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockFilesystem } from "../../src/utils/test-utils/filesystem/mock-filesystem";
import type { FsLike } from "../find-related-tests";
import { runsAlways } from "../merge-combination/selection";
import { spawnWithLimit } from "./environment";
import { FactsCache } from "./facts";
import { readDependencies } from "./run";
import { selectForPush, type PushSelection } from "./selection";
import {
  dealNearestFirst,
  failuresAsTheyHappen,
  FIRST_STEP,
  splitSteps,
  type FirstStep,
} from "./steps";

const ROOT = "/repo";
const CORE = "packages/domain/src/core.ts";
const DIRECT = "src/direct.test.ts";
const DISTANT = "src/far/distant.test.ts";
const LAZY = "src/lazy.test.ts";
const NAMES = "src/names.test.ts";
const FOLDERS = "tests/architecture/everything.test.ts";
const UNRELATED = "src/unrelated.test.ts";
const WEB = "src/cockpit/web/core.test.tsx";
const LOADER = "packages/domain/src/compile/targets/rule-loader.ts";
const LOADS = "src/loads-rules.test.ts";
const RULE = ".minsky/rules/one.ts";

const FILES: Record<string, string> = {
  "package.json": '{ "workspaces": ["packages/*"] }',
  "packages/domain/package.json":
    '{ "name": "@minsky/domain", "exports": { "./*": "./src/*.ts" } }',
  [CORE]: "export const core = 1;",
  "src/middle.ts": 'import { core } from "@minsky/domain/core";\nexport const middle = core;',
  "src/far/edge.ts": 'import { middle } from "../middle";\nexport const edge = middle;',
  // In the tree before the nearer ones, so that only the distance can put it behind them.
  [DISTANT]: 'import { edge } from "./edge";\nedge;',
  [DIRECT]: 'import { core } from "@minsky/domain/core";\ncore;',
  // Loads the core only when somebody calls it.
  "src/lazy.ts": 'export const lazy = () => import("@minsky/domain/core");',
  [LAZY]: 'import { lazy } from "./lazy";\nlazy;',
  // Names it, and may read it or not.
  [NAMES]: 'read("packages/domain/src/core.ts");',
  [FOLDERS]: 'readdirSync("src");',
  [UNRELATED]: 'test("nothing to do with it", () => {});',
  [WEB]: 'import { core } from "@minsky/domain/core";\ncore;',
  [LOADER]: "export const load = (path: string) => import(path);",
  [LOADS]: 'import { load } from "@minsky/domain/compile/targets/rule-loader";\nload;',
  [RULE]: "export default {};",
};

function select(changed: string[]): PushSelection {
  const names = Object.keys(FILES);
  const tree = names.map((name) => [join(ROOT, name), FILES[name] ?? ""]);
  const fs = createMockFilesystem(Object.fromEntries(tree)) as unknown as FsLike;
  const state = { changed, removed: [], files: names, contentOf: () => undefined };
  const dependencies = readDependencies(
    ROOT,
    state,
    new FactsCache(undefined, () => undefined),
    fs
  );
  return selectForPush(names, state, dependencies, (file) => runsAlways(file, FILES[file] ?? ""));
}

const ZONES = ["UTC", "Far/Away"];
/** As in CI: the second zone runs no test of the web app. */
const testsIn = (zone: string, tests: readonly string[]): string[] =>
  zone === "UTC" ? [...tests] : tests.filter((test) => test !== WEB);

/** Step 1 with nothing beside the tests that load a changed file. */
const PLAIN: FirstStep = { folderTests: false, secondZone: false };

const split = (changed: string[], take = PLAIN) =>
  splitSteps(select(changed), ZONES, testsIn, take);

describe("the split of the selected tests into two steps", () => {
  test("a test that loads the changed file whenever it runs gives the first verdict", () => {
    const { first } = split([CORE]);
    expect(first.UTC).toContain(DIRECT);
    expect(first.UTC).toContain(DISTANT);
  });

  test("a test that reaches the change only through an import() waits for step 2", () => {
    const selection = select([CORE]);
    const { first, second } = splitSteps(selection, ZONES, testsIn, PLAIN);
    expect(selection.edgeTo(LAZY)).toBe("lazy");
    expect(first.UTC).not.toContain(LAZY);
    expect(second.UTC).toContain(LAZY);
  });

  test("so does one that names the file in quotes, and one that runs always", () => {
    const selection = select([CORE]);
    const { first, second } = splitSteps(selection, ZONES, testsIn, PLAIN);
    expect(selection.edgeTo(NAMES)).toBe("name");
    expect(selection.edgeTo(FOLDERS)).toBe("none");
    expect(first.UTC).toEqual([DIRECT, WEB, DISTANT]);
    expect(second.UTC?.toSorted()).toEqual([FOLDERS, LAZY, NAMES].toSorted());
  });

  test("and one that a known computed import leads to", () => {
    const selection = select([RULE]);
    expect(selection.edgeTo(LOADS)).toBe("computed");
    expect(splitSteps(selection, ZONES, testsIn, PLAIN).first.UTC).toEqual([]);
    expect(selection.edgeTo(UNRELATED)).toBeUndefined();
  });

  test("in step 1 the tests nearest to the change come first", () => {
    const selection = select([CORE, DISTANT]);
    // The changed test itself, then one import away, then three.
    expect(selection.first).toEqual([DISTANT, DIRECT, WEB]);
    expect(select([CORE]).first).toEqual([DIRECT, WEB, DISTANT]);
  });

  test("when nobody says otherwise: the first zone, and without the tests of whole folders", () => {
    expect(FIRST_STEP).toEqual({ folderTests: false, secondZone: false });
    const { first, second } = splitSteps(select([CORE]), ZONES, testsIn);
    expect(first.UTC).toEqual([DIRECT, WEB, DISTANT]);
    // No test file runs in both zones at the same moment: step 1 has none of the second zone.
    expect(first["Far/Away"]).toEqual([]);
    // The test behind an import() and the one of whole folders wait for step 2 in every zone.
    for (const zone of ZONES) {
      expect(second[zone]).toContain(LAZY);
      expect(second[zone]).toContain(FOLDERS);
    }
  });

  test("without the second zone in step 1, it is in step 2 as a whole", () => {
    const { first, second } = split([CORE]);
    expect(first["Far/Away"]).toEqual([]);
    expect(second["Far/Away"]?.toSorted()).toEqual(
      [DIRECT, DISTANT, FOLDERS, LAZY, NAMES].toSorted()
    );
  });

  test("when every test runs, step 1 is still the tests that load a changed file", () => {
    const selection = select(["package.json", CORE]);
    expect(selection.everything).toHaveLength(1);
    const { first, second } = splitSteps(selection, ZONES, testsIn, PLAIN);
    expect(first.UTC).toEqual([DIRECT, WEB, DISTANT]);
    // Every other test, the unrelated one too: nothing of "every test" is left out.
    expect(second.UTC?.toSorted()).toEqual([FOLDERS, LAZY, LOADS, NAMES, UNRELATED].toSorted());
  });

  test("and when no test loads what changed, step 1 has no test at all", () => {
    const selection = select(["package.json"]);
    const { first, second } = splitSteps(selection, ZONES, testsIn, PLAIN);
    expect(first.UTC).toEqual([]);
    expect(second.UTC?.toSorted()).toEqual(selection.tests.toSorted());
  });

  test.each([
    [[CORE]],
    [[CORE, DISTANT, UNRELATED]],
    [["package.json"]],
    [[RULE, "src/lazy.ts"]],
    [[]],
  ])("the two steps together are exactly the selected tests of every zone: %j", (changed) => {
    const selection = select(changed);
    for (const take of [
      { folderTests: false, secondZone: false },
      { folderTests: true, secondZone: false },
      { folderTests: true, secondZone: true },
    ]) {
      const { first, second } = splitSteps(selection, ZONES, testsIn, take);
      for (const zone of ZONES) {
        const both = [...(first[zone] ?? []), ...(second[zone] ?? [])];
        // None twice, none missing, none more.
        expect(new Set(both).size).toBe(both.length);
        expect(both.toSorted()).toEqual(testsIn(zone, selection.tests).toSorted());
      }
    }
  });

  test("step 1 can take the tests that run always, and the second zone, when that is asked", () => {
    const withFolders = split([CORE], { folderTests: true, secondZone: false });
    expect(withFolders.first.UTC).toEqual([DIRECT, WEB, DISTANT, FOLDERS]);
    expect(withFolders.first["Far/Away"]).toEqual([]);
    const withZone = split([CORE], { folderTests: false, secondZone: true });
    expect(withZone.first["Far/Away"]).toEqual([DIRECT, DISTANT]);
    expect(withZone.second["Far/Away"]?.toSorted()).toEqual([FOLDERS, LAZY, NAMES].toSorted());
  });
});

describe("the programs of step 1", () => {
  const ordered = Array.from({ length: 30 }, (_, index) => `src/t${index}.test.ts`);

  test("each starts with one of the nearest tests, and has its files nearest first", () => {
    const programs = dealNearestFirst(ordered, [ordered.toReversed()], 3);
    expect(programs.map(([first]) => first)).toEqual(ordered.slice(0, 3));
    for (const program of programs) {
      expect(program).toEqual(program.toSorted((a, b) => ordered.indexOf(a) - ordered.indexOf(b)));
    }
    expect(programs.flat().toSorted()).toEqual(ordered.toSorted());
  });

  test("a group with few files gets one program, and groups are never mixed", () => {
    const web = ["src/cockpit/web/a.test.tsx", "src/cockpit/web/b.test.tsx"];
    const main = ordered.slice(0, 5);
    const programs = dealNearestFirst([main[0] ?? "", ...web, ...main.slice(1)], [web, main], 3);
    expect(programs).toEqual([main, web]);
  });

  test("no tests: no program", () => {
    expect(dealNearestFirst([], [], 3)).toEqual([]);
  });
});

describe("a failing test is told when its line arrives", () => {
  // What `bun test` 1.5 writes for three files, of which the last has a failing test.
  const OUTPUT = [
    "bun test v1.5.0 (9749a871a)",
    "",
    "src/zeta.test.ts:",
    "",
    "src/alpha.test.ts:",
    '1 | import { test, expect } from "bun:test";',
    "error: expect(received).not.toBe(expected)",
    "      at <anonymous> (/repo/src/alpha.test.ts:2:140)",
    "(fail) alpha > runs [300.64ms]",
    "(fail) alpha > with a (fail) in its name",
    "",
    "src/omega.test.ts:",
    "",
    // The list at the end names no files: it must not count for the file that ran last.
    "2 tests failed:",
    "(fail) alpha > runs [300.64ms]",
    "(fail) alpha > with a (fail) in its name",
    "",
    " 1 pass",
    " 2 fail",
    "Ran 3 tests across 2 files. [921.00ms]",
    "",
  ].join("\n");

  test("with its file and its name, also when the output comes in pieces cut anywhere", () => {
    for (const size of [1, 7, OUTPUT.length]) {
      const told: string[] = [];
      const take = failuresAsTheyHappen(["src/zeta.test.ts", "src/alpha.test.ts"], (file, name) =>
        told.push(`${file}: ${name}`)
      );
      for (let at = 0; at < OUTPUT.length; at += size) take(OUTPUT.slice(at, at + size));
      expect(told).toEqual([
        "src/alpha.test.ts: alpha > runs",
        "src/alpha.test.ts: alpha > with a (fail) in its name",
      ]);
    }
  });

  test("a file of a service is named as the repository names it", () => {
    const told: string[] = [];
    const take = failuresAsTheyHappen(["services/reviewer/src/a.test.ts"], (file) =>
      told.push(file)
    );
    take("src/a.test.ts:\n(fail) a [1.00ms]\n");
    expect(told).toEqual(["services/reviewer/src/a.test.ts"]);
  });

  test("a real program's error output arrives while the program still runs", async () => {
    const folder = mkdtempSync(join(tmpdir(), "push-check-steps-"));
    try {
      const go = join(folder, "go");
      // Writes one line, and the second only after this test has seen the first.
      const script = 'echo one >&2; while [ ! -e "$1" ]; do sleep 0.01; done; echo two >&2';
      const pieces: string[] = [];
      const env = { PATH: process.env.PATH ?? "/bin:/usr/bin" };
      const program = spawnWithLimit(60_000)(
        ["/bin/sh", "-c", script, "sh", go],
        folder,
        env,
        (text) => {
          pieces.push(text);
          if (text.includes("one")) writeFileSync(go, "");
        }
      );
      const { exitCode, stderr } = await program.result;
      expect(exitCode).toBe(0);
      expect(pieces.join("")).toBe("one\ntwo\n");
      expect(stderr).toBe("one\ntwo\n");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("the order within one program", () => {
  // "Nearest first" inside a program rests on this, and it is the runner's doing, not ours.
  test("the real `bun test` runs the files in the order they are given in", async () => {
    const folder = mkdtempSync(join(tmpdir(), "push-check-order-"));
    try {
      // Against the alphabet, which is the order in which a search of the folder finds them.
      const given = ["zz.test.ts", "mm.test.ts", "aa.test.ts"];
      // Each file notes its turn itself, in the test, so that no way of printing decides this.
      const turns = join(folder, "turns");
      for (const name of given) {
        const body = [
          'import { test } from "bun:test";',
          'import { appendFileSync } from "node:fs";',
          `test("runs", () => appendFileSync(${JSON.stringify(turns)}, "${name}\\n"));`,
        ];
        writeFileSync(join(folder, name), body.join("\n"));
      }
      const env = { PATH: process.env.PATH ?? "/bin:/usr/bin", HOME: folder, AGENT: "1" };
      const command = [process.execPath, "test", ...given.map((name) => `./${name}`)];
      const { exitCode } = await spawnWithLimit(60_000)(command, folder, env).result;
      expect(exitCode).toBe(0);
      expect(String(readFileSync(turns)).trim().split("\n")).toEqual(given);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
